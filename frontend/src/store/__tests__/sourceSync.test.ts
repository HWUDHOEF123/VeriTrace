import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeCaseInfo } from '../../api/__tests__/fixtures';
import type { Snapshot, Source } from '../../api/types';
import { DEFAULT_CANVAS_FILTERS } from '../../engine/temporal';
import { SourceSync } from '../sync/sourceSync';

function makeSource(id: string, patch: Partial<Source> = {}): Source {
  return {
    id, kind: 'document', title: id, source_type: 'official', reliability_tier: 1, synthetic: false,
    reference_time_ts: 1_000, status: 'extracting', stage: null, current_chunk: 1, chunk_count: 4, ...patch,
  };
}

type Host = ConstructorParameters<typeof SourceSync>[0];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function createHost(sources: Source[]) {
  const state: ReturnType<Host['get']> = {
    activeCaseId: 'case-1', appMode: 'live', snapshotRecoverySources: null, sourceImports: [],
    asOfTs: null, timelineRange: null, sourceById: {}, filters: DEFAULT_CANVAS_FILTERS,
    snapshot: {
      schema_version: '2.1', case: makeCaseInfo('case-1'), version: 1, sources,
      entities: [], relations: [], reviews: [], layout: { version: 0, positions: {} },
    },
  };
  const api = {
    listSources: vi.fn<Host['api']['listSources']>().mockResolvedValue([]),
    listSourceImports: vi.fn<Host['api']['listSourceImports']>().mockResolvedValue([]),
    resumeSource: vi.fn<Host['api']['resumeSource']>(),
  };
  const refreshDrafts = vi.fn<Host['refreshDrafts']>().mockResolvedValue(undefined);
  const sync = new SourceSync({
    api, refreshDrafts, onImportError: vi.fn(),
    get: () => ({
      ...state,
      sourceById: Object.fromEntries((state.snapshot?.sources ?? []).map(source => [source.id, source])),
    }),
    set: patch => Object.assign(state, typeof patch === 'function' ? patch(state) : patch),
  });
  sync.initialSnapshot(state.snapshot!, null, sync.beginList());
  return { sync, state, api, refreshDrafts };
}

describe('SourceSync [F1]', () => {
  afterEach(() => vi.useRealTimers());

  it('batches each burst on a fixed timer and applies terminal progress immediately', async () => {
    vi.useFakeTimers();
    const first = makeSource('first');
    const second = makeSource('second');
    const { sync, state } = createHost([first, second]);
    const progress = { source_id: first.id, status: 'extracting', stage: 'embedding',
      error: null, current_chunk: 2, chunk_count: 4 } as const;
    const before = state.snapshot;
    sync.onProgress('case-1', { ...progress, title: '已评估', reliability_tier: 2 });
    await vi.advanceTimersByTimeAsync(249);
    sync.onProgress('case-1', { ...progress, current_chunk: 3, stage: null });
    sync.onProgress('case-1', { ...progress, source_id: second.id });
    expect(state.snapshot).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.snapshot?.sources).toEqual([
      expect.objectContaining({ current_chunk: 3, stage: 'embedding', title: '已评估', reliability_tier: 2 }),
      expect.objectContaining({ current_chunk: 2 }),
    ]);

    sync.onProgress('case-1', { ...progress, stage: 'publishing', current_chunk: 4, title: '最终标题' });
    sync.onProgress('case-1', { ...progress, status: 'committed', current_chunk: 4 });
    expect(state.snapshot?.sources[0]).toMatchObject({ status: 'committed', stage: null, title: '最终标题' });
    const completed = state.snapshot;
    await vi.advanceTimersByTimeAsync(250);
    expect(state.snapshot).toBe(completed);
  });

  it('discards pending progress superseded by an authoritative list or case reset', async () => {
    vi.useFakeTimers();
    const source = makeSource('source-1');
    const { sync, state, api } = createHost([source]);
    const progress = { source_id: source.id, status: 'extracting', stage: null, error: null,
      current_chunk: 2, chunk_count: 4 } as const;
    sync.onProgress('case-1', progress);
    const authoritative = { ...source, current_chunk: 3 };
    api.listSources.mockResolvedValueOnce([authoritative]);
    await sync.refreshSources();
    await vi.advanceTimersByTimeAsync(250);
    expect(state.snapshot?.sources).toEqual([authoritative]);

    sync.onProgress('case-1', { ...progress, current_chunk: 4 });
    api.listSources.mockResolvedValueOnce([]);
    await sync.refreshSources();
    await vi.advanceTimersByTimeAsync(250);
    expect(state.snapshot?.sources).toEqual([]);

    sync.reset();
    state.snapshot = { ...state.snapshot!, sources: [source] };
    sync.onProgress('case-1', progress);
    sync.reset();
    const reopened = { ...state.snapshot!, sources: [source] };
    state.snapshot = reopened;
    await vi.advanceTimersByTimeAsync(250);
    expect(state.snapshot).toBe(reopened);
    expect(state.snapshot.sources).toEqual([source]);
  });

  it('preserves SSE updates received after a source list started', async () => {
    const source = makeSource('source-1');
    const { sync, state, api } = createHost([source]);
    const list = deferred<Source[]>();
    api.listSources.mockReturnValueOnce(list.promise);
    const refreshing = sync.refreshSources();

    sync.onProgress('case-1', {
      source_id: source.id, status: 'extracting', stage: null, error: null, current_chunk: 3, chunk_count: 4,
    });
    list.resolve([source]);
    await refreshing;
    expect(state.snapshot?.sources).toEqual([expect.objectContaining({ id: source.id, current_chunk: 3 })]);
  });

  it('ignores a resume response once newer progress has arrived', async () => {
    vi.useFakeTimers();
    const source = makeSource('source-1', { status: 'failed', error: 'Failed' });
    const { sync, state, api } = createHost([source]);
    const response = deferred<{ source_id: string }>();
    api.resumeSource.mockReturnValueOnce(response.promise);
    const resuming = sync.resumeSource('case-1', source.id);
    sync.onProgress('case-1', {
      source_id: source.id, status: 'extracting', stage: null, error: null, current_chunk: 2, chunk_count: 4,
    });
    response.resolve({ source_id: source.id });
    await expect(resuming).resolves.toEqual({ source_id: source.id });
    await vi.advanceTimersByTimeAsync(250);
    expect(state.snapshot?.sources[0]).toMatchObject({ status: 'extracting', current_chunk: 2 });
    sync.reset();
  });

  it('invalidates auxiliary lists once and prevents deleted sources from reappearing', async () => {
    const published = makeSource('published', { status: 'committed' });
    const queued = makeSource('queued', { status: 'queued' });
    const { sync, state, api, refreshDrafts } = createHost([published]);
    const initial = state.snapshot!;
    state.snapshot = sync.initialSnapshot(initial, [published, queued], sync.beginList());
    const incoming: Snapshot = { ...initial, sources: [], version: 2 };

    sync.observeSnapshot(state.snapshot, incoming);
    state.snapshot = { ...incoming, sources: sync.mergeSnapshotSources(state.snapshot.sources, incoming.sources, true) };
    expect(state.snapshot.sources).toEqual([queued]);
    sync.removeSource('case-1', published.id);
    api.listSources.mockResolvedValueOnce([published, queued]);
    await sync.refreshSources();
    expect(state.snapshot.sources).toEqual([queued]);
    expect(api.listSourceImports).toHaveBeenCalledExactlyOnceWith('case-1');
    expect(refreshDrafts).toHaveBeenCalledExactlyOnceWith('case-1');
  });

  it('discards responses from an earlier visit to the same case', async () => {
    const source = makeSource('source-1');
    const { sync, state, api } = createHost([source]);
    const oldList = deferred<Source[]>();
    const newList = deferred<Source[]>();
    api.listSources.mockReturnValueOnce(oldList.promise).mockReturnValueOnce(newList.promise);
    const oldRefresh = sync.refreshSources({ coalesce: true });

    sync.reset();
    const newRefresh = sync.refreshSources({ coalesce: true });
    newList.resolve([{ ...source, current_chunk: 2 }]);
    await newRefresh;
    oldList.resolve([{ ...source, current_chunk: 4 }]);
    await oldRefresh;
    expect(api.listSources).toHaveBeenCalledTimes(2);
    expect(state.snapshot?.sources[0].current_chunk).toBe(2);
  });
});
