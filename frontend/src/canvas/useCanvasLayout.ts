import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Snapshot } from '../api/types';
import { computeAnchoredLayout, computeInitialLayout, type CardSizes } from '../engine/layout';
import { zhCN } from '../i18n/zh-CN';
import { canvasTools as t } from '../i18n/zh-CN/canvas-tools';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { useWorkbenchStore, type WorkbenchStore } from '../store/workbenchStore';
import { projectPositions, type Positions } from './arrangement';
import { computeLayout, type LayoutKind, type LayoutMode, type LayoutRequest, type LayoutReply } from './layoutRequest';
import type { EntityFlowNode } from './EntityNode';
import type { WorkbenchEdge } from './labelPlacement';

const WORKER_THRESHOLD = 300;
const LAYOUT_TIMEOUT_MS = 15_000;
const EMPTY_POSITIONS: Positions = {};
type Graph = Pick<Snapshot, 'entities' | 'relations'>;
const isLarge = (graph: Pick<LayoutRequest, 'entities'>) =>
  graph.entities.length >= WORKER_THRESHOLD && typeof Worker !== 'undefined';

function runLayoutWorker(
  request: LayoutRequest,
  onDone: (positions: Positions | null) => boolean | void,
  idleWorker?: { current: Worker | null },
) {
  let worker = idleWorker?.current ?? undefined;
  if (idleWorker) idleWorker.current = null;
  let active = true;
  const stop = () => {
    if (!active) return;
    active = false;
    clearTimeout(timeout);
    worker?.terminate();
  };
  const finish = (positions: Positions | null) => {
    if (!active) return;
    active = false;
    clearTimeout(timeout);
    try {
      if (onDone(positions) && idleWorker && worker) {
        worker.onmessage = worker.onmessageerror = worker.onerror = null;
        idleWorker.current = worker;
        worker = undefined;
      }
    } finally {
      worker?.terminate();
    }
  };
  const timeout = setTimeout(() => finish(null), LAYOUT_TIMEOUT_MS);
  try {
    worker ??= new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<LayoutReply>) =>
      finish(data && typeof data === 'object' && 'positions' in data ? data.positions : null);
    worker.onmessageerror = () => finish(null);
    worker.onerror = (event) => {
      event.preventDefault();
      finish(null);
    };
    worker.postMessage(request);
  } catch {
    // Let callers install their cancellation and ownership guard first.
    queueMicrotask(() => finish(null));
  }
  return stop;
}

export function useCanvasLayout(graph: Graph | null, readOnly: boolean) {
  const localPositions = useWorkbenchStore((state) => state.localPositions);
  const inPreview = useWorkbenchStore((state) => state.isPreview);
  const workingAnchors = useRef<Positions>(EMPTY_POSITIONS);
  const previewAnchors = useRef<Positions>(EMPTY_POSITIONS);
  const [computed, setComputed] = useState<{ graph: Graph; positions: Positions } | null>(null);

  const base = useMemo(() => {
    if (!graph) return localPositions;
    // The layout store exposes saved positions in preview, even while a working move is pending.
    const anchors = inPreview ? { ...localPositions, ...previewAnchors.current, ...workingAnchors.current }
      : readOnly ? { ...previewAnchors.current, ...localPositions } : localPositions;
    if (graph.entities.every(({ id }) => anchors[id])) return anchors;
    if (Object.keys(anchors).length) return computeAnchoredLayout(graph.entities, graph.relations, anchors).positions;
    if (computed?.graph === graph) return computed.positions;
    return isLarge(graph) ? null : computeInitialLayout(graph.entities, graph.relations);
  }, [graph, localPositions, readOnly, inPreview, computed]);

  useEffect(() => {
    if (!graph || base) return;
    const { entities, relations } = graph;
    return runLayoutWorker({ entities, relations, mode: { kind: 'grouped' } },
      (positions) => setComputed({ graph, positions: positions ?? computeInitialLayout(entities, relations) }));
  }, [graph, base]);

  useLayoutEffect(() => {
    if (!inPreview) workingAnchors.current = base ?? EMPTY_POSITIONS;
    if (readOnly) {
      if (base) {
        // Cache computed anchors only. A sample draft may be undone back to missing saved coordinates.
        const computedAnchors = Object.entries(base).filter(([id]) => !Object.hasOwn(localPositions, id));
        if (computedAnchors.length) previewAnchors.current = {
          ...previewAnchors.current, ...Object.fromEntries(computedAnchors),
        };
      }
      return;
    }
    previewAnchors.current = EMPTY_POSITIONS;
    const state = useWorkbenchStore.getState();
    if (base && base !== localPositions && localPositions === state.localPositions && selectWorkspaceMode(state).canWrite) {
      state.updateLocalPositions(base, { persist: true, operation: 'anchor' });
    }
  }, [base, localPositions, readOnly, inPreview]);

  return { base, positions: base ?? EMPTY_POSITIONS };
}

function visibleGraph(nodes: readonly EntityFlowNode[], edges: readonly WorkbenchEdge[]) {
  const ids = new Set(nodes.map(({ id }) => id));
  return edges.filter(({ source, target }) => ids.has(source) && ids.has(target));
}

function scopeKey(nodes: readonly EntityFlowNode[], links: readonly WorkbenchEdge[]) {
  return JSON.stringify([nodes.map(({ id }) => id).sort(),
    links.map(({ id, source, target }) => JSON.stringify([id, source, target])).sort()]);
}

function sameVisibilityInputs(a: WorkbenchStore, b: WorkbenchStore) {
  return a.asOfTs === b.asOfTs &&
    a.filters === b.filters && a.pathQuery === b.pathQuery &&
    a.timelineRange === b.timelineRange &&
    a.manuallyRevealedEntityIds === b.manuallyRevealedEntityIds &&
    (a.asOfTs !== null || a.snapshot?.sources === b.snapshot?.sources);
}

export function useOneClickLayout({ snapshot, nodes, edges, base, canEditLayout, layoutDraftOnly, focusAnchor }: {
  snapshot: Snapshot | null;
  nodes: readonly EntityFlowNode[];
  edges: readonly WorkbenchEdge[];
  base: Positions | null;
  canEditLayout: boolean;
  layoutDraftOnly: boolean;
  focusAnchor: string | null;
}) {
  const [status, setStatus] = useState<'idle' | 'working' | 'failed'>('idle');
  const current = useRef({ nodes, edges, canEditLayout, focusAnchor, state: useWorkbenchStore.getState() });
  const generation = useRef(0);
  const job = useRef<{ stop: () => void; isCurrent: () => boolean }>(null);
  const idleLayeredWorker = useRef<Worker>(null);
  const stopSaveNotice = useRef<() => void>(undefined);
  const cancel = useCallback(() => {
    ++generation.current;
    const running = job.current;
    job.current = null;
    running?.stop();
    stopSaveNotice.current?.();
    setStatus('idle');
    return Boolean(running);
  }, []);
  useLayoutEffect(() => () => {
    ++generation.current;
    job.current?.stop();
    job.current = null;
    stopSaveNotice.current?.();
  }, []);
  useLayoutEffect(() => () => {
    idleLayeredWorker.current?.terminate();
    idleLayeredWorker.current = null;
  }, [snapshot?.case.id, canEditLayout, layoutDraftOnly]);
  useLayoutEffect(() => {
    current.current = { nodes, edges, canEditLayout, focusAnchor, state: useWorkbenchStore.getState() };
    if (job.current && !job.current.isCurrent()) cancel();
  });

  const run = useCallback((kind: LayoutKind, sizes: CardSizes | undefined,
    onApplied: (isCurrent: () => boolean) => void) => {
    if (!canEditLayout || !snapshot || !base || !nodes.length) return;
    const caseId = snapshot.case.id;
    const caseIsCurrent = (state: WorkbenchStore) => {
      const mode = selectWorkspaceMode(state);
      return mode.canEditLayout && mode.layoutDraftOnly === layoutDraftOnly &&
        state.activeCaseId === caseId && state.snapshot?.case.id === caseId &&
        state.snapshot.entities === snapshot.entities && state.snapshot.relations === snapshot.relations;
    };
    const state = useWorkbenchStore.getState();
    if (!caseIsCurrent(state)) return;
    const links = visibleGraph(nodes, edges);
    if (kind === 'layered' && !links.some(({ source, target }) => source !== target)) return;
    let mode: LayoutMode;
    if (kind === 'focus') {
      if (!focusAnchor || !base[focusAnchor]) return;
      mode = { kind, anchorId: focusAnchor, anchor: base[focusAnchor] };
    } else if (kind === 'compact') {
      mode = { kind, positions: Object.fromEntries(nodes.map(({ id }) => [id, base[id]])) };
    } else {
      mode = { kind };
    }
    cancel();
    const id = generation.current;
    const key = scopeKey(nodes, links);
    const layoutIsCurrent = () => {
      const view = current.current;
      const latest = useWorkbenchStore.getState();
      return generation.current === id && view.canEditLayout && caseIsCurrent(latest) &&
        sameVisibilityInputs(view.state, latest) &&
        key === scopeKey(view.nodes, visibleGraph(view.nodes, view.edges)) &&
        (mode.kind !== 'focus' || mode.anchorId === view.focusAnchor);
    };
    const startingPositions = layoutDraftOnly ? state.localPositions : base;
    const currentPositions = () => useWorkbenchStore.getState().localPositions;
    const sameCoordinates = (positions: Positions, expected: Positions) =>
      nodes.every(({ id }) => positions[id]?.x === expected[id]?.x && positions[id]?.y === expected[id]?.y);
    const isCurrent = () => layoutIsCurrent() && sameCoordinates(currentPositions(), startingPositions);
    const request: LayoutRequest = {
      mode, sizes,
      entities: nodes.map(({ data: { entity } }) => {
        const { id, name, display_name, type, first_seen_ts, first_seen_override_ts } = entity;
        return { id, name, display_name, type, first_seen_ts, first_seen_override_ts };
      }),
      relations: links.map(({ source, target }) => ({ from_entity: source, to_entity: target })),
    };
    const workerCache = kind === 'layered' ? idleLayeredWorker : undefined;
    const reusedWorker = Boolean(workerCache?.current);
    const finish = (positions: Positions | null) => {
      if (!isCurrent()) {
        if (id === generation.current) cancel();
        return;
      }
      job.current?.stop();
      job.current = null;
      if (!positions || !nodes.every(({ id }) => Number.isFinite(positions[id]?.x) && Number.isFinite(positions[id]?.y))) {
        setStatus('failed');
        return;
      }
      setStatus('idle');
      const latest = useWorkbenchStore.getState();
      const before = layoutDraftOnly ? { ...base, ...latest.localPositions } : latest.localPositions;
      // Project only the captured visible IDs onto the newest positions, including hidden anchors.
      const changes = Object.fromEntries(nodes.map(({ id }) => [id, positions[id]]));
      const next = projectPositions(before, changes);
      if (next === before) return reusedWorker;
      const positionsToSave = layoutDraftOnly
        ? Object.fromEntries(nodes.filter(({ id }) => next[id] !== before[id]).map(({ id }) => [id, next[id]]))
        : next;
      latest.updateLocalPositions(positionsToSave, { persist: !layoutDraftOnly, saveUndo: true, operation: 'relayout' });
      const notifySaved = (state: WorkbenchStore) => {
        if (state.activeCaseId === caseId && !state.isPreview && state.layoutSaveStatus === 'saving') return;
        stopSaveNotice.current?.();
        const undo = state.layoutUndoPositions;
        if (state.activeCaseId !== caseId || state.isPreview || state.layoutSaveStatus !== 'idle' ||
            !state.canUndoLayout || !undo || undo === latest.layoutUndoPositions ||
            (!layoutDraftOnly && !sameCoordinates(undo, before)) ||
            !sameCoordinates(layoutDraftOnly ? { ...base, ...state.localPositions } : state.localPositions, next)) return;
        state.pushToast({ level: 'success', text: t.layoutApplied, action: {
          label: zhCN.actions.undo,
          run: () => {
            const current = useWorkbenchStore.getState();
            // The toast belongs to this layout's undo slot.
            if (current.activeCaseId === caseId && current.canUndoLayout && current.layoutUndoPositions === undo) {
              return current.undoRelayout();
            }
          },
        } });
      };
      stopSaveNotice.current = useWorkbenchStore.subscribe(notifySaved);
      notifySaved(useWorkbenchStore.getState());
      if (kind !== 'focus') {
        onApplied(() => layoutIsCurrent() &&
          sameCoordinates(layoutDraftOnly ? { ...base, ...currentPositions() } : currentPositions(), next));
      }
      return true;
    };
    if (kind === 'layered' || kind === 'compact' || isLarge(request)) {
      setStatus('working');
      const stop = runLayoutWorker(request, finish, workerCache);
      const unsubscribe = useWorkbenchStore.subscribe((next) => {
        // Store transitions can leave and reenter the same case between React commits.
        if (!caseIsCurrent(next) || !sameCoordinates(next.localPositions, startingPositions)) cancel();
      });
      job.current = { isCurrent, stop: () => { unsubscribe(); stop(); } };
    } else {
      let positions: Positions | null = null;
      try { positions = computeLayout(request); } catch { /* Report the failure through finish. */ }
      finish(positions);
    }
  }, [canEditLayout, snapshot, base, nodes, edges, layoutDraftOnly, focusAnchor, cancel]);
  return { run, cancel, status, pending: status === 'working' };
}
