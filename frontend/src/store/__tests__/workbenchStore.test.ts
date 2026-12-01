import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, listDecisions, onQuotaExhaustion, type CaseEventStreamHandlers } from '../../api/client';
import type {
  CaseBrief,
  CaseInfo,
  CaseSummary,
  CaseLayoutState,
  CaseSSEEvent,
  DecisionRecord,
  RelationEvidenceResponse,
  CreateRelationRequest,
  ImageDraft,
  ObjectDeletionPreview,
  PatchLayoutRequest,
  Snapshot,
  SnapshotResult,
  Source,
  SourceImport,
  TemplateConfig,
} from '../../api/types';
import { makeCaseInfo, makeEntity, makeEvidence, makeRelation, makeReview, toCaseSummary } from '../../api/__tests__/fixtures';
import { zhCN } from '../../i18n/zh-CN';
import { intake } from '../../i18n/zh-CN/source-import';
import { workspace } from '../../i18n/zh-CN/workspace';
import { formatLocalizedError } from '../errors';
import { selectNewerRelationCounts } from '../selectors/timeline';
import {
  DEFAULT_FILTERS,
  UI_STORAGE_KEY,
  createWorkbenchStore,
  type CaseEventStreamLike,
  type WorkbenchApiClient,
} from '../workbenchStore';

function makeSource(overrides: Partial<Source> = {}): Source {
  return {
    id: 'src-1',
    kind: 'document',
    title: '调查笔录',
    source_type: 'official',
    reliability_tier: 1,
    synthetic: false,
    reference_time_ts: 1700000000000,
    status: 'extracting',
    stage: null,
    current_chunk: 1,
    chunk_count: 4,
    ...overrides,
  };
}

function makeSnapshot(
  version: number,
  overrides: Partial<Snapshot> = {},
): Snapshot {
  return {
    schema_version: '2.1',
    case: makeCaseInfo(overrides.case?.id ?? 'case-1'),
    version,
    entities: [
      makeEntity({ id: 'e-1', name: 'Alice', summary: '人物 A', first_seen_ts: 1_700_000_000_000 }),
    ],
    relations: [
      makeRelation({
        id: 'f-1', from_entity: 'e-1', to_entity: 'e-2', relation_type: 'AFFILIATED_WITH',
        statement: 'Alice 在某公司任职', display_valid_at_ts: 1_700_001_000_000, best_source_tier: 1,
      }),
    ],
    reviews: [],
    sources: [makeSource()],
    layout: {
      version: 1,
      positions: {
        'e-1': { x: 100, y: 200 },
      },
    },
    ...overrides,
  };
}

function relationEvidence(relationId: string, excerpt?: string): RelationEvidenceResponse {
  return { relation_id: relationId, evidences: excerpt === undefined ? [] : [{
    ...makeEvidence({ excerpt }),
    raw_from_entity: 'e-1', raw_to_entity: 'e-2', statement: '关联', modality: 'stated',
    asserted_by: null, auto_tags: [], valid_at_ts: null, invalid_at_ts: null,
    chunk: { index: 0, start: 0, end: 5 },
  }] };
}

interface MockStreamHandle {
  emitConnect: () => void;
  emitEvent: (event: CaseSSEEvent) => void;
  emitError: (err: unknown) => void;
  closed: boolean;
}

function createMockApi(overrides: Partial<WorkbenchApiClient> = {}) {
  const streams: MockStreamHandle[] = [];
  const defaultCase = makeCaseInfo('case-1');
  const defaultBrief: CaseBrief = {
    version: 1,
    text: '案件背景指引',
    updated_at_ts: 1700000000000,
  };
  const defaultDecisions: DecisionRecord[] = [];

  const api: WorkbenchApiClient = {
    updateManualEntity: vi.fn(),
    previewObjectDeletion: vi.fn(),
    deleteObjects: vi.fn(),
    updateVisibility: vi.fn(),
    previewSourceDeletion: vi.fn(),
    getHealth: vi.fn<WorkbenchApiClient['getHealth']>(async () => ({
      status: 'ok', app_mode: 'live', auth_required: false,
    })),
    getTemplates: vi.fn(async () => []),
    getProviderLLM: vi.fn<WorkbenchApiClient['getProviderLLM']>(async () => ({
      model: 'deepseek-chat',
      thinking_levels: ['off', 'low'],
      recipient_hosts: [],
    })),
    listCases: vi.fn(async () => [toCaseSummary(defaultCase)]),
    createCase: vi.fn(async () => defaultCase),
    deleteCase: vi.fn(async () => {}),
    renameCase: vi.fn(async () => ({ version: 2 })),
    patchCase: vi.fn(async () => ({ version: 2 })),
    updateCaseSettings: vi.fn(async () => ({ version: 2 })),
    getCaseBrief: vi.fn(async () => defaultBrief),
    updateCaseBrief: vi.fn<WorkbenchApiClient['updateCaseBrief']>(
      async (_caseId, body) => ({
        version: 2,
        text: body.text,
        updated_at_ts: 1700002000000,
      }),
    ),
    getLayout: vi.fn(async () => ({ version: 0, positions: {}, undo_decision_id: null })),
    patchLayout: vi.fn(async (_id, body) => ({
      version: body.layout_version + 1,
      positions: { ...makeSnapshot(1).layout.positions, ...body.positions },
      undo_decision_id: body.operation === 'anchor' ? null : 'layout-decision',
    })),
    undoLayout: vi.fn(async () => ({ version: 3, positions: makeSnapshot(1).layout.positions, undo_decision_id: null })),
    putManualEntity: vi.fn(async () => ({ version: 2 })),
    deleteSource: vi.fn(async () => ({ version: 2 })),
    getSnapshot: vi.fn(
      async (): Promise<SnapshotResult> => ({
        notModified: false,
        snapshot: makeSnapshot(1),
        etag: 'W/"v1"',
      }),
    ),
    createSource: vi.fn(async () => ({ source_id: 'src-new' })),
    listSourceImports: vi.fn(async () => []),
    listSources: vi.fn(async () => [makeSource()]),
    resumeSource: vi.fn(async () => ({ source_id: 'src-1' })),
    listImageDrafts: vi.fn(async () => []),
    updateImageDraft: vi.fn<WorkbenchApiClient['updateImageDraft']>(
      async (draftId, body): Promise<ImageDraft> => ({
        id: draftId,
        status: 'awaiting_review',
        expires_at_ts: 1700090000000, machine_text: '',
        images: [],
        reviewed_text: body.reviewed_text,
      }),
    ),
    confirmImageDraft: vi.fn(async () => ({ source_id: 'src-from-draft' })),
    getRelationEvidence: vi.fn(async (_caseId, relation_id) => ({ relation_id, evidences: [] })),
    createManualConflict: vi.fn(async () => ({ id: 'review-2', version: 2 })),
    createRelation: vi.fn(async () => ({ id: 'relation-2', version: 2 })),
    patchRelation: vi.fn(async () => ({ version: 2, decision_id: 'patch-2' })),
    patchRelationTimes: vi.fn(async () => ({ version: 2, decision_id: 'time-2' })),
    resolveReview: vi.fn(async () => ({ version: 2, decision_id: 'review-decision' })),
    mergeEntities: vi.fn(async () => ({ version: 2 })),
    patchEntityOverlay: vi.fn(async () => ({ version: 2 })),
    splitMerge: vi.fn(async () => ({ version: 2 })),
    undoDecision: vi.fn(async () => ({ version: 2 })),
    listDecisions: vi.fn(async () => defaultDecisions),
    createEventStream: vi.fn(
      (
        _caseId: string,
        handlers: CaseEventStreamHandlers,
      ): CaseEventStreamLike => {
        const handle: MockStreamHandle = {
          emitConnect: () => handlers.onConnect?.(),
          emitEvent: (ev) => handlers.onEvent(ev),
          emitError: (err) => handlers.onError?.(err),
          closed: false,
        };
        streams.push(handle);
        return {
          start: () => {
            handlers.onConnect?.();
          },
          close: () => {
            handle.closed = true;
          },
        };
      },
    ),
    ...overrides,
  };

  return { api, streams };
}

const originalPositions = {
  'e-1': { x: 100, y: 200 },
  'e-2': { x: 400, y: 500 },
  'merged-alias': { x: 60, y: 70 },
};

function staleLayout(reason: 'stale_layout_version' | 'stale_graph_version') {
  return new ApiError(409, 'stale_version', '版本冲突', { reason });
}

function mockLayoutBackend() {
  const layouts = new Map<string, CaseLayoutState>();
  const graphVersions = new Map<string, number>();
  const previousPositions = new Map<string, Array<[string, CaseLayoutState['positions'][string] | undefined]>>();
  const readLayout = (caseId: string): CaseLayoutState => layouts.get(caseId) ?? {
    version: 1, positions: originalPositions, undo_decision_id: null,
  };
  const commit = (caseId: string, update: PatchLayoutRequest): CaseLayoutState => {
    const layout = readLayout(caseId);
    if (update.layout_version !== layout.version) throw staleLayout('stale_layout_version');
    if (update.snapshot_version !== (graphVersions.get(caseId) ?? 8)) throw staleLayout('stale_graph_version');
    const version = layout.version + 1;
    if (update.operation !== 'anchor') {
      previousPositions.set(caseId, Object.keys(update.positions).map(id => [id, layout.positions[id]]));
    }
    const next = {
      version,
      positions: { ...layout.positions, ...update.positions },
      undo_decision_id: update.operation === 'anchor' ? layout.undo_decision_id : `decision-${version}`,
    };
    layouts.set(caseId, next);
    return next;
  };
  const { api, streams } = createMockApi({
    getLayout: vi.fn<WorkbenchApiClient['getLayout']>(async caseId => readLayout(caseId)),
    patchLayout: vi.fn<WorkbenchApiClient['patchLayout']>(async (caseId, update) => commit(caseId, update)),
    undoLayout: vi.fn<WorkbenchApiClient['undoLayout']>(async (caseId, request) => {
      const layout = readLayout(caseId);
      if (request.layout_version !== layout.version) throw staleLayout('stale_layout_version');
      if (request.decision_id !== layout.undo_decision_id) throw new ApiError(409, 'not_undoable', '无法撤销');
      const positions = { ...layout.positions };
      for (const [id, before] of previousPositions.get(caseId) ?? []) {
        if (before) positions[id] = before;
        else delete positions[id];
      }
      const next = { version: layout.version + 1, positions, undo_decision_id: null };
      layouts.set(caseId, next);
      return next;
    }),
    getSnapshot: vi.fn<WorkbenchApiClient['getSnapshot']>(async (caseId) => {
      const version = graphVersions.get(caseId) ?? 8;
      const { version: layoutVersion, positions } = readLayout(caseId);
      const entity = makeSnapshot(version).entities[0];
      return {
        notModified: false,
        snapshot: makeSnapshot(version, {
          case: makeCaseInfo(caseId),
          layout: { version: layoutVersion, positions },
          entities: [entity, { ...entity, id: 'e-2' }, { ...entity, id: 'e-3' }],
        }),
        etag: `W/"${caseId}-g${version}"`,
      };
    }),
  });
  return { api, streams, readLayout, commit, graphVersions };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('workbenchStore', () => {
  beforeEach(() => {
    const storage = createMemoryStorage();
    Object.defineProperty(window, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['unrecognized_code', 'constructor', '__proto__'])(
    '[08] localizes unknown API code %s without displaying the server message',
    (code) => {
      expect(formatLocalizedError(new ApiError(400, code, 'Private server message'))).toEqual({
        level: 'error', text: zhCN.errors.unknown,
      });
    },
  );

  it('[08] falls back to code copy for an unknown reason', () => {
    const error = new ApiError(409, 'invalid_state', 'Private server message', { reason: 'constructor' });
    expect(formatLocalizedError(error)).toEqual({ level: 'error', text: zhCN.errors.invalid_state });
  });

  it('[08] bootstraps metadata with the health response supplied by AuthGate', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().bootstrap({ health: { status: 'ok', app_mode: 'fixture', auth_required: false } });
    expect(api.getHealth).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ appMode: 'fixture', metadataStatus: 'ready' });
  });

  it('[08] aborts the superseded case snapshot without updating state or showing a toast', async () => {
    const { api } = createMockApi();
    let oldSignal: AbortSignal | undefined;
    const abort = vi.fn();
    vi.mocked(api.getSnapshot).mockImplementationOnce((_id, _etag, _version, signal) => {
      oldSignal = signal;
      return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => {
        abort();
        reject(signal.reason);
      }, { once: true }));
    }).mockResolvedValueOnce({
      notModified: false, snapshot: makeSnapshot(2, { case: makeCaseInfo('case-2') }), etag: null,
    });
    const store = createWorkbenchStore(api);
    const oldRead = store.getState().selectCase('case-1');
    await store.getState().selectCase('case-2');
    expect(oldSignal?.aborted).toBe(true);
    await oldRead;
    expect(abort).toHaveBeenCalledOnce();
    expect(store.getState()).toMatchObject({
      activeCaseId: 'case-2', snapshot: { case: { id: 'case-2' }, version: 2 }, error: null, toasts: [],
    });
    for (const read of [api.getCaseBrief, api.listSources, api.listImageDrafts, api.listDecisions, api.listSourceImports]) {
      expect(read).toHaveBeenCalledWith('case-1', oldSignal);
    }
  });

  it('[08] forgets an open case when its event stream returns a terminal 404', async () => {
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().bootstrap({ selectDefaultCase: true });
    vi.mocked(api.createEventStream).mock.calls[0]?.[1].onTerminal?.('not_found');
    expect(streams[0]?.closed).toBe(true);
    expect(store.getState()).toMatchObject({ activeCaseId: null, caseNotFound: true, cases: [] });
  });

  it('[08] shows an info toast after refreshing a stale case mutation', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    vi.mocked(api.updateCaseSettings).mockRejectedValueOnce(
      new ApiError(409, 'stale_version', 'Case revision changed', { reason: 'graph_version_changed', version: 2 }),
    );
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      notModified: false, snapshot: makeSnapshot(2), etag: null,
    });
    await expect(store.getState().updateSettings({ version: 1 })).resolves.toBe(false);
    expect(store.getState().snapshot?.version).toBe(2);
    expect(store.getState().toasts.at(-1)).toMatchObject({ level: 'info', text: zhCN.errors.stale_version });
  });

  it('bootstraps app metadata, selects first case, and persists workbenchStyle & filters in localStorage', async () => {
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);

    await store.getState().bootstrap({ selectDefaultCase: true });

    const state = store.getState();
    expect(state.appMode).toBe('live');
    expect(state.cases).toHaveLength(1);
    expect(state.activeCaseId).toBe('case-1');
    expect(state.snapshot?.version).toBe(1);
    expect(state.asOfTs).toBe(1700001000000);
    expect(state.sseConnected).toBe(true);
    expect(streams).toHaveLength(1);
    expect(state.localPositions['e-1']).toEqual({ x: 100, y: 200 });

    store.getState().setWorkbenchStyle('investigation_board');
    store.getState().setFilters({
      verification: 'not_refuted',
      review: 'conflict',
      relationCategory: 'OWNS',
      includeUntiered: false,
      connectedOnly: true,
      entityTypes: { Concept: false },
      tiers: { 3: false },
    });

    const rawPersisted = window.localStorage.getItem(UI_STORAGE_KEY);
    expect(rawPersisted).not.toBeNull();

    // New store instance restores persisted preferences from localStorage.
    const store2 = createWorkbenchStore(api);
    expect(store2.getState().workbenchStyle).toBe('investigation_board');
    expect(store2.getState().filters).toMatchObject({
      verification: 'not_refuted', review: 'conflict', relationCategory: 'OWNS', includeUntiered: false, connectedOnly: true,
    });
    expect(store2.getState().filters.entityTypes.Concept).toBe(false);
    expect(store2.getState().filters.entityTypes.Person).toBe(true);
    expect(store2.getState().filters.tiers[3]).toBe(false);
    expect(store2.getState().filters.tiers[1]).toBe(true);
  });

  it('normalizes legacy canvas preferences and preserves per-case filters through case switches and reset [F2][F3]', async () => {
    const { api } = createMockApi({
      listCases: vi.fn(async () => ['case-1', 'case-2', 'case-3'].map(id => toCaseSummary(makeCaseInfo(id)))),
      getSnapshot: vi.fn(async id => ({
        notModified: false, snapshot: makeSnapshot(1, { case: makeCaseInfo(id) }), etag: null,
      })),
    });
    const legacy = { hideRefuted: true, conflictsOnly: true };
    window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ filtersByCase: {
      'case-1': { ...legacy, hideSpeculative: true, showHistory: false },
      'case-2': { ...legacy, verification: 'any', review: 'timeline_proposal', relationCategory: 'other' },
      'case-3': { verification: 'hypothesis', review: 'closed', relationCategory: '__proto__' },
    } }));
    const store = createWorkbenchStore(api);
    const { selectCase, setFilters, setAsOfTs, setSelection } = store.getState();
    await selectCase('case-1');
    expect(store.getState().filters).toMatchObject({
      verification: 'not_refuted', review: 'conflict', showHypotheses: false, showHistory: false,
    });
    await selectCase('case-3');
    expect(store.getState().filters).toEqual(DEFAULT_FILTERS);
    await selectCase('case-2');
    expect(store.getState().filters).toMatchObject({ verification: 'any', review: 'timeline_proposal', relationCategory: 'other' });
    const { entityTypes, tiers } = store.getState().filters;
    setFilters({ relationCategory: null });
    expect(store.getState().filters.relationCategory).toBeNull();
    expect(store.getState().filters.entityTypes).toBe(entityTypes);
    expect(store.getState().filters.tiers).toBe(tiers);
    setAsOfTs(300);
    setSelection(['e-1'], []);
    const { localPositions, pathQuery } = store.getState();
    const changes = vi.fn();
    const unsubscribe = store.subscribe(changes);
    setFilters(DEFAULT_FILTERS);
    unsubscribe();
    expect(changes).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ asOfTs: 300, selectedEntityIds: ['e-1'], localPositions, pathQuery, filters: DEFAULT_FILTERS });
    await selectCase('case-1');
    expect(store.getState().filters).toMatchObject({ showHistory: false, verification: 'not_refuted' });
    await selectCase('case-2');
    expect(store.getState().filters).toEqual(DEFAULT_FILTERS);
  });

  it('loads the directory and creates a case around a failed legacy template request [M2][F1]', async () => {
    const created = makeCaseInfo('case-new');
    let rejectTemplates!: (error: Error) => void;
    const { api } = createMockApi({
      createCase: vi.fn(async () => created),
      getTemplates: vi.fn(() => new Promise<TemplateConfig[]>((_, reject) => { rejectTemplates = reject; })),
    });
    const store = createWorkbenchStore(api);

    await Promise.all([store.getState().bootstrap(), store.getState().bootstrap()]);
    expect(store.getState().metadataStatus).toBe('ready');
    expect(store.getState().cases.map(({ id }) => id)).toEqual(['case-1']);
    expect(api.listCases).toHaveBeenCalledTimes(1);

    rejectTemplates(new Error('legacy metadata unavailable'));
    await expect(store.getState().createNewCase({ name: created.name, timezone: 'UTC' })).resolves.toEqual(created);
    expect(store.getState().metadataStatus).toBe('ready');
    expect(store.getState().templates).toEqual([]);
    expect(store.getState().cases.map(({ id }) => id)).toEqual(['case-1', 'case-new']);
    expect(store.getState().cases[1]).toEqual(toCaseSummary(created));
    expect(store.getState().activeCaseId).toBeNull();
    expect(api.getSnapshot).not.toHaveBeenCalled();
    expect(api.getCaseBrief).not.toHaveBeenCalled();
    expect(api.createEventStream).not.toHaveBeenCalled();
  });

  it('flushes layout and invalidates case reads and events when returning to the directory [M2][F2]', async () => {
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    let resolveEvidence!: (evidence: RelationEvidenceResponse) => void;
    vi.mocked(api.getRelationEvidence).mockImplementationOnce(() =>
      new Promise((resolve) => { resolveEvidence = resolve; })
    );
    const evidence = store.getState().loadEvidenceForRelation('f-1');
    const positions = { 'e-1': { x: 450, y: 120 } };
    store.getState().updateLocalPositions(positions);
    store.getState().setFilters({ verification: 'not_refuted' });
    store.getState().selectSource('src-1');
    store.getState().setIsPlaying(true);

    await store.getState().selectCase(null);
    resolveEvidence(relationEvidence('f-1'));
    await evidence;
    streams[0].emitConnect();
    await vi.waitFor(() =>
      expect(api.patchLayout).toHaveBeenCalledWith('case-1', {
        positions, layout_version: 1, snapshot_version: 1, operation: 'move',
      }, expect.any(AbortSignal)),
    );

    expect(streams[0].closed).toBe(true);
    expect(store.getState()).toMatchObject({
      activeCaseId: null,
      snapshot: null,
      asOfTs: null,
      isPlaying: false,
      loading: false,
      selectedSourceId: null,
      sseConnected: false,
    });
    expect(store.getState().evidenceByRelationId).toEqual({});
    expect(store.getState().localPositions).toEqual({});

    await store.getState().selectCase('case-1');
    expect(store.getState().filters.verification).toBe('not_refuted');
  });

  it('tears down a deleted active case and ignores its pending reads and layout edits [M2][F2][08]', async () => {
    vi.useFakeTimers();
    let resolveEvidence!: (items: RelationEvidenceResponse) => void;
    const sibling = makeCaseInfo('case-2');
    const { api, streams } = createMockApi({
      listCases: vi.fn(async () => [makeCaseInfo(), sibling].map(toCaseSummary)),
      getRelationEvidence: vi.fn(() => new Promise<RelationEvidenceResponse>(resolve => { resolveEvidence = resolve; })),
    });
    const store = createWorkbenchStore(api);
    const accountKey = `${UI_STORAGE_KEY}.account.user-a`;
    const otherAccountKey = `${UI_STORAGE_KEY}.account.user-b`;
    const siblingPreferences = {
      activeInspectorTab: 'qa', workbenchTheme: 'dark',
      filtersByCase: { [sibling.id]: { showHistory: true } },
      timelineTsByCase: { [sibling.id]: 1700000000000 },
    };
    const saved = JSON.stringify({
      ...siblingPreferences,
      filtersByCase: { ...siblingPreferences.filtersByCase, 'case-1': { hideRefuted: true } },
      timelineTsByCase: { ...siblingPreferences.timelineTsByCase, 'case-1': null },
    });
    window.localStorage.setItem(accountKey, saved);
    window.localStorage.setItem(otherAccountKey, saved);
    store.getState().resetSession('user-a');
    await store.getState().bootstrap({ selectDefaultCase: true });
    const evidence = store.getState().loadEvidenceForRelation('f-1');
    store.getState().updateLocalPositions({ 'e-1': { x: 320, y: 510 } });

    streams[0].emitEvent({ event: 'case.deleted', data: {} });
    streams[0].emitEvent({ event: 'graph.changed', data: { version: 2 } });
    resolveEvidence(relationEvidence('f-1'));
    await evidence;
    await vi.advanceTimersByTimeAsync(1000);

    expect(store.getState()).toMatchObject({
      cases: [sibling], activeCaseId: null, caseNotFound: true, snapshot: null,
      brief: null, loading: false, sseConnected: false,
    });
    expect(store.getState().evidenceByRelationId).toEqual({});
    expect(store.getState().localPositions).toEqual({});
    expect(streams[0].closed).toBe(true);
    expect(api.createEventStream).toHaveBeenCalledTimes(1);
    expect(api.getSnapshot).toHaveBeenCalledTimes(1);
    expect(api.patchLayout).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(accountKey)!)).toEqual(siblingPreferences);
    expect(window.localStorage.getItem(otherAccountKey)).toBe(saved);
  });

  it('keeps a different active case subscribed when deletion finishes [M2][F2][08]', async () => {
    const entry = makeCaseInfo();
    const sibling = makeCaseInfo('case-2');
    let finishDelete!: () => void;
    const { api, streams } = createMockApi({
      listCases: vi.fn(async () => [entry, sibling].map(toCaseSummary)),
      deleteCase: vi.fn(() => new Promise<void>(resolve => { finishDelete = resolve; })),
      getSnapshot: vi.fn(async (id) => ({
        notModified: false as const, snapshot: makeSnapshot(1, { case: id === entry.id ? entry : sibling }), etag: 'v1',
      })),
    });
    const store = createWorkbenchStore(api);
    const siblingPreferences = {
      rightPanelOpen: false,
      filtersByCase: { [sibling.id]: { showHistory: true } },
      timelineTsByCase: { [sibling.id]: null },
    };
    window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({
      ...siblingPreferences,
      filtersByCase: { ...siblingPreferences.filtersByCase, [entry.id]: { hideRefuted: true } },
      timelineTsByCase: { ...siblingPreferences.timelineTsByCase, [entry.id]: 1700000000000 },
    }));
    await store.getState().bootstrap({ selectDefaultCase: true });
    const removing = store.getState().removeCase(entry.id);
    await store.getState().selectCase(sibling.id);
    streams[0].emitEvent({ event: 'case.deleted', data: {} });
    expect(store.getState().cases).toEqual([entry, sibling].map(toCaseSummary));

    finishDelete();
    await removing;
    expect(store.getState()).toMatchObject({
      cases: [sibling], activeCaseId: sibling.id, caseNotFound: false,
      sseConnected: true, snapshot: { case: sibling },
    });
    expect(streams[1].closed).toBe(false);
    expect(api.deleteCase).toHaveBeenCalledExactlyOnceWith(entry.id);
    expect(JSON.parse(window.localStorage.getItem(UI_STORAGE_KEY)!)).toEqual(siblingPreferences);
  });

  it.each(['purged', 'account switched'] as const)('[08][10] ignores pending reads after the case is %s', async outcome => {
    const entry = toCaseSummary(makeCaseInfo());
    const pending = { ...entry, deletion_pending: true };
    const other = toCaseSummary(makeCaseInfo('case-other-account'));
    let finishRecheck!: (rows: typeof entry[]) => void;
    let finishSnapshot!: (value: SnapshotResult) => void;
    const { api, streams } = createMockApi();
    vi.mocked(api.listCases)
      .mockResolvedValueOnce([entry])
      .mockImplementationOnce(() => new Promise(resolve => { finishRecheck = resolve; }))
      .mockResolvedValueOnce([other]);
    const store = createWorkbenchStore(api);
    store.getState().resetSession('first');
    await store.getState().bootstrap({ selectDefaultCase: true });
    vi.mocked(api.getSnapshot).mockImplementationOnce(() => new Promise(resolve => { finishSnapshot = resolve; }));
    const refreshing = store.getState().refreshSnapshot(true);
    streams[0].emitEvent({ event: 'case.deletion_pending', data: {} });
    expect(store.getState()).toMatchObject({
      cases: [pending], snapshot: null, brief: null, activeCaseId: null, sseConnected: false,
    });
    expect(streams[0].closed).toBe(true);

    if (outcome === 'purged') await store.getState().removeCase(entry.id);
    else {
      store.getState().resetSession('second');
      await store.getState().bootstrap();
    }
    finishRecheck([pending]);
    finishSnapshot({ notModified: false, snapshot: makeSnapshot(2), etag: 'late' });
    await refreshing;
    expect(store.getState()).toMatchObject({
      cases: outcome === 'purged' ? [] : [other], snapshot: null, brief: null, activeCaseId: null,
    });
  });

  it('reconciles a listed case when deletion returns not found without a success toast [M2][F2][08]', async () => {
    const entry = makeCaseInfo();
    const sibling = makeCaseInfo('case-2');
    const { api } = createMockApi({
      listCases: vi.fn(async () => [entry, sibling].map(toCaseSummary)),
      deleteCase: vi.fn().mockRejectedValue(new ApiError(404, 'not_found', 'Case not found')),
    });
    const store = createWorkbenchStore(api);
    await store.getState().bootstrap();

    await expect(store.getState().removeCase(entry.id)).resolves.toBeNull();

    expect(api.deleteCase).toHaveBeenCalledExactlyOnceWith(entry.id);
    expect(store.getState()).toMatchObject({ cases: [sibling], toasts: [] });
  });

  it('[08][10] leaves an uncertain delete as an error after a read confirms the row is absent', async () => {
    const entry = toCaseSummary(makeCaseInfo());
    const { api } = createMockApi({
      listCases: vi.fn().mockResolvedValueOnce([entry]).mockResolvedValueOnce([]),
      deleteCase: vi.fn().mockRejectedValue(new ApiError(0, 'network_error', 'Offline')),
    });
    const store = createWorkbenchStore(api);
    await store.getState().bootstrap();

    await expect(store.getState().removeCase(entry.id)).resolves.toBe(workspace.caseDeleteError);
    expect(store.getState()).toMatchObject({ cases: [], toasts: [] });
    expect(api.deleteCase).toHaveBeenCalledExactlyOnceWith(entry.id);
    expect(api.listCases).toHaveBeenCalledTimes(2);
  });

  it('fences a previous account’s deletion response and stream event after sign-out [M2][08]', async () => {
    let finishDelete!: () => void;
    const { api, streams } = createMockApi({
      deleteCase: vi.fn(() => new Promise<void>(resolve => { finishDelete = resolve; })),
    });
    const store = createWorkbenchStore(api);
    store.getState().resetSession('user-a');
    await store.getState().bootstrap({ selectDefaultCase: true });
    const removing = store.getState().removeCase('case-1');

    store.getState().resetSession();
    await store.getState().removeCase('case-1');
    streams[0].emitEvent({ event: 'case.deleted', data: {} });
    expect(store.getState()).toMatchObject({ cases: [], activeCaseId: null, caseNotFound: false });

    store.getState().resetSession('user-b');
    await store.getState().bootstrap({ selectDefaultCase: true });
    finishDelete();
    await removing;
    expect(store.getState()).toMatchObject({
      cases: [toCaseSummary(makeCaseInfo())], activeCaseId: 'case-1', caseNotFound: false, toasts: [],
    });
    expect(streams[1].closed).toBe(false);
    expect(api.deleteCase).toHaveBeenCalledExactlyOnceWith('case-1');
  });

  it('keeps timeline ranges across same-case refreshes and clears them on case switch or reset [F3]', async () => {
    const { api } = createMockApi({
      getSnapshot: vi.fn(async id => ({
        notModified: false, snapshot: makeSnapshot(1, { case: makeCaseInfo(id) }), etag: null,
      })),
    });
    const store = createWorkbenchStore(api);
    const { selectCase, setTimelineRange, refreshSnapshot, resetSession } = store.getState();
    const range = { minTs: 100, maxTs: 200, startsOnly: true };
    expect(store.getState().timelineRange).toBeNull();
    await selectCase('case-1');
    setTimelineRange(range);
    await refreshSnapshot(true);
    expect(store.getState().timelineRange).toEqual(range);
    await selectCase('case-2');
    expect(store.getState().timelineRange).toBeNull();
    await selectCase('case-1');
    expect(store.getState().timelineRange).toBeNull();
    setTimelineRange(range);
    resetSession();
    expect(store.getState().timelineRange).toBeNull();
  });

  it('restores working-view preferences and blocks writes and the analysis panel in preview [F2][F3][F6][09]', async () => {
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    store.getState().setFilters({ verification: 'not_refuted', relationCategory: 'OWNS', connectedOnly: true, tiers: { 2: false } });
    store.getState().setAsOfTs(100);
    const timelineRange = { minTs: 90, maxTs: 150, startsOnly: true };
    store.getState().setTimelineRange(timelineRange);
    store.getState().setIsPlaying(true);
    store.getState().setAnalysisPanelOpen(true);
    store.getState().setManuallyRevealedEntityIds(new Set(['e-1']));
    const { snapshot, filters, localPositions } = store.getState();
    const persisted = window.localStorage.getItem(UI_STORAGE_KEY);

    store.getState().setPreview(true);
    expect(store.getState().analysisPanelOpen).toBe(false);
    expect(store.getState().isPlaying).toBe(false);
    expect(store.getState().timelineRange).toEqual(timelineRange);
    store.getState().setAsOfTs(200);
    store.getState().setTimelineRange({ minTs: 190, maxTs: 250 });
    store.getState().setFilters(DEFAULT_FILTERS);
    expect(store.getState().filters).toEqual(DEFAULT_FILTERS);
    store.getState().setManuallyRevealedEntityIds(new Set());
    store.getState().setIsPlaying(true);
    store.getState().setIsPlaying(false);
    store.getState().setAnalysisPanelOpen(true);
    store.getState().updateLocalPositions({ 'e-1': { x: 999, y: 999 } });

    expect(store.getState().analysisPanelOpen).toBe(false);
    expect(store.getState().localPositions).toBe(localPositions);
    await expect(store.getState().deleteSource('case-1', 'src-1', 1)).resolves.toBe(false);
    await expect(store.getState().updateBrief('预览测试')).resolves.toBeNull();
    await expect(store.getState().createNewCase({ name: '预览测试' })).resolves.toBeNull();
    expect(api.deleteSource).not.toHaveBeenCalled();
    expect(api.updateCaseBrief).not.toHaveBeenCalled();
    expect(api.createCase).not.toHaveBeenCalled();
    expect(api.patchLayout).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(UI_STORAGE_KEY)).toBe(persisted);

    store.getState().setPreview(false);
    expect(store.getState()).toMatchObject({
      isPreview: false, asOfTs: 100, isPlaying: true, filters, timelineRange, analysisPanelOpen: true, rightPanelOpen: false,
    });
    expect(window.localStorage.getItem(UI_STORAGE_KEY)).toBe(persisted);
    expect(store.getState().manuallyRevealedEntityIds).toEqual(new Set(['e-1']));
    expect(store.getState().snapshot).toBe(snapshot);
    expect(streams).toHaveLength(1);
    expect(streams[0].closed).toBe(false);
  });

  it('keeps view hint case-local and independent of details, selection and context halo [F6]', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const snapshot = store.getState().snapshot!;
    const entities = ['a', 'b', 'c'].map(id => makeEntity({ id }));
    store.setState({ snapshot: { ...snapshot, entities }, rightPanelOpen: true });
    const state = store.getState();
    state.setSelection(['a'], []);
    state.toggleAnalysisTool();
    expect(store.getState()).toMatchObject({ analysisPanelOpen: true, analysisHintIds: ['a'], rightPanelOpen: false });
    state.openAnalysis(['b', 'b', 'missing']);
    state.setSelection([], []);
    state.navigateInspector({ kind: 'entity', id: 'c' });
    expect(store.getState()).toMatchObject({
      analysisHintIds: ['b', 'a'], analysisPanelOpen: false, rightPanelOpen: true,
    });
    state.toggleAnalysisTool();
    expect(store.getState()).toMatchObject({
      analysisPanelOpen: true, rightPanelOpen: false, analysisHintIds: ['b', 'a'],
    });
    state.setSelection(['c'], [], true);
    expect(store.getState()).toMatchObject({
      analysisPanelOpen: false, rightPanelOpen: true, analysisHintIds: ['b', 'a'],
    });
    store.setState({ snapshot: { ...snapshot, version: snapshot.version + 1, entities: entities.slice(1) } });
    expect(store.getState().analysisHintIds).toEqual(['b']);
    await state.selectCase('case-2');
    expect(store.getState()).toMatchObject({ analysisPanelOpen: false, analysisHintIds: [] });
  });

  it('keeps the tools exclusive and preserves an explicitly cleared view hint [F6][09]', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const state = store.getState();
    state.navigateInspector({ kind: 'entity', id: 'e-1' });
    state.openAnalysis(['e-1']);
    expect(store.getState()).toMatchObject({
      analysisPanelOpen: true, rightPanelOpen: false, analysisHintIds: ['e-1'],
    });
    state.setAnalysisHintIds([]);
    state.setSelection(['e-1'], [], true);
    expect(store.getState()).toMatchObject({
      analysisPanelOpen: false, rightPanelOpen: true, analysisHintIds: [],
    });
    state.toggleAnalysisTool();
    expect(store.getState()).toMatchObject({
      analysisPanelOpen: true, rightPanelOpen: false, analysisHintIds: [],
    });
    state.toggleRightPanel();
    expect(store.getState()).toMatchObject({ analysisPanelOpen: false, rightPanelOpen: true });
    store.setState({ appMode: 'fixture' });
    state.toggleAnalysisTool();
    state.openAnalysis(['e-1']);
    expect(store.getState()).toMatchObject({ analysisPanelOpen: false, rightPanelOpen: true });
  });

  it('drops a range invalidated by a snapshot refresh, including the range parked during preview [F3]', async () => {
    const beginning = 1_700_000_000_000;
    const withEnd = (version: number, end: number) => ({
      notModified: false as const, etag: null,
      snapshot: makeSnapshot(version, { relations: [], entities: [
        makeEntity({ id: 'e-1', first_seen_ts: beginning }), makeEntity({ id: 'e-2', first_seen_ts: end }),
      ] }),
    });
    const { api } = createMockApi();
    vi.mocked(api.getSnapshot)
      .mockResolvedValueOnce(withEnd(1, beginning + 100))
      .mockResolvedValueOnce(withEnd(2, beginning + 150))
      .mockResolvedValueOnce(withEnd(3, beginning + 50));
    const store = createWorkbenchStore(api);
    const { selectCase, setTimelineRange, refreshSnapshot, setPreview } = store.getState();
    await selectCase('case-1');
    const range = { minTs: beginning + 20, maxTs: beginning + 80, startsOnly: true };
    setTimelineRange(range);
    await refreshSnapshot(true);
    expect(store.getState().timelineRange).toEqual(range);

    setPreview(true);
    await refreshSnapshot(true);
    expect(store.getState().timelineRange).toBeNull();
    setPreview(false);
    expect(store.getState().timelineRange).toBeNull();
  });

  it('keeps source selection exclusive with graph objects and conflict review [M2][F2][F4]', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    store.getState().setSelection(['e-1'], []);
    store.getState().selectSource('src-1');
    expect(store.getState()).toMatchObject({ selectedSourceId: 'src-1', selectedEntityIds: [] });
    store.getState().setSelection([], ['f-1']);
    expect(store.getState().selectedSourceId).toBeNull();
    const current = store.getState().snapshot!;
    store.setState({ snapshot: { ...current, reviews: [makeReview({ id: 'conflict-1', conflict_relation_ids: ['f-1', 'f-2'] })] } });
    store.getState().selectSource('src-1');
    store.getState().selectReview('conflict-1');
    expect(store.getState().selectedSourceId).toBeNull();
  });

  it('opens a timeline review, highlights eligible roles, and resolves with the review version [F4]', async () => {
    const baseline = makeSnapshot(4);
    baseline.entities.push(makeEntity({ id: 'e-2', first_seen_ts: baseline.entities[0].first_seen_ts }));
    const target = baseline.relations[0];
    baseline.relations.push({ ...target, id: 'hidden-trigger', hidden: true });
    const review = makeReview({
      id: 'timeline', kind: 'timeline_proposal', version: 3, conflict_relation_ids: [],
      target_relation_id: target.id, trigger_relation_id: 'hidden-trigger',
      proposed_invalid_at_ts: target.display_valid_at_ts + 1_000,
    });
    baseline.reviews = [review];
    const { api } = createMockApi();
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({ notModified: false, snapshot: baseline, etag: '4' });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const { asOfTs, filters } = store.getState();
    store.getState().selectReview(review.id);
    expect(store.getState()).toMatchObject({ activeReviewId: review.id, selectedRelationIds: [target.id, 'hidden-trigger'], asOfTs, filters });
    const resolved = { ...baseline, version: 5, reviews: [{ ...review, status: 'resolved' as const, version: 4 }] };
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({ notModified: false, snapshot: resolved, etag: '5' });
    vi.mocked(api.resolveReview).mockResolvedValueOnce({ version: 5, decision_id: 'decision-5' });
    const approve = { action: 'approve' as const, version: 3, note: '已核对' };
    await expect(store.getState().resolveReview(review.id, approve)).resolves.toEqual({ version: 5, decision_id: 'decision-5' });
    expect(api.resolveReview).toHaveBeenCalledExactlyOnceWith('case-1', review.id, approve);
    expect(store.getState().reviewsById[review.id].status).toBe('resolved');
    expect(store.getState().activeReviewId).toBe(review.id);
  });

  it('[F2][F5][M2] ignores retired tab preferences and bounds case-local navigation', async () => {
    window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ activeInspectorTab: 'qa' }));
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState().analysisPanelOpen).toBe(false);
    const snapshot = store.getState().snapshot!;
    const entities = Array.from({ length: 35 }, (_, i) => ({ ...snapshot.entities[0], id: `nav-${i}` }));
    store.setState({ snapshot: { ...snapshot, entities } });
    const open = (id: string) => store.getState().navigateInspector({ kind: 'entity', id });
    for (const entity of entities) open(entity.id);
    expect(store.getState().inspectorHistoryBack).toHaveLength(30);
    const back = store.getState().inspectorHistoryBack;
    open('nav-34');
    store.getState().setSelection(['nav-34'], []);
    expect(store.getState().inspectorHistoryBack).toBe(back);

    store.setState({ snapshot: { ...snapshot, entities: entities.filter(entity => entity.id !== 'nav-33') } });
    store.getState().stepInspector('back');
    expect(store.getState().inspectionTarget).toEqual({ kind: 'entity', id: 'nav-32' });
    expect(store.getState().inspectorHistoryForward).toEqual([{ kind: 'entity', id: 'nav-34' }]);
    store.getState().stepInspector('forward');
    expect(store.getState().inspectionTarget?.id).toBe('nav-34');
    store.getState().stepInspector('back');
    open('nav-31');
    expect(store.getState().inspectorHistoryForward).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem(UI_STORAGE_KEY)!)).not.toHaveProperty('inspectorHistoryBack');
    store.getState().resetSession('another-account');
    expect(store.getState().inspectorHistoryBack).toEqual([]);
    expect(store.getState().inspectorHistoryForward).toEqual([]);

    for (const legacyTab of ['edit', 'evidence', 'unknown']) {
      window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ activeInspectorTab: legacyTab }));
      expect(createWorkbenchStore(api).getState().analysisPanelOpen).toBe(false);
    }
  });

  it('discards a draft save result after leaving the case so the modal cannot continue to confirmation [M2][F1]', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    let resolveDraft!: (draft: ImageDraft) => void;
    vi.mocked(api.updateImageDraft).mockImplementationOnce(() =>
      new Promise((resolve) => { resolveDraft = resolve; }),
    );
    const save = store.getState().updateImageDraft('draft-1', { reviewed_text: '校对文本' });
    await store.getState().selectCase(null);
    resolveDraft({
      id: 'draft-1',
      status: 'awaiting_review',
      images: [],
      expires_at_ts: 1700090000000, machine_text: '',
    });

    await expect(save).resolves.toBeNull();
    expect(store.getState().drafts).toEqual([]);
    expect(store.getState().toasts).toEqual([]);
  });

  it('fences pending metadata and creation when the signed-in account changes [M2][08]', async () => {
    let resolveOldCases!: (cases: CaseSummary[]) => void;
    let resolveNewCases!: (cases: CaseSummary[]) => void;
    let resolveCreate!: (entry: CaseInfo) => void;
    const { api } = createMockApi({
      listCases: vi.fn<WorkbenchApiClient['listCases']>()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveOldCases = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveNewCases = resolve; })),
      createCase: vi.fn<WorkbenchApiClient['createCase']>(() =>
        new Promise((resolve) => { resolveCreate = resolve; })),
    });
    const store = createWorkbenchStore(api);
    store.getState().resetSession('user-a');
    const oldBootstrap = store.getState().bootstrap();
    const creating = store.getState().createNewCase({ name: '甲的案件' });
    store.getState().pushToast({ level: 'info', text: '甲的通知' });

    store.getState().resetSession();
    await store.getState().bootstrap();
    expect(api.listCases).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ cases: [], toasts: [], metadataStatus: 'idle' });
    store.getState().resetSession('user-b');
    const newBootstrap = store.getState().bootstrap();

    resolveOldCases([toCaseSummary(makeCaseInfo('private-a'))]);
    resolveCreate(makeCaseInfo('created-a'));
    await oldBootstrap;
    await expect(creating).resolves.toBeNull();
    expect(store.getState()).toMatchObject({ cases: [], metadataStatus: 'loading' });

    const joinedBootstrap = store.getState().bootstrap();
    expect(api.listCases).toHaveBeenCalledTimes(2);
    resolveNewCases([toCaseSummary(makeCaseInfo('private-b'))]);
    await Promise.all([newBootstrap, joinedBootstrap]);
    expect(store.getState().cases.map((entry) => entry.id)).toEqual(['private-b']);
  });

  it('closes the old stream and drops obsolete case results and pending layout work on account reset [M2][08]', async () => {
    vi.useFakeTimers();
    let rejectSave!: (error: unknown) => void;
    let resolveEvidence!: (items: RelationEvidenceResponse) => void;
    let resolveDecisions!: (decisions: DecisionRecord[]) => void;
    const { api, streams } = createMockApi({
      patchLayout: vi.fn<WorkbenchApiClient['patchLayout']>(() =>
        new Promise((_resolve, reject) => { rejectSave = reject; })),
      getRelationEvidence: vi.fn<WorkbenchApiClient['getRelationEvidence']>(() =>
        new Promise((resolve) => { resolveEvidence = resolve; })),
    });
    const store = createWorkbenchStore(api);
    store.getState().resetSession('user-a');
    await store.getState().selectCase('case-1');
    vi.mocked(api.listDecisions).mockReturnValueOnce(new Promise(resolve => { resolveDecisions = resolve; }));
    const savingBrief = store.getState().updateBrief('甲的案情');
    store.getState().setManuallyRevealedEntityIds(new Set(['e-1']));
    store.getState().updateLocalPositions({ 'e-1': { x: 300, y: 400 } });
    await vi.advanceTimersByTimeAsync(300);
    expect(api.listDecisions).toHaveBeenCalledTimes(2);
    expect(api.patchLayout).toHaveBeenCalledTimes(1);
    const oldWriteSignal = vi.mocked(api.patchLayout).mock.calls[0][2];
    store.getState().updateLocalPositions({ 'e-1': { x: 600, y: 400 } });
    const evidence = store.getState().loadEvidenceForRelation('f-1');

    store.getState().resetSession('user-b');
    expect(oldWriteSignal?.aborted).toBe(true);
    expect(streams[0].closed).toBe(true);
    expect(store.getState()).toMatchObject({ snapshot: null, activeCaseId: null, sseConnected: false });
    expect(store.getState().manuallyRevealedEntityIds.size).toBe(0);
    await store.getState().selectCase('case-1');
    rejectSave(new ApiError(409, 'stale_version', 'old session'));
    resolveEvidence(relationEvidence('f-1'));
    resolveDecisions([{
      id: 'old-brief', case_id: 'case-1', object_type: 'brief', object_id: 'case-1',
      action: 'brief_update', actor: 'analyst', inputs: {}, before: null, after: null, note: null, caused_by_decision_id: null, undone_by_decision_id: null, undone: false, created_at_ts: 1, undo: { eligible: true, reason: null },
    }]);
    await expect(savingBrief).resolves.toBeNull();
    await evidence;
    await vi.advanceTimersByTimeAsync(300);

    expect(api.patchLayout).toHaveBeenCalledTimes(1);
    expect(api.getSnapshot).toHaveBeenCalledTimes(2);
    expect(store.getState().localPositions['e-1']).toEqual({ x: 100, y: 200 });
    expect(store.getState().evidenceByRelationId).toEqual({});
    expect(store.getState().decisions).toEqual([]);
    expect(store.getState().brief?.text).toBe('案件背景指引');
    expect(store.getState().toasts).toEqual([]);
  });

  it('renames the active case and refreshes its published snapshot and decisions [M2][F2][08]', async () => {
    const entry = makeCaseInfo('case-1');
    const updated = { ...entry, name: '新名称' };
    let resolvePublished!: (result: SnapshotResult) => void;
    const { api } = createMockApi({
      getSnapshot: vi.fn<WorkbenchApiClient['getSnapshot']>()
        .mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(1), etag: 'v1' })
        .mockImplementationOnce(() => new Promise((resolve) => { resolvePublished = resolve; })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().bootstrap({ selectDefaultCase: true });
    await expect(store.getState().renameCase('case-1', '   ')).resolves.toBe(false);
    await expect(store.getState().renameCase('case-1', '甲'.repeat(121))).resolves.toBe(false);
    expect(api.renameCase).not.toHaveBeenCalled();

    const renaming = store.getState().renameCase('case-1', ' 新名称 ');
    await vi.waitFor(() => expect(store.getState().snapshot?.case.name).toBe('新名称'));
    expect(store.getState().cases[0].name).toBe('新名称');
    expect(store.getState().snapshot?.version).toBe(1);
    expect(api.renameCase).toHaveBeenCalledWith('case-1', { name: '新名称' });
    resolvePublished({ notModified: false, snapshot: makeSnapshot(2, { case: updated }), etag: 'v2' });

    await expect(renaming).resolves.toBe(true);
    expect(store.getState().snapshot?.version).toBe(2);
    expect(store.getState().activeCaseId).toBe('case-1');
    expect(api.listDecisions).toHaveBeenCalledTimes(2);
  });

  it('updates only the renamed directory entry after a case switch and protects it against an older snapshot [M2][08]', async () => {
    const first = makeCaseInfo('case-1');
    const second = { ...makeCaseInfo('case-2'), name: '乙案件' };
    let resolveRename!: (result: { version: number }) => void;
    const { api } = createMockApi({
      listCases: vi.fn(async () => [first, second].map(toCaseSummary)),
      renameCase: vi.fn<WorkbenchApiClient['renameCase']>(() =>
        new Promise((resolve) => { resolveRename = resolve; })),
      getSnapshot: vi.fn<WorkbenchApiClient['getSnapshot']>(async (id) => ({
        notModified: false, snapshot: makeSnapshot(1, { case: id === first.id ? first : second }), etag: 'v1',
      })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().bootstrap({ selectDefaultCase: true });
    const renaming = store.getState().renameCase(first.id, '甲改名');
    await store.getState().selectCase(second.id);
    resolveRename({ version: 2 });
    await renaming;

    expect(store.getState().cases.map((entry) => entry.name)).toEqual(['甲改名', '乙案件']);
    expect(store.getState().snapshot?.case.name).toBe('乙案件');
    expect(api.getSnapshot).toHaveBeenCalledTimes(2);
    await store.getState().selectCase(first.id);
    expect(store.getState().snapshot?.case.name).toBe('甲改名');
    expect(store.getState().cases[0].name).toBe('甲改名');
  });

  it('commits the combined case edit through the published snapshot, brief and audit [F1][F2][08]', async () => {
    const original = makeSnapshot(1);
    const activity = { source_count: 4, open_review_count: 2, updated_at_ts: 1700001000000 };
    const knownAliases = [['东港货场', '东港站']];
    const latest = makeSnapshot(2, {
      case: { ...original.case, name: '港口新线索', settings: { ...original.case.settings, known_aliases: knownAliases } },
    });
    const brief = { version: 2, text: '核对交班记录', updated_at_ts: 1700002000000 };
    const { api } = createMockApi({
      listCases: vi.fn(async () => [{ ...original.case, ...activity }]),
      getSnapshot: vi.fn<WorkbenchApiClient['getSnapshot']>()
        .mockResolvedValueOnce({ notModified: false, snapshot: original, etag: 'v1' })
        .mockResolvedValueOnce({ notModified: false, snapshot: latest, etag: 'v2' }),
      patchCase: vi.fn(async () => ({ version: latest.version, brief })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().bootstrap({ selectDefaultCase: true });
    expect(store.getState().cases).toEqual([{ ...original.case, ...activity }]);
    const body = { version: 1, name: latest.case.name, known_aliases: knownAliases, brief: { text: brief.text, expected_version: 1 } };
    await expect(store.getState().patchCase('case-1', body)).resolves.toEqual({ version: 2, brief });

    expect(api.patchCase).toHaveBeenCalledExactlyOnceWith('case-1', body);
    expect(api.renameCase).not.toHaveBeenCalled();
    expect(api.updateCaseSettings).not.toHaveBeenCalled();
    expect(api.updateCaseBrief).not.toHaveBeenCalled();
    expect(store.getState().snapshot).toMatchObject({ version: 2, case: latest.case });
    expect(store.getState().cases).toEqual([{ ...latest.case, ...activity }]);
    expect(store.getState().brief).toEqual(brief);
    expect(api.listDecisions).toHaveBeenCalledTimes(2);
  });

  it('drops a case edit response after switching cases and blocks writes in preview [F1][08]', async () => {
    const second = makeCaseInfo('case-2');
    let finishPatch!: (result: { version: number; brief: CaseBrief }) => void;
    const { api } = createMockApi({
      listCases: vi.fn(async () => [makeCaseInfo('case-1'), second].map(toCaseSummary)),
      getSnapshot: vi.fn<WorkbenchApiClient['getSnapshot']>(async (id) => ({
        notModified: false, snapshot: makeSnapshot(1, { case: makeCaseInfo(id) }), etag: 'v1',
      })),
      patchCase: vi.fn<WorkbenchApiClient['patchCase']>(() => new Promise(resolve => { finishPatch = resolve; })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().bootstrap({ selectDefaultCase: true });
    const body = { version: 1, brief: { text: '甲案件草稿', expected_version: 1 } };
    store.getState().setPreview(true);
    await expect(store.getState().patchCase('case-1', body)).resolves.toBeNull();
    expect(api.patchCase).not.toHaveBeenCalled();
    store.getState().setPreview(false);
    const saving = store.getState().patchCase('case-1', body);
    await store.getState().selectCase(second.id);
    finishPatch({ version: 1, brief: { version: 2, text: body.brief.text, updated_at_ts: 1700002000000 } });
    await expect(saving).resolves.toBeNull();
    expect(store.getState().snapshot?.case.id).toBe(second.id);
    expect(store.getState().brief?.version).toBe(1);
    expect(store.getState().toasts).toEqual([]);
    expect(api.getSnapshot).toHaveBeenCalledTimes(2);
  });

  it('drops stale snapshot responses with older version and coalesces graph.changed events', async () => {
    let resolveFirstFetch!: (res: SnapshotResult) => void;
    let resolveSecondFetch!: (res: SnapshotResult) => void;
    let snapshotCallCount = 0;

    const getSnapshotMock = vi.fn<WorkbenchApiClient['getSnapshot']>(
      async (): Promise<SnapshotResult> => {
      snapshotCallCount += 1;
      if (snapshotCallCount === 1) {
        return {
          notModified: false,
          snapshot: makeSnapshot(2),
          etag: 'W/"v2"',
        };
      }
      if (snapshotCallCount === 2) {
        return new Promise<SnapshotResult>((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      if (snapshotCallCount === 3) {
        return new Promise<SnapshotResult>((resolve) => {
          resolveSecondFetch = resolve;
        });
      }
      // 4th call returns stale version 2 (older than current version 5).
      return {
        notModified: false,
        snapshot: makeSnapshot(2),
        etag: 'W/"v2-stale"',
      };
    });

    const { api, streams } = createMockApi({ getSnapshot: getSnapshotMock });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.version).toBe(2);
    expect(snapshotCallCount).toBe(1);

    // Emit three graph.changed events while fetch #2 is in flight.
    const stream = streams[0]!;
    stream.emitEvent({ id: 'g1:1', event: 'graph.changed', data: { version: 3 } });
    stream.emitEvent({ id: 'g1:2', event: 'graph.changed', data: { version: 4 } });
    stream.emitEvent({ id: 'g1:3', event: 'graph.changed', data: { version: 5 } });

    // Only one in-flight fetch started so far (call #2).
    expect(snapshotCallCount).toBe(2);

    // Preserve user's anchored local position before new revision arrives.
    store.getState().updateLocalPositions({ 'e-1': { x: 420, y: 310 } }, { persist: false });

    // Resolve first in-flight fetch with v3 -> triggers exactly one follow-up fetch for v5.
    resolveFirstFetch({
      notModified: false,
      snapshot: makeSnapshot(3),
      etag: 'W/"v3"',
    });
    await vi.waitFor(() => {
      expect(snapshotCallCount).toBe(3);
    });
    expect(store.getState().snapshot?.version).toBe(3);

    // Resolve follow-up fetch with v5 (includes a new entity e-2).
    resolveSecondFetch({
      notModified: false,
      snapshot: makeSnapshot(5, {
        entities: [
          ...makeSnapshot(5).entities,
          makeEntity({
            id: 'e-2',
            name: 'Bob',
            type: 'Person',
            unclassified: false,
            aliases: [],
            merged_ids: [],
            summary: '新节点',
            first_seen_ts: 1700002000000,
          }),
        ],
        layout: {
          version: 1,
          positions: {
            'e-1': { x: 100, y: 200 },
            'e-2': { x: 280, y: 200 },
          },
        },
      }),
      etag: 'W/"v5"',
    });

    await vi.waitFor(() => {
      expect(store.getState().snapshot?.version).toBe(5);
    });
    // Coalesced: 3 events became 2 fetches (call #2 and call #3).
    expect(snapshotCallCount).toBe(3);
    // Anchored position for e-1 preserved; new node e-2 placed from snapshot layout & tracked in recentAddedIds.
    expect(store.getState().localPositions['e-1']).toEqual({ x: 420, y: 310 });
    expect(store.getState().localPositions['e-2']).toEqual({ x: 280, y: 200 });
    expect(store.getState().recentAddedIds.has('e-2')).toBe(true);
    expect(store.getState().recentAddedIds.has('e-1')).toBe(false);

    // Forced refresh returning stale v2 is dropped without regressing v5.
    await store.getState().refreshSnapshot(true);
    expect(snapshotCallCount).toBe(4);
    expect(store.getState().snapshot?.version).toBe(5);
    expect(store.getState().snapshotEtag).toBe('W/"v5"');
  });

  it('clears recently added entity and relation IDs after 600 ms [F2][09]', async () => {
    try {
      vi.useFakeTimers();
      const { api } = createMockApi();
      const store = createWorkbenchStore(api);
      const initial = makeSnapshot(1);
      await store.getState().selectCase('case-1');
      vi.mocked(api.getSnapshot).mockResolvedValueOnce({
        notModified: false,
        snapshot: makeSnapshot(2, {
          entities: [...initial.entities, makeEntity({ id: 'e-2' })],
          relations: [...initial.relations, makeRelation({ id: 'f-2', from_entity: 'e-1', to_entity: 'e-2' })],
        }),
        etag: 'v2',
      });
      await store.getState().refreshSnapshot();

      const added = new Set(['e-2', 'f-2']);
      expect(store.getState().recentAddedIds).toEqual(added);
      await vi.advanceTimersByTimeAsync(599);
      expect(store.getState().recentAddedIds).toEqual(added);
      await vi.advanceTimersByTimeAsync(1);
      expect(store.getState().recentAddedIds).toEqual(new Set());
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts the clear timer for a newer batch of recently added IDs [F2][09]', async () => {
    try {
      vi.useFakeTimers();
      const { api } = createMockApi();
      const store = createWorkbenchStore(api);
      const v2 = makeSnapshot(2, {
        entities: [...makeSnapshot(1).entities, makeEntity({ id: 'e-2' })],
      });
      const v3 = makeSnapshot(3, { entities: [...v2.entities, makeEntity({ id: 'e-3' })] });
      await store.getState().selectCase('case-1');
      vi.mocked(api.getSnapshot)
        .mockResolvedValueOnce({ notModified: false, snapshot: v2, etag: 'v2' })
        .mockResolvedValueOnce({ notModified: false, snapshot: v3, etag: 'v3' });
      await store.getState().refreshSnapshot();
      expect(store.getState().recentAddedIds).toEqual(new Set(['e-2']));
      await vi.advanceTimersByTimeAsync(300);
      await store.getState().refreshSnapshot();
      expect(store.getState().recentAddedIds).toEqual(new Set(['e-3']));
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(300);
      expect(store.getState().recentAddedIds).toEqual(new Set(['e-3']));
      await vi.advanceTimersByTimeAsync(300);
      expect(store.getState().recentAddedIds).toEqual(new Set());
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['switching cases', 'resetting the session'] as const)(
    'cancels the recently added IDs timer when %s [F2][09]',
    async (action) => {
      try {
        vi.useFakeTimers();
        const { api } = createMockApi();
        const store = createWorkbenchStore(api);
        await store.getState().selectCase('case-1');
        vi.mocked(api.getSnapshot).mockResolvedValueOnce({
          notModified: false,
          snapshot: makeSnapshot(2, {
            relations: [...makeSnapshot(1).relations, makeRelation({ id: 'f-2', from_entity: 'e-1', to_entity: 'e-1' })],
          }),
          etag: 'v2',
        });
        await store.getState().refreshSnapshot();
        expect(store.getState().recentAddedIds).toEqual(new Set(['f-2']));
        expect(vi.getTimerCount()).toBe(1);

        const nextCaseId = action === 'switching cases' ? 'case-2' : null;
        if (nextCaseId) {
          vi.mocked(api.getSnapshot).mockResolvedValueOnce({
            notModified: false, snapshot: makeSnapshot(1, { case: makeCaseInfo(nextCaseId) }), etag: 'case-2-v1',
          });
          await store.getState().selectCase(nextCaseId);
        } else {
          store.getState().resetSession();
        }
        expect(store.getState().activeCaseId).toBe(nextCaseId);
        expect(store.getState().recentAddedIds).toEqual(new Set());
        expect(vi.getTimerCount()).toBe(0);

        const newState = store.getState();
        await vi.advanceTimersByTimeAsync(600);
        expect(store.getState()).toBe(newState);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('updates progress, title and assessment metadata and preserves them across older SSE payloads [F1]', async () => {
    vi.useFakeTimers();
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      chunk_count: 4,
    });

    streams[0]!.emitEvent({
      id: 'g1:10',
      event: 'source.progress',
      data: {
        stage: null,
        error: null,
        source_id: 'src-1',
        status: 'extracting',
        current_chunk: 4,
        chunk_count: 4,
        reliability_tier: 2,
        tier_origin: 'automatic',
        tier_reason: '有清楚的出处和发言人',
        title: '自动标题',
        reference_time_ts: 0,
        reference_time_origin: 'automatic',
        reference_time_reason: '正文日期',
      },
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 4,
      chunk_count: 4,
      error: undefined,
      reliability_tier: 2,
      tier_origin: 'automatic',
      tier_reason: '有清楚的出处和发言人',
      title: '自动标题',
      reference_time_ts: 0,
      reference_time_origin: 'automatic',
      reference_time_reason: '正文日期',
    });

    streams[0]!.emitEvent({
      id: 'g1:11',
      event: 'source.progress',
      data: { stage: null, error: null, source_id: 'src-1', status: 'committed', current_chunk: 4, chunk_count: 4 },
    });
    expect(store.getState().sourceById['src-1']).toMatchObject({
      status: 'committed', reliability_tier: 2, tier_origin: 'automatic', tier_reason: '有清楚的出处和发言人',
      title: '自动标题', reference_time_ts: 0, reference_time_origin: 'automatic', reference_time_reason: '正文日期',
    });
  });

  it('deduplicates pinned relation evidence and reuses the cached response [F2][08]', async () => {
    let finish!: (result: RelationEvidenceResponse) => void;
    const { api } = createMockApi({
      getRelationEvidence: vi.fn<WorkbenchApiClient['getRelationEvidence']>(
        () => new Promise(resolve => { finish = resolve; }),
      ),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const load = store.getState().loadEvidenceForRelation('f-1');
    await store.getState().loadEvidenceForRelation('f-1');
    const result = relationEvidence('f-1', '证据 f-1');
    finish(result);
    await load;
    await store.getState().loadEvidenceForRelation('f-1');
    expect(api.getRelationEvidence).toHaveBeenCalledExactlyOnceWith('case-1', 'f-1', 1);
    expect(store.getState().evidenceByRelationId['f-1']).toEqual(result);
  });

  it('issues no evidence requests during playback or scrubbing [F3]', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    store.getState().setIsPlaying(true);
    await store.getState().loadEvidenceForRelation('f-1');
    store.getState().setIsPlaying(false);
    store.getState().setIsScrubbing(true);
    await store.getState().loadEvidenceForRelation('f-1');
    expect(api.getRelationEvidence).not.toHaveBeenCalled();
    store.getState().setIsScrubbing(false);
    await store.getState().loadEvidenceForRelation('f-1');
    expect(api.getRelationEvidence).toHaveBeenCalledExactlyOnceWith('case-1', 'f-1', 1);
  });

  it('batches repeated moves, sends the delta, and undoes via the latest decision [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, readLayout } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const update = store.getState().updateLocalPositions;
    const desired = { 'e-1': { x: 240, y: 325 } };

    update({ ...originalPositions, 'e-1': { x: 230, y: 310 } }, { operation: 'move' });
    await vi.advanceTimersByTimeAsync(250);
    update({ ...originalPositions, ...desired, 'merged-alias': { x: 0, y: 0 } }, { operation: 'move' });
    expect(store.getState()).toMatchObject({ localPositions: desired, layoutSaveStatus: 'saving' });
    await vi.advanceTimersByTimeAsync(299);
    expect(api.patchLayout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(api.patchLayout).toHaveBeenCalledExactlyOnceWith('case-1', {
      positions: desired, layout_version: 1, snapshot_version: 8, operation: 'move',
    }, expect.any(AbortSignal));
    expect(store.getState()).toMatchObject({ canUndoLayout: true, layoutSaveStatus: 'idle' });

    await store.getState().undoRelayout();
    await store.getState().undoRelayout();
    expect(api.undoLayout).toHaveBeenCalledExactlyOnceWith('case-1', {
      layout_version: 2, decision_id: 'decision-2',
    }, expect.any(AbortSignal));
    expect(store.getState()).toMatchObject({ localPositions: originalPositions, canUndoLayout: false });
    expect(readLayout('case-1')).toEqual({ version: 3, positions: originalPositions, undo_decision_id: null });
    expect(api.getSnapshot).toHaveBeenCalledTimes(1);
  });

  it('handles fixture_read_only ApiError cleanly by pushing localized toast without rejecting', async () => {
    const fixtureErr = new ApiError(501, 'fixture_read_only', 'Fixture is read-only');
    const { api } = createMockApi({
      resolveReview: vi.fn(async () => {
        throw fixtureErr;
      }),
      createSource: vi.fn(async () => {
        throw fixtureErr;
      }),
    });

    const store = createWorkbenchStore(api);
    await store.getState().bootstrap({ selectDefaultCase: true });
    expect(store.getState().appMode).toBe('live');
    const snapshot = store.getState().snapshot!;
    store.setState({ snapshot: { ...snapshot, reviews: [makeReview({ id: 'conflict-1' })] } });

    const ok = await store
      .getState()
      .resolveReview('conflict-1', { action: 'hold', note: '再核对', version: 1 });
    expect(ok).toBeNull();

    const sourceRes = await store.getState().submitDocumentOrNote({
      kind: 'note',
      title: '笔记',
      source_type: 'note',
      text: '内容',
      reference_time_ts: 1700000000000,
    });
    expect(sourceRes).toBeNull();

    const toasts = store.getState().toasts;
    expect(toasts).toHaveLength(2);
    expect(toasts[0]?.level).toBe('warning');
    expect(toasts[0]?.text).toBe(zhCN.errors.fixture_read_only);
    expect(toasts[1]?.text).toBe(zhCN.errors.fixture_read_only);
  });

  it('handles draft.progress and resync SSE events by refreshing snapshot, drafts, and decisions', async () => {
    const getSnapshotMock = vi.fn<WorkbenchApiClient['getSnapshot']>(
      async (_caseId, etag): Promise<SnapshotResult> => ({
        notModified: false,
        snapshot: makeSnapshot(etag ? 2 : 1),
        etag: etag ? 'W/"v2"' : 'W/"v1"',
      }),
    );
    const listImageDraftsMock = vi.fn<WorkbenchApiClient['listImageDrafts']>(
      async () => [
        {
          id: 'draft-1',
          status: 'awaiting_review',
          expires_at_ts: 1700090000000, machine_text: '',
          images: [],
        },
      ],
    );
    const listDecisionsMock = vi.fn<WorkbenchApiClient['listDecisions']>(
      async () => [
        {
          id: 'dec-1',
          case_id: 'case-1',
          object_type: 'review',
          object_id: 'c-1',
          action: 'adjudicate',
          actor: 'analyst',
          inputs: {},
          before: null,
          after: null,
          note: null,
          caused_by_decision_id: null,
          undone_by_decision_id: null,
          undone: false,
          undo: { eligible: true, reason: null },
          created_at_ts: 1700003000000,
        },
      ],
    );

    const { api, streams } = createMockApi({
      getSnapshot: getSnapshotMock,
      listImageDrafts: listImageDraftsMock,
      listDecisions: listDecisionsMock,
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    streams[0]!.emitEvent({
      id: 'g1:20',
      event: 'draft.progress',
      data: { draft_id: 'draft-1', status: 'awaiting_review' },
    });
    await vi.waitFor(() => {
      expect(store.getState().drafts).toHaveLength(1);
    });

    streams[0]!.emitEvent({
      id: 'g1:21',
      event: 'resync',
      data: { reason: 'queue_overflow', version: store.getState().snapshot!.version },
    });
    await vi.waitFor(() => {
      expect(getSnapshotMock).toHaveBeenCalledTimes(2);
      expect(store.getState().decisions).toHaveLength(1);
    });
    // resync must bypass ETag (second arg null)
    expect(getSnapshotMock).toHaveBeenLastCalledWith('case-1', null, undefined, expect.any(AbortSignal));
    expect(api.listSources).toHaveBeenCalledWith('case-1', expect.any(AbortSignal));
  });

  it('[F1] signals a newly exhausted image draft allowance once across refreshes', async () => {
    const draft: ImageDraft = {
      id: 'quota-draft', status: 'failed', expires_at_ts: 1700090000000, machine_text: '',
      images: [{ image_id: 'page-1', original_text: '', description_zh: '', detected_dates: [], error: 'deepseek_quota_exhausted' }],
    };
    const { api } = createMockApi({ listImageDrafts: vi.fn(async () => [draft]).mockResolvedValueOnce([]) });
    const store = createWorkbenchStore(api);
    const exhausted = vi.fn();
    const unsubscribe = onQuotaExhaustion(exhausted);
    try {
      await store.getState().selectCase('case-1');
      await store.getState().refreshDrafts();
      expect(store.getState().drafts).toEqual([draft]);
      expect(exhausted).toHaveBeenCalledTimes(1);
      await store.getState().refreshDrafts();
      expect(exhausted).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('discards a late import refresh after signing in again and reopening the same case [F1]', async () => {
    let finish!: (imports: SourceImport[]) => void;
    const list = vi.fn<WorkbenchApiClient['listSourceImports']>()
      .mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce([{ id: 'new', name: '新批次', created_at_ts: 2, items: [] }]);
    const { api } = createMockApi({ listSourceImports: list });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const pending = store.getState().refreshSourceImports();
    store.getState().resetSession('another-account');
    expect(store.getState().sourceImports).toEqual([]);
    await store.getState().selectCase('case-1');
    finish([{ id: 'old', name: '旧批次', created_at_ts: 1, items: [] }]);
    await pending;
    expect(store.getState().sourceImports.map((entry) => entry.id)).toEqual(['new']);
  });

  it('coalesces import list reads across source and draft SSE bursts [F1]', async () => {
    vi.useFakeTimers();
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    streams[0].emitEvent({ id: 'g:1', event: 'source.progress',
      data: { stage: null, error: null, source_id: 'src-1', status: 'committed', current_chunk: 4, chunk_count: 4 } });
    for (let idx = 2; idx <= 12; idx++) {
      streams[0].emitEvent({ id: `g:${idx}`, event: 'draft.progress',
        data: { draft_id: 'draft-1', status: 'transcribing' } });
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(api.listSourceImports).toHaveBeenCalledTimes(2);
    expect(api.listImageDrafts).toHaveBeenCalledTimes(2);
  });

  it('rejects A->B->A stale selectCase snapshots and stale evidence commits, and bumps evidenceCacheVersion', async () => {
    let resolveFirstA!: (res: SnapshotResult) => void;
    let resolveSecondA!: (res: SnapshotResult) => void;
    let callIdx = 0;

    const getSnapshotMock = vi.fn(async (caseId: string): Promise<SnapshotResult> => {
      callIdx += 1;
      if (caseId === 'case-a' && callIdx === 1) {
        return new Promise<SnapshotResult>((resolve) => {
          resolveFirstA = resolve;
        });
      }
      if (caseId === 'case-b') {
        return {
          notModified: false,
          snapshot: makeSnapshot(1, { case: makeCaseInfo('case-b') }),
          etag: 'W/"b-v1"',
        };
      }
      if (caseId === 'case-a' && callIdx === 3) {
        return new Promise<SnapshotResult>((resolve) => {
          resolveSecondA = resolve;
        });
      }
      return {
        notModified: false,
        snapshot: makeSnapshot(2, { case: makeCaseInfo('case-a') }),
        etag: 'W/"a-v2"',
      };
    });

    let resolveStaleEvidence!: (item: RelationEvidenceResponse) => void;
    const getRelationEvidenceMock = vi.fn<WorkbenchApiClient['getRelationEvidence']>()
      .mockImplementationOnce(() => new Promise(resolve => { resolveStaleEvidence = resolve; }))
      .mockImplementation(async (_caseId, relationId) => relationEvidence(relationId, 'fresh'));

    const { api } = createMockApi({
      getSnapshot: getSnapshotMock,
      getRelationEvidence: getRelationEvidenceMock,
    });
    const store = createWorkbenchStore(api);
    expect(store.getState().evidenceCacheVersion).toBe(0);

    // Start A -> B -> A race.
    const firstAPromise = store.getState().selectCase('case-a');
    expect(store.getState().evidenceCacheVersion).toBe(1);
    await store.getState().selectCase('case-b');
    expect(store.getState().evidenceCacheVersion).toBe(2);
    const secondAPromise = store.getState().selectCase('case-a');
    expect(store.getState().evidenceCacheVersion).toBe(3);

    // Resolve newer A first with v10, then resolve stale first A with v1.
    resolveSecondA({
      notModified: false,
      snapshot: makeSnapshot(10, { case: makeCaseInfo('case-a') }),
      etag: 'W/"a-v10"',
    });
    await secondAPromise;
    expect(store.getState().snapshot?.version).toBe(10);

    resolveFirstA({
      notModified: false,
      snapshot: makeSnapshot(1, { case: makeCaseInfo('case-a') }),
      etag: 'W/"a-v1-stale"',
    });
    await firstAPromise;
    expect(store.getState().snapshot?.version).toBe(10);
    expect(store.getState().snapshotEtag).toBe('W/"a-v10"');

    // Start loading evidence on v10, then bump snapshot version before it resolves.
    const staleEvPromise = store.getState().loadEvidenceForRelation('f-1');
    await store.getState().refreshSnapshot(true);
    // callIdx === 4 returns v2 (< 10) -> wait, let's test v11 via custom mock or check same/higher version:
    expect(store.getState().snapshot?.version).toBe(10);

    // Trigger an actual version bump (v10 -> v11) while evidence fetch is still pending.
    getSnapshotMock.mockResolvedValueOnce({
      notModified: false,
      snapshot: makeSnapshot(11, { case: makeCaseInfo('case-a') }),
      etag: 'W/"a-v11"',
    });
    const prevCacheVersion = store.getState().evidenceCacheVersion;
    await store.getState().refreshSnapshot(true);
    expect(store.getState().snapshot?.version).toBe(11);
    expect(store.getState().evidenceCacheVersion).toBe(prevCacheVersion + 1);

    // Resolving the v10 evidence request must be rejected on v11.
    resolveStaleEvidence(relationEvidence('f-1', 'stale'));
    await staleEvPromise;
    expect(store.getState().evidenceByRelationId['f-1']).toBeUndefined();

    // Fresh fetch on v11 succeeds and caches.
    await store.getState().loadEvidenceForRelation('f-1');
    expect(store.getState().evidenceByRelationId['f-1']?.evidences[0]?.excerpt).toBe('fresh');
  });

  it('preserves pendingTargetVersion when refreshSnapshot fails and retries on next refresh', async () => {
    let callCount = 0;
    let resolveSecond!: (res: SnapshotResult) => void;
    let rejectFollowup!: (err: Error) => void;
    const getSnapshotMock = vi.fn<WorkbenchApiClient['getSnapshot']>(
      async (): Promise<SnapshotResult> => {
      callCount += 1;
      if (callCount === 1) {
        return { notModified: false, snapshot: makeSnapshot(1), etag: 'W/"v1"' };
      }
      if (callCount === 2) {
        return new Promise<SnapshotResult>((resolve) => {
          resolveSecond = resolve;
        });
      }
      if (callCount === 3) {
        return new Promise<SnapshotResult>((_resolve, reject) => {
          rejectFollowup = reject;
        });
      }
      if (callCount === 4) {
        // Next manual refresh returns intermediate v3; pendingTargetVersion=5 must trigger call #5.
        return { notModified: false, snapshot: makeSnapshot(3), etag: 'W/"v3"' };
      }
      return { notModified: false, snapshot: makeSnapshot(5), etag: 'W/"v5"' };
    });

    const { api, streams } = createMockApi({ getSnapshot: getSnapshotMock });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    // Emit v2, then while v2 fetch is in-flight emit v5; follow-up v5 fetch (call #3) fails.
    streams[0]!.emitEvent({ id: 'g1:1', event: 'graph.changed', data: { version: 2 } });
    await vi.waitFor(() => expect(callCount).toBe(2));
    streams[0]!.emitEvent({ id: 'g1:2', event: 'graph.changed', data: { version: 5 } });
    resolveSecond({ notModified: false, snapshot: makeSnapshot(2), etag: 'W/"v2"' });
    await vi.waitFor(() => expect(callCount).toBe(3));

    rejectFollowup(new Error('network glitch'));
    await vi.waitFor(() => expect(store.getState().error).toBe(zhCN.errors.unknown));

    // Next refresh receives v3 -> must still remember pendingTargetVersion=5 and fetch v5.
    await store.getState().refreshSnapshot();
    expect(callCount).toBe(5);
    expect(store.getState().snapshot?.version).toBe(5);
  });

  it('refreshes sources independently when source.progress has unknown source_id and after source mutations', async () => {
    const newSource = makeSource({
      id: 'src-unknown',
      title: '新摄入文档',
      status: 'extracting',
      current_chunk: 1,
      chunk_count: 3,
    });
    const listSourcesMock = vi
      .fn<WorkbenchApiClient['listSources']>()
      .mockResolvedValueOnce([makeSource()])
      .mockResolvedValue([makeSource(), newSource]);
    const { api, streams } = createMockApi({ listSources: listSourcesMock });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(listSourcesMock).toHaveBeenCalledTimes(1);
    expect(store.getState().snapshot?.sources).toHaveLength(1);

    // Unknown source_id in source.progress triggers listSources.
    streams[0]!.emitEvent({
      id: 'g1:11',
      event: 'source.progress',
      data: {
        stage: null,
        error: null,
        source_id: 'src-unknown',
        status: 'extracting',
        current_chunk: 1,
        chunk_count: 3,
      },
    });
    await vi.waitFor(() => {
      expect(listSourcesMock).toHaveBeenCalledTimes(2);
      expect(store.getState().snapshot?.sources).toHaveLength(2);
    });

    // Submitting a source also refreshes sources.
    await store.getState().submitDocumentOrNote({
      kind: 'note',
      title: '补充笔记',
      source_type: 'note',
      text: '文本',
      reference_time_ts: 1700000000000,
    });
    expect(listSourcesMock).toHaveBeenCalledTimes(3);
  });

  it('skips cancelled moves and gives deliberate operations separate undo steps [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, readLayout } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const update = store.getState().updateLocalPositions;
    update({ 'e-1': { x: 200, y: 300 } }, { operation: 'move' });
    update(originalPositions, { operation: 'move' });
    await vi.advanceTimersByTimeAsync(300);
    expect(api.patchLayout).not.toHaveBeenCalled();

    const aligned = { 'e-1': { x: 170, y: 200 } };
    const distributed = { 'e-2': { x: 470, y: 500 } };
    const anchor = { 'e-3': { x: 10, y: 20 } };
    update(aligned, { operation: 'align' });
    update(distributed, { operation: 'distribute' });
    update({ ...anchor, 'e-1': { x: 0, y: 0 } }, { operation: 'anchor' });
    expect(store.getState().canUndoLayout).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(api.patchLayout).mock.calls.map(([, body]) => body)).toEqual([
      { layout_version: 1, snapshot_version: 8, positions: aligned, operation: 'align' },
      { layout_version: 2, snapshot_version: 8, positions: distributed, operation: 'distribute' },
      { layout_version: 3, snapshot_version: 8, positions: anchor, operation: 'anchor' },
    ]);
    await store.getState().undoRelayout();
    expect(api.undoLayout).toHaveBeenCalledExactlyOnceWith('case-1', {
      layout_version: 4, decision_id: 'decision-3',
    }, expect.any(AbortSignal));
    expect(readLayout('case-1').positions).toEqual({ ...originalPositions, ...aligned, ...anchor });
    expect(store.getState().canUndoLayout).toBe(false);
  });

  it('startPath uses independent defaults { includeHistory: true, includeHypotheses: false } regardless of canvas filters', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    store.getState().setFilters({
      showHistory: false,
      showHypotheses: true,
    });
    const current = store.getState().snapshot!;
    store.setState({ snapshot: { ...current, entities: [...current.entities, { ...current.entities[0], id: 'e-2' }] } });
    store.setState({ activeReviewId: 'c-1' });

    store.getState().startPath('e-1', 'e-2');

    expect(store.getState().activeReviewId).toBeNull();
    expect(store.getState().pathQuery).toEqual({
      fromId: 'e-1',
      toId: 'e-2',
      includeHistory: true,
      includeHypotheses: false,
    });
  });

  it('supports updating and confirming a draft from the case list [F1]', async () => {
    const draft: ImageDraft = {
      id: 'draft-1',
      status: 'awaiting_review',
      expires_at_ts: 1700090000000, machine_text: '',
      images: [],
      reviewed_text: '初始文本',
    };
    const listImageDraftsMock = vi.fn(async () => [draft]);
    const { api } = createMockApi({ listImageDrafts: listImageDraftsMock });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().drafts).toEqual([draft]);

    const updated = await store
      .getState()
      .updateImageDraft('draft-1', { reviewed_text: '校对后文本' });
    expect(updated?.reviewed_text).toBe('校对后文本');
    expect(store.getState().drafts[0]?.reviewed_text).toBe('校对后文本');

    const confirmed = await store.getState().confirmImageDraft('draft-1', {
      title: '现场照片',
      source_type: 'photo',
      reference_time_ts: 1700000000000,
    });
    expect(confirmed).toEqual({ source_id: 'src-from-draft' });
    expect(api.confirmImageDraft).toHaveBeenCalledWith(
      'draft-1',
      {
        title: '现场照片',
        source_type: 'photo',
        reference_time_ts: 1700000000000,
      },
      undefined,
    );
    expect(api.listSources).toHaveBeenCalledWith('case-1', expect.any(AbortSignal));
    expect(listImageDraftsMock).toHaveBeenCalledTimes(2);
    expect(store.getState().toasts.map(toast => toast.text)).toEqual([intake.draftTextSaved, intake.imageDraftConfirmed]);
  });

  it.each([false, true])('preserves the configured draft error contract (rethrow %s) [F1]', async rethrow => {
    const conflict = new ApiError(409, 'invalid_state', 'Draft changed', { reason: 'image_draft_changed' });
    const { api } = createMockApi();
    vi.mocked(api.updateImageDraft).mockRejectedValue(conflict);
    vi.mocked(api.confirmImageDraft).mockRejectedValue(conflict);
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const options = rethrow ? { rethrow: true } : undefined;
    const save = () => store.getState().updateImageDraft('draft-1', { reviewed_text: '校对' }, options);
    const confirm = () => store.getState().confirmImageDraft('draft-1', { title: '截图' }, undefined, options);
    if (rethrow) {
      await expect(save()).rejects.toBe(conflict);
      await expect(confirm()).rejects.toBe(conflict);
      expect(store.getState().error).toBeNull();
    } else {
      await expect(save()).resolves.toBeNull();
      await expect(confirm()).resolves.toBeNull();
      expect(store.getState().error).toContain('图片草稿已更新');
    }
  });

  it('keeps the authoritative layout version when a graph refresh beats the PATCH response [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, streams, commit, graphVersions } = mockLayoutBackend();
    let release!: () => void;
    vi.mocked(api.patchLayout).mockImplementationOnce(async (caseId, body) => {
      const layout = commit(caseId, body);
      await new Promise<void>(resolve => { release = resolve; });
      return layout;
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    const local = { 'e-1': { x: 250, y: 350 } };
    const remote = { 'e-2': { x: 900, y: 900 } };
    store.getState().updateLocalPositions(local);
    await vi.advanceTimersByTimeAsync(300);
    commit('case-1', { layout_version: 2, snapshot_version: 8, positions: remote, operation: 'move' });
    graphVersions.set('case-1', 9);
    streams[0].emitEvent({ event: 'graph.changed', data: { version: 9 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().snapshot).toMatchObject({ version: 9, layout: { version: 3 } });

    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().snapshot).toMatchObject({
      version: 9, layout: { version: 3, positions: { ...originalPositions, ...local, ...remote } },
    });
    expect(store.getState().layoutSaveStatus).toBe('idle');
    expect(api.getSnapshot).toHaveBeenCalledTimes(2);
  });

  it('fetches listSources on selectCase and prevents delayed listSources from regressing newer source.progress [P1-2]', async () => {
    let resolveDelayedList!: (sources: Source[]) => void;
    const queuedSrc = makeSource({
      id: 'src-1',
      status: 'queued',
      current_chunk: 0,
      chunk_count: 4,
    });
    const extraQueuedSrc = makeSource({
      id: 'src-queued',
      title: '仅在 listSources 的队列信源',
      status: 'queued',
      current_chunk: 0,
      chunk_count: 2,
    });

    let listCall = 0;
    const listSourcesMock = vi.fn(async (): Promise<Source[]> => {
      listCall += 1;
      if (listCall === 1) {
        // Initial selectCase returns an extra queued source not yet in snapshot.
        return [queuedSrc, extraQueuedSrc];
      }
      // Second call (from refreshSources) is delayed while SSE source.progress fails src-1.
      return new Promise<Source[]>((resolve) => {
        resolveDelayedList = resolve;
      });
    });

    const { api, streams } = createMockApi({
      getSnapshot: vi.fn(async (): Promise<SnapshotResult> => ({
        notModified: false,
        snapshot: makeSnapshot(1, { sources: [queuedSrc] }),
        etag: 'W/"v1"',
      })),
      listSources: listSourcesMock,
    });

    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    // selectCase merged extraQueuedSrc from initial listSources call.
    expect(store.getState().snapshot?.sources.map((s) => s.id)).toEqual([
      'src-1',
      'src-queued',
    ]);

    // Start refreshSources() while src-1 is queued.
    const refreshPromise = store.getState().refreshSources();
    expect(listCall).toBe(2);

    // While listSources is in flight, SSE reports src-1 failed at chunk 2.
    streams[0]!.emitEvent({
      id: 'g1:5',
      event: 'source.progress',
      data: {
        stage: null,
        source_id: 'src-1',
        status: 'failed',
        current_chunk: 2,
        chunk_count: 4,
        error: 'LLM timeout',
      },
    });
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      error: 'LLM timeout',
    });

    // Delayed listSources resolves with stale queued state -> must NOT regress failed -> queued!
    resolveDelayedList([queuedSrc, extraQueuedSrc]);
    await refreshPromise;

    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      error: 'LLM timeout',
    });
  });

  it('preserves newer SSE stages across source-list refresh and clears them on completion [F1][08]', async () => {
    vi.useFakeTimers();
    const queued = makeSource({ status: 'queued', stage: 'queued', current_chunk: 0, chunk_count: 3 });
    const { api, streams } = createMockApi({ listSources: vi.fn(async () => [queued]) });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    let resolveList!: (sources: Source[]) => void;
    vi.mocked(api.listSources).mockImplementationOnce(() => new Promise(resolve => { resolveList = resolve; }));
    const refresh = store.getState().refreshSources();
    const progress = { source_id: queued.id, status: 'extracting', stage: null, error: null, current_chunk: 0, chunk_count: 3 } as const;
    streams[0].emitEvent({ event: 'source.progress', data: { ...progress, stage: 'embedding' } });
    await vi.advanceTimersByTimeAsync(250);
    expect(store.getState().sourceById[queued.id].stage).toBe('embedding');
    streams[0].emitEvent({ event: 'source.progress', data: { ...progress, stage: 'matching_conflicts' } });
    streams[0].emitEvent({ event: 'source.progress', data: progress });
    resolveList([queued]);
    await refresh;
    expect(store.getState().sourceById[queued.id].stage).toBe('matching_conflicts');

    streams[0].emitEvent({ event: 'source.progress', data: { ...progress, status: 'committed', stage: 'publishing' } });
    expect(store.getState().sourceById[queued.id]).toMatchObject({ status: 'committed', stage: null });
  });

  it('applies stage progress received before a new source appears in the list [F1][08]', async () => {
    const existing = makeSource();
    const newSource = makeSource({ id: 'src-web', status: 'queued', stage: 'queued', current_chunk: 0, chunk_count: 0 });
    const { api, streams } = createMockApi({ listSources: vi.fn(async () => [existing]) });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    let resolveList!: (sources: Source[]) => void;
    let resolveFollowup!: (sources: Source[]) => void;
    vi.mocked(api.listSources)
      .mockImplementationOnce(() => new Promise(resolve => { resolveList = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveFollowup = resolve; }));
    const refresh = store.getState().refreshSources({ coalesce: true });
    streams[0].emitEvent({ event: 'source.progress', data: {
      error: null,
      source_id: newSource.id, status: 'extracting', stage: 'embedding', current_chunk: 0, chunk_count: 3,
    } });
    resolveList([existing, newSource]);
    await vi.waitFor(() => expect(store.getState().sourceById[newSource.id]).toMatchObject({
      status: 'extracting', stage: 'embedding', chunk_count: 3,
    }));
    resolveFollowup(Object.values(store.getState().sourceById));
    await refresh;
  });

  it('auto-retries transient getSnapshot failures with bounded backoff when pendingTargetVersion is set [P1-3]', async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const getSnapshotMock = vi.fn<WorkbenchApiClient['getSnapshot']>(
      async (): Promise<SnapshotResult> => {
      callCount += 1;
      if (callCount === 1) {
        return { notModified: false, snapshot: makeSnapshot(1), etag: 'W/"v1"' };
      }
      if (callCount <= 3) {
        throw new Error(`transient-${callCount}`);
      }
      return { notModified: false, snapshot: makeSnapshot(4), etag: 'W/"v4"' };
    });

    const { api, streams } = createMockApi({ getSnapshot: getSnapshotMock });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    // SSE announces v4; initial fetch (#2) fails -> schedules 1500ms retry (#3) which also fails -> schedules 3000ms retry (#4) which succeeds.
    streams[0]!.emitEvent({ id: 'g1:1', event: 'graph.changed', data: { version: 4 } });
    await vi.waitFor(() => expect(callCount).toBe(2));
    expect(store.getState().error).toBe(zhCN.errors.unknown);

    // Before 1500ms, no retry yet.
    await vi.advanceTimersByTimeAsync(1499);
    expect(callCount).toBe(2);

    // At 1500ms, retry #1 runs (call #3) and fails.
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(callCount).toBe(3));
    expect(store.getState().error).toBe(zhCN.errors.unknown);

    // At +3000ms, retry #2 runs (call #4) and succeeds with v4!
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(store.getState().snapshot?.version).toBe(4));
    expect(callCount).toBe(4);

    // Verify retry bound (max 3 attempts) and cancellation on selectCase.
    getSnapshotMock.mockImplementation(async (): Promise<SnapshotResult> => {
      callCount += 1;
      throw new Error('persistent failure');
    });
    streams[0]!.emitEvent({ id: 'g1:2', event: 'graph.changed', data: { version: 5 } });
    await vi.waitFor(() => expect(callCount).toBe(5));

    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(callCount).toBe(6));
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(callCount).toBe(7));
    await vi.advanceTimersByTimeAsync(4500);
    await vi.waitFor(() => expect(callCount).toBe(8));

    // After 3 retry attempts, no further automatic retries fire.
    await vi.advanceTimersByTimeAsync(20000);
    expect(callCount).toBe(8);

    // Also verify selectCase clears any pending retry timer cleanly.
    streams[0]!.emitEvent({ id: 'g1:3', event: 'graph.changed', data: { version: 6 } });
    await vi.waitFor(() => expect(callCount).toBe(9));
    getSnapshotMock.mockImplementation(async (caseId: string): Promise<SnapshotResult> => {
      callCount += 1;
      return {
        notModified: false,
        snapshot: makeSnapshot(1, { case: makeCaseInfo(caseId) }),
        etag: 'W/"c2-v1"',
      };
    });
    await store.getState().selectCase('case-2');
    expect(callCount).toBe(10);
    await vi.advanceTimersByTimeAsync(5000);
    expect(callCount).toBe(10);
  });

  it('flushes a move on case switch behind the in-flight PATCH and retries a disjoint race [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, commit, readLayout } = mockLayoutBackend();
    let release!: () => void;
    vi.mocked(api.patchLayout).mockImplementationOnce(async (caseId, body) => {
      const layout = commit(caseId, body);
      await new Promise<void>(resolve => { release = resolve; });
      return layout;
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    store.getState().updateLocalPositions({ 'e-1': { x: 200, y: 200 } });
    await vi.advanceTimersByTimeAsync(300);
    const desired = { 'e-1': { x: 999, y: 888 } };
    store.getState().updateLocalPositions(desired);
    await store.getState().selectCase('case-2');
    expect(api.patchLayout).toHaveBeenCalledTimes(1);
    commit('case-1', {
      layout_version: 2, snapshot_version: 8, positions: { 'e-2': { x: 700, y: 700 } }, operation: 'move',
    });

    release();
    await vi.advanceTimersByTimeAsync(500);
    expect(vi.mocked(api.patchLayout).mock.calls.map(([caseId, body]) => [caseId, body.layout_version])).toEqual([
      ['case-1', 1], ['case-1', 2], ['case-1', 3],
    ]);
    expect(readLayout('case-1').positions).toMatchObject({ ...desired, 'e-2': { x: 700, y: 700 } });
    expect(store.getState()).toMatchObject({ activeCaseId: 'case-2', localPositions: originalPositions });
    expect(api.getSnapshot).toHaveBeenCalledTimes(2);
  });

  it('prevents delayed snapshot from reverting failed source while allowing resumeSource and preferring listSources on selectCase [P1-2]', async () => {
    const queuedSrc = makeSource({
      id: 'src-1',
      status: 'queued',
      current_chunk: 0,
      chunk_count: 4,
    });
    const failedSrc = makeSource({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      chunk_count: 4,
      error: 'LLM timeout',
    });

    let resolveDelayedSnapshot!: (res: SnapshotResult) => void;
    let snapCall = 0;
    const getSnapshotMock = vi.fn(async (): Promise<SnapshotResult> => {
      snapCall += 1;
      if (snapCall === 1) {
        // Initial selectCase snapshot has stale 'failed', while listSources has freshly resumed 'queued'.
        return {
          notModified: false,
          snapshot: makeSnapshot(1, { sources: [failedSrc] }),
          etag: 'W/"v1"',
        };
      }
      if (snapCall === 2) {
        // Delayed snapshot refresh carrying stale 'queued'
        return new Promise<SnapshotResult>((resolve) => {
          resolveDelayedSnapshot = resolve;
        });
      }
      if (snapCall === 3) {
        // Post-resume snapshot returns 'queued'
        return {
          notModified: false,
          snapshot: makeSnapshot(2, { sources: [queuedSrc] }),
          etag: 'W/"v2"',
        };
      }
      return {
        notModified: false,
        snapshot: makeSnapshot(2, { sources: [queuedSrc] }),
        etag: 'W/"v2"',
      };
    });

    const listSourcesMock = vi
      .fn<WorkbenchApiClient['listSources']>()
      .mockResolvedValueOnce([queuedSrc]) // initial selectCase prefers resumed 'queued' over snapshot's 'failed'
      .mockResolvedValueOnce([failedSrc]) // v1 -> v2 snapshot refresh triggers listSources while still failed
      .mockResolvedValueOnce([queuedSrc]); // after resumeSource

    const { api, streams } = createMockApi({
      getSnapshot: getSnapshotMock,
      listSources: listSourcesMock,
    });
    const store = createWorkbenchStore(api);

    // 1. Initial selectCase prefers listSources ('queued') over stale snapshot ('failed')
    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'queued',
      current_chunk: 0,
    });

    // 2. Start refreshSnapshot(), then SSE reports src-1 failed while refreshSnapshot is in flight
    const delayedRefresh = store.getState().refreshSnapshot();
    streams[0]!.emitEvent({
      id: 'g1:10',
      event: 'source.progress',
      data: {
        stage: null,
        source_id: 'src-1',
        status: 'failed',
        current_chunk: 2,
        chunk_count: 4,
        error: 'LLM timeout',
      },
    });
    expect(store.getState().snapshot?.sources[0]?.status).toBe('failed');

    // Delayed snapshot resolves with version 2 and stale 'queued' -> must NOT revert 'failed' -> 'queued'
    resolveDelayedSnapshot({
      notModified: false,
      snapshot: makeSnapshot(2, { sources: [queuedSrc] }),
      etag: 'W/"v2"',
    });
    await delayedRefresh;
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      error: 'LLM timeout',
    });

    // 3. Legitimate resumeSource transitions failed -> queued and is preserved across refresh
    await store.getState().resumeSource('src-1');
    expect(api.resumeSource).toHaveBeenCalledWith('src-1');
    expect(store.getState().toasts.at(-1)?.text).toBe(intake.sourceIntakeResumed);
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'queued',
      current_chunk: 0,
    });
    expect(store.getState().snapshot?.sources[0].error).toBeUndefined();
  });

  it('refreshes to the hypothesis mutation version and rejects stale case responses and read-only writes [F2][F4][M2]', async () => {
    const baseline = makeSnapshot(1);
    baseline.entities.push({ ...baseline.entities[0], id: 'e-2', name: 'Bob' });
    const id = '33333333-3333-4333-8333-333333333333';
    const input: CreateRelationRequest = {
      version: 1, from_entity: 'e-1', to_entity: 'e-2', relation_type: 'RELATED_TO', predicate: '关联',
      statement: '两人可能另有联系', modality: 'suspected', valid_at_ts: 1_700_002_000_000,
    };
    const hypothesis = makeRelation({
      ...input, id, display_valid_at_ts: input.valid_at_ts, is_unsourced_hypothesis: true,
    });
    const getSnapshot = vi.fn<WorkbenchApiClient['getSnapshot']>(async (caseId) => ({
      notModified: false, snapshot: { ...baseline, case: makeCaseInfo(caseId) }, etag: 'W/"v1"',
    }));
    const { api } = createMockApi({ getSnapshot });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    getSnapshot.mockImplementationOnce(async () => ({ notModified: true, etag: 'W/"v1"' }));
    getSnapshot.mockImplementationOnce(async () => ({
      notModified: false, snapshot: { ...baseline, version: 2, relations: [...baseline.relations, hypothesis] }, etag: 'W/"v2"',
    }));
    vi.mocked(api.createRelation).mockResolvedValueOnce({ id, version: 2 });
    await expect(store.getState().createRelation('case-1', input)).resolves.toEqual({ id, version: 2 });
    expect(api.createRelation).toHaveBeenCalledOnce();
    expect(getSnapshot).toHaveBeenCalledTimes(3);
    expect(store.getState().relationsById[id]).toEqual(hypothesis);
    expect(store.getState().asOfTs).toBe(hypothesis.display_valid_at_ts);

    store.getState().setPreview(true);
    await expect(store.getState().createRelation('case-1', input)).resolves.toBeNull();
    store.getState().setPreview(false);
    store.setState({ appMode: 'fixture' });
    await expect(store.getState().createRelation('case-1', input)).resolves.toBeNull();
    store.setState({ appMode: 'live', snapshot: { ...baseline, case: { ...baseline.case, read_only: true } } });
    await expect(store.getState().createRelation('case-1', input)).resolves.toBeNull();
    expect(api.createRelation).toHaveBeenCalledTimes(1);
    store.setState({ snapshot: baseline });

    let complete!: (value: { id: string; version: number }) => void;
    vi.mocked(api.createRelation).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const stale = store.getState().createRelation('case-1', input);
    await store.getState().selectCase('case-other');
    await store.getState().selectCase('case-1');
    const reads = getSnapshot.mock.calls.length;
    complete({ id, version: 3 });
    await expect(stale).resolves.toBeNull();
    expect(getSnapshot).toHaveBeenCalledTimes(reads);
    expect(store.getState().relationsById[id]).toBeUndefined();
    expect(store.getState().toasts).toEqual([]);
  });

  it('honors the manual entity publication version and ignores an A→B→A reply [F2][F3]', async () => {
    const initial = makeSnapshot(1);
    const id = '33333333-3333-4333-8333-333333333333';
    const body = { name: '候选人物', type: 'Person' as const };
    const manual = { ...initial.entities[0], ...body, id, origin: 'manual' as const, first_seen_ts: 0 };
    const getSnapshot = vi.fn<WorkbenchApiClient['getSnapshot']>(async (caseId) => ({
      notModified: false, snapshot: { ...initial, case: makeCaseInfo(caseId) }, etag: 'W/"v1"',
    }));
    const { api } = createMockApi({ getSnapshot });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    getSnapshot.mockImplementationOnce(async () => ({ notModified: true, etag: 'W/"v1"' }));
    getSnapshot.mockImplementationOnce(async () => ({
      notModified: false, snapshot: { ...initial, version: 2, entities: [...initial.entities, manual] }, etag: 'W/"v2"',
    }));

    await expect(store.getState().saveManualEntity('case-other', id, body)).resolves.toBe(false);
    await expect(store.getState().saveManualEntity('case-1', id, body)).resolves.toBe(true);
    expect(api.putManualEntity).toHaveBeenCalledExactlyOnceWith('case-1', id, body);
    expect(getSnapshot).toHaveBeenCalledTimes(3);
    expect(store.getState().entityById[id]).toEqual(manual);
    expect(store.getState().asOfTs).toBe(initial.relations[0].display_valid_at_ts);

    let complete!: (value: { version: number }) => void;
    vi.mocked(api.putManualEntity).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const stale = store.getState().saveManualEntity('case-1', id, body);
    await store.getState().selectCase('case-other');
    await store.getState().selectCase('case-1');
    const reads = getSnapshot.mock.calls.length;
    complete({ version: 3 });
    await expect(stale).resolves.toBe(false);
    expect(getSnapshot).toHaveBeenCalledTimes(reads);
    expect(store.getState().entityById[id]).toBeUndefined();
  });

  it('retains pendingTargetVersion and schedules bounded retry after two consecutive below-target getSnapshot responses [P1-3]', async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const getSnapshotMock = vi.fn<WorkbenchApiClient['getSnapshot']>(
      async (): Promise<SnapshotResult> => {
        callCount += 1;
        if (callCount === 1) {
          return { notModified: false, snapshot: makeSnapshot(1), etag: 'W/"v1"' };
        }
        if (callCount === 2) {
          // 1st below-target response: 304 Not Modified
          return { notModified: true, etag: 'W/"v1"' };
        }
        if (callCount === 3) {
          // 2nd below-target response: still v2 < target v5
          return { notModified: false, snapshot: makeSnapshot(2), etag: 'W/"v2"' };
        }
        // Scheduled retry (call #4) observes v5!
        return { notModified: false, snapshot: makeSnapshot(5), etag: 'W/"v5"' };
      },
    );

    const { api, streams } = createMockApi({ getSnapshot: getSnapshotMock });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.version).toBe(1);

    // SSE announces v5; loop receives two below-target responses (#2 304, #3 v2) and schedules 1500ms retry
    streams[0]!.emitEvent({ id: 'g1:1', event: 'graph.changed', data: { version: 5 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(callCount).toBe(3);
    expect(store.getState().snapshot?.version).toBe(2);

    // Before 1500ms, retry has not fired yet
    await vi.advanceTimersByTimeAsync(1499);
    expect(callCount).toBe(3);

    // At 1500ms, scheduled retry fires because pendingTargetVersion=5 was retained
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().snapshot?.version).toBe(5);
    expect(callCount).toBe(4);
  });

  it('saves a queued edit across case switches and reconciles a lost reply without writing twice [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, commit, readLayout } = mockLayoutBackend();
    let release!: () => void;
    vi.mocked(api.patchLayout)
      .mockImplementationOnce(async (caseId, body) => {
        const layout = commit(caseId, body);
        await new Promise<void>(resolve => { release = resolve; });
        return layout;
      })
      .mockImplementationOnce(async (caseId, body) => {
        commit(caseId, body);
        throw new TypeError('lost reply');
      });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-a');
    store.getState().updateLocalPositions({ 'e-1': { x: 200, y: 200 } });
    await vi.advanceTimersByTimeAsync(300);
    const desired = { 'e-1': { x: 300, y: 200 } };
    store.getState().updateLocalPositions(desired);
    await vi.advanceTimersByTimeAsync(300);
    await store.getState().selectCase('case-b');
    expect(api.patchLayout).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.patchLayout).toHaveBeenCalledTimes(2);
    expect(readLayout('case-a')).toMatchObject({ version: 3, positions: desired });
    expect(store.getState()).toMatchObject({ activeCaseId: 'case-b', localPositions: originalPositions });
    expect(api.getSnapshot).toHaveBeenCalledTimes(2);
  });

  it('prevents delayed resumeSource ack from regressing newer SSE committed progress to queued or failed [M2]', async () => {
    const failedSrc = makeSource({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      chunk_count: 4,
      error: 'LLM timeout',
    });

    let resolveResume!: (res: { source_id: string }) => void;
    const resumeSourceMock = vi.fn(
      () =>
        new Promise<{ source_id: string }>((resolve) => {
          resolveResume = resolve;
        }),
    );

    let snapCall = 0;
    const getSnapshotMock = vi.fn(async (): Promise<SnapshotResult> => {
      snapCall += 1;
      if (snapCall === 1) {
        return {
          notModified: false,
          snapshot: makeSnapshot(1, { sources: [failedSrc] }),
          etag: 'W/"v1"',
        };
      }
      // Subsequent refresh delivers a cached snapshot that still has failedSrc
      return {
        notModified: false,
        snapshot: makeSnapshot(2, { sources: [failedSrc] }),
        etag: 'W/"v2"',
      };
    });

    const committedSrc = makeSource({
      id: 'src-1',
      status: 'committed',
      current_chunk: 4,
      chunk_count: 4,
      error: undefined,
    });

    const listSourcesMock = vi
      .fn<WorkbenchApiClient['listSources']>()
      .mockResolvedValueOnce([failedSrc])
      .mockResolvedValue([committedSrc]);

    const { api, streams } = createMockApi({
      getSnapshot: getSnapshotMock,
      listSources: listSourcesMock,
      resumeSource: resumeSourceMock,
    });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.sources[0]?.status).toBe('failed');

    // 1. Start resumeSource('src-1') while it remains in flight
    const resumePromise = store.getState().resumeSource('src-1');
    expect(resumeSourceMock).toHaveBeenCalledWith('src-1');

    // 2. While resumeSource is in flight, SSE delivers newer source.progress = 'committed'
    streams[0]!.emitEvent({
      id: 'g1:20',
      event: 'source.progress',
      data: {
        stage: null,
        source_id: 'src-1',
        status: 'committed',
        current_chunk: 4,
        chunk_count: 4,
        error: null,
      },
    });
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'committed',
      current_chunk: 4,
      error: undefined,
    });

    // 3. Resolve delayed resumeSource ack -> must NOT reset 'committed' back to 'queued'
    resolveResume({ source_id: 'src-1' });
    await Promise.resolve();
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'committed',
      current_chunk: 4,
      error: undefined,
    });

    // 4. Finish runMutation's post-resume snapshot/source refreshes (delivering cached 'failed') -> must stay 'committed'
    await resumePromise;
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'committed',
      current_chunk: 4,
      error: undefined,
    });
  });

  it('cancels obsolete layout reads and preserves the latest draft through A → B → A [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, streams, commit } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-a');
    await vi.advanceTimersByTimeAsync(0);
    let resolveOldRead!: (layout: CaseLayoutState) => void;
    vi.mocked(api.getLayout).mockImplementationOnce(() => new Promise(resolve => { resolveOldRead = resolve; }));
    streams[0].emitEvent({ event: 'layout.changed', data: { layout_version: 2 } });
    const obsolete = vi.mocked(api.getLayout).mock.calls.at(-1)?.[1];

    let release!: () => void;
    vi.mocked(api.patchLayout).mockImplementationOnce(async (caseId, body) => {
      const layout = commit(caseId, body);
      await new Promise<void>(resolve => { release = resolve; });
      return layout;
    });
    store.getState().updateLocalPositions({ 'e-1': { x: 2, y: 200 } });
    await vi.advanceTimersByTimeAsync(300);
    const desired = { 'e-1': { x: 3, y: 200 } };
    store.getState().updateLocalPositions(desired);
    await vi.advanceTimersByTimeAsync(300);
    await store.getState().selectCase('case-b');
    expect(obsolete?.aborted).toBe(true);
    await store.getState().selectCase('case-a');
    expect(store.getState().localPositions).toMatchObject(desired);

    resolveOldRead({ version: 99, positions: {}, undo_decision_id: null });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.patchLayout).toHaveBeenCalledTimes(2);
    expect(store.getState().snapshot?.layout).toEqual({ version: 3, positions: { ...originalPositions, ...desired } });
    expect(store.getState().localPositions).toMatchObject(desired);
  });

  it('preserves extracting SSE progress during resumeSource against cached failed snapshot and resume ack [M2]', async () => {
    vi.useFakeTimers();
    const failedSrc = makeSource({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      chunk_count: 4,
      error: 'LLM timeout',
    });

    const extractingSrc = makeSource({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      chunk_count: 4,
      error: undefined,
    });

    let resolveResume!: (res: { source_id: string }) => void;
    const resumeSourceMock = vi.fn(
      () =>
        new Promise<{ source_id: string }>((resolve) => {
          resolveResume = resolve;
        }),
    );

    const getSnapshotMock = vi.fn(async (): Promise<SnapshotResult> => {
      // Initial and subsequent refreshes (in-flight and post-resume) return the same-version cached failed snapshot
      return {
        notModified: false,
        snapshot: makeSnapshot(2, { sources: [failedSrc] }),
        etag: 'W/"v2"',
      };
    });

    const listSourcesMock = vi
      .fn<WorkbenchApiClient['listSources']>()
      .mockResolvedValueOnce([failedSrc])
      .mockResolvedValue([extractingSrc]);

    const { api, streams } = createMockApi({
      getSnapshot: getSnapshotMock,
      listSources: listSourcesMock,
      resumeSource: resumeSourceMock,
    });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.sources[0]?.status).toBe('failed');

    // 1. Start resumeSource('src-1') while POST /resume remains in flight
    const resumePromise = store.getState().resumeSource('src-1');
    expect(resumeSourceMock).toHaveBeenCalledWith('src-1');

    // 2. While POST /resume is in flight, SSE delivers extracting at chunk 1
    streams[0]!.emitEvent({
      id: 'g1:20',
      event: 'source.progress',
      data: {
        stage: null,
        source_id: 'src-1',
        status: 'extracting',
        current_chunk: 1,
        chunk_count: 4,
        error: null,
      },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      error: undefined,
    });

    // 3. While POST /resume is still in flight, a cached failed snapshot arrives -> must keep 'extracting'
    await store.getState().refreshSnapshot(true);
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      error: undefined,
    });

    // 4. Resolve POST /resume -> must NOT overwrite 'extracting' back to 'queued' or cached 'failed'
    resolveResume({ source_id: 'src-1' });
    await Promise.resolve();
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      error: undefined,
    });

    await resumePromise;
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      error: undefined,
    });
  });

  it('recovers missed terminal failed state on resync while protecting cached same-version snapshots and in-flight SSE [M2]', async () => {
    vi.useFakeTimers();
    const priorFailedSrc = makeSource({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      chunk_count: 4,
      error: 'Prior timeout',
    });
    const queuedSrc = makeSource({
      id: 'src-1',
      status: 'queued',
      current_chunk: 0,
      chunk_count: 4,
      error: undefined,
    });
    const resyncFailedSrc = makeSource({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      chunk_count: 4,
      error: 'Current attempt error',
    });

    let resolveInFlightList!: (sources: Source[]) => void;
    const getSnapshotMock = vi.fn(async (): Promise<SnapshotResult> => ({
      notModified: false,
      snapshot: makeSnapshot(2, { sources: [priorFailedSrc] }),
      etag: 'W/"v2"',
    }));

    const listSourcesMock = vi
      .fn<WorkbenchApiClient['listSources']>()
      .mockResolvedValueOnce([priorFailedSrc]) // 1. selectCase
      .mockResolvedValueOnce([queuedSrc]) // 2. post-resume refreshSources
      .mockResolvedValueOnce([resyncFailedSrc]) // 3. resync authoritative listSources after missed terminal SSE
      .mockResolvedValueOnce([queuedSrc]) // 4. post-second-resume refreshSources
      .mockImplementationOnce(
        () =>
          new Promise<Source[]>((resolve) => {
            resolveInFlightList = resolve;
          }),
      ); // 5. resync in-flight listSources raced with newer SSE

    const { api, streams } = createMockApi({
      getSnapshot: getSnapshotMock,
      listSources: listSourcesMock,
    });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'failed',
      error: 'Prior timeout',
    });

    // (a) Source resumes, emits SSE extracting at chunk 1
    await store.getState().resumeSource('src-1');
    streams[0]!.emitEvent({
      id: 'g1:20',
      event: 'source.progress',
      data: {
        stage: null,
        source_id: 'src-1',
        status: 'extracting',
        current_chunk: 1,
        chunk_count: 4,
        error: null,
      },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      error: undefined,
    });

    // (b) Cached same-version (version: 2) failed snapshot arrives -> stays extracting
    await store.getState().refreshSnapshot(true);
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      error: undefined,
    });

    // (c) Terminal SSE event is missed, resync fires -> authoritative listSources started after resumeSource returns failed at chunk 2
    streams[0]!.emitEvent({
      id: 'g1:21',
      event: 'resync',
      data: { reason: 'queue_overflow', version: store.getState().snapshot!.version },
    });
    await vi.waitFor(() => {
      expect(store.getState().snapshot?.sources[0]).toMatchObject({
        id: 'src-1',
        status: 'failed',
        current_chunk: 2,
        error: 'Current attempt error',
      });
    });

    // (d) Resume again; if a newer SSE source.progress arrives during an in-flight resync listSources read, preserve SSE state
    await store.getState().resumeSource('src-1');
    streams[0]!.emitEvent({
      id: 'g1:30',
      event: 'source.progress',
      data: {
        stage: null,
        source_id: 'src-1',
        status: 'extracting',
        current_chunk: 1,
        chunk_count: 4,
        error: null,
      },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      error: undefined,
    });

    streams[0]!.emitEvent({
      id: 'g1:31',
      event: 'resync',
      data: { reason: 'queue_overflow', version: store.getState().snapshot!.version },
    });
    await vi.waitFor(() => {
      expect(listSourcesMock).toHaveBeenCalledTimes(5);
    });

    // While listSources is in flight, newer SSE source.progress advances to extracting chunk 3
    streams[0]!.emitEvent({
      id: 'g1:32',
      event: 'source.progress',
      data: {
        stage: null,
        source_id: 'src-1',
        status: 'extracting',
        current_chunk: 3,
        chunk_count: 4,
        error: null,
      },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 3,
      error: undefined,
    });

    // In-flight resync listSources resolves with older/stale failed@2 -> must preserve SSE extracting@3
    resolveInFlightList([resyncFailedSrc]);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 3,
      error: undefined,
    });
  });

  it('keeps fresh resync failed state (chunk 2, new error) when delayed same-revision cached snapshot arrives with old failed state (chunk 1, old error) [M2]', async () => {
    const oldFailedSrc = makeSource({
      id: 'src-1',
      status: 'failed',
      current_chunk: 1,
      chunk_count: 4,
      error: 'old error',
    });
    const newFailedSrc = makeSource({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      chunk_count: 4,
      error: 'new error',
    });

    let resolveDelayedResyncSnapshot!: (res: SnapshotResult) => void;
    let snapCall = 0;
    const getSnapshotMock = vi.fn(async (): Promise<SnapshotResult> => {
      snapCall += 1;
      if (snapCall === 1) {
        return {
          notModified: false,
          snapshot: makeSnapshot(2, { sources: [oldFailedSrc] }),
          etag: 'W/"v2"',
        };
      }
      // Delayed same-revision cached snapshot triggered by resync
      return new Promise<SnapshotResult>((resolve) => {
        resolveDelayedResyncSnapshot = resolve;
      });
    });

    const listSourcesMock = vi
      .fn<WorkbenchApiClient['listSources']>()
      .mockResolvedValueOnce([oldFailedSrc]) // selectCase
      .mockResolvedValueOnce([newFailedSrc]); // resync listSources

    const { api, streams } = createMockApi({
      getSnapshot: getSnapshotMock,
      listSources: listSourcesMock,
    });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      status: 'failed',
      current_chunk: 1,
      error: 'old error',
    });

    // resync fires: listSources resolves immediately with fresh failed (chunk 2, 'new error')
    // while getSnapshot(null) is still delayed in flight
    streams[0]!.emitEvent({
      id: 'g1:50',
      event: 'resync',
      data: { reason: 'queue_overflow', version: store.getState().snapshot!.version },
    });

    await vi.waitFor(() => {
      expect(store.getState().snapshot?.sources[0]).toMatchObject({
        id: 'src-1',
        status: 'failed',
        current_chunk: 2,
        error: 'new error',
      });
    });

    // Delayed same-revision cached snapshot arrives with prior-attempt failed (chunk 1, 'old error')
    resolveDelayedResyncSnapshot({
      notModified: false,
      snapshot: makeSnapshot(2, { sources: [oldFailedSrc] }),
      etag: 'W/"v2"',
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      error: 'new error',
    });
  });

  it('keeps extracting state when higher-revision (version: 3) pre-resume cached snapshot arrives with failed while listSources returns extracting [M2]', async () => {
    const failedSrc = makeSource({
      id: 'src-1',
      status: 'failed',
      current_chunk: 2,
      chunk_count: 4,
      error: 'old failure',
    });
    const extractingSrc = makeSource({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      chunk_count: 4,
      error: undefined,
    });

    let snapCall = 0;
    const getSnapshotMock = vi.fn(async (): Promise<SnapshotResult> => {
      snapCall += 1;
      if (snapCall === 1) {
        return {
          notModified: false,
          snapshot: makeSnapshot(2, { sources: [failedSrc] }),
          etag: 'W/"v2"',
        };
      }
      // Higher-revision graph snapshot cached before resume still carries failedSrc
      return {
        notModified: false,
        snapshot: makeSnapshot(3, { sources: [failedSrc] }),
        etag: 'W/"v3"',
      };
    });

    const listSourcesMock = vi
      .fn<WorkbenchApiClient['listSources']>()
      .mockResolvedValueOnce([failedSrc]) // selectCase
      .mockResolvedValue([extractingSrc]); // post-resume listSources

    const { api, streams } = createMockApi({
      getSnapshot: getSnapshotMock,
      listSources: listSourcesMock,
    });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.version).toBe(2);
    expect(store.getState().snapshot?.sources[0]?.status).toBe('failed');

    // Resume source, then SSE delivers extracting
    await store.getState().resumeSource('src-1');
    streams[0]!.emitEvent({
      id: 'g1:60',
      event: 'source.progress',
      data: {
        stage: null,
        source_id: 'src-1',
        status: 'extracting',
        current_chunk: 1,
        chunk_count: 4,
        error: null,
      },
    });
    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      error: undefined,
    });

    // Higher-revision (version: 3) graph.changed triggers snapshot refresh carrying cached failedSrc
    streams[0]!.emitEvent({
      id: 'g1:61',
      event: 'graph.changed',
      data: { version: 3 },
    });
    await vi.waitFor(() => {
      expect(store.getState().snapshot?.version).toBe(3);
    });

    expect(store.getState().snapshot?.sources[0]).toMatchObject({
      id: 'src-1',
      status: 'extracting',
      current_chunk: 1,
      error: undefined,
    });
  });

  it('drops out-of-order listSources responses and keeps the pinned assessment from the newer listSources response [M2]', async () => {
    const tier1Src = makeSource({ id: 'src-1', status: 'committed', reliability_tier: 1, current_chunk: 4, tier_origin: 'pending' });
    const tier3Src = makeSource({ id: 'src-1', status: 'committed', reliability_tier: 3, current_chunk: 4 });

    let resolveOlderList!: (sources: Source[]) => void;
    let listCall = 0;
    const listSourcesMock = vi.fn(async (): Promise<Source[]> => {
      listCall += 1;
      if (listCall === 1) {
        return [tier1Src];
      }
      if (listCall === 2) {
        return new Promise<Source[]>((resolve) => {
          resolveOlderList = resolve;
        });
      }
      return [tier3Src];
    });

    const getSnapshotMock = vi.fn(async (): Promise<SnapshotResult> => ({
      notModified: false,
      // Cached snapshot still reports stale tier 1
      snapshot: makeSnapshot(2, { sources: [tier1Src] }),
      etag: 'W/"v2"',
    }));

    const { api } = createMockApi({
      getSnapshot: getSnapshotMock,
      listSources: listSourcesMock,
    });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.sources[0]?.reliability_tier).toBe(1);

    // The older read hangs while a newer read receives the pinned assessment.
    const olderRefresh = store.getState().refreshSources();
    await store.getState().refreshSources();
    expect(store.getState().snapshot?.sources[0]?.reliability_tier).toBe(3);

    // Older out-of-order listSources (#2) resolves with stale tier 1 -> must be dropped
    resolveOlderList([tier1Src]);
    await olderRefresh;
    expect(store.getState().snapshot?.sources[0]?.reliability_tier).toBe(3);
  });

  it('syncs updated source tier via listSources when SSE graph.changed commits a newer snapshot version [M2]', async () => {
    const tier2Src = makeSource({ id: 'src-1', status: 'extracting', reliability_tier: 2, current_chunk: 1, tier_origin: 'pending' });
    const tier1Src = makeSource({ id: 'src-1', status: 'committed', reliability_tier: 1, current_chunk: 4 });

    const snapV1 = makeSnapshot(1, { sources: [tier2Src] });
    snapV1.relations[0] = { ...snapV1.relations[0]!, best_source_tier: 2 };

    const snapV2 = makeSnapshot(2, { sources: [tier2Src] });
    snapV2.relations[0] = { ...snapV2.relations[0]!, best_source_tier: 1 };

    let snapCall = 0;
    const getSnapshotMock = vi.fn(async (): Promise<SnapshotResult> => {
      snapCall += 1;
      return {
        notModified: false,
        snapshot: snapCall === 1 ? snapV1 : snapV2,
        etag: `W/"v${snapCall === 1 ? 1 : 2}"`,
      };
    });

    let listCall = 0;
    const listSourcesMock = vi.fn(async (): Promise<Source[]> => {
      listCall += 1;
      return listCall === 1 ? [tier2Src] : [tier1Src];
    });

    const { api, streams } = createMockApi({
      getSnapshot: getSnapshotMock,
      listSources: listSourcesMock,
    });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.relations[0]?.best_source_tier).toBe(2);
    expect(store.getState().snapshot?.sources[0]?.reliability_tier).toBe(2);

    streams[0]!.emitEvent({
      id: 'g1:10',
      event: 'graph.changed',
      data: { version: 2 },
    });

    await vi.waitFor(() => {
      expect(store.getState().snapshot?.version).toBe(2);
      expect(store.getState().snapshot?.sources[0]?.reliability_tier).toBe(1);
    });

    expect(store.getState().snapshot?.relations[0]?.best_source_tier).toBe(1);
    expect(store.getState().snapshot?.sources[0]?.reliability_tier).toBe(1);
  });

  it('reconciles a remotely deleted source once, preserving active jobs and surviving selections [F1][F2][F4][F6]', async () => {
    const active = makeSource({ id: 'active', current_chunk: 3 });
    const removed = makeSource({ status: 'committed' });
    const base = makeSnapshot(1, { sources: [removed] });
    const survivingEntity = { ...base.entities[0]!, id: 'keep-entity' };
    const survivingFact = { ...base.relations[0]!, id: 'keep-fact' };
    base.entities.push(survivingEntity);
    base.relations.push(survivingFact);
    let snapshot = base;
    let listed = [removed, active];
    let receipts: SourceImport[] = [{ id: 'batch', name: '记录', created_at_ts: 0, items: [] }];
    let drafts: ImageDraft[] = [{ id: 'linked-draft', confirmed_source_id: removed.id,
      status: 'awaiting_review', expires_at_ts: 0, images: [], machine_text: '' }];
    const { api, streams } = createMockApi({
      getSnapshot: vi.fn(async () => ({ notModified: false, snapshot, etag: String(snapshot.version) })),
      listSources: vi.fn(async () => listed),
      listSourceImports: vi.fn(async () => receipts),
      listImageDrafts: vi.fn(async () => drafts),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const emit = () => streams[0]!.emitEvent({ event: 'graph.changed', data: { version: snapshot.version } });
    snapshot = { ...base, version: 2 };
    emit();
    await vi.waitFor(() => expect(api.listSources).toHaveBeenCalledTimes(2));
    expect(api.listImageDrafts).toHaveBeenCalledTimes(1);
    expect(api.listSourceImports).toHaveBeenCalledTimes(1);

    const asOfTs = 1690000000000;
    const filters = store.getState().filters;
    store.setState({
      asOfTs, selectedSourceId: removed.id, selectedEntityIds: ['e-1', 'keep-entity'],
      selectedRelationIds: ['f-1', 'keep-fact'], analysisHighlightedRelationIds: ['f-1', 'keep-fact'],
      activeReviewId: 'removed-review', inspectionTarget: { kind: 'entity', id: 'e-1' },
      pathQuery: { fromId: 'e-1', toId: 'keep-entity', includeHistory: true, includeHypotheses: false },
      evidenceByRelationId: { 'keep-fact': relationEvidence('keep-fact') },
    });
    snapshot = { ...base, version: 3, sources: [], relations: [survivingFact], entities: [survivingEntity] };
    listed = [active]; receipts = []; drafts = [];
    emit(); emit();
    await vi.waitFor(() => expect(store.getState().drafts).toEqual([]));
    const after = store.getState();
    expect(after).toMatchObject({ selectedSourceId: null, selectedEntityIds: ['keep-entity'],
      selectedRelationIds: ['keep-fact'], analysisHighlightedRelationIds: ['keep-fact'], activeReviewId: null,
      pathQuery: null, inspectionTarget: null, sourceImports: [], asOfTs: 1_700_000_000_000, evidenceByRelationId: {} });
    expect(after.filters).toBe(filters);
    expect(after.snapshot?.sources).toEqual([active]);
    expect(api.listSourceImports).toHaveBeenCalledTimes(2);
    expect(api.listImageDrafts).toHaveBeenCalledTimes(2);
    // A delayed context frame cannot restore a highlight for a removed fact.
    after.setAnalysisHighlightedRelationIds(['f-1', 'keep-fact']);
    expect(store.getState().analysisHighlightedRelationIds).toEqual(['keep-fact']);
  });

  it('holds the delete response version floor and rejects a late completion after A→B→A [F1][M2]', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    let complete!: (value: { version: number }) => void;
    vi.mocked(api.deleteSource).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const oldRequest = store.getState().deleteSource('case-1', 'src-1', 1);
    await store.getState().selectCase(null);
    await store.getState().selectCase('case-1');
    store.getState().selectSource('src-1');
    const before = store.getState();
    complete({ version: 2 });
    expect(await oldRequest).toBe(false);
    expect(store.getState()).toBe(before);
    vi.mocked(api.deleteSource).mockResolvedValueOnce({ version: 5 });
    vi.mocked(api.getSnapshot)
      .mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(2), etag: '2' })
      .mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(5, { sources: [] }), etag: '5' });
    vi.mocked(api.listSources).mockResolvedValue([]);
    expect(await store.getState().deleteSource('case-1', 'src-1', 1)).toBe(true);
    expect(store.getState()).toMatchObject({ selectedSourceId: null, snapshot: { version: 5, sources: [] } });
    expect(api.deleteSource).toHaveBeenCalledTimes(2);
  });

  it('invalidates a stale deletion confirmation before refreshing the snapshot [F1][M2]', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    store.getState().selectSource('src-1');
    const onStale = vi.fn();
    expect(await store.getState().deleteSource('case-1', 'src-1', 0, undefined, onStale)).toBe(false);
    expect(api.deleteSource).not.toHaveBeenCalled();
    expect(onStale).not.toHaveBeenCalled();
    vi.mocked(api.deleteSource).mockRejectedValueOnce(new ApiError(409, 'stale_version', 'stale', { version: 3 }));
    vi.mocked(api.getSnapshot).mockImplementationOnce(async () => {
      expect(onStale).toHaveBeenCalledTimes(1);
      return { notModified: false, snapshot: makeSnapshot(3), etag: '3' };
    });
    expect(await store.getState().deleteSource('case-1', 'src-1', 1, ['f-1'], onStale)).toBe(false);
    expect(api.deleteSource).toHaveBeenCalledExactlyOnceWith('case-1', 'src-1', 1, ['f-1']);
    expect(store.getState()).toMatchObject({ snapshot: { version: 3 }, selectedSourceId: 'src-1' });
  });

  it.each(['source', 'objects'] as const)('retries snapshot_busy after a stale %s deletion [FE-03][F1][F2]', async (kind) => {
    vi.useFakeTimers();
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const deletion = kind === 'source' ? api.deleteSource : api.deleteObjects;
    vi.mocked(deletion).mockRejectedValueOnce(new ApiError(409, 'stale_version', 'stale', { version: 3 }));
    vi.mocked(api.getSnapshot)
      .mockRejectedValueOnce(new ApiError(503, 'snapshot_busy', 'Snapshot is updating'))
      .mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(3), etag: '3' });

    const result = kind === 'source'
      ? await store.getState().deleteSource('case-1', 'src-1', 1)
      : await store.getState().deleteObjects('case-1', { relation_ids: ['f-1'], expected_target_versions: { 'f-1': 1 } });
    expect(result).toBe(false);
    expect(store.getState().snapshot?.version).toBe(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(store.getState().snapshot?.version).toBe(3);
    expect(api.getSnapshot).toHaveBeenNthCalledWith(3, 'case-1', null, undefined, expect.any(AbortSignal));
  });

  it('rejects a deletion preview from a previous graph revision or case visit [F1][M2]', async () => {
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const preview = {
      version: 1, can_delete: true, blocked_reason: null, deleted_relation_ids: ['f-1'],
      retained_relation_ids: [], retainable_relation_ids: ['f-1'], deleted_entity_ids: [],
      affected_merge_ids: [], affected_review_ids: [],
    };
    let complete!: (value: typeof preview) => void;
    vi.mocked(api.previewSourceDeletion).mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const signal = new AbortController().signal;
    const request = () => store.getState().previewSourceDeletion('case-1', 'src-1', 1, signal);
    const oldVisit = request();
    await store.getState().selectCase(null);
    await store.getState().selectCase('case-1');
    complete(preview);
    expect(await oldVisit).toBeNull();
    const oldRevision = request();
    store.setState({ snapshot: makeSnapshot(2) });
    complete(preview);
    expect(await oldRevision).toBeNull();
    expect(await request()).toBeNull();
    expect(api.previewSourceDeletion).toHaveBeenCalledTimes(2);
  });

  it('patches a manual relation and its times with captured row versions [F2][F3][F4]', async () => {
    const baseline = makeSnapshot(1);
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    const create: CreateRelationRequest = {
      version: 1, from_entity: 'e-1', to_entity: 'e-2', relation_type: 'RELATED_TO', predicate: '关联',
      statement: '人工核实', modality: 'stated', verification_state: 'verified', valid_at_ts: 1_700_001_000_000,
    };
    const relation = makeRelation({ ...create, id: 'manual', origin: 'manual', version: 5 });
    vi.mocked(api.createRelation).mockResolvedValueOnce({ id: relation.id, version: 2 });
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      notModified: false, snapshot: { ...baseline, version: 2, relations: [relation] }, etag: '2',
    });
    await expect(store.getState().createRelation('case-1', create)).resolves.toEqual({ id: relation.id, version: 2 });
    expect(api.createRelation).toHaveBeenCalledExactlyOnceWith('case-1', create);
    expect(store.getState().relationsById[relation.id]).toEqual(relation);

    const patch = { statement: '人工核实后更新', confidence: null, version: 5 };
    const patched = { ...relation, statement: patch.statement, confidence: null, version: 6 };
    vi.mocked(api.patchRelation).mockResolvedValueOnce({ version: 3, decision_id: 'edit-1' });
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      notModified: false, snapshot: { ...baseline, version: 3, relations: [patched] }, etag: '3',
    });
    await expect(store.getState().patchRelation('case-1', relation.id, patch)).resolves.toEqual({ version: 3, decision_id: 'edit-1' });
    expect(api.patchRelation).toHaveBeenCalledExactlyOnceWith('case-1', relation.id, patch);
    expect(store.getState().relationsById[relation.id]).toEqual(patched);

    const times = { invalid_at_ts: null, version: 6 };
    const stale = new ApiError(409, 'stale_version', 'relation changed', { version: 40 });
    const readsBefore = vi.mocked(api.getSnapshot).mock.calls.length;
    vi.mocked(api.patchRelationTimes).mockRejectedValueOnce(stale);
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      notModified: false, snapshot: { ...baseline, version: 4, relations: [{ ...patched, version: 7 }] }, etag: '4',
    });
    await expect(store.getState().patchRelationTimes('case-1', relation.id, times)).rejects.toBe(stale);
    expect(api.patchRelationTimes).toHaveBeenCalledExactlyOnceWith('case-1', relation.id, times);
    expect(store.getState().relationsById[relation.id].version).toBe(7);
    expect(api.getSnapshot).toHaveBeenCalledTimes(readsBefore + 1);

    store.getState().setPreview(true);
    await expect(store.getState().createRelation('case-1', create)).resolves.toBeNull();
    await expect(store.getState().patchRelation('case-1', relation.id, patch)).resolves.toBeNull();
    await expect(store.getState().patchRelationTimes('case-1', relation.id, times)).resolves.toBeNull();
    expect(api.createRelation).toHaveBeenCalledTimes(1);
    expect(api.patchRelation).toHaveBeenCalledTimes(1);
    expect(api.patchRelationTimes).toHaveBeenCalledTimes(1);
  });

  it('accepts a deletion preview across unrelated revisions and prunes direct and cascaded references [F2][F4]', async () => {
    const baseline = makeSnapshot(1);
    const retained = { ...baseline.entities[0], id: 'e-2' };
    baseline.entities.push(retained);
    const hypothesis = makeRelation({ id: 'h-1', from_entity: 'e-1', to_entity: 'e-2', is_unsourced_hypothesis: true });
    baseline.relations.push(hypothesis);
    const { api } = createMockApi();
    const store = createWorkbenchStore(api);
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({ notModified: false, snapshot: baseline, etag: '1' });
    await store.getState().selectCase('case-1');
    const sourceEntry = { kind: 'source' as const, id: baseline.sources[0].id };
    store.setState({
      selectedEntityIds: ['e-1', retained.id], selectedRelationIds: ['f-1', hypothesis.id],
      analysisHighlightedRelationIds: ['f-1'], manuallyRevealedEntityIds: new Set(['e-1', retained.id]),
      inspectionTarget: { kind: 'relation', id: 'f-1' },
      inspectorHistoryBack: [sourceEntry, { kind: 'entity', id: 'e-1' }],
      inspectorHistoryForward: [{ kind: 'relation', id: hypothesis.id }],
    });
    const targets = { entity_ids: ['e-1'] };
    const preview: ObjectDeletionPreview = {
      can_delete: true, blocked_reason: null, version: 1,
      deleted_entity_ids: ['e-1'], deleted_relation_ids: ['f-1', hypothesis.id],
      affected_review_ids: [], affected_merge_ids: [],
      target_versions: { 'e-1': 1, 'f-1': 1, [hypothesis.id]: 1 },
    };
    let completePreview!: (result: ObjectDeletionPreview) => void;
    vi.mocked(api.previewObjectDeletion).mockImplementationOnce(() => new Promise(resolve => { completePreview = resolve; }));
    const signal = new AbortController().signal;
    const previewing = store.getState().previewObjectDeletion('case-1', targets, signal);
    store.setState({ snapshot: { ...baseline, version: 2 } });
    completePreview(preview);
    await expect(previewing).resolves.toEqual(preview);
    expect(api.previewObjectDeletion).toHaveBeenCalledExactlyOnceWith('case-1', targets, signal);
    const body = { ...targets, expected_target_versions: preview.target_versions };
    expect(await store.getState().deleteObjects('another-case', body)).toBe(false);
    expect(api.deleteObjects).not.toHaveBeenCalled();

    vi.mocked(api.deleteObjects).mockResolvedValueOnce({ version: 3 });
    vi.mocked(api.getSnapshot)
      .mockRejectedValueOnce(new ApiError(503, 'snapshot_busy', 'snapshot is not published yet'))
      .mockResolvedValueOnce({
        notModified: false, snapshot: { ...baseline, version: 3, entities: [retained], relations: [] }, etag: '3',
      });
    expect(await store.getState().deleteObjects('case-1', body)).toBe(true);
    expect(api.deleteObjects).toHaveBeenCalledExactlyOnceWith('case-1', body);
    expect(store.getState().snapshot?.version).toBe(2);
    await store.getState().refreshSnapshot(true);
    expect(store.getState()).toMatchObject({
      selectedEntityIds: [retained.id], selectedRelationIds: [],
      inspectionTarget: null, analysisHighlightedRelationIds: [], manuallyRevealedEntityIds: new Set([retained.id]),
      inspectorHistoryBack: [sourceEntry], inspectorHistoryForward: [],
      snapshot: { version: 3, sources: baseline.sources },
    });
    expect(store.getState().toasts).toContainEqual(expect.objectContaining({
      level: 'success', text: '已永久删除所选图谱对象',
    }));
  });

  it('batches mixed visibility with returned CAS versions and stops after a conflict [F2][M2]', async () => {
    const { api } = createMockApi();
    const initial = makeSnapshot(1);
    const entities = Array.from({ length: 401 }, (_, i) => ({ ...initial.entities[0], id: `entity-${i}` }));
    const relations = Array.from({ length: 201 }, (_, i) => ({ ...initial.relations[0], id: `fact-${i}` }));
    let snapshot = { ...initial, entities, relations };
    vi.mocked(api.getSnapshot).mockImplementation(async () => ({ notModified: false, snapshot, etag: null }));
    vi.mocked(api.updateVisibility)
      .mockImplementationOnce(async (_caseId, body) => {
        const entityIds = new Set(body.entities?.map(row => row.id));
        const relationIds = new Set(body.relations?.map(row => row.id));
        snapshot = { ...snapshot, version: 2, entities: entities.map(entity => ({ ...entity, hidden: entityIds.has(entity.id) })),
          relations: relations.map(fact => ({ ...fact, hidden: relationIds.has(fact.id) })) };
        return { version: 2 };
      })
      .mockRejectedValueOnce(new ApiError(409, 'stale_version', 'stale'));
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const request = {
      version: 1, entities: entities.map(({ id }) => ({ id, hidden: true })), relations: relations.map(({ id }) => ({ id, hidden: true })),
    };
    expect(await store.getState().updateVisibility('case-1', request)).toBe(400);
    expect(vi.mocked(api.updateVisibility).mock.calls.map(([, body]) =>
      [body.version, body.entities?.length, body.relations?.length])).toEqual([[1, 200, 200], [2, 200, 1]]);
    expect(store.getState().snapshot?.version).toBe(2);
    expect(store.getState().entityById['entity-0'].hidden).toBe(true);
    expect(store.getState().entityById['entity-200'].hidden).toBe(false);
    store.getState().setPreview(true);
    expect(await store.getState().updateVisibility('case-1', { ...request, version: 2 })).toBe(0);
    expect(api.updateVisibility).toHaveBeenCalledTimes(2);
  });

  it('drains queued pendingSourcesRefresh when a superseded coalesced listSources resolves [M2]', async () => {
    const staleV2Src = makeSource({ id: 'src-1', status: 'committed', reliability_tier: 3, current_chunk: 4 });
    const uncoalescedV2Src = makeSource({ id: 'src-1', status: 'committed', reliability_tier: 2, current_chunk: 4 });
    const queuedV3Src = makeSource({ id: 'src-1', status: 'committed', reliability_tier: 1, current_chunk: 4 });

    let listCall = 0;
    let resolveStalledCoalesced!: (sources: Source[]) => void;
    const listSourcesMock = vi.fn(async (): Promise<Source[]> => {
      listCall += 1;
      if (listCall === 1) {
        return [staleV2Src];
      }
      if (listCall === 2) {
        return new Promise<Source[]>((resolve) => {
          resolveStalledCoalesced = resolve;
        });
      }
      if (listCall === 3) {
        return [uncoalescedV2Src];
      }
      return [queuedV3Src];
    });

    const getSnapshotMock = vi.fn(async (): Promise<SnapshotResult> => ({
      notModified: false,
      snapshot: makeSnapshot(2, { sources: [staleV2Src] }),
      etag: 'W/"v2"',
    }));

    const { api } = createMockApi({
      getSnapshot: getSnapshotMock,
      listSources: listSourcesMock,
    });
    const store = createWorkbenchStore(api);

    await store.getState().selectCase('case-1');
    expect(store.getState().snapshot?.sources[0]?.reliability_tier).toBe(3);

    // 1. Start v2 coalesced refreshSources whose listSources promise is deferred.
    const stalledCoalesced = store.getState().refreshSources({ coalesce: true });

    // 2. While stalled, run a separate uncoalesced refreshSources() that commits (reliability_tier: 2).
    await store.getState().refreshSources();
    expect(store.getState().snapshot?.sources[0]?.reliability_tier).toBe(2);

    // 3. Queue a v3 coalesced refreshSources (sets pendingSourcesRefresh = true).
    await store.getState().refreshSources({ coalesce: true });
    expect(listSourcesMock).toHaveBeenCalledTimes(3);

    // 4. Resolve the stalled v2 coalesced listSources -> must discard stale payload AND drain queued v3.
    resolveStalledCoalesced([staleV2Src]);
    await stalledCoalesced;

    expect(listSourcesMock).toHaveBeenCalledTimes(4);
    expect(store.getState().snapshot?.sources[0]?.reliability_tier).toBe(1);
  });

  it('maintains memoized O(1) derived lookup indexes on snapshot updates and clears on case switch [Arch]', async () => {
    const snapV1 = makeSnapshot(1, {
      entities: [
        makeEntity({ id: 'e-1', name: 'Alice' }),
        makeEntity({ id: 'e-2', name: 'Acme', type: 'Organization' }),
      ],
      relations: [
        makeRelation({ id: 'f-1', from_entity: 'e-1', to_entity: 'e-2', relation_type: 'AFFILIATED_WITH',
          open_review_ids: ['c-1'], has_open_conflict: true, best_source_tier: 1 }),
        makeRelation({ id: 'f-self', from_entity: 'e-1', to_entity: 'e-1', raw_to_entity: 'e-3' }),
      ],
      reviews: [makeReview({ id: 'c-1', conflict_relation_ids: ['f-1', 'f-self'] })],
    });

    const { api, streams } = createMockApi({
      getSnapshot: vi.fn(async () => ({
        notModified: false,
        snapshot: snapV1,
        etag: 'W/"v1"',
      })),
    });
    const store = createWorkbenchStore(api);

    expect(store.getState().entityById).toEqual({});
    await store.getState().selectCase('case-1');

    const state1 = store.getState();
    expect(state1.entityById['e-1']?.name).toBe('Alice');
    expect(state1.entityById['e-2']?.name).toBe('Acme');
    expect(state1.relationsById['f-1']?.relation_type).toBe('AFFILIATED_WITH');
    expect(state1.sourceById['src-1']?.status).toBe('extracting');
    expect(state1.reviewsById['c-1']?.status).toBe('open');
    expect(state1.relationsByEntityId['e-1']?.map((f) => f.id)).toEqual(['f-1', 'f-self']);
    expect(state1.relationsByEntityId['e-2']?.map((f) => f.id)).toEqual(['f-1']);

    // source.progress updates sourceById while preserving unchanged index references
    const prevEntityMap = state1.entityById;
    const prevFactMap = state1.relationsById;
    const prevFactsByEntity = state1.relationsByEntityId;
    streams[0]!.emitEvent({
      id: 'g1:10',
      event: 'source.progress',
      data: {
        stage: null,
        error: null,
        source_id: 'src-1',
        status: 'committed',
        current_chunk: 4,
        chunk_count: 4,
      },
    });
    const state2 = store.getState();
    expect(state2.sourceById['src-1']?.status).toBe('committed');
    expect(state2.entityById).toBe(prevEntityMap);
    expect(state2.relationsById).toBe(prevFactMap);
    expect(state2.relationsByEntityId).toBe(prevFactsByEntity);
  });

  it('[F2] validates the selected roots and commits one merge without moving the camera or changing the graph controls', async () => {
    const entities = [
      makeEntity({ id: 'a', type: 'Person' }),
      makeEntity({ id: 'b', type: 'Person', origin: 'manual_linked', display_name: '保留显示名' }),
      makeEntity({ id: 'c', type: 'Person' }),
    ];
    let published = makeSnapshot(1, { entities });
    let finishMerge!: () => void;
    const mergeEntities = vi.fn<WorkbenchApiClient['mergeEntities']>(async () => {
      await new Promise<void>(resolve => { finishMerge = resolve; });
      published = { ...published, version: 2, entities: [entities[1]] };
      return { version: published.version };
    });
    const { api } = createMockApi({
      mergeEntities,
      getSnapshot: vi.fn(async () => ({ notModified: false, snapshot: published, etag: null })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const state = store.getState();
    const body = { canonical_id: 'b', alias_ids: ['a', 'c'], version: 1 };
    state.setSelection(['a', 'b', 'c'], ['f-1']);
    await expect(state.mergeEntities('case-1', body)).resolves.toBe(false);
    state.setSelection(['a', 'b', 'c'], []);
    await expect(state.mergeEntities('case-2', body)).resolves.toBe(false);
    await expect(state.mergeEntities('case-1', { ...body, version: 0 })).resolves.toBe(false);
    await expect(state.mergeEntities('case-1', { ...body, alias_ids: ['a', 'a'] })).resolves.toBe(false);
    await expect(state.mergeEntities('case-1', { ...body, canonical_id: 'a', alias_ids: ['b', 'c'] })).resolves.toBe(false);
    expect(mergeEntities).not.toHaveBeenCalled();
    state.setAsOfTs(1_700_000_000_000);
    state.setFilters({ showHistory: false });
    const { asOfTs, filters, localPositions } = store.getState();

    const result = state.mergeEntities('case-1', body);
    await expect(state.mergeEntities('case-1', body)).resolves.toBe(false);
    finishMerge();
    await expect(result).resolves.toBe(true);
    await expect(state.mergeEntities('case-1', body)).resolves.toBe(false);
    expect(mergeEntities).toHaveBeenCalledExactlyOnceWith('case-1', body);
    expect(store.getState()).toMatchObject({
      selectedEntityIds: ['b'], inspectionTarget: { kind: 'entity', id: 'b' }, inspectorFocus: null,
      asOfTs, filters, localPositions,
    });
    expect(store.getState().entityById.b.display_name).toBe('保留显示名');
  });

  it('[F2][F3] clamps the cursor when a merge removes the latest visible event', async () => {
    const firstSeen = 1_700_000_000_000;
    const latest = firstSeen + 60_000;
    const primary = makeEntity({ id: 'primary', first_seen_ts: firstSeen });
    const alias = makeEntity({ id: 'alias', first_seen_ts: latest });
    const outside = makeEntity({ id: 'outside', first_seen_ts: firstSeen });
    const hiddenHistory = makeRelation({
      id: 'hidden-history', from_entity: alias.id, to_entity: outside.id,
      hidden: true, display_valid_at_ts: firstSeen, invalid_at_ts: latest,
    });
    let snapshot = makeSnapshot(1, { entities: [primary, alias, outside], relations: [hiddenHistory], sources: [] });
    const { api } = createMockApi({
      listSources: vi.fn().mockResolvedValue([]),
      getSnapshot: vi.fn(async () => ({ notModified: false, snapshot, etag: null })),
      mergeEntities: vi.fn(async () => {
        snapshot = { ...snapshot, version: 2, entities: [primary, outside],
          relations: [{ ...hiddenHistory, from_entity: primary.id }] };
        return { version: snapshot.version };
      }),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase(snapshot.case.id);
    expect(store.getState().asOfTs).toBe(latest);
    store.getState().setSelection([primary.id, alias.id], []);
    await expect(store.getState().mergeEntities(snapshot.case.id, {
      canonical_id: primary.id, alias_ids: [alias.id], version: 1,
    })).resolves.toBe(true);
    expect(store.getState()).toMatchObject({ asOfTs: firstSeen, snapshot: { version: 2 } });
    expect(store.getState().relationsById[hiddenHistory.id].invalid_at_ts).toBe(latest);
  });

  it.each(['selection', 'navigation', 'case'] as const)('[F2] leaves later %s in place after a merge', async change => {
    const entities = ['a', 'b', 'c', 'later'].map(id => makeEntity({ id, type: 'Person' }));
    let published = makeSnapshot(1, { entities });
    let finishMerge!: () => void;
    const { api } = createMockApi({
      mergeEntities: vi.fn(async () => {
        await new Promise<void>(resolve => { finishMerge = resolve; });
        published = { ...published, version: 2, entities: [entities[0], entities[3]] };
        return { version: published.version };
      }),
      getSnapshot: vi.fn(async caseId => ({
        notModified: false,
        snapshot: caseId === 'case-1' ? published : makeSnapshot(1, { case: makeCaseInfo(caseId), entities }),
        etag: null,
      })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const state = store.getState();
    state.setSelection(['a', 'b', 'c'], []);
    const result = state.mergeEntities('case-1', { canonical_id: 'a', alias_ids: ['b', 'c'], version: 1 });
    if (change === 'navigation') state.navigateInspector({ kind: 'entity', id: 'later' });
    if (change === 'selection') state.setSelection(['later'], [], true);
    if (change === 'case') await state.selectCase('case-2');
    finishMerge();
    await expect(result).resolves.toBe(change !== 'case');
    expect(store.getState().inspectionTarget).toEqual(change === 'navigation' ? { kind: 'entity', id: 'later' } : null);
    if (change === 'selection') expect(store.getState().selectedEntityIds).toEqual(['later']);
    if (change === 'case') expect(store.getState().activeCaseId).toBe('case-2');
  });

  it('[F2] refreshes once after an uncertain merge and accepts a new confirmation at the same revision', async () => {
    const entities = ['a', 'b', 'c'].map(id => makeEntity({ id, type: 'Person' }));
    const snapshot = makeSnapshot(1, { entities });
    let published = snapshot;
    const { api } = createMockApi({
      mergeEntities: vi.fn<WorkbenchApiClient['mergeEntities']>(async () => {
        published = { ...snapshot, version: 2, entities: [entities[0]] };
        return { version: 2 };
      }).mockRejectedValueOnce(new TypeError('connection dropped before the write')),
      getSnapshot: vi.fn(async () => ({ notModified: false, snapshot: published, etag: null })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const state = store.getState();
    state.setSelection(['a', 'b', 'c'], []);
    const body = { canonical_id: 'a', alias_ids: ['b', 'c'], version: 1 };
    vi.mocked(api.getSnapshot).mockClear();
    await expect(state.mergeEntities('case-1', body)).rejects.toThrow('Merge outcome is unknown');
    expect(api.getSnapshot).toHaveBeenCalledExactlyOnceWith('case-1', null, undefined, expect.any(AbortSignal));
    expect(api.mergeEntities).toHaveBeenCalledExactlyOnceWith('case-1', body);
    expect(store.getState().snapshot?.version).toBe(1);
    expect(store.getState().selectedEntityIds).toEqual(['a', 'b', 'c']);

    await expect(state.mergeEntities('case-1', body)).resolves.toBe(true);
    expect(api.mergeEntities).toHaveBeenCalledTimes(2);
    expect(api.mergeEntities).toHaveBeenLastCalledWith('case-1', body);
    expect(store.getState().snapshot?.version).toBe(2);
    expect(store.getState().selectedEntityIds).toEqual(['a']);
  });

  it('[F2] rereads a lagging snapshot after an acknowledged merge and keeps the old write blocked', async () => {
    const entities = ['a', 'b', 'c'].map(id => makeEntity({ id, type: 'Person' }));
    let published = makeSnapshot(1, { entities });
    const { api } = createMockApi({
      mergeEntities: vi.fn(async () => ({ version: 2 })),
      getSnapshot: vi.fn(async () => ({ notModified: false, snapshot: published, etag: null })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const state = store.getState();
    state.setSelection(['a', 'b', 'c'], []);
    const body = { canonical_id: 'a', alias_ids: ['b', 'c'], version: 1 };
    await expect(state.mergeEntities('case-1', body)).resolves.toBe(true);
    expect(store.getState().snapshot?.version).toBe(1);

    state.setSelection(['a', 'b', 'c'], []);
    published = { ...published, version: 2, entities: [entities[0]] };
    vi.mocked(api.getSnapshot).mockClear();
    await expect(state.mergeEntities('case-1', body)).rejects.toMatchObject({
      status: 409, code: 'stale_version', details: { version: 2 },
    });
    expect(api.getSnapshot).toHaveBeenCalledExactlyOnceWith('case-1', null, undefined, expect.any(AbortSignal));
    expect(api.mergeEntities).toHaveBeenCalledExactlyOnceWith('case-1', body);
    expect(store.getState().snapshot?.version).toBe(2);
    await state.selectCase(null);
  });

  it('executes renameEntity and splitMerge in live mode and blocks in fixture mode [F2]', async () => {
    let published = makeSnapshot(1);
    let lagging: Snapshot | undefined;
    const getSnapshot = vi.fn(async (): Promise<SnapshotResult> => {
      const snapshot = lagging ?? published;
      lagging = undefined;
      return { notModified: false, snapshot, etag: `v${snapshot.version}` };
    });
    const patchEntityOverlayMock = vi.fn<WorkbenchApiClient['patchEntityOverlay']>(async (_, __, body) => {
      lagging = { ...published, version: published.version + 1 };
      published = {
        ...published,
        version: published.version + 2,
        entities: [{ ...published.entities[0], display_name: body.display_name ?? null }],
      };
      return { version: published.version };
    });
    const splitMergeMock = vi.fn(async () => ({ version: 6 }));
    const { api } = createMockApi({
      getSnapshot,
      patchEntityOverlay: patchEntityOverlayMock,
      splitMerge: splitMergeMock,
    });
    const store = createWorkbenchStore(api);

    await store.getState().bootstrap({ selectDefaultCase: true });

    await expect(store.getState().renameEntity('other-case', 'e-1', '误改')).resolves.toBe(false);
    await expect(store.getState().renameEntity('case-1', 'missing', '误改')).resolves.toBe(false);
    await expect(store.getState().renameEntity('case-1', 'e-1', '   ')).resolves.toBe(false);
    expect(patchEntityOverlayMock).not.toHaveBeenCalled();
    const renamed = await store.getState().renameEntity('case-1', 'e-1', '  小爱  ');
    expect(renamed).toBe(true);
    expect(patchEntityOverlayMock).toHaveBeenCalledWith('case-1', 'e-1', {
      display_name: '小爱',
      version: 1,
    });
    expect(getSnapshot).toHaveBeenCalledTimes(3);
    expect(store.getState().snapshot?.version).toBe(3);
    expect(store.getState().entityById['e-1'].display_name).toBe('小爱');
    expect(store.getState().toasts.at(-1)?.text).toBe('已更新显示名称');

    const cleared = await store.getState().renameEntity('case-1', 'e-1', 'Alice');
    expect(cleared).toBe(true);
    expect(patchEntityOverlayMock).toHaveBeenLastCalledWith('case-1', 'e-1', {
      display_name: null,
      version: 3,
    });

    const splitOk = await store.getState().splitMerge('merge-99');
    expect(splitOk).toBe(true);
    expect(splitMergeMock).toHaveBeenCalledWith('case-1', 'merge-99', {
      version: 5,
    });
    expect(store.getState().toasts.at(-1)?.text).toBe('已拆分实体');

    // Fixture mode blocks mutations with localized warning toast without calling client
    const fixtureApi = createMockApi({
      getHealth: vi.fn<WorkbenchApiClient['getHealth']>(async () => ({
        status: 'ok', app_mode: 'fixture', auth_required: false,
      })),
      patchEntityOverlay: vi.fn(async () => ({ version: 2 })),
      splitMerge: vi.fn(async () => ({ version: 2 })),
    });
    const fixtureStore = createWorkbenchStore(fixtureApi.api);
    await fixtureStore.getState().bootstrap({ selectDefaultCase: true });

    expect(await fixtureStore.getState().renameEntity('case-1', 'e-1', '测试')).toBe(false);
    expect(await fixtureStore.getState().splitMerge('merge-1')).toBe(false);
    expect(fixtureApi.api.patchEntityOverlay).not.toHaveBeenCalled();
    expect(fixtureApi.api.splitMerge).not.toHaveBeenCalled();
    expect(fixtureStore.getState().toasts.at(-1)?.text).toBe(
      zhCN.errors.fixture_read_only,
    );
  });

  it('refreshes auxiliary state on first live hello at the same graph version [F1][F2]', async () => {
    const draft: ImageDraft = { id: 'draft-1', status: 'awaiting_review', images: [], machine_text: '', expires_at_ts: 1700010000000 };
    const initialBrief = { version: 1, text: '初始案情', updated_at_ts: 1700000000000 };
    const updatedBrief = { version: 2, text: '最新案情', updated_at_ts: 1700002000000 };
    const updatedImport: SourceImport = { id: 'import-1', name: '最新导入', items: [], created_at_ts: 1700002000000 };
    const { api, streams } = createMockApi();
    vi.mocked(api.listImageDrafts).mockResolvedValueOnce([]).mockResolvedValueOnce([draft]);
    vi.mocked(api.listSourceImports).mockResolvedValueOnce([]).mockResolvedValueOnce([updatedImport]);
    vi.mocked(api.listSources).mockResolvedValueOnce([makeSource()]).mockResolvedValueOnce([makeSource({ status: 'committed' })]);
    vi.mocked(api.getCaseBrief).mockResolvedValueOnce(initialBrief).mockResolvedValueOnce(updatedBrief);
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState()).toMatchObject({ drafts: [], sourceImports: [], brief: initialBrief });

    streams[0].emitEvent({ event: 'hello', data: { version: 1, cursor: 'g1:0' } });
    await vi.waitFor(() => expect(store.getState()).toMatchObject({
      drafts: [draft], sourceImports: [updatedImport], brief: updatedBrief,
      snapshot: { version: 1, sources: [{ status: 'committed' }] },
    }));
    streams[0].emitEvent({ event: 'hello', data: { version: 1, cursor: 'g1:0' } });
    expect(api.getSnapshot).toHaveBeenCalledTimes(1);
    for (const read of [api.listImageDrafts, api.listSourceImports, api.listSources, api.getCaseBrief]) {
      expect(read).toHaveBeenCalledTimes(2);
    }
  });

  it('keeps a saved brief when a delayed first-hello read returns an older version [F1]', async () => {
    const initial = { version: 0, text: '', updated_at_ts: 0 };
    const { api, streams } = createMockApi();
    let finishHello!: (value: CaseBrief) => void;
    vi.mocked(api.getCaseBrief).mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => new Promise(resolve => { finishHello = resolve; }));
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState().brief).toEqual(initial);

    streams[0].emitEvent({ event: 'hello', data: { version: 1, cursor: 'g1:0' } });
    const saved = await store.getState().updateBrief('已保存的新案情');
    finishHello(initial);
    await Promise.resolve();
    expect(store.getState().brief).toEqual(saved);
  });

  it('applies the brief event directly and ignores older brief events and save responses [F1]', async () => {
    const current = { version: 3, text: '另一窗口的案情', updated_at_ts: 3 };
    const earlier = { version: 2, text: '旧案情', updated_at_ts: 2 };
    const { api, streams } = createMockApi();
    let finishSave!: (value: CaseBrief) => void;
    vi.mocked(api.updateCaseBrief).mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const saving = store.getState().updateBrief(earlier.text);

    streams[0].emitEvent({ event: 'case.brief_updated', data: current });
    streams[0].emitEvent({ event: 'case.brief_updated', data: earlier });
    finishSave(earlier);
    await saving;
    expect(store.getState().brief).toEqual(current);
    expect(api.getCaseBrief).toHaveBeenCalledTimes(1);
  });

  it('refreshes decisions on a normal remote graph revision once [M2]', async () => {
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const decision: DecisionRecord = {
      id: 'remote', case_id: 'case-1', object_type: 'review', object_id: 'c-1',
      action: 'adjudicate', actor: 'analyst', inputs: {}, before: null, after: null, note: null, caused_by_decision_id: null, undone_by_decision_id: null, undone: false, created_at_ts: 1, undo: { eligible: true, reason: null },
    };
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(2), etag: 'v2' });
    vi.mocked(api.listDecisions).mockResolvedValueOnce([decision]);
    const event = { event: 'graph.changed', data: { version: 2 } } as const;
    streams[0].emitEvent(event);
    await vi.waitFor(() => expect(store.getState()).toMatchObject({ snapshot: { version: 2 }, decisions: [decision] }));
    streams[0].emitEvent(event);
    expect(api.listDecisions).toHaveBeenCalledTimes(2);
  });

  it('excludes layout only on the workbench history reads [08]', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
    const { api, streams } = createMockApi();
    const { listDecisions: _mockedDecisions, ...rest } = api;
    const store = createWorkbenchStore(rest);
    await store.getState().selectCase('case-1');
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(2), etag: 'v2' });
    streams[0].emitEvent({ event: 'graph.changed', data: { version: 2 } });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await listDecisions('case-1');
    await listDecisions('case-1', { object_type: 'layout', object_id: 'case-1', action: 'relayout' });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/v1/cases/case-1/decisions?include_layout=false',
      '/api/v1/cases/case-1/decisions?include_layout=false',
      '/api/v1/cases/case-1/decisions',
      '/api/v1/cases/case-1/decisions?object_type=layout&object_id=case-1&action=relayout',
    ]);
    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('discards a delayed decision read when a newer graph revision supersedes it [M2]', async () => {
    const applied: DecisionRecord = {
      id: 'apply', case_id: 'case-1', object_type:  'relation', object_id: 'fact-1',
      action: 'edit_time', actor: 'analyst', inputs: {}, before: null, after: null, note: null, caused_by_decision_id: null, undone_by_decision_id: null, undone: false, created_at_ts: 1, undo: { eligible: true, reason: null },
    };
    const undone: DecisionRecord = { ...applied, undone: true, undo: { eligible: false, reason: 'already_undone' } };
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    let finishOldRead!: (values: DecisionRecord[]) => void;
    let finishNewSnapshot!: (value: SnapshotResult) => void;
    vi.mocked(api.listDecisions).mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }))
      .mockResolvedValueOnce([undone]);
    vi.mocked(api.getSnapshot)
      .mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(2), etag: 'v2' })
      .mockImplementationOnce(() => new Promise(resolve => { finishNewSnapshot = resolve; }));

    // A resync starts an audit read before the normal publication that supersedes it.
    streams[0].emitEvent({ event: 'resync', data: { version: 2, reason: 'queue_overflow' } });
    await vi.waitFor(() => expect(store.getState().snapshot?.version).toBe(2));
    streams[0].emitEvent({ event: 'graph.changed', data: { version: 3 } });
    finishOldRead([applied]);
    await Promise.resolve();
    expect(store.getState().decisions).toEqual([]);
    finishNewSnapshot({ notModified: false, snapshot: makeSnapshot(3), etag: 'v3' });
    await vi.waitFor(() => expect(store.getState()).toMatchObject({ snapshot: { version: 3 }, decisions: [undone] }));
    expect(api.listDecisions).toHaveBeenCalledTimes(3);
  });

  it('reuses the decision read when a graph event arrives before the local undo response [M2]', async () => {
    const { api, streams } = createMockApi();
    const v2: SnapshotResult = { notModified: false, snapshot: makeSnapshot(2), etag: 'v2' };
    let finishUndo!: (value: { version: number }) => void;
    vi.mocked(api.undoDecision).mockImplementationOnce(() => new Promise(resolve => { finishUndo = resolve; }));
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    vi.mocked(api.getSnapshot).mockResolvedValue(v2);

    const undoing = store.getState().undoDecision('decision-1');
    streams[0].emitEvent({ event: 'graph.changed', data: { version: 2 } });
    await vi.waitFor(() => expect(api.listDecisions).toHaveBeenCalledTimes(2));
    finishUndo({ version: 2 });
    await expect(undoing).resolves.toBe(true);
    expect(api.listDecisions).toHaveBeenCalledTimes(2);
  });

  it.each(['event first', 'event settled first', 'response first', 'event returned 304'])(
    'downloads the mutation snapshot once when %s [F2][08]', async ordering => {
      const { api, streams } = createMockApi();
      const read = vi.mocked(api.getSnapshot);
      read.mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(1), etag: 'v1' });
      const store = createWorkbenchStore(api);
      await store.getState().selectCase('case-1');
      read.mockClear();
      let completeRead!: (value: SnapshotResult) => void;
      const downloaded = vi.fn((): SnapshotResult => ({ notModified: false, snapshot: makeSnapshot(2), etag: 'v2' }));
      read.mockImplementationOnce(() => new Promise(resolve => { completeRead = resolve; }));
      read.mockImplementation(async (_caseId, etag) => etag === 'v2' ? { notModified: true, etag } : downloaded());
      let completeUndo!: (value: { version: number }) => void;
      vi.mocked(api.undoDecision).mockImplementationOnce(() => new Promise(resolve => { completeUndo = resolve; }));
      const undoing = store.getState().undoDecision('decision-1');
      const announce = () => streams[0].emitEvent({ event: 'graph.changed', data: { version: 2 } });

      if (ordering !== 'response first') announce();
      if (ordering === 'event settled first') {
        completeRead(downloaded());
        await vi.waitFor(() => expect(store.getState().snapshot?.version).toBe(2));
      }
      completeUndo({ version: 2 });
      await Promise.resolve();
      if (ordering === 'response first') announce();
      if (ordering === 'event returned 304') completeRead({ notModified: true, etag: 'v1' });
      else if (ordering !== 'event settled first') completeRead(downloaded());

      await expect(undoing).resolves.toBe(true);
      expect(store.getState().snapshot?.version).toBe(2);
      expect(downloaded).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(ordering === 'event returned 304' ? 2 : 1);
      if (ordering === 'event returned 304') {
        expect(read.mock.calls.map(([, etag]) => etag)).toEqual(['v1', null]);
      }
    },
  );

  it('discards the first hello auxiliary responses when the selected case changes [F1][F2]', async () => {
    const late: Array<() => void> = [];
    const delayed = <T,>(value: T) => new Promise<T>(resolve => late.push(() => resolve(value)));
    const { api, streams } = createMockApi({
      getSnapshot: vi.fn(async id => ({
        notModified: false, snapshot: makeSnapshot(1, { case: makeCaseInfo(id) }), etag: null,
      })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    vi.mocked(api.listSources).mockImplementationOnce(() => delayed([makeSource({ id: 'late' })]));
    vi.mocked(api.listImageDrafts).mockImplementationOnce(() => delayed([
      { id: 'late', status: 'awaiting_review', images: [], machine_text: '', expires_at_ts: 1700010000000 },
    ]));
    vi.mocked(api.listSourceImports).mockImplementationOnce(() => delayed([
      { id: 'late', name: '旧导入', created_at_ts: 1700010000000, items: [] },
    ]));
    vi.mocked(api.getCaseBrief).mockImplementationOnce(() => delayed({ version: 9, text: '旧案情', updated_at_ts: 1 }));
    streams[0].emitEvent({ event: 'hello', data: { version: 1, cursor: 'g1:0' } });
    expect(late).toHaveLength(4);
    await store.getState().selectCase('case-2');
    const { snapshot, sourceImports, drafts, brief } = store.getState();
    late.forEach(resolve => resolve());
    await Promise.resolve();
    expect(store.getState()).toMatchObject({ activeCaseId: 'case-2', snapshot, sourceImports, drafts, brief });
  });

  it('recovers a cold snapshot_busy through graph publication without leaving case loading [F2][F3]', async () => {
    vi.useFakeTimers();
    const busy = new ApiError(503, 'snapshot_busy', 'Snapshot is updating');
    const { api, streams } = createMockApi();
    vi.mocked(api.getSnapshot).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState()).toMatchObject({ loading: true, snapshot: null, toasts: [] });
    expect(streams).toHaveLength(1);
    streams[0].emitEvent({ event: 'hello', data: { version: 0, cursor: 'g1:0' } });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(api.getSnapshot).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({ loading: true, snapshot: null, toasts: [] });
    streams[0].emitEvent({ event: 'graph.changed', data: { version: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()).toMatchObject({
      activeCaseId: 'case-1', loading: false, snapshot: { version: 1 },
      asOfTs: 1700001000000, toasts: [],
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(api.getSnapshot).toHaveBeenCalledTimes(3);
  });

  it('ignores a cold recovery response and retry timer after switching cases [F2][F3]', async () => {
    vi.useFakeTimers();
    const { api, streams } = createMockApi({
      getSnapshot: vi.fn(async id => ({
        notModified: false, snapshot: makeSnapshot(1, { case: makeCaseInfo(id) }), etag: null,
      })),
    });
    let complete!: (value: SnapshotResult) => void;
    vi.mocked(api.getSnapshot)
      .mockRejectedValueOnce(new ApiError(503, 'snapshot_busy', 'Snapshot is updating'))
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    streams[0].emitEvent({ event: 'graph.changed', data: { version: 2 } });
    await store.getState().selectCase('case-2');
    complete({ notModified: false, snapshot: makeSnapshot(2), etag: null });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(store.getState()).toMatchObject({ activeCaseId: 'case-2', loading: false, snapshot: { case: { id: 'case-2' } } });
    expect(api.getSnapshot).toHaveBeenCalledTimes(3);
    expect(streams[0].closed).toBe(true);
  });

  it('bounds cold snapshot retries across unchanged hellos and stays subscribed after an auxiliary failure [F2][F3]', async () => {
    vi.useFakeTimers();
    const { api, streams } = createMockApi();
    vi.mocked(api.getCaseBrief).mockRejectedValueOnce(new TypeError('temporarily unavailable'));
    vi.mocked(api.getSnapshot).mockRejectedValue(new ApiError(503, 'snapshot_busy', 'Snapshot is updating'));
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState()).toMatchObject({ loading: true, snapshot: null, snapshotRecoverySources: [makeSource()] });
    for (let i = 0; i < 6; i += 1) {
      streams[0].emitEvent({ event: 'hello', data: { version: 1, cursor: 'g1:0' } });
      await vi.advanceTimersByTimeAsync(3_000);
    }
    expect(api.getSnapshot).toHaveBeenCalledTimes(5);
    expect(store.getState().toasts).toEqual([]);
    expect(streams[0].closed).toBe(false);
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(2), etag: null });
    streams[0].emitEvent({ event: 'graph.changed', data: { version: 2 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()).toMatchObject({ loading: false, snapshot: { version: 2 }, snapshotRecoverySources: null });
  });

  it('re-arms exhausted graph recovery once per reconnected stream [FE-01][F2]', async () => {
    vi.useFakeTimers();
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const stream = streams[0];
    const hello = { event: 'hello', data: { version: 2, cursor: 'g1:0' } } as const;
    const busy = new ApiError(503, 'snapshot_busy', 'Snapshot is updating');
    stream.emitEvent({ event: 'hello', data: { version: 1, cursor: 'g1:0' } });
    vi.mocked(api.getSnapshot).mockRejectedValue(busy);
    stream.emitEvent({ event: 'graph.changed', data: { version: 2 } });
    await vi.advanceTimersByTimeAsync(0);
    stream.emitError(new Error('stream ended'));
    stream.emitConnect();
    stream.emitEvent(hello);
    expect(api.getSnapshot).toHaveBeenCalledTimes(2); // Keep the scheduled retry.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.getSnapshot).toHaveBeenCalledTimes(5);
    stream.emitEvent(hello);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.getSnapshot).toHaveBeenCalledTimes(5);

    stream.emitError(new Error('stream ended'));
    stream.emitConnect();
    stream.emitEvent({ event: 'hello', data: { version: 1, cursor: 'g1:0' } }); // Replay may announce the older visible revision.
    expect(api.getSnapshot).toHaveBeenCalledTimes(6);
    stream.emitEvent(hello);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.getSnapshot).toHaveBeenCalledTimes(9);
    expect(store.getState().snapshot?.version).toBe(1);

    vi.mocked(api.getSnapshot).mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(2), etag: '2' });
    stream.emitError(new Error('stream ended'));
    stream.emitConnect();
    stream.emitEvent(hello);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().snapshot?.version).toBe(2);
    expect(api.getSnapshot).toHaveBeenCalledTimes(10);
  });

  it('retries a busy forced resync read at its announced graph revision [FE-01][F2]', async () => {
    vi.useFakeTimers();
    const { api, streams } = createMockApi();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    vi.mocked(api.getSnapshot)
      .mockRejectedValueOnce(new ApiError(503, 'snapshot_busy', 'Snapshot is updating'))
      .mockResolvedValueOnce({ notModified: false, snapshot: makeSnapshot(2), etag: '2' });

    streams[0].emitEvent({ event: 'resync', data: { version: 2, reason: 'queue_overflow' } });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(store.getState().snapshot?.version).toBe(2);
    expect(api.getSnapshot).toHaveBeenNthCalledWith(2, 'case-1', null, undefined, expect.any(AbortSignal));
    expect(api.getSnapshot).toHaveBeenNthCalledWith(3, 'case-1', null, undefined, expect.any(AbortSignal));
  });

  it('restores a legacy null cursor to the endpoint and reconciles source updates in and out of preview [FE-05][F3]', async () => {
    const { api } = createMockApi();
    window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ timelineTsByCase: { 'case-1': null } }));
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState().asOfTs).toBe(makeSnapshot(1).relations[0].display_valid_at_ts);
    const initial = makeSource();
    const later = makeSource({ id: 'src-2', reference_time_ts: 1_800_000_000_000 });
    vi.mocked(api.listSources).mockResolvedValueOnce([initial, later]);
    await store.getState().refreshSources();
    expect(store.getState()).toMatchObject({ asOfTs: later.reference_time_ts, snapshot: { version: 1 } });

    store.getState().setPreview(true);
    const historical = initial.reference_time_ts;
    store.getState().setAsOfTs(historical);
    const latest = makeSource({ id: 'src-3', reference_time_ts: 1_900_000_000_000 });
    vi.mocked(api.listSources).mockResolvedValueOnce([initial, later, latest]);
    await store.getState().refreshSources();
    expect(store.getState().asOfTs).toBe(historical);
    store.getState().setPreview(false);
    expect(store.getState().asOfTs).toBe(latest.reference_time_ts);
  });

  it('follows the old endpoint on publication and keeps a historical cursor with a pending count [F3]', async () => {
    const first = makeSnapshot(1);
    const oldEnd = first.relations[0].display_valid_at_ts;
    const addedRelation = (id: string, offset: number) =>
      makeRelation({ id, from_entity: 'e-1', to_entity: 'e-2', display_valid_at_ts: oldEnd + offset });
    const one = addedRelation('one', 100);
    const two = addedRelation('two', 200);
    const three = addedRelation('three', 300);
    const beforeCursor = addedRelation('before', -100);
    const second = makeSnapshot(2, { relations: [...first.relations, one] });
    const third = makeSnapshot(3, { relations: [...second.relations, beforeCursor, two] });
    const fourth = makeSnapshot(4, { relations: [...third.relations, three] });
    const { api } = createMockApi();
    for (const snapshot of [first, second, third, fourth]) {
      vi.mocked(api.getSnapshot).mockResolvedValueOnce({ notModified: false, snapshot, etag: String(snapshot.version) });
    }
    const store = createWorkbenchStore(api);
    await store.getState().selectCase(first.case.id);
    expect(store.getState().asOfTs).toBe(oldEnd);
    await store.getState().refreshSnapshot(true);
    expect(store.getState().asOfTs).toBe(one.display_valid_at_ts);
    expect(selectNewerRelationCounts(store.getState()).newerRelationCount).toBe(0);

    store.getState().jumpToAsOfTs(oldEnd);
    await store.getState().refreshSnapshot(true);
    expect(store.getState().asOfTs).toBe(oldEnd);
    expect(selectNewerRelationCounts(store.getState()).newerRelationCount).toBe(1);

    store.getState().setTimelineRange({ minTs: oldEnd - 50, maxTs: two.display_valid_at_ts });
    store.getState().jumpToAsOfTs(two.display_valid_at_ts);
    await store.getState().refreshSnapshot(true);
    expect(store.getState().asOfTs).toBe(two.display_valid_at_ts);
    expect(selectNewerRelationCounts(store.getState())).toEqual({
      newerRelationCount: 0, outOfRangeNewerRelationCount: 1,
    });
  });

  it.each([
    [1_699_999_999_000, 1_700_000_000_000],
    [1_700_000_500_000, 1_700_000_500_000],
    [1_700_002_000_000, 1_700_001_000_000],
  ])('restores saved cursor %d within the opened case span [F3]', async (saved, expected) => {
    const { api } = createMockApi();
    window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ timelineTsByCase: { 'case-1': saved } }));
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState().asOfTs).toBe(expected);
  });

  it.each([false, true])('follows the same visible timeline endpoint on open and refresh with showHidden=%s [F3]', async showHidden => {
    const initial = makeSnapshot(1);
    const visibleEnd = initial.relations[0].display_valid_at_ts;
    const hiddenEntity = makeEntity({ id: 'hidden', hidden: true, first_seen_ts: visibleEnd });
    initial.entities.push(hiddenEntity);
    initial.sources.push(makeSource({ id: 'failed', status: 'failed', reference_time_ts: visibleEnd + 1000 }));
    initial.relations.push(makeRelation({
      id: 'hidden-1', from_entity: 'e-1', to_entity: hiddenEntity.id, display_valid_at_ts: visibleEnd + 200,
    }));
    const next: Snapshot = { ...initial, version: 2, relations: [...initial.relations,
      makeRelation({ id: 'visible-2', from_entity: 'e-1', to_entity: 'e-2', display_valid_at_ts: visibleEnd + 100 }),
      makeRelation({ id: 'hidden-2', from_entity: 'e-1', to_entity: hiddenEntity.id, display_valid_at_ts: visibleEnd + 300 }),
    ] };
    const { api } = createMockApi({
      listSources: vi.fn().mockResolvedValue(initial.sources),
      getSnapshot: vi.fn().mockResolvedValueOnce({ notModified: false, snapshot: initial, etag: '1' })
        .mockResolvedValueOnce({ notModified: false, snapshot: next, etag: '2' }),
    });
    window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ filtersByCase: { [initial.case.id]: { showHidden } } }));
    const store = createWorkbenchStore(api);
    await store.getState().selectCase(initial.case.id);
    expect(store.getState().filters.hiddenObjects).toBe('fade');
    expect(store.getState().asOfTs).toBe(visibleEnd);
    await store.getState().refreshSnapshot(true);
    expect(store.getState().asOfTs).toBe(visibleEnd + 100);
    expect(selectNewerRelationCounts(store.getState()).newerRelationCount).toBe(0);
  });

  it('keeps a blank case cursor unset until there is a timeline event [F3]', async () => {
    const snapshot = makeSnapshot(1, { entities: [], relations: [], sources: [] });
    const { api } = createMockApi({
      listSources: vi.fn().mockResolvedValue([]),
      getSnapshot: vi.fn().mockResolvedValue({ notModified: false, snapshot, etag: null }),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase(snapshot.case.id);
    expect(store.getState().asOfTs).toBeNull();
    await store.getState().refreshSnapshot(true);
    expect(store.getState().asOfTs).toBeNull();
  });

  it('refreshes case brief on SSE resync and hello with newer version [F1-F6][08]', async () => {
    const initialBrief = { version: 1, text: '初始案情摘要', updated_at_ts: 1700001000000 };
    const resyncBrief = { version: 2, text: '重连后更新摘要', updated_at_ts: 1700002000000 };
    const helloBrief = { version: 3, text: 'hello 后更新摘要', updated_at_ts: 1700003000000 };

    const getCaseBriefMock = vi
      .fn<WorkbenchApiClient['getCaseBrief']>()
      .mockResolvedValueOnce(initialBrief)
      .mockResolvedValueOnce(resyncBrief)
      .mockResolvedValueOnce(helloBrief);

    const getSnapshotMock = vi
      .fn<WorkbenchApiClient['getSnapshot']>()
      .mockResolvedValueOnce({
        notModified: false,
        snapshot: makeSnapshot(1),
        etag: 'W/"v1"',
      })
      .mockResolvedValueOnce({
        notModified: false,
        snapshot: makeSnapshot(2),
        etag: 'W/"v2"',
      })
      .mockResolvedValueOnce({
        notModified: false,
        snapshot: makeSnapshot(3),
        etag: 'W/"v3"',
      });

    const { api, streams } = createMockApi({
      getCaseBrief: getCaseBriefMock,
      getSnapshot: getSnapshotMock,
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState().brief).toEqual(initialBrief);

    streams[0]!.emitEvent({
      id: 'g1:10',
      event: 'resync',
      data: { reason: 'queue_overflow', version: store.getState().snapshot!.version },
    });
    await vi.waitFor(() => {
      expect(getCaseBriefMock).toHaveBeenCalledTimes(2);
      expect(store.getState().brief).toEqual(resyncBrief);
    });
    expect(store.getState().snapshot?.version).toBe(2);

    streams[0]!.emitEvent({
      id: 'g1:11',
      event: 'hello',
      data: { version: 3, cursor: 'g1:11' },
    });
    await vi.waitFor(() => {
      expect(getCaseBriefMock).toHaveBeenCalledTimes(3);
      expect(store.getState().brief).toEqual(helloBrief);
    });
    expect(store.getState().snapshot?.version).toBe(3);
  });

  it('rebases disjoint deltas from two windows and preserves an overlapping draft until reapply [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, readLayout } = mockLayoutBackend();
    const first = createWorkbenchStore(api);
    const second = createWorkbenchStore(api);
    await Promise.all([first.getState().selectCase('case-1'), second.getState().selectCase('case-1')]);
    const firstMove = { 'e-1': { x: 300, y: 200 } };
    const secondMove = { 'e-2': { x: 700, y: 500 } };
    first.getState().updateLocalPositions(firstMove);
    await vi.advanceTimersByTimeAsync(300);
    second.getState().updateLocalPositions({ ...originalPositions, ...secondMove });
    await vi.advanceTimersByTimeAsync(300);
    expect(vi.mocked(api.patchLayout).mock.calls.map(([, body]) => body)).toEqual([
      { layout_version: 1, snapshot_version: 8, positions: firstMove, operation: 'move' },
      { layout_version: 1, snapshot_version: 8, positions: secondMove, operation: 'move' },
      { layout_version: 2, snapshot_version: 8, positions: secondMove, operation: 'move' },
    ]);
    expect(second.getState().localPositions).toEqual({ ...originalPositions, ...firstMove, ...secondMove });

    const overlapping = { 'e-2': { x: 900, y: 800 } };
    first.getState().updateLocalPositions(overlapping);
    await vi.advanceTimersByTimeAsync(300);
    expect(first.getState()).toMatchObject({
      layoutSaveStatus: 'conflict',
      localPositions: overlapping,
      snapshot: { version: 8, layout: { version: 3, positions: secondMove } },
    });
    expect(api.patchLayout).toHaveBeenCalledTimes(4);
    await first.getState().retryLayoutSave();
    expect(api.patchLayout).toHaveBeenCalledTimes(5);
    expect(readLayout('case-1').positions).toEqual({ ...originalPositions, ...firstMove, ...overlapping });
    expect(first.getState()).toMatchObject({ layoutSaveStatus: 'idle', canUndoLayout: true });
    expect(api.getSnapshot).toHaveBeenCalledTimes(2);
  });

  it('coalesces layout events, ignores old versions, and keeps graph evidence cached [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, streams, commit } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    await store.getState().loadEvidenceForRelation('f-1');
    const { evidenceByRelationId, evidenceCacheVersion } = store.getState();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getLayout).toHaveBeenCalledTimes(1);

    let resolveRead!: (layout: CaseLayoutState) => void;
    vi.mocked(api.getLayout).mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
    const two = commit('case-1', {
      layout_version: 1, snapshot_version: 8, positions: { 'e-1': { x: 350, y: 500 } }, operation: 'move',
    });
    const three = commit('case-1', {
      layout_version: 2, snapshot_version: 8, positions: { 'e-2': { x: 600, y: 900 } }, operation: 'align',
    });
    streams[0].emitEvent({ event: 'layout.changed', data: { layout_version: 2 } });
    streams[0].emitEvent({ event: 'layout.changed', data: { layout_version: 3 } });
    streams[0].emitEvent({ event: 'layout.changed', data: { layout_version: 3 } });
    expect(api.getLayout).toHaveBeenCalledTimes(2);
    resolveRead(two);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getLayout).toHaveBeenCalledTimes(3);
    streams[0].emitEvent({ event: 'layout.changed', data: { layout_version: 2 } });
    expect(api.getLayout).toHaveBeenCalledTimes(3);
    expect(store.getState()).toMatchObject({
      localPositions: three.positions, canUndoLayout: true, snapshot: { version: 8, layout: { version: 3 } },
    });

    streams[0].emitConnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getLayout).toHaveBeenCalledTimes(4);
    expect(api.getSnapshot).toHaveBeenCalledTimes(1);
    expect(api.getRelationEvidence).toHaveBeenCalledTimes(1);
    expect(store.getState().evidenceByRelationId).toBe(evidenceByRelationId);
    expect(store.getState().evidenceCacheVersion).toBe(evidenceCacheVersion);
  });

  it.each([false, true])('retries a failed layout read (newer notification: %s) [FE-04][F2]', async (newer) => {
    vi.useFakeTimers();
    const { api, streams, commit } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    await vi.advanceTimersByTimeAsync(0);
    let latest = commit('case-1', { layout_version: 1, snapshot_version: 8, positions: { 'e-1': { x: 350, y: 500 } }, operation: 'move' });
    vi.mocked(api.getLayout).mockRejectedValueOnce(new TypeError('connection lost'));
    streams[0].emitEvent({ event: 'layout.changed', data: { layout_version: 2 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().snapshot?.layout.version).toBe(1);

    if (newer) {
      latest = commit('case-1', { layout_version: 2, snapshot_version: 8, positions: { 'e-1': { x: 400, y: 500 } }, operation: 'move' });
      streams[0].emitEvent({ event: 'layout.changed', data: { layout_version: 3 } });
    }
    expect(api.getLayout).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.getLayout).toHaveBeenCalledTimes(3);
    expect(store.getState()).toMatchObject({ snapshot: { layout: { version: latest.version } }, localPositions: latest.positions });
  });

  it.each(['preview', 'detach', 'sign-out'] as const)('cancels layout read retries on %s [FE-04][F2]', async (exit) => {
    vi.useFakeTimers();
    const { api, streams } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(api.getLayout).mockRejectedValue(new TypeError('connection lost'));
    streams[0].emitEvent({ event: 'layout.changed', data: { layout_version: 2 } });
    await vi.advanceTimersByTimeAsync(0);
    if (exit === 'preview') store.getState().setPreview(true);
    else if (exit === 'detach') await store.getState().selectCase(null);
    else store.getState().resetSession();
    await vi.advanceTimersByTimeAsync(0);
    const readsAtExit = vi.mocked(api.getLayout).mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.getLayout).toHaveBeenCalledTimes(readsAtExit);
  });

  it('refreshes the graph only for a stale graph revision and preserves the layout CAS [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, graphVersions } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    graphVersions.set('case-1', 9);
    const positions = { 'e-1': { x: 234, y: 500 } };
    store.getState().updateLocalPositions(positions, { operation: 'relayout' });
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.mocked(api.patchLayout).mock.calls.map(([, body]) => body)).toEqual([
      { layout_version: 1, snapshot_version: 8, positions, operation: 'relayout' },
      { layout_version: 1, snapshot_version: 9, positions, operation: 'relayout' },
    ]);
    expect(api.getSnapshot).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({
      layoutSaveStatus: 'idle', snapshot: { version: 9, layout: { version: 2, positions } },
    });
  });

  it('checks for a new overlap when retrying a failed write before offering reapply [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, commit } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    vi.mocked(api.patchLayout).mockRejectedValueOnce(new TypeError('connection closed'));
    const draft = { 'e-1': { x: 900, y: 800 } };
    store.getState().updateLocalPositions(draft, { operation: 'align' });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()).toMatchObject({ layoutSaveStatus: 'failed', localPositions: draft });

    const remote = { 'e-1': { x: 600, y: 500 } };
    commit('case-1', { layout_version: 1, snapshot_version: 8, positions: remote, operation: 'move' });
    await store.getState().retryLayoutSave();
    expect(api.patchLayout).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({
      layoutSaveStatus: 'conflict', localPositions: draft, snapshot: { layout: { version: 2, positions: remote } },
    });
    await store.getState().retryLayoutSave();
    expect(api.patchLayout).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({ layoutSaveStatus: 'idle', localPositions: draft });
  });

  it('rejects a stale undo and hydrates the current undo slot without retrying it [F2][M2]', async () => {
    const { api, commit } = mockLayoutBackend();
    commit('case-1', { layout_version: 1, snapshot_version: 8, positions: { 'e-1': { x: 2, y: 4 } }, operation: 'move' });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    expect(store.getState().canUndoLayout).toBe(true);
    const latest = commit('case-1', {
      layout_version: 2, snapshot_version: 8, positions: { 'e-2': { x: 4, y: 8 } }, operation: 'align',
    });
    await store.getState().undoRelayout();

    expect(api.undoLayout).toHaveBeenCalledExactlyOnceWith('case-1', {
      layout_version: 2, decision_id: 'decision-2',
    }, expect.any(AbortSignal));
    expect(store.getState()).toMatchObject({
      localPositions: latest.positions, layoutSaveStatus: 'idle', canUndoLayout: true,
    });
    expect(api.getSnapshot).toHaveBeenCalledTimes(1);
  });

  it('refreshes undo eligibility when a merge hides the subject of a layout decision [F2][M2]', async () => {
    vi.useFakeTimers();
    const { api, commit, streams } = mockLayoutBackend();
    const saved = commit('case-1', { layout_version: 1, snapshot_version: 8,
      positions: { 'e-2': { x: 200, y: 400 } }, operation: 'move' });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().canUndoLayout).toBe(true);
    const snapshot = store.getState().snapshot!;
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      notModified: false,
      snapshot: { ...snapshot, version: 9, entities: snapshot.entities.filter(({ id }) => id !== 'e-2') },
      etag: 'W/"case-1-g9"',
    });
    vi.mocked(api.getLayout).mockResolvedValueOnce({ ...saved, undo_decision_id: null });
    streams[0].emitEvent({ event: 'graph.changed', data: { version: 9 } });
    await vi.advanceTimersByTimeAsync(0);

    expect(api.getLayout).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({
      canUndoLayout: false, localPositions: saved.positions, snapshot: { version: 9, layout: { version: 2 } },
    });
  });

  it('shows persisted coordinates in preview and resumes the pending edit on exit [F2][F3][M2]', async () => {
    vi.useFakeTimers();
    const { api, streams } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    await vi.advanceTimersByTimeAsync(0);
    let resolveRead!: (layout: CaseLayoutState) => void;
    vi.mocked(api.getLayout).mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
    streams[0].emitConnect();
    const readSignal = vi.mocked(api.getLayout).mock.calls.at(-1)?.[1];

    const positions = { 'e-1': { x: 310, y: 520 } };
    store.getState().updateLocalPositions(positions);
    store.getState().setPreview(true);
    expect(readSignal?.aborted).toBe(true);
    resolveRead({ version: 99, positions: {}, undo_decision_id: null });
    await vi.advanceTimersByTimeAsync(300);
    expect(api.patchLayout).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ localPositions: originalPositions, layoutSaveStatus: 'idle' });

    store.getState().setPreview(false);
    expect(store.getState().localPositions).toMatchObject(positions);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.patchLayout).toHaveBeenCalledTimes(1);
    expect(store.getState().snapshot?.layout.version).toBe(2);
  });

  it.each(['leave', 'sign-out', 'delete'] as const)('handles an editable drag queued before preview on %s [FE-02][F2]', async (exit) => {
    vi.useFakeTimers();
    const { api, streams, readLayout } = mockLayoutBackend();
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');
    const positions = { 'e-1': { x: 310, y: 520 } };
    store.getState().updateLocalPositions(positions);
    store.getState().setPreview(true);
    store.getState().updateLocalPositions({ 'e-1': { x: 20, y: 30 } });
    expect(api.patchLayout).not.toHaveBeenCalled();
    expect(store.getState().localPositions).toEqual(originalPositions);

    if (exit === 'leave') await store.getState().selectCase(null);
    else if (exit === 'sign-out') store.getState().resetSession();
    else streams[0].emitEvent({ event: 'case.deleted', data: {} });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.getState().activeCaseId).toBeNull();
    expect(api.patchLayout).toHaveBeenCalledTimes(exit === 'leave' ? 1 : 0);
    expect(readLayout('case-1').positions).toEqual(exit === 'leave' ? { ...originalPositions, ...positions } : originalPositions);
  });

  it('keeps official sample layout and one-step undo local to the open case [F2]', async () => {
    const snapshot = makeSnapshot(1, { case: { ...makeCaseInfo(), is_sample: true, read_only: true } });
    const { api } = createMockApi({
      getSnapshot: vi.fn<WorkbenchApiClient['getSnapshot']>(async () => ({ notModified: false, snapshot, etag: '1' })),
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase(snapshot.case.id);
    const positions = { 'e-1': { x: 250, y: 300 } };
    store.getState().updateLocalPositions(positions, { saveUndo: true });
    expect(store.getState()).toMatchObject({ localPositions: positions, canUndoLayout: true });
    await store.getState().undoRelayout();
    expect(store.getState()).toMatchObject({ localPositions: snapshot.layout.positions, canUndoLayout: false });
    store.getState().updateLocalPositions(positions, { saveUndo: true });
    await store.getState().selectCase(null);
    await store.getState().selectCase(snapshot.case.id);
    expect(store.getState().localPositions).toEqual(snapshot.layout.positions);
    expect(api.patchLayout).not.toHaveBeenCalled();
    expect(api.undoLayout).not.toHaveBeenCalled();
  });

  it('passes active snapshot_version to getRelationEvidence and refreshes snapshot on 409 stale_version [F1-F6][08]', async () => {
    const getRelationEvidenceMock = vi
      .fn<WorkbenchApiClient['getRelationEvidence']>()
      .mockRejectedValueOnce(new ApiError(409, 'stale_version', 'stale snapshot'))
      .mockResolvedValueOnce(relationEvidence('f-1'));

    const getSnapshotMock = vi
      .fn<WorkbenchApiClient['getSnapshot']>()
      .mockResolvedValueOnce({
        notModified: false,
        snapshot: makeSnapshot(4),
        etag: 'W/"v4"',
      })
      .mockResolvedValueOnce({
        notModified: false,
        snapshot: makeSnapshot(5),
        etag: 'W/"v5"',
      });

    const { api } = createMockApi({
      getRelationEvidence: getRelationEvidenceMock,
      getSnapshot: getSnapshotMock,
    });
    const store = createWorkbenchStore(api);
    await store.getState().selectCase('case-1');

    await store.getState().loadEvidenceForRelation('f-1');
    expect(getRelationEvidenceMock).toHaveBeenNthCalledWith(1, 'case-1', 'f-1', 4);
    await vi.waitFor(() => {
      expect(getSnapshotMock).toHaveBeenCalledTimes(2);
      expect(store.getState().snapshot?.version).toBe(5);
    });
    expect(getSnapshotMock).toHaveBeenLastCalledWith('case-1', null, undefined, expect.any(AbortSignal));
    expect(store.getState().toasts).toHaveLength(0);

    await store.getState().loadEvidenceForRelation('f-1');
    expect(getRelationEvidenceMock).toHaveBeenNthCalledWith(2, 'case-1', 'f-1', 5);
  });
});
