import type { Snapshot } from '../../api/types';
import { computeTimeSpan, hiddenInGraph, type TimeSpan, type TimelineRange } from '../../engine/temporal';
import type { WorkbenchState } from '../workbenchStore';
import { selectVisibleGraph, selectVisibleGraphAtSettledTime } from './visibleGraph';

export function selectTimeMotion(state: Pick<WorkbenchState, 'isScrubbing' | 'isPlaying'>) {
  return state.isScrubbing ? 'scrubbing' : state.isPlaying ? 'playing' : 'idle';
}

export function selectSettledAsOfTs(state: Pick<WorkbenchState,
  'asOfTs' | 'settledAsOfTs' | 'isScrubbing' | 'isPlaying'>) {
  return selectTimeMotion(state) === 'idle' ? state.asOfTs : state.settledAsOfTs;
}

export function selectSettledVisibleGraph(state: WorkbenchState) {
  return selectVisibleGraphAtSettledTime(state, selectSettledAsOfTs(state));
}

const emptyCounts = { visibleEntities: 0, totalEntities: 0, visibleRelations: 0, totalRelations: 0 };
let lastGraph: ReturnType<typeof selectVisibleGraph> = null;
let lastCounts = emptyCounts;

export function selectVisibleCounts(state: WorkbenchState, expanded = true) {
  if (!expanded) return emptyCounts;
  const graph = selectVisibleGraph(state);
  if (!graph) return emptyCounts;
  if (graph !== lastGraph) {
    let visibleEntities = 0;
    for (const visible of graph.entityVisible.values()) if (visible) visibleEntities++;
    let visibleRelations = 0;
    for (const relation of graph.relationState.values()) if (relation.visible) visibleRelations++;
    lastGraph = graph;
    lastCounts = {
      visibleEntities, totalEntities: graph.entityVisible.size,
      visibleRelations, totalRelations: graph.relationState.size,
    };
  }
  return lastCounts;
}

const emptyNewerCounts = { newerRelationCount: 0, outOfRangeNewerRelationCount: 0 };
let lastNewerInputs: readonly unknown[] | undefined;
let lastNewerCounts = emptyNewerCounts;

export function selectNewerRelationCounts(state: WorkbenchState) {
  const ts = selectSettledAsOfTs(state);
  const { newerRelationIds, relationsById, entityById, timelineRange } = state;
  if (ts === null || !newerRelationIds.size) return emptyNewerCounts;
  const inputs = [ts, newerRelationIds, relationsById, entityById, timelineRange];
  if (lastNewerInputs?.every((value, index) => value === inputs[index])) return lastNewerCounts;
  let newerRelationCount = 0;
  let outOfRangeNewerRelationCount = 0;
  for (const id of newerRelationIds) {
    const relation = relationsById[id];
    if (!relation || relation.display_valid_at_ts <= ts ||
        hiddenInGraph(relation, entityById[relation.from_entity], entityById[relation.to_entity])) continue;
    const start = relation.display_valid_at_ts;
    if (timelineRange && (start < timelineRange.minTs || start > timelineRange.maxTs)) outOfRangeNewerRelationCount++;
    else newerRelationCount++;
  }
  lastNewerInputs = inputs;
  lastNewerCounts = { newerRelationCount, outOfRangeNewerRelationCount };
  return lastNewerCounts;
}

export function clampCursor(ts: number, span: TimeSpan) {
  return Math.max(span.minTs, Math.min(span.maxTs, ts));
}

export function cursorSpan(snapshot: Snapshot) {
  return snapshot.entities.length || snapshot.relations.length || snapshot.sources.length
    ? computeTimeSpan(snapshot) : null;
}

export function reconcileTimelineRange(range: TimelineRange, previous: TimeSpan, next: TimeSpan): TimelineRange | null {
  if (previous.minTs === next.minTs && previous.maxTs === next.maxTs) return range;
  const fits = range.minTs >= next.minTs && range.maxTs <= next.maxTs && range.maxTs > range.minTs;
  const isFull = range.minTs === next.minTs && range.maxTs === next.maxTs;
  return fits && !isFull ? range : null;
}

export function reconcileTimelineCursor(
  state: Pick<WorkbenchState, 'snapshot' | 'asOfTs' | 'timelineRange' | 'filters'>, snapshot: Snapshot,
) {
  const nextSpan = cursorSpan(snapshot);
  if (!nextSpan) return null;
  if (!state.snapshot || state.asOfTs === null) return nextSpan.maxTs;
  const oldSpan = computeTimeSpan(state.snapshot);
  const range = state.timelineRange;
  const nextRange = range && reconcileTimelineRange(range, oldSpan, nextSpan);
  return state.asOfTs >= (range ?? oldSpan).maxTs ? (nextRange ?? nextSpan).maxTs : clampCursor(state.asOfTs, nextSpan);
}
