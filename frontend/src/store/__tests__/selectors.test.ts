import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeCaseInfo, makeEntity, makeRelation } from '../../api/__tests__/fixtures';
import { ApiError, type CaseEventStreamHandlers } from '../../api/client';
import type { Snapshot } from '../../api/types';
import { offCanvasReason } from '../derive/inspectorNav';
import {
  createWorkbenchStore, DEFAULT_FILTERS, inspectorMode, selectEntityVisible,
  selectSyncStatus, selectVisibleGraph, selectWorkspaceMode,
} from '../workbenchStore';

const snapshot: Snapshot = {
  schema_version: '2.1', case: makeCaseInfo(), version: 1,
  entities: [makeEntity({ id: 'a', first_seen_ts: 1_000 })], relations: [], sources: [], reviews: [],
  layout: { version: 0, positions: {} },
};

describe('selectWorkspaceMode [09]', () => {
  const sample = { ...snapshot, case: { ...snapshot.case, read_only: true, is_sample: true } };
  const readOnly = { ...snapshot, case: { ...snapshot.case, read_only: true } };
  it.each([
    ['owned', 'live', false, snapshot, 'live', true, true, true, true, true, false],
    ['official sample', 'live', false, sample, 'live_sample', false, true, false, false, true, true],
    ['read-only case', 'live', false, readOnly, 'live_sample', false, true, false, false, false, false],
    ['fixture', 'fixture', false, sample, 'fixture', false, false, false, false, false, false],
    ['preview overrides fixture', 'fixture', true, sample, 'preview', false, false, false, false, false, false],
  ] as const)('%s follows the capability matrix', (
    _name, appMode, isPreview, current, kind, canWrite, canAsk, canImport, canEditCaseSettings, canEditLayout, layoutDraftOnly,
  ) => {
    const state = { appMode, isPreview, activeCaseId: current.case.id, snapshot: current };
    expect(selectWorkspaceMode(state)).toEqual({
      kind, canWrite, canAsk, canImport, canEditCaseSettings, canEditLayout, layoutDraftOnly,
    });
    expect(inspectorMode(state)).toEqual({ writesDisabled: !canWrite, qaDisabled: !canAsk });
  });

  it('requires the active snapshot for writes and preserves inspector read-only overrides', () => {
    const state = { appMode: 'live', isPreview: false, activeCaseId: 'other', snapshot } as const;
    expect(selectWorkspaceMode(state)).toMatchObject({ kind: 'live', canWrite: false, canEditLayout: false });
    expect(inspectorMode(state, true)).toEqual({ writesDisabled: true, qaDisabled: true });
    expect(inspectorMode({ ...state, snapshot: sample }, true)).toEqual({ writesDisabled: true, qaDisabled: false });
  });
});

describe('selectVisibleGraph [F3][F5]', () => {
  const state = {
    snapshot, asOfTs: 1_000, filters: DEFAULT_FILTERS,
    timelineRange: { minTs: 1, maxTs: 2_000 }, manuallyRevealedEntityIds: new Set<string>(),
    pathQuery: { fromId: 'a', toId: 'b', includeHistory: false, includeHypotheses: false },
  };

  it('reuses the result across unrelated store changes', () => {
    const first = selectVisibleGraph(state);
    expect(first).not.toBeNull();
    expect(selectVisibleGraph({ ...state })).toBe(first);
    expect(selectEntityVisible(state, 'a')).toBe(true);
    expect(selectVisibleGraph({ ...state, snapshot: null })).toBeNull();
  });

  it('explains why a prior-start relation is off canvas using the applied range mode [F3]', () => {
    const store = createWorkbenchStore();
    const target = { kind: 'relation', id: 'carry' } as const;
    const range = { minTs: 2_000, maxTs: 3_000 };
    store.setState({
      snapshot: { ...snapshot, relations: [makeRelation({ id: target.id, from_entity: 'a', to_entity: 'a',
        raw_from_entity: 'a', raw_to_entity: 'a', display_valid_at_ts: 1_500, invalid_at_ts: 2_500 })] },
      asOfTs: 3_000, filters: { ...DEFAULT_FILTERS, showHistory: false },
    });
    store.getState().setTimelineRange(range);
    expect(offCanvasReason(store.getState(), target)).toEqual({ kind: 'time', start: 1_500 });
    store.getState().setAsOfTs(2_000);
    expect(offCanvasReason(store.getState(), target)).toBeNull();
    store.getState().setTimelineRange({ ...range, startsOnly: true });
    expect(offCanvasReason(store.getState(), target)).toEqual({ kind: 'relationFilter' });
  });

  it.each([
    { snapshot: { ...snapshot } },
    { asOfTs: 999 },
    { filters: { ...state.filters } },
    { timelineRange: { ...state.timelineRange } },
    { manuallyRevealedEntityIds: new Set<string>() },
    { pathQuery: { ...state.pathQuery } },
  ])('recomputes when %o changes and keeps one result', (patch) => {
    const first = selectVisibleGraph(state);
    const changed = { ...state, ...patch };
    const second = selectVisibleGraph(changed);
    expect(second).not.toBe(first);
    expect(selectVisibleGraph(changed)).toBe(second);
    expect(selectVisibleGraph(state)).not.toBe(first);
  });
});

describe('selectSyncStatus [09]', () => {
  afterEach(() => vi.useRealTimers());

  it('tracks reconnects and exhausted snapshot retries without changing their schedule', async () => {
    vi.useFakeTimers();
    let handlers!: CaseEventStreamHandlers;
    const getSnapshot = vi.fn().mockRejectedValue(new ApiError(503, 'snapshot_busy', 'Busy'));
    const store = createWorkbenchStore({
      getSnapshot,
      createEventStream: (_caseId, next) => {
        handlers = next;
        return { start: vi.fn(), close: vi.fn() };
      },
    });
    store.setState({ activeCaseId: snapshot.case.id, snapshot });
    const status = () => selectSyncStatus(store.getState());
    store.getState().connectCaseEvents(snapshot.case.id);
    handlers.onConnect?.();
    expect(status()).toBe('live');
    handlers.onError?.(new Error('Connection ended'));
    expect(status()).toBe('reconnecting');
    expect(store.getState().sseReconnectAttempts).toBe(1);
    handlers.onConnect?.();
    expect(status()).toBe('live');
    expect(store.getState().sseReconnectAttempts).toBe(0);

    await store.getState().refreshSnapshot(false, { targetVersion: 2 });
    expect(status()).toBe('syncing');
    await vi.advanceTimersByTimeAsync(9_000);
    expect(getSnapshot).toHaveBeenCalledTimes(4);
    expect(status()).toBe('stale');
    store.getState().resetSession();
  });
});
