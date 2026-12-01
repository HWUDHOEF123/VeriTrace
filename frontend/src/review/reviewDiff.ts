import type { EvidenceSummary, Relation } from '../api/types';

export function reviewInterval(relation: Relation) {
  return [relation.display_valid_at_ts, relation.invalid_at_ts, relation.valid_at_inferred];
}

export function sameAdjudicationTarget(left: Relation, right: Relation) {
  return left.from_entity === right.from_entity && left.to_entity === right.to_entity &&
    left.raw_from_entity === right.raw_from_entity && left.raw_to_entity === right.raw_to_entity &&
    left.relation_type === right.relation_type && left.predicate === right.predicate &&
    left.statement === right.statement && left.modality === right.modality && left.asserted_by === right.asserted_by &&
    left.display_valid_at_ts === right.display_valid_at_ts && left.invalid_at_ts === right.invalid_at_ts &&
    left.valid_at_inferred === right.valid_at_inferred &&
    left.verification_state === right.verification_state && left.verification_origin === right.verification_origin;
}

export function compareReviewMembers(
  left: Relation, right: Relation,
  leftEvidence: readonly EvidenceSummary[], rightEvidence: readonly EvidenceSummary[],
  leftSpeaker: string | null, rightSpeaker: string | null,
) {
  const sorted = (rows: unknown[][]) => rows.map(row => JSON.stringify(row)).sort().join('\n');
  const sourceTimes = (evidence: readonly EvidenceSummary[]) => [...new Set(
    evidence.map(item => `${item.reliability_tier}:${item.reference_time_ts}`),
  )].sort().join('\n');
  const excerpts = (evidence: readonly EvidenceSummary[]) => sorted(
    evidence.map(item => [item.source_id, item.excerpt, item.image_id, item.synthetic]),
  );
  return {
    statement: (left.statement ?? left.predicate) !== (right.statement ?? right.predicate),
    modality: left.modality !== right.modality,
    attribution: leftSpeaker !== rightSpeaker,
    source: left.best_source_tier !== right.best_source_tier || sourceTimes(leftEvidence) !== sourceTimes(rightEvidence),
    interval: JSON.stringify(reviewInterval(left)) !== JSON.stringify(reviewInterval(right)),
    evidence: left.evidence_count !== right.evidence_count || excerpts(leftEvidence) !== excerpts(rightEvidence),
  };
}

export type ReviewDiff = ReturnType<typeof compareReviewMembers>;
