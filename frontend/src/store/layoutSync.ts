import { ApiError, type getLayout, type patchLayout, type undoLayout } from '../api/client';
import type { CaseLayoutState, LayoutOperation, LayoutPosition, LayoutState, Snapshot } from '../api/types';

const MOVE_DEBOUNCE_MS = 300;
const MAX_READ_RETRIES = 3;
const READ_RETRY_BASE_MS = 500;

type Positions = Record<string, LayoutPosition>;
type LayoutMode = 'editable' | 'preview' | 'readOnly' | 'sample';
export type LayoutSaveStatus = 'idle' | 'saving' | 'failed' | 'conflict';

interface Edit {
  operation: LayoutOperation;
  before: Positions;
  positions: Positions;
}

interface Undo {
  decision_id: string;
  layout_version: number;
}

interface LayoutHost {
  api: { getLayout: typeof getLayout; patchLayout: typeof patchLayout; undoLayout: typeof undoLayout };
  publish: () => void;
  refreshGraph: () => Promise<void>;
  undoRejected: (error: unknown) => void;
}

function equalPosition(a: LayoutPosition | undefined, b: LayoutPosition | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.x === b.x && a.y === b.y);
}

function changedPositions(positions: Positions, baseline: Positions): Positions {
  return Object.fromEntries(Object.entries(positions).filter(([id, pos]) => !equalPosition(pos, baseline[id])));
}

function staleReason(error: unknown): unknown {
  return error instanceof ApiError && error.status === 409 && error.code === 'stale_version'
    ? error.details?.reason
    : undefined;
}

/** F2: layout CAS and the graph revision are independent, including during recovery. */
export class LayoutSync {
  private server: CaseLayoutState;
  private snapshotLayout: LayoutState;
  private graphVersion: number;
  private entityIds: ReadonlySet<string>;
  private mode: LayoutMode = 'readOnly';
  private editGeneration = 0;
  private attached = false;
  private readonly lifetime = new AbortController();
  private readonly queue: Array<Edit | Undo> = [];
  private moveBatch: Edit | null = null;
  private moveTimer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private failure: 'failed' | 'conflict' | null = null;
  private scratch: Positions = {};
  private scratchUndo: Positions | null = null;
  private localUndo: { decisionId: string; positions: Positions } | null = null;
  private readAbort: AbortController | null = null;
  private readRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readRetryAttempts = 0;
  private refreshRequested = false;
  private targetVersion = 0;

  constructor(private readonly caseId: string, snapshot: Snapshot, private readonly host: LayoutHost) {
    this.snapshotLayout = snapshot.layout;
    this.server = { ...snapshot.layout, undo_decision_id: null };
    this.graphVersion = snapshot.version;
    this.entityIds = new Set(snapshot.entities.map(({ id }) => id));
  }

  get layout(): LayoutState {
    return this.snapshotLayout;
  }

  get hasPendingWork(): boolean {
    return this.queue.length > 0 || this.moveBatch !== null || this.running !== null;
  }

  get hasUnsavedPositions(): boolean {
    return this.mode !== 'readOnly' && (this.moveBatch !== null || this.queue.some(edit => 'operation' in edit));
  }

  get view() {
    const editable = this.mode === 'editable';
    const local = editable || this.mode === 'sample';
    const canUndoLayout = local && !this.hasPendingWork && Boolean(this.scratchUndo || (editable && this.server.undo_decision_id));
    const layoutSaveStatus: LayoutSaveStatus = editable
      ? this.running ? 'saving' : this.failure ?? (this.hasPendingWork ? 'saving' : 'idle')
      : 'idle';
    return {
      localPositions: local ? this.projectPositions() : this.server.positions,
      canUndoLayout,
      layoutSaveStatus,
      layoutUndoPositions: local
        ? this.scratchUndo ?? (canUndoLayout && this.localUndo?.decisionId === this.server.undo_decision_id
          ? this.localUndo.positions : null)
        : null,
    };
  }

  observeSnapshot(snapshot: Snapshot, resetScratch = false): void {
    const entities = new Set(snapshot.entities.map(({ id }) => id));
    const membershipChanged = entities.size !== this.entityIds.size ||
      [...this.entityIds].some(id => !entities.has(id));
    if (snapshot.version > this.graphVersion && membershipChanged) {
      // Merges can invalidate the undo slot without changing any coordinates.
      this.cancelRead();
      this.refreshRequested = true;
    }
    this.graphVersion = snapshot.version;
    this.entityIds = entities;
    const { layout } = snapshot;
    if (layout.version > this.server.version) {
      this.adopt({ ...layout, undo_decision_id: null });
      this.refreshRequested = true;
    } else if (layout.version === this.server.version) {
      // Snapshots can include projected coordinates. Explicit layout state wins
      // for persisted IDs, including aliases hidden by a merge.
      const additions = Object.entries(layout.positions).filter(([id]) => !Object.hasOwn(this.server.positions, id));
      if (additions.length) {
        this.adopt({ ...this.server, positions: { ...layout.positions, ...this.server.positions } });
      }
    }
    if (resetScratch) {
      this.scratch = {};
      this.scratchUndo = null;
    }
  }

  attach(mode: LayoutMode): void {
    this.attached = true;
    if (mode !== this.mode) {
      this.editGeneration += 1;
      this.cancelRead();
    }
    this.mode = mode;
    this.kick();
    this.refreshWhenIdle();
  }

  detach(): void {
    this.attached = false;
    this.cancelRead();
    this.refreshRequested = false;
    this.targetVersion = 0;
    this.scratch = {};
    this.scratchUndo = null;
    if (this.canRun()) {
      this.flushMoves();
      this.kick();
    }
  }

  cancel(): void {
    this.attached = false;
    this.lifetime.abort();
    this.cancelRead();
    this.clearMoveTimer();
  }

  edit(positions: Positions, operation: LayoutOperation, persist: boolean, saveUndo: boolean): void {
    if (this.mode !== 'editable' && this.mode !== 'sample') return;
    const projected = this.projectPositions();
    const changes: Positions = {};
    const before: Positions = {};
    for (const [id, pos] of Object.entries(positions)) {
      if (!this.entityIds.has(id) || equalPosition(pos, projected[id])) continue;
      if (operation === 'anchor' && Object.hasOwn(projected, id)) continue;
      changes[id] = { x: pos.x, y: pos.y };
      if (Object.hasOwn(projected, id)) before[id] = projected[id];
    }
    if (!Object.keys(changes).length) return;

    if (!persist || this.mode === 'sample') {
      this.scratchUndo = saveUndo ? this.scratch : null;
      this.scratch = { ...this.scratch, ...changes };
      this.host.publish();
      return;
    }

    this.scratchUndo = null;
    const pendingPositions = Object.keys(this.scratch).length ? this.projectPositions(false) : null;
    for (const id of Object.keys(changes)) {
      if (!Object.hasOwn(this.scratch, id)) continue;
      delete this.scratch[id];
      const base = pendingPositions?.[id];
      if (base) before[id] = base;
      else delete before[id];
    }

    if (operation === 'move') {
      const batch = this.moveBatch ?? { operation, before: {}, positions: {} };
      for (const [id, pos] of Object.entries(changes)) {
        if (!Object.hasOwn(batch.positions, id) && Object.hasOwn(before, id)) batch.before[id] = before[id];
        if (equalPosition(pos, batch.before[id])) {
          delete batch.positions[id];
          delete batch.before[id];
        } else {
          batch.positions[id] = pos;
        }
      }
      this.clearMoveTimer();
      this.moveBatch = Object.keys(batch.positions).length ? batch : null;
      if (this.moveBatch) {
        this.moveTimer = setTimeout(() => {
          this.flushMoves();
          this.kick();
        }, MOVE_DEBOUNCE_MS);
      }
    } else {
      this.flushMoves();
      this.queue.push({ operation, before, positions: changes });
    }
    this.kick();
    this.host.publish();
  }

  async undo(): Promise<void> {
    if ((this.mode !== 'editable' && this.mode !== 'sample') || this.hasPendingWork) return;
    if (this.scratchUndo) {
      this.scratch = this.scratchUndo;
      this.scratchUndo = null;
      this.host.publish();
      return;
    }
    const { undo_decision_id, version } = this.server;
    if (this.mode !== 'editable' || !undo_decision_id) return;
    this.queue.push({ decision_id: undo_decision_id, layout_version: version });
    this.kick();
    this.host.publish();
    await this.running;
  }

  async retry(): Promise<void> {
    if (this.mode !== 'editable' || !this.failure || this.running) return;
    this.flushMoves();
    this.kick(true);
    this.host.publish();
    await this.running;
  }

  refresh(version?: number): void {
    if (!this.attached || (this.mode === 'readOnly' || this.mode === 'sample') || this.lifetime.signal.aborted) return;
    if (version === undefined) {
      this.refreshRequested = true;
      if (!this.readAbort && this.readRetryTimer === null) this.readRetryAttempts = 0;
    } else {
      if (version <= Math.max(this.server.version, this.targetVersion)) return;
      this.targetVersion = version;
      this.readRetryAttempts = 0;
    }
    this.refreshWhenIdle();
  }

  private projectPositions(includeScratch = true): Positions {
    if (!this.hasPendingWork && !Object.keys(this.scratch).length) return this.server.positions;
    const projected = { ...this.server.positions };
    for (const edit of this.queue) {
      if ('operation' in edit) Object.assign(projected, edit.positions);
    }
    return Object.assign(projected, this.moveBatch?.positions, includeScratch ? this.scratch : undefined);
  }

  private adopt(layout: CaseLayoutState): void {
    if (this.lifetime.signal.aborted || layout.version < this.server.version) return;
    this.server = layout;
    this.snapshotLayout = { version: layout.version, positions: layout.positions };
    if (this.localUndo?.decisionId !== layout.undo_decision_id) this.localUndo = null;
  }

  private clearMoveTimer(): void {
    if (this.moveTimer !== null) clearTimeout(this.moveTimer);
    this.moveTimer = null;
  }

  private flushMoves(): void {
    this.clearMoveTimer();
    if (!this.moveBatch) return;
    this.queue.push(this.moveBatch);
    this.moveBatch = null;
  }

  private cancelRead(): void {
    this.readAbort?.abort();
    this.readAbort = null;
    if (this.readRetryTimer !== null) clearTimeout(this.readRetryTimer);
    this.readRetryTimer = null;
    this.readRetryAttempts = 0;
  }

  private refreshWhenIdle(): void {
    if (!this.attached || this.lifetime.signal.aborted || this.mode === 'readOnly' || this.mode === 'sample' ||
        this.running || this.readAbort || this.readRetryTimer !== null) return;
    if (!this.refreshRequested && this.targetVersion <= this.server.version) return;
    const requestedVersion = this.targetVersion;
    this.refreshRequested = false;
    const controller = new AbortController();
    this.readAbort = controller;
    void this.host.api.getLayout(this.caseId, controller.signal).then((layout) => {
      if (controller.signal.aborted) return;
      this.adopt(layout);
      this.host.publish();
    }).catch(() => {
      // Retry below if the advertised layout revision is still missing.
    }).finally(() => {
      if (controller.signal.aborted) return;
      this.readAbort = null;
      const behind = this.targetVersion > this.server.version;
      if (!behind) this.readRetryAttempts = 0;
      if (this.refreshRequested || (behind && this.targetVersion > requestedVersion)) {
        this.refreshWhenIdle();
      } else if (behind && this.mode === 'editable' && this.readRetryAttempts < MAX_READ_RETRIES) {
        this.readRetryAttempts += 1;
        this.readRetryTimer = setTimeout(() => {
          this.readRetryTimer = null;
          this.refreshWhenIdle();
        }, READ_RETRY_BASE_MS * this.readRetryAttempts);
      }
    });
  }

  private canRun(generation = this.editGeneration): boolean {
    // Detachment can finish edits accepted before preview suspended the queue.
    const canFlush = this.mode === 'editable' || (!this.attached && this.mode === 'preview');
    return generation === this.editGeneration && canFlush && !this.lifetime.signal.aborted;
  }

  private kick(retry = false): void {
    if (this.running || !this.queue.length || !this.canRun() || (this.failure && !retry)) return;
    const generation = this.editGeneration;
    const run = async () => {
      if (!this.canRun(generation)) return;
      let reapply = retry && this.failure === 'conflict';
      if (retry) {
        if (!await this.recoverLayout() || !this.canRun()) return;
        this.failure = null;
      }
      while (this.queue.length && this.canRun()) {
        const command = this.queue[0];
        if ('operation' in command) {
          this.failure = await this.commitEdit(command, reapply);
        } else {
          this.failure = await this.commitUndo(command);
        }
        if (this.failure || this.lifetime.signal.aborted) return;
        this.queue.shift();
        reapply = false;
        this.host.publish();
      }
    };
    this.running = Promise.resolve().then(run).finally(() => {
      this.running = null;
      if (this.lifetime.signal.aborted) return;
      this.host.publish();
      this.kick();
      this.refreshWhenIdle();
    });
  }

  private async recoverLayout(): Promise<boolean> {
    // A read started before the failed mutation cannot settle a lost reply.
    this.cancelRead();
    const generation = this.editGeneration;
    try {
      const layout = await this.host.api.getLayout(this.caseId, this.lifetime.signal);
      if (!this.canRun(generation)) return false;
      this.adopt(layout);
      this.refreshRequested = false;
      return true;
    } catch {
      return false;
    }
  }

  private async commitEdit(
    edit: Edit,
    reapply: boolean,
  ): Promise<'conflict' | 'failed' | null> {
    const generation = this.editGeneration;
    if (reapply) edit.before = this.server.positions;
    const positionsToWrite = () => changedPositions(
      Object.fromEntries(Object.entries(edit.positions).filter(([id]) => this.entityIds.has(id) &&
        (edit.operation !== 'anchor' || !Object.hasOwn(this.server.positions, id)))),
      this.server.positions,
    );

    for (let attempt = 0; attempt < 2 && this.canRun(generation); attempt += 1) {
      const positions = positionsToWrite();
      const ids = Object.keys(positions);
      if (!ids.length) return null;
      if (edit.operation !== 'anchor' && ids.some(id => !equalPosition(edit.before[id], this.server.positions[id]))) {
        return 'conflict';
      }
      const before = this.server.positions;
      const graphVersion = this.graphVersion;
      try {
        const layout = await this.host.api.patchLayout(this.caseId, {
          layout_version: this.server.version,
          snapshot_version: graphVersion,
          positions,
          operation: edit.operation,
        }, this.lifetime.signal);
        this.adopt(layout);
        if (edit.operation !== 'anchor' && layout.undo_decision_id &&
            this.server.undo_decision_id === layout.undo_decision_id) {
          this.localUndo = { decisionId: layout.undo_decision_id, positions: before };
        }
        return null;
      } catch (error) {
        if (!this.canRun(generation)) return 'failed';
        const reason = staleReason(error);
        if (reason === 'stale_graph_version') {
          await this.host.refreshGraph();
        }
        if (!this.canRun(generation) || !await this.recoverLayout()) return 'failed';
        // A lost or delayed reply can leave the intended positions committed.
        const remaining = positionsToWrite();
        if (!Object.keys(remaining).length) return null;
        if (reason === 'stale_graph_version' && (this.graphVersion === graphVersion ||
            (edit.operation !== 'anchor' && ids.some(id => !this.entityIds.has(id))))) return 'conflict';
        const overlap = edit.operation !== 'anchor' &&
          Object.keys(remaining).some(id => !equalPosition(edit.before[id], this.server.positions[id]));
        if (overlap) return 'conflict';
        if (attempt > 0 || (reason !== 'stale_layout_version' && reason !== 'stale_graph_version')) return 'failed';
      }
    }
    return 'failed';
  }

  private async commitUndo(command: Undo): Promise<'failed' | null> {
    if (this.server.undo_decision_id !== command.decision_id || this.server.version !== command.layout_version) {
      return null;
    }
    const generation = this.editGeneration;
    try {
      this.adopt(await this.host.api.undoLayout(this.caseId, command, this.lifetime.signal));
      return null;
    } catch (error) {
      if (!this.canRun(generation)) return 'failed';
      const invalidated = staleReason(error) === 'stale_layout_version' ||
        (error instanceof ApiError && error.code === 'not_undoable');
      const refreshed = await this.recoverLayout();
      if (!this.canRun(generation)) return 'failed';
      if (invalidated) {
        if (!refreshed || (this.server.version === command.layout_version &&
            this.server.undo_decision_id === command.decision_id)) {
          this.adopt({ ...this.server, undo_decision_id: null });
        }
        this.host.undoRejected(error);
        return null;
      }
      return refreshed && this.server.undo_decision_id !== command.decision_id ? null : 'failed';
    }
  }
}
