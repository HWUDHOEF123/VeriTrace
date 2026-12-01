import type { DecisionRecord, Relation } from '../api/types';

type ConflictSuccession = { eligible: false } | { eligible: true; latest: Relation; earlier: Relation[] };

export function analyzeConflictSuccession(
  ids: readonly string[], relationsById: Record<string, Relation | undefined>,
): ConflictSuccession {
  if (ids.length < 2) return { eligible: false };

  const members: Relation[] = [];
  for (const id of ids) {
    const member = Object.hasOwn(relationsById, id) ? relationsById[id] : undefined;
    if (!member) return { eligible: false };
    members.push(member);
  }

  const latest = members.reduce((a, b) => a.display_valid_at_ts >= b.display_valid_at_ts ? a : b);
  const start = latest.display_valid_at_ts;
  const earlier = members.filter(member => member.display_valid_at_ts < start);
  if (earlier.length !== members.length - 1 || !earlier.every(member => member.invalid_at_ts === null || member.invalid_at_ts > start)) {
    return { eligible: false };
  }
  return { eligible: true, latest, earlier };
}

export function isSuccessionDecision(decision: Pick<DecisionRecord, 'action' | 'after'>): boolean {
  const relations = decision.after?.relations;
  return decision.action === 'adjudicate' && relations !== null && typeof relations === 'object' && !Array.isArray(relations) &&
    Object.values(relations).some(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry) &&
      'invalid_at_ts' in entry && entry.invalid_at_ts != null);
}
