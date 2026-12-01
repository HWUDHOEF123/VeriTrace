import type { Snapshot, Source, SSESourceProgressPayload } from '../../api/types';
import { reconcileTimelineCursor } from '../selectors/timeline';
import {
  applySourceProgress, mergeAuthoritativeSources, mergeSnapshotSources, type SourceProgress,
} from '../derive/sourceMerge';
import type { WorkbenchApiClient, WorkbenchState } from '../workbenchStore';

type SourceState = Pick<WorkbenchState, 'activeCaseId' | 'appMode' | 'snapshot' |
  'snapshotRecoverySources' | 'sourceById' | 'sourceImports' | 'timelineRange' | 'asOfTs' | 'filters'>;
type SourcePatch = Partial<SourceState>;

interface SourceSyncHost {
  api: Pick<WorkbenchApiClient, 'listSources' | 'listSourceImports' | 'resumeSource'>;
  get: () => SourceState;
  set: (patch: SourcePatch | ((state: SourceState) => SourcePatch)) => void;
  refreshDrafts: (caseId: string) => Promise<void>;
  onImportError: (error: unknown) => void;
}

/** [F1] Reconciles snapshot membership with unversioned source lists and SSE progress. */
export class SourceSync {
  private generation = 0;
  // Published membership excludes live-only queued jobs.
  private publishedSourceIds = new Set<string>();
  private readonly removedSourceIds = new Set<string>();
  private sourcesRefreshSeq = 0;
  private importRefresh: Promise<void> | null = null;
  private importRefreshPending = false;
  private progressTimer: ReturnType<typeof setTimeout> | null = null;
  private progressBatchTimer: ReturnType<typeof setTimeout> | null = null;
  private draftProgressPending = false;
  private lastCommittedSourcesFetchSeq = 0;
  private inFlightSourcesRefresh = false;
  private pendingSourcesRefresh = false;
  private readonly resumedSourceSeqById = new Map<string, number>();
  private readonly sourceProgressById = new Map<string, SourceProgress>();
  private readonly pendingProgressById = new Map<string, Source>();

  constructor(private readonly host: SourceSyncHost) {}

  reset(): void {
    this.generation += 1;
    if (this.progressTimer !== null) clearTimeout(this.progressTimer);
    this.progressTimer = null;
    if (this.progressBatchTimer !== null) clearTimeout(this.progressBatchTimer);
    this.progressBatchTimer = null;
    this.draftProgressPending = false;
    this.importRefresh = null;
    this.importRefreshPending = false;
    this.sourcesRefreshSeq += 1;
    this.lastCommittedSourcesFetchSeq = 0;
    this.inFlightSourcesRefresh = false;
    this.pendingSourcesRefresh = false;
    this.publishedSourceIds.clear();
    this.removedSourceIds.clear();
    this.resumedSourceSeqById.clear();
    this.sourceProgressById.clear();
    this.pendingProgressById.clear();
  }

  beginList(): number {
    return ++this.sourcesRefreshSeq;
  }

  initialSnapshot(snapshot: Snapshot, listed: Source[] | null, fetchStartSeq: number): Snapshot {
    this.publishedSourceIds = new Set(snapshot.sources.map(source => source.id));
    if (listed === null || (listed.length === 0 && this.host.get().appMode !== 'live')) return snapshot;
    this.lastCommittedSourcesFetchSeq = Math.max(this.lastCommittedSourcesFetchSeq, fetchStartSeq);
    return { ...snapshot, sources: listed };
  }

  observeSnapshot(current: Snapshot | null, incoming: Snapshot): void {
    if (current?.case.id !== incoming.case.id) {
      this.publishedSourceIds = new Set(incoming.sources.map(source => source.id));
    } else if (incoming.version > current.version) {
      const nextIds = new Set(incoming.sources.map(source => source.id));
      const removed = [...this.publishedSourceIds].filter(id => !nextIds.has(id));
      this.reconcileRemovedSources(removed, incoming.case.id);
      this.publishedSourceIds = nextIds;
      if (this.pendingProgressById.size) {
        const { sourceById } = this.host.get();
        for (const { id, title } of incoming.sources) {
          const pending = this.pendingProgressById.get(id);
          if (pending && title !== sourceById[id]?.title) {
            this.pendingProgressById.set(id, { ...pending, title });
          }
        }
      }
    }
  }

  mergeSnapshotSources(current: Source[], incoming: Source[], revisionAdvanced: boolean): Source[] {
    return mergeSnapshotSources(current, incoming, revisionAdvanced)
      .filter(source => !this.removedSourceIds.has(source.id));
  }

  // Invalidate auxiliary lists once whether removal arrives by snapshot, source list, or DELETE.
  private reconcileRemovedSources(ids: Iterable<string>, caseId: string): void {
    let changed = false;
    for (const id of ids) {
      this.pendingProgressById.delete(id);
      if (!this.removedSourceIds.has(id)) {
        this.removedSourceIds.add(id);
        changed = true;
      }
    }
    if (changed && this.host.get().appMode === 'live') {
      void this.refreshSourceImports();
      void this.host.refreshDrafts(caseId);
    }
  }

  removeSource(caseId: string, id: string): void {
    this.reconcileRemovedSources([id], caseId);
    this.host.set(state => state.snapshot ? { snapshot: { ...state.snapshot,
      sources: state.snapshot.sources.filter(source => source.id !== id),
    } } : {});
  }

  // Progress for many files can arrive in the same burst.
  scheduleProgressRefresh(caseId: string, includeDrafts = false): void {
    this.draftProgressPending ||= includeDrafts;
    if (this.progressTimer !== null) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      if (this.draftProgressPending) void this.host.refreshDrafts(caseId);
      this.draftProgressPending = false;
      if (this.host.get().appMode === 'live') void this.refreshSourceImports();
    }, 300);
  }

  onProgress(caseId: string, payload: SSESourceProgressPayload): void {
    const state = this.host.get();
    const id = payload.source_id;
    if (state.activeCaseId !== caseId || this.removedSourceIds.has(id)) return;
    const source = this.pendingProgressById.get(id) ?? (Object.hasOwn(state.sourceById, id) ? state.sourceById[id] : undefined);
    if (source?.status !== payload.status) this.scheduleProgressRefresh(caseId);
    // Source reads and resume acknowledgements need the sequence before the batch renders.
    this.sourceProgressById.set(id, { seq: ++this.sourcesRefreshSeq, payload });
    if (source) {
      this.pendingProgressById.set(id, applySourceProgress(source, payload));
      if (payload.status === 'committed' || payload.status === 'failed' || payload.status === 'partial') {
        this.flushProgress(caseId);
      } else if (this.progressBatchTimer === null) {
        this.progressBatchTimer = setTimeout(() => {
          this.progressBatchTimer = null;
          this.flushProgress(caseId);
        }, 250);
      }
    }
    if ((!source && state.snapshot) || state.snapshotRecoverySources !== null) {
      void this.refreshSources({ coalesce: true });
    }
  }

  private flushProgress(caseId: string): void {
    const { snapshot, activeCaseId } = this.host.get();
    if (!snapshot || activeCaseId !== caseId || !this.pendingProgressById.size) return;
    const sources = snapshot.sources.map(source => this.pendingProgressById.get(source.id) ?? source);
    this.pendingProgressById.clear();
    this.host.set({ snapshot: { ...snapshot, sources } });
  }

  async refreshSources(options?: { coalesce?: boolean }): Promise<void> {
    const { get, set, api } = this.host;
    const caseId = get().activeCaseId;
    if (!caseId) return;
    const coalesce = options?.coalesce ?? false;
    if (coalesce && this.inFlightSourcesRefresh) {
      this.pendingSourcesRefresh = true;
      return;
    }
    const generation = this.generation;
    if (coalesce) this.inFlightSourcesRefresh = true;
    try {
      do {
        if (coalesce) this.pendingSourcesRefresh = false;
        const fetchStartSeq = this.beginList();
        try {
          const startSnapshot = get().snapshot;
          const sources = await api.listSources(caseId);
          if (generation !== this.generation || get().activeCaseId !== caseId) return;
          const current = get().snapshot;
          if (!current && startSnapshot === null && get().snapshotRecoverySources !== null &&
              fetchStartSeq >= this.lastCommittedSourcesFetchSeq) {
            this.lastCommittedSourcesFetchSeq = fetchStartSeq;
            set({ snapshotRecoverySources: sources });
            continue;
          }
          if (!current || current.version !== startSnapshot?.version || fetchStartSeq < this.lastCommittedSourcesFetchSeq) {
            continue;
          }
          this.lastCommittedSourcesFetchSeq = fetchStartSeq;
          const progressSources = this.pendingProgressById.size
            ? current.sources.map(source => this.pendingProgressById.get(source.id) ?? source)
            : current.sources;
          const merged = mergeAuthoritativeSources(
            progressSources, sources, fetchStartSeq, this.resumedSourceSeqById, this.sourceProgressById,
          );
          this.pendingProgressById.clear();
          const mergedIds = new Set(merged.map(source => source.id));
          this.reconcileRemovedSources(startSnapshot.sources.filter(source => !mergedIds.has(source.id))
            .map(source => source.id), caseId);
          const snapshot = { ...current, sources: merged.filter(source => !this.removedSourceIds.has(source.id)) };
          set(state => ({
            snapshot,
            asOfTs: reconcileTimelineCursor(state, snapshot),
          }));
        } catch {
          // Non-fatal; sources will sync on next snapshot refresh or resync.
        }
      } while (
        coalesce && this.pendingSourcesRefresh && generation === this.generation && get().activeCaseId === caseId
      );
    } finally {
      if (coalesce && generation === this.generation) {
        this.inFlightSourcesRefresh = false;
        this.pendingSourcesRefresh = false;
      }
    }
  }

  refreshSourceImports(): Promise<void> {
    const { get, set, api, onImportError } = this.host;
    const caseId = get().activeCaseId;
    if (!caseId) return Promise.resolve();
    if (this.importRefresh) {
      this.importRefreshPending = true;
      return this.importRefresh;
    }
    const generation = this.generation;
    const refresh = async () => {
      do {
        this.importRefreshPending = false;
        try {
          const sourceImports = await api.listSourceImports(caseId);
          if (generation !== this.generation) return;
          if (!this.importRefreshPending) set({ sourceImports });
        } catch (err) {
          if (generation !== this.generation) return;
          onImportError(err);
        }
      } while (this.importRefreshPending && generation === this.generation);
    };
    this.importRefresh = refresh().finally(() => {
      if (generation === this.generation) this.importRefresh = null;
    });
    return this.importRefresh;
  }

  async resumeSource(caseId: string, sourceId: string) {
    const { get, set, api } = this.host;
    const generation = this.generation;
    const startSeq = ++this.sourcesRefreshSeq;
    this.resumedSourceSeqById.set(sourceId, startSeq);
    const noNewerProgress = () => (this.sourceProgressById.get(sourceId)?.seq ?? 0) <= startSeq;
    try {
      const response = await api.resumeSource(sourceId);
      if (generation === this.generation && get().activeCaseId === caseId && noNewerProgress()) {
        this.pendingProgressById.delete(sourceId);
        set(state => {
          if (!state.snapshot || state.activeCaseId !== caseId) return state;
          return {
            snapshot: {
              ...state.snapshot,
              sources: state.snapshot.sources.map(source => source.id === sourceId
                ? { ...source, status: 'queued', stage: 'queued', current_chunk: 0, error: undefined }
                : source),
            },
          };
        });
      }
      return response;
    } catch (err) {
      if (generation === this.generation && this.resumedSourceSeqById.get(sourceId) === startSeq &&
          noNewerProgress()) {
        this.resumedSourceSeqById.delete(sourceId);
      }
      throw err;
    }
  }
}
