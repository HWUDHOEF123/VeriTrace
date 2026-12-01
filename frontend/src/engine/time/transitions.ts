import type { Snapshot } from '../../api/types';
import type { TimeSpan } from './span';
import { timelineRelations } from './visibility';

interface TimelineTransition {
  ts: number;
  kind: 'start' | 'expire';
  relationId: string;
  statement: string;
  hasOpenConflict: boolean;
}

export function buildTimelineTransitionIndex(snapshot: Snapshot, showHidden = false): TimelineTransition[] {
  const index: TimelineTransition[] = [];
  for (const relation of timelineRelations(snapshot, showHidden)) {
    const base = { relationId: relation.id, statement: relation.statement || relation.predicate,
      hasOpenConflict: relation.has_open_conflict };
    if (Number.isFinite(relation.display_valid_at_ts)) {
      index.push({ ...base, ts: relation.display_valid_at_ts, kind: 'start' });
    }
    if (relation.invalid_at_ts !== null && Number.isFinite(relation.invalid_at_ts)) {
      index.push({ ...base, ts: relation.invalid_at_ts, kind: 'expire' });
    }
  }
  return index.sort((a, b) => a.ts - b.ts);
}

/** Find the first item whose sort key is strictly greater than the target. */
export function upperBound<T>(sorted: readonly T[], target: number, key: (item: T) => number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (key(sorted[mid]) <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function timelineStep(events: readonly number[], ts: number, steps: number, range?: TimeSpan) {
  const forward = steps > 0;
  const boundary = upperBound(events, forward ? ts : ts - 1, time => time);
  const index = boundary + steps - (forward ? 1 : 0);
  const target = events[index] ?? (forward ? range?.maxTs ?? events.at(-1) : range?.minTs ?? events[0]);
  return target !== undefined && (forward ? target > ts : target < ts) ? target : undefined;
}

export function queryMomentSummary(index: readonly TimelineTransition[], asOfTs: number, toleranceMs = 0) {
  const end = upperBound(index, asOfTs, event => event.ts);
  const beforeWindow = toleranceMs > 0 ? asOfTs - toleranceMs : Math.ceil(asOfTs) - 1;
  const start = upperBound(index, beforeWindow, event => event.ts);
  return summarizeTransitions(index, start, end);
}

export function queryBucketSummary(
  index: readonly TimelineTransition[], bucketIndex: number, bucketIndexFor: (ts: number) => number,
  minTs: number, maxTs: number,
) {
  const bucketOf = (event: TimelineTransition) => event.ts < minTs ? -1 :
    event.ts > maxTs ? Infinity : bucketIndexFor(event.ts);
  const start = upperBound(index, bucketIndex - 1, bucketOf);
  const end = upperBound(index, bucketIndex, bucketOf);
  if (start === end) return null;
  return {
    ...summarizeTransitions(index, start, end),
    firstTs: index[start].ts, lastTs: index[end - 1].ts,
    relations: Array.from(new Map(index.slice(start, end).map(event => [event.relationId, event.statement])),
      ([id, statement]) => ({ id, statement })),
  };
}

function summarizeTransitions(index: readonly TimelineTransition[], start: number, end: number) {
  let addedCount = 0;
  let expiredCount = 0;
  const conflicts = new Set<string>();
  for (let i = start; i < end; i++) {
    const event = index[i];
    if (event.kind === 'start') addedCount++;
    else expiredCount++;
    if (event.hasOpenConflict) conflicts.add(event.relationId);
  }
  const headline = addedCount + expiredCount > 0 ? index[end - 1] : undefined;
  return { addedCount, expiredCount, conflictCount: conflicts.size,
    headline: headline?.statement ?? null, primaryRelationId: headline?.relationId ?? null };
}
