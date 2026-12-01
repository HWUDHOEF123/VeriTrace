import '@testing-library/jest-dom/vitest';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { toCaseSummary } from '../../api/__tests__/fixtures';
import { advanceAuthGeneration, getHealth } from '../../api/client';
import type { Entity, Relation, ReviewItem, Snapshot } from '../../api/types';
import { App } from '../../App';
import { GraphCanvas } from '../../canvas/GraphCanvas';
import { DEFAULT_FILTERS, useWorkbenchStore } from '../../store/workbenchStore';

vi.mock('../../api/client', async () => {
  const actual = await vi.importActual<typeof import('../../api/client')>(
    '../../api/client',
  );
  return {
    ...actual,
    cancelSource: vi.fn(),
    createSourceImport: vi.fn(), getSourceImport: vi.fn(),
    uploadSourceImportItem: vi.fn(), retrySourceImportItem: vi.fn(),
    extractExifCaptureTime: vi.fn(async () => null),
    getHealth: vi.fn(), patchCase: vi.fn(), updateCaseSettings: vi.fn(),
  };
});

vi.mock('../../canvas/GraphCanvas', () => ({ GraphCanvas: vi.fn(() => null) }));

export const firstSeen = 1_700_000_000_000;

export function makeEntity(fields: Pick<Entity, 'id' | 'name' | 'type'> & Partial<Entity>): Entity {
  return {
    display_name: null,
    unclassified: false,
    aliases: [],
    merged_ids: [],
    merged_members: [],
    summary: '',
    first_seen_ts: firstSeen,
    first_seen_override_ts: null,
    origin: 'graphiti',
    manual_notes: null,
    manual_created_at_ts: null,
    manual_metadata: null,
    hidden: false,
    ...fields,
  };
}

export function makeRelation(fields: Pick<Relation, 'id'> & Partial<Relation>): Relation {
  return {
    from_entity: 'ent-1',
    to_entity: 'ent-2',
    raw_from_entity: 'ent-1',
    raw_to_entity: 'ent-2',
    relation_type: 'RELATED_TO',
    predicate: '关联',
    statement: null,
    modality: 'stated',
    asserted_by: null,
    tags: [],
    valid_at_ts: firstSeen,
    valid_at_inferred: false,
    display_valid_at_ts: firstSeen,
    invalid_at_ts: null,
    verification_state: 'unverified',
    verification_origin: 'auto',
    confidence: null,
    confidence_origin: 'auto',
    origin: 'extracted',
    evidence_deleted: false,
    evidence_count: 0,
    has_synthetic_evidence: fields.evidences?.some(evidence => evidence.synthetic) ?? false,
    independent_origin_count: 0,
    best_source_tier: null,
    evidences: [],
    analyst_record: null,
    is_unsourced_hypothesis: false,
    derived_from: [],
    possible_duplicate_of: [],
    open_review_ids: [],
    has_open_conflict: false,
    has_open_timeline_proposal: false,
    hidden: false,
    version: 1,
    ...fields,
  };
}

function makeReview(fields: Pick<ReviewItem, 'id' | 'kind'> & Partial<ReviewItem>): ReviewItem {
  return {
    status: 'open',
    reason: '记录有分歧',
    resolution_note: null,
    created_at_ts: firstSeen,
    updated_at_ts: firstSeen,
    resolved_at_ts: null,
    version: 1,
    conflict_relation_ids: [],
    target_relation_id: null,
    trigger_relation_id: null,
    trigger_evidence_id: null,
    proposed_invalid_at_ts: null,
    suggested_winner_id: null,
    stale: false,
    stale_reason: null,
    ...fields,
  };
}

export function makeSnapshot(): Snapshot {
  return {
    schema_version: '2.1',
    case: {
      id: 'case-1',
      name: '示例调查案件',
      template: 'general',
      template_version: '1.1.0',
      timezone: 'Asia/Shanghai',
      read_only: false,
      is_sample: false,
      deletion_pending: false,
      settings: {
        thinking: { extraction: 'off', classification: 'low', qa_default: 'medium' },
        known_aliases: [],
      },
    },
    version: 3,
    entities: [
      makeEntity({ id: 'ent-1', name: '周宁', display_name: '周工', type: 'Person', aliases: ['小周', 'Ning'], summary: '项目负责人' }),
      makeEntity({ id: 'ent-2', name: '研究院', type: 'Organization', aliases: ['研究机构'], summary: '研究机构' }),
    ],
    relations: [
      makeRelation({
        id: 'rel-1', relation_type: 'LEADS', predicate: '负责', statement: '周宁负责研究院的项目',
        verification_state: 'verified', verification_origin: 'manual', best_source_tier: 1,
        has_open_conflict: true, open_review_ids: ['conf-1'],
      }),
      makeRelation({
        id: 'rel-2', relation_type: 'INVESTED_IN', predicate: '投资', statement: '某早期投资关系',
        invalid_at_ts: 1_710_000_000_000, best_source_tier: 2,
        has_open_timeline_proposal: true, open_review_ids: ['proposal-1'],
      }),
    ],
    reviews: [
      makeReview({ id: 'conf-1', kind: 'conflict', conflict_relation_ids: ['rel-1', 'rel-2'] }),
      makeReview({ id: 'proposal-1', kind: 'timeline_proposal', target_relation_id: 'rel-2' }),
      makeReview({ id: 'closed-1', kind: 'conflict', status: 'dismissed', resolved_at_ts: firstSeen }),
    ],
    sources: [
      {
        id: 'src-1', kind: 'document', title: '官方年报', source_type: 'official_filing',
        reliability_tier: 1, synthetic: false, reference_time_ts: firstSeen,
        status: 'committed', stage: null, current_chunk: 2, chunk_count: 2,
      },
      {
        id: 'src-2', kind: 'note', title: '中断笔录', source_type: 'analyst_note',
        reliability_tier: 2, synthetic: false, reference_time_ts: 1_700_100_000_000,
        status: 'partial', stage: null, current_chunk: 1, chunk_count: 3,
      },
    ],
    layout: { version: 1, positions: {} },
  };
}

const baseState = useWorkbenchStore.getState();
export const unauthenticatedAccount = { user: null, signOut: null };

export function resetStore(overrides?: Partial<ReturnType<typeof useWorkbenchStore.getState>>) {
  useWorkbenchStore.setState({
    ...baseState,
    sourceImports: [], refreshSourceImports: vi.fn().mockResolvedValue(undefined),
    appMode: 'live',
    activeCaseId: 'case-1',
    cases: [toCaseSummary(makeSnapshot().case)],
    templates: [],
    providerLLM: {
      model: 'deepseek-chat',
      thinking_levels: ['off', 'low', 'medium'],
      recipient_hosts: [],
    },
    snapshot: makeSnapshot(),
    brief: {
      version: 2,
      text: '重点核查股权结构与关联交易。',
      updated_at_ts: 1_700_000_000_000,
    },
    drafts: [
      {
        id: 'draft-12345678',
        status: 'awaiting_review',
        expires_at_ts: 1_700_999_000_000, machine_text: '',
        images: [],
      },
    ],
    leftPanelOpen: true,
    rightPanelOpen: true,
    workbenchStyle: 'temporal_graph',
    filters: DEFAULT_FILTERS,
    sseConnected: true,
    ...overrides,
  });
}

export function renderCaseApp(snapshot = makeSnapshot(), overrides?: Partial<typeof baseState>) {
  vi.mocked(getHealth).mockResolvedValue({ status: 'ok', app_mode: 'live', auth_required: false });
  resetStore({ snapshot, metadataStatus: 'ready', resetSession: vi.fn(), bootstrap: vi.fn(), ...overrides });
  window.history.replaceState(null, '', '/cases/' + snapshot.case.id);
  return render(<App />, { onCaughtError: () => undefined });
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close ??= function () { this.removeAttribute('open'); };
  vi.stubGlobal('innerWidth', 1440);
  resetStore();
});

afterEach(() => {
  cleanup();
  advanceAuthGeneration();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(GraphCanvas).mockReset();
  window.history.replaceState(null, '', '/');
});
