import type { Snapshot } from '../../api/types';
import { getEntityFirstSeen } from '../entities';
import { timelineRelations } from './visibility';

export interface TimeSpan {
  minTs: number;
  maxTs: number;
}

export interface TimelineRange extends TimeSpan {
  startsOnly?: boolean;
}

/**
 * Computes the inclusive event-time span covering all entity first-seen timestamps,
 * relation starts & non-null ends, and source reference timestamps. [F3]
 */
export function computeTimeSpan(snapshot: Snapshot, { showHidden = false } = {}): TimeSpan {
  let minTs = Infinity;
  let maxTs = -Infinity;

  const include = (ts: number | null) => {
    if (ts === null || !Number.isFinite(ts)) return;
    minTs = Math.min(minTs, ts);
    maxTs = Math.max(maxTs, ts);
  };
  for (const entity of snapshot.entities) {
    if (showHidden || !entity.hidden) include(getEntityFirstSeen(entity));
  }
  for (const relation of timelineRelations(snapshot, showHidden)) {
    include(relation.display_valid_at_ts);
    include(relation.invalid_at_ts);
  }
  for (const source of snapshot.sources) {
    if (source.status !== 'failed') include(source.reference_time_ts);
  }

  if (minTs === Infinity) {
    return { minTs: 0, maxTs: 0 };
  }

  return { minTs, maxTs };
}
