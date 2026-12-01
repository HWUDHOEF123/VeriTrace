import type { CaseInfo, CaseSummary, Entity, EvidenceSummary, Relation, ReviewItem } from '../types';

export function makeCaseInfo(id = 'case-1'): CaseInfo {
  return {
    id,
    name: '测试调查案件',
    template: 'general',
    template_version: '1.1.0',
    timezone: 'Asia/Shanghai',
    settings: {
      thinking: { extraction: 'off', classification: 'off', qa_default: 'off' },
      known_aliases: [],
    },
    read_only: false,
    is_sample: false,
    deletion_pending: false,
  };
}

export function toCaseSummary(info: CaseInfo): CaseSummary {
  return { ...info, source_count: 0, open_review_count: 0, updated_at_ts: null };
}

export function makeEntity(overrides: Partial<Entity> & Pick<Entity, 'id'>): Entity {
  return {
    name: overrides.id,
    display_name: null,
    type: 'Person',
    unclassified: false,
    aliases: [],
    merged_ids: [],
    merged_members: [],
    summary: '',
    first_seen_ts: 1_000,
    first_seen_override_ts: null,
    origin: 'graphiti',
    manual_notes: null,
    manual_created_at_ts: null,
    manual_metadata: null,
    hidden: false,
    ...overrides,
  };
}

export function makeRelation(
  overrides: Partial<Relation> & Pick<Relation, 'id' | 'from_entity' | 'to_entity'>,
): Relation {
  const start = overrides.display_valid_at_ts ?? 1_000;
  const isHypothesis = overrides.is_unsourced_hypothesis ?? false;
  return {
    raw_from_entity: overrides.from_entity,
    raw_to_entity: overrides.to_entity,
    relation_type: 'RELATED_TO',
    predicate: '关联',
    statement: overrides.id,
    modality: 'stated',
    asserted_by: null,
    tags: [],
    valid_at_ts: start,
    valid_at_inferred: false,
    display_valid_at_ts: start,
    invalid_at_ts: null,
    verification_state: 'unverified',
    verification_origin: 'auto',
    confidence: isHypothesis ? null : 'medium',
    confidence_origin: 'auto',
    origin: isHypothesis ? 'manual' : 'extracted',
    evidence_deleted: false,
    evidence_count: 0,
    has_synthetic_evidence: overrides.evidences?.some(evidence => evidence.synthetic) ?? false,
    independent_origin_count: 0,
    best_source_tier: isHypothesis ? null : 2,
    evidences: [],
    analyst_record: isHypothesis ? {
      id: `analyst-${overrides.id}`,
      record_kind: 'analyst_record',
      statement: overrides.statement ?? overrides.id,
      modality: overrides.modality ?? 'stated',
      note: null,
      created_at_ts: start,
    } : null,
    is_unsourced_hypothesis: isHypothesis,
    derived_from: [],
    possible_duplicate_of: [],
    open_review_ids: [],
    has_open_conflict: false,
    has_open_timeline_proposal: false,
    hidden: false,
    version: 1,
    ...overrides,
  };
}

export function makeReview(overrides: Partial<ReviewItem> & Pick<ReviewItem, 'id'>): ReviewItem {
  return {
    kind: 'conflict',
    status: 'open',
    reason: '两条关系内容不一致',
    resolution_note: null,
    created_at_ts: 1_000,
    updated_at_ts: 1_000,
    resolved_at_ts: null,
    version: 1,
    conflict_relation_ids: ['r-1', 'r-2'],
    target_relation_id: null,
    trigger_relation_id: null,
    trigger_evidence_id: null,
    proposed_invalid_at_ts: null,
    suggested_winner_id: null,
    stale: false,
    stale_reason: null,
    ...overrides,
  };
}

export function makeEvidence(overrides: Partial<EvidenceSummary> = {}): EvidenceSummary {
  return {
    id: 'evidence-1',
    record_kind: 'source_excerpt',
    source_id: 'source-1',
    episode_id: 'episode-1',
    origin_key: 'origin-1',
    chunk_index: 0,
    reference_time_ts: 1_000,
    reliability_tier: 2,
    title: '材料',
    excerpt: '证据摘录',
    located: 'auto',
    synthetic: false,
    ...overrides,
  };
}
