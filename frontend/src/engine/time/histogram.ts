import type { Relation, Snapshot } from '../../api/types';
import type { TimelineScale } from './scale';
import { computeTimeSpan, type TimeSpan } from './span';
import { timelineRelations } from './visibility';

export interface HistogramBucket {
  startTs: number;
  endTs: number;
  firstEventTs: number | null;
  lastEventTs: number | null;
  latestEventTs: number | null;
  count: number;
  fallbackCount: number;
  expiredCount: number;
  hasT1Source: boolean;
  hasOpenConflict: boolean;
  hasTimelineProposal: boolean;
  relationIds: string[];
  fallbackRelationIds: string[];
  t1SourceIds: string[];
}

export interface TimelineHistogram extends TimeSpan {
  buckets: HistogramBucket[];
  maxCount: number;
  maxGroundedCount: number;
  bucketIndexFor: (ts: number) => number;
}

export function hasFallbackReferenceStart(relation: Relation, isFallbackSource: (id: string) => boolean): boolean {
  return relation.valid_at_inferred && relation.evidences.some(evidence =>
    evidence.reference_time_ts === relation.display_valid_at_ts && isFallbackSource(evidence.source_id));
}

function fallbackSourceIds(snapshot: Snapshot) {
  return new Set(snapshot.sources.filter(source => source.reference_time_origin === 'fallback').map(source => source.id));
}

/**
 * Builds the timeline density histogram of relation starts with T1 source (◆) and
 * open conflict (⚠) markers per bucket. [F3]
 */
export function buildHistogram(
  snapshot: Snapshot, bucketCount = 40, showHidden = false, viewSpan = computeTimeSpan(snapshot, { showHidden }),
  scale?: Pick<TimelineScale, 'timeAt' | 'progressAt'>,
): TimelineHistogram {
  const count = Math.max(1, Math.floor(bucketCount));
  const { minTs, maxTs } = viewSpan;
  const span = maxTs - minTs;
  const boundaryAt = (i: number) => scale ? scale.timeAt(i / count) : minTs + (span * i) / count;

  const buckets: HistogramBucket[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const startTs = span <= 0 || i === 0 ? minTs : boundaryAt(i);
    const endTs = span <= 0 || i === count - 1 ? maxTs : boundaryAt(i + 1);
    buckets[i] = {
      startTs,
      endTs,
      firstEventTs: null,
      lastEventTs: null,
      latestEventTs: null,
      count: 0,
      fallbackCount: 0,
      expiredCount: 0,
      hasT1Source: false,
      hasOpenConflict: false,
      hasTimelineProposal: false,
      relationIds: [],
      fallbackRelationIds: [],
      t1SourceIds: [],
    };
  }

  const bucketIndexFor = (ts: number): number => {
    if (span <= 0) return 0;
    const progress = scale ? scale.progressAt(ts) : (ts - minTs) / span;
    const raw = Math.floor(progress * count);
    return Math.min(count - 1, Math.max(0, raw));
  };

  const includes = (ts: number) => ts >= minTs && ts <= maxTs;
  const recordEvent = (bucket: HistogramBucket, ts: number) => {
    bucket.firstEventTs = Math.min(bucket.firstEventTs ?? ts, ts);
    bucket.lastEventTs = Math.max(bucket.lastEventTs ?? ts, ts);
  };
  const fallbackIds = fallbackSourceIds(snapshot);
  let maxCount = 0;
  let maxGroundedCount = 0;
  for (const relation of timelineRelations(snapshot, showHidden)) {
    const start = relation.display_valid_at_ts;
    if (includes(start)) {
      const bucket = buckets[bucketIndexFor(start)];
      recordEvent(bucket, start);
      bucket.latestEventTs = Math.max(bucket.latestEventTs ?? start, start);
      bucket.count++;
      if (hasFallbackReferenceStart(relation, id => fallbackIds.has(id))) {
        bucket.fallbackCount++;
        if (bucket.fallbackRelationIds.length < 5) bucket.fallbackRelationIds.push(relation.id);
      }
      maxCount = Math.max(maxCount, bucket.count);
      maxGroundedCount = Math.max(maxGroundedCount, bucket.count - bucket.fallbackCount);
      bucket.hasOpenConflict ||= relation.has_open_conflict;
      bucket.hasTimelineProposal ||= relation.has_open_timeline_proposal;
      if (bucket.relationIds.length < 5) bucket.relationIds.push(relation.id);
    }
    const end = relation.invalid_at_ts;
    if (end !== null && includes(end)) {
      const bucket = buckets[bucketIndexFor(end)];
      recordEvent(bucket, end);
      bucket.expiredCount++;
      if (bucket.relationIds.length < 5 && !bucket.relationIds.includes(relation.id)) bucket.relationIds.push(relation.id);
    }
  }

  for (const source of snapshot.sources) {
    if (source.reliability_tier === 1 && source.status !== 'failed' && includes(source.reference_time_ts)) {
      const bucket = buckets[bucketIndexFor(source.reference_time_ts)];
      recordEvent(bucket, source.reference_time_ts);
      bucket.hasT1Source = true;
      if (bucket.t1SourceIds.length < 5) bucket.t1SourceIds.push(source.id);
    }
  }

  return { buckets, maxCount, maxGroundedCount, minTs, maxTs, bucketIndexFor };
}
