import type { DecisionRecord, Entity } from '../api/types';

const REVIEW_ACTIONS = new Set(['adjudicate', 'approve', 'convert_to_conflict', 'dismiss', 'hold']);
const RELATION_ACTIONS = new Set(['patch_relation', 'patch_relation_times']);
const MERGE_ACTIONS = new Set(['merge_entities']);

function latestEligible(decisions: readonly DecisionRecord[], objectType: string, objectId: string, actions: ReadonlySet<string>) {
  return decisions.filter(decision => decision.undo.eligible && decision.object_type === objectType &&
    decision.object_id === objectId && actions.has(decision.action))
    .sort((a, b) => b.created_at_ts - a.created_at_ts)[0];
}

export function latestUndoableMerge(decisions: readonly DecisionRecord[], entity: Entity) {
  return latestEligible(decisions, 'entity', entity.id, MERGE_ACTIONS);
}

export function latestUndoableDecision(decisions: readonly DecisionRecord[], objectType: string, objectId: string) {
  return latestEligible(decisions, objectType, objectId, objectType === 'review' ? REVIEW_ACTIONS : RELATION_ACTIONS);
}
