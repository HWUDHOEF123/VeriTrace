import { useMemo, type CSSProperties } from 'react';
import type { Snapshot, TimelineMilestone } from '../api/types';
import { getEntityFirstSeen } from '../engine/entities';
import { buildHistogram } from '../engine/time/histogram';
import { computeSelectedLifespan } from '../engine/time/lifespan';
import { buildTimelineScale, type TimelineScaleMode } from '../engine/time/scale';
import { computeTimeSpan, type TimeSpan } from '../engine/time/span';
import { buildTimelineTransitionIndex, queryBucketSummary } from '../engine/time/transitions';
import { timelineRelations } from '../engine/time/visibility';
import { formatCaseTime, formatTimestamp, stepCalendarBoundary, type CalendarTick } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { selectVisibleCounts } from '../store/selectors/timeline';
import { useWorkbenchStore } from '../store/workbenchStore';

export const HISTOGRAM_BUCKETS = 40;

export function pickGranularity(spanMs: number): CalendarTick {
  const hour = 3_600_000;
  const day = 24 * hour;
  if (spanMs > 180 * day) return 'month';
  if (spanMs > 3 * day) return 'day';
  if (spanMs > 2 * hour) return 'hour';
  return 'minute';
}

const EMPTY_SPAN: TimeSpan = { minTs: 0, maxTs: 0 };
const EMPTY_MILESTONES: readonly TimelineMilestone[] = [];

export function containsTime(span: TimeSpan, ts: number) {
  return ts >= span.minTs && ts <= span.maxTs;
}

export function centeredSpan(width: number, center: number, fullSpan: TimeSpan): TimeSpan | null {
  if (width >= fullSpan.maxTs - fullSpan.minTs) return null;
  const minTs = Math.max(fullSpan.minTs, Math.min(fullSpan.maxTs - width, Math.round(center - width / 2)));
  return { minTs, maxTs: minTs + width };
}

export function useTimelineModel(
  snapshot: Snapshot | null, expanded: boolean, scaleMode: TimelineScaleMode, scrubPreviewTs: number | null,
) {
  const asOfTs = useWorkbenchStore((s) => s.asOfTs);
  const timelineRange = useWorkbenchStore((s) => s.timelineRange);
  const selectedEntityId = useWorkbenchStore((s) =>
    s.selectedEntityIds.length === 1 && !s.selectedRelationIds.length ? s.selectedEntityIds[0] : undefined);
  const selectedRelationId = useWorkbenchStore((s) =>
    s.selectedRelationIds.length === 1 && !s.selectedEntityIds.length ? s.selectedRelationIds[0] : undefined);

  const span = useMemo(() => snapshot ? computeTimeSpan(snapshot) : EMPTY_SPAN, [snapshot]);
  const activeSpan = timelineRange ?? span;
  const hasRange = timelineRange !== null;
  const milestones = snapshot?.timeline?.milestones ?? EMPTY_MILESTONES;

  const lifespan = useMemo(() => snapshot && computeSelectedLifespan(snapshot,
    selectedRelationId ? { kind: 'relation', id: selectedRelationId } :
      selectedEntityId ? { kind: 'entity', id: selectedEntityId } : null, span),
  [snapshot, selectedRelationId, selectedEntityId, span]);
  const transitionIndex = useMemo(() => snapshot ? buildTimelineTransitionIndex(snapshot) : [],
    [snapshot]);

  const eventTimestamps = useMemo(() => {
    if (!snapshot) return [];
    const unique = new Set(transitionIndex.map(event => event.ts));
    for (const entity of snapshot.entities) {
      if (entity.hidden) continue;
      const firstSeen = getEntityFirstSeen(entity);
      if (Number.isFinite(firstSeen)) unique.add(firstSeen);
    }
    return Array.from(unique).sort((a, b) => a - b);
  }, [snapshot, transitionIndex]);
  const scopedEvents = useMemo(() => eventTimestamps.filter(ts => containsTime(activeSpan, ts)),
    [eventTimestamps, activeSpan]);
  // Keep playback on the same curve when both scale modes are linear. [F3]
  const mappingMode = scaleMode === 'event' && scopedEvents.some(ts => ts > activeSpan.minTs && ts < activeSpan.maxTs)
    ? 'event' : 'linear';
  const scale = useMemo(() => buildTimelineScale(mappingMode, scopedEvents, activeSpan.minTs, activeSpan.maxTs),
    [mappingMode, scopedEvents, activeSpan]);
  const histogram = useMemo(() => snapshot && buildHistogram(snapshot, HISTOGRAM_BUCKETS, false, activeSpan, scale),
    [snapshot, activeSpan, scale]);

  const densitySegments = useMemo(() => histogram?.buckets.map(({ count, fallbackCount }) => {
    const max = Math.max(1, histogram.maxGroundedCount);
    const hatched = Math.min(0.25, 0.15 * Math.sqrt(fallbackCount / max));
    const solid = Math.sqrt((count - fallbackCount) / max) * (hatched ? 0.75 : 1);
    return { solid, hatched };
  }) ?? [], [histogram]);
  const density = useMemo(() => densitySegments.map(({ solid, hatched }) => solid + hatched), [densitySegments]);
  const signalsByBucket = useMemo(() => {
    const groups = new Map<number, TimelineMilestone[]>();
    if (!histogram) return groups;
    for (const milestone of milestones) {
      if (containsTime(activeSpan, milestone.ts)) {
        const index = histogram.bucketIndexFor(milestone.ts);
        const group = groups.get(index);
        if (group) group.push(milestone);
        else groups.set(index, [milestone]);
      }
    }
    return groups;
  }, [histogram, milestones, activeSpan]);

  const committedTs = asOfTs ?? span.maxTs;
  const effectiveTs = scrubPreviewTs ?? committedTs;
  const clampedSliderTs = Math.min(activeSpan.maxTs, Math.max(activeSpan.minTs, effectiveTs));
  const inferredStarts = useMemo(() => {
    const inferred = new Set<number>();
    const explicit = new Set<number>();
    for (const relation of snapshot ? timelineRelations(snapshot, false) : []) {
      (relation.valid_at_inferred ? inferred : explicit).add(relation.display_valid_at_ts);
    }
    for (const ts of explicit) inferred.delete(ts);
    return inferred;
  }, [snapshot]);

  const caseTimezone = snapshot?.case.timezone ?? 'UTC';
  const spanMs = activeSpan.maxTs - activeSpan.minTs;
  const granularity = pickGranularity(spanMs);
  const currentBucket = histogram?.bucketIndexFor(effectiveTs) ?? 0;
  const moment = useMemo(() => !expanded || !histogram ? null :
    queryBucketSummary(transitionIndex, currentBucket, histogram.bucketIndexFor, activeSpan.minTs, activeSpan.maxTs),
  [expanded, histogram, transitionIndex, currentBucket, activeSpan]);
  const bucketLabels = useMemo(() => histogram?.buckets.map(({ firstEventTs, count }) => firstEventTs === null
    ? `${zhCN.relation.label} ${count}`
    : `${formatCaseTime(firstEventTs, caseTimezone)} · ${zhCN.relation.label} ${count}`,
  ), [histogram, caseTimezone]);

  const timelineTicks = useMemo(() => {
    const { minTs, maxTs } = activeSpan;
    const timestamps = new Set([minTs, maxTs]);
    for (const ratio of [0.25, 0.5, 0.75]) {
      const near = Math.round(scale.timeAt(ratio));
      const before = stepCalendarBoundary(near + 1, caseTimezone, granularity, -1);
      const after = stepCalendarBoundary(near, caseTimezone, granularity, 1);
      const boundary = [before, after].filter(ts => ts > minTs && ts < maxTs)
        .sort((a, b) => Math.abs(scale.progressAt(a) - ratio) - Math.abs(scale.progressAt(b) - ratio))[0];
      if (boundary !== undefined) timestamps.add(boundary);
    }
    return [...timestamps].sort((a, b) => a - b).map(ts => ({
      ts, progress: scale.progressAt(ts),
      label: formatTimestamp(ts, caseTimezone, granularity),
    }));
  }, [scale, activeSpan, caseTimezone, granularity]);

  const compressedGaps = useMemo(() => {
    if (!scale.isNonlinear) return [];
    const { minTs, maxTs } = activeSpan;
    const boundaries = [minTs, ...scopedEvents.filter(ts => ts > minTs && ts < maxTs), maxTs];
    return boundaries.slice(1).flatMap((end, index) => {
      const start = boundaries[index];
      const from = scale.progressAt(start);
      const to = scale.progressAt(end);
      return (end - start) / spanMs > 3 * (to - from) ? [(from + to) / 2] : [];
    });
  }, [scale, activeSpan, scopedEvents, spanMs]);

  const counts = useWorkbenchStore((s) => selectVisibleCounts(s, expanded));

  const offscreen = hasRange && !containsTime(activeSpan, effectiveTs);
  const hasSpan = spanMs > 0;
  const sliderValue = scale.isNonlinear && hasSpan
    ? Math.round(activeSpan.minTs + scale.progressAt(clampedSliderTs) * spanMs)
    : clampedSliderTs;
  const position = (ts: number) => scale.progressAt(ts) * 100;

  const lifespanStyle: CSSProperties | undefined = lifespan && lifespan.endTs >= activeSpan.minTs &&
    lifespan.startTs <= activeSpan.maxTs ? {
      left: `${position(lifespan.startTs)}%`,
      width: `${position(lifespan.endTs) - position(lifespan.startTs)}%`,
    } : undefined;
  const positionedLifespan = useMemo(() => lifespan?.kind === 'entity' ? {
    ...lifespan,
    markerPositions: lifespan.markers.filter(ts => containsTime(activeSpan, ts)).map(ts => scale.progressAt(ts) * 100),
  } : lifespan, [lifespan, activeSpan, scale]);

  return {
    timelineRange, span, activeSpan, hasRange, scopedEvents, scale, histogram, density, densitySegments,
    milestones, signalsByBucket, effectiveTs, clampedSliderTs, caseTimezone, spanMs, granularity,
    moment, bucketLabels, timelineTicks, compressedGaps, counts, lifespan: positionedLifespan,
    offscreen, hasSpan, sliderValue, position, lifespanStyle,
    inferredCursor: inferredStarts.has(effectiveTs) ||
      (lifespan?.kind === 'relation' && lifespan.inferredStart && lifespan.startTs === effectiveTs),
  };
}

export type TimelineModel = ReturnType<typeof useTimelineModel>;
