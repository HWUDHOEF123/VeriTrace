import type { Entity, Relation } from '../../api/types';
import { getEntityFirstSeen } from '../../engine/entities';
import { isMergeInternalRelation, isValidRelationInterval, relationInTimelineRange, relationPassesCanvas } from '../../engine/temporal';
import type { PathQuery } from '../../engine/pathfinder';
import { selectVisibleGraph } from '../selectors/visibleGraph';
import type { WorkbenchState } from '../workbenchStore';
import { indexForInspection } from './snapshotIndexes';

export type InspectorNavEntry = (
  | InspectionTarget
  | { kind: 'source'; id: string }
  | { kind: 'review'; id: string }
  | { kind: 'multi_entity'; ids: string[] }
  | { kind: 'multi_relation'; ids: string[] }
  | { kind: 'mixed_selection'; entityIds: string[]; relationIds: string[] }
  | { kind: 'path'; query: PathQuery }
  | { kind: 'case' }) & { scrollTop?: number };
export type InspectionTarget = { kind: 'entity' | 'relation'; id: string };

export function emptyInspectorHistory() {
  return { inspectorScroll: null, inspectorHistoryBack: [], inspectorHistoryForward: [], inspectorFocus: null,
    inspectorGroup: null, inspectorPath: false };
}

export function currentInspectorEntry(state: WorkbenchState): InspectorNavEntry {
  if (state.inspectionTarget) return state.inspectionTarget;
  if (state.selectedSourceId) return { kind: 'source', id: state.selectedSourceId };
  if (state.activeReviewId) return { kind: 'review', id: state.activeReviewId };
  if (state.inspectorGroup && inspectorEntryExists(state, state.inspectorGroup)) return state.inspectorGroup;
  if (state.pathQuery && state.inspectorPath) {
    return { kind: 'path', query: state.pathQuery };
  }
  return selectionEntry(state.selectedEntityIds, state.selectedRelationIds);
}

export function selectionEntry(entityIds: string[], relationIds: string[]): InspectorNavEntry {
  if (entityIds.length && relationIds.length) return { kind: 'mixed_selection', entityIds, relationIds };
  if (relationIds.length === 1) return { kind: 'relation', id: relationIds[0] };
  if (relationIds.length > 1) return { kind: 'multi_relation', ids: relationIds };
  if (entityIds.length === 1) return { kind: 'entity', id: entityIds[0] };
  if (entityIds.length > 1) return { kind: 'multi_entity', ids: entityIds };
  return { kind: 'case' };
}

export function entryKey(entry: InspectorNavEntry) {
  if (entry.kind === 'mixed_selection') return JSON.stringify([entry.kind, [...entry.entityIds].sort(), [...entry.relationIds].sort()]);
  if ('ids' in entry) return JSON.stringify([entry.kind, [...entry.ids].sort()]);
  if ('id' in entry) return JSON.stringify([entry.kind, entry.id]);
  if (entry.kind === 'path') return JSON.stringify([entry.kind, entry.query]);
  return entry.kind;
}

export function inspectorEntryExists(state: WorkbenchState, entry: InspectorNavEntry): boolean {
  switch (entry.kind) {
    case 'entity': case 'relation': return Object.hasOwn(indexForInspection(state, entry.kind), entry.id);
    case 'source': return Object.hasOwn(state.sourceById, entry.id);
    case 'review': return Object.hasOwn(state.reviewsById, entry.id);
    case 'multi_entity': return entry.ids.every(id => Object.hasOwn(state.entityById, id));
    case 'multi_relation': return entry.ids.every(id => Object.hasOwn(state.relationsById, id));
    case 'mixed_selection': return entry.entityIds.every(id => Object.hasOwn(state.entityById, id)) &&
      entry.relationIds.every(id => Object.hasOwn(state.relationsById, id));
    case 'path': return [entry.query.fromId, entry.query.toId].every(id => !id || Object.hasOwn(state.entityById, id));
    case 'case': return true;
  }
}

export function findInspectorStepIndex(state: WorkbenchState, direction: 'back' | 'forward'): number {
  const stack = direction === 'back' ? state.inspectorHistoryBack : state.inspectorHistoryForward;
  const current = currentInspectorEntry(state);
  let index = stack.length - 1;
  while (index >= 0 && (entryKey(stack[index]) === entryKey(current) || !inspectorEntryExists(state, stack[index]))) index -= 1;
  return index;
}

export function appendInspectorEntry(history: InspectorNavEntry[], entry: InspectorNavEntry, scrollTop = 0) {
  return history.length && entryKey(history[history.length - 1]) === entryKey(entry)
    ? history : [...history.slice(-29), scrollTop ? { ...entry, scrollTop } : entry];
}

export function inspectorHistory(state: WorkbenchState, next: InspectorNavEntry) {
  const current = currentInspectorEntry(state);
  if (entryKey(next) === entryKey(current)) return {};
  return { inspectorHistoryBack: appendInspectorEntry(state.inspectorHistoryBack, current, currentScrollTop(state, current)),
    inspectorHistoryForward: [], inspectorScroll: null };
}

export function currentScrollTop(state: WorkbenchState, entry: InspectorNavEntry) {
  return state.inspectorScroll?.key === entryKey(entry) ? state.inspectorScroll.scrollTop : 0;
}

export const clearInspectorContext = {
  inspectionTarget: null, inspectorFocus: null, inspectorGroup: null, inspectorPath: false,
  selectedSourceId: null, activeReviewId: null,
} as const;

export const openDetailTool = { rightPanelOpen: true, analysisPanelOpen: false };

export function inspectorVisibility(state: WorkbenchState): (target: InspectionTarget) => boolean;
export function inspectorVisibility(state: WorkbenchState, target: InspectionTarget): boolean;
export function inspectorVisibility(state: WorkbenchState, target?: InspectionTarget) {
  const graph = selectVisibleGraph(state);
  const isVisible = ({ kind, id }: InspectionTarget) => kind === 'entity'
    ? graph?.entityVisible.get(id) === true
    : graph?.relationState.get(id)?.visible === true;
  return target ? isVisible(target) : isVisible;
}

export function inspectorEntryState(state: WorkbenchState, entry: InspectorNavEntry, canvas?: boolean): Partial<WorkbenchState> {
  const base = { ...clearInspectorContext, ...openDetailTool };
  if (entry.kind === 'source') return { ...base, selectedSourceId: entry.id };
  if (entry.kind === 'path') return { ...base, inspectorPath: true, pathQuery: entry.query };
  if (entry.kind === 'case') return { ...base, selectedEntityIds: [], selectedRelationIds: [] };

  const isVisible = canvas === undefined ? inspectorVisibility(state) : () => canvas;
  if (entry.kind === 'review') {
    const review = state.reviewsById[entry.id];
    const ids = review.kind === 'conflict' ? review.conflict_relation_ids
      : [review.target_relation_id, review.trigger_relation_id];
    const relationIds = ids.filter((id): id is string => id !== null && isVisible({ kind: 'relation', id }));
    return { ...base, activeReviewId: entry.id,
      ...(relationIds.length > 0 && { selectedEntityIds: [], selectedRelationIds: relationIds,
        inspectorFocus: { kind: 'relation', id: relationIds[0] } }),
    };
  }
  if ('ids' in entry || entry.kind === 'mixed_selection') {
    const entityIds = entry.kind === 'multi_entity' ? entry.ids : entry.kind === 'mixed_selection' ? entry.entityIds : [];
    const relationIds = entry.kind === 'multi_relation' ? entry.ids : entry.kind === 'mixed_selection' ? entry.relationIds : [];
    const visible = entityIds.some(id => isVisible({ kind: 'entity', id })) ||
      relationIds.some(id => isVisible({ kind: 'relation', id }));
    return { ...base, inspectorGroup: entry, ...(visible && { selectedEntityIds: entityIds, selectedRelationIds: relationIds }) };
  }
  if (entry.kind !== 'entity' && entry.kind !== 'relation') return base;
  const visible = isVisible(entry);
  return { ...base, inspectionTarget: entry, inspectorFocus: visible && canvas === undefined ? entry : null,
    ...(visible && {
      selectedEntityIds: entry.kind === 'entity' ? [entry.id] : [],
      selectedRelationIds: entry.kind === 'relation' ? [entry.id] : [],
    }),
  };
}

type OffCanvasReason =
  | { kind: 'hidden'; entities: Entity[]; relations: Relation[] }
  | { kind: 'time'; start: number }
  | { kind: 'filtered'; entityIds: string[] }
  | { kind: 'relationFilter' };

export function offCanvasReason(state: WorkbenchState, target: InspectionTarget, graph = selectVisibleGraph(state)): OffCanvasReason | null {
  if (!graph) return null;
  const { filters, timelineRange } = state;
  if (target.kind === 'entity') {
    const entity = state.entityById[target.id];
    if (!entity || graph.entityVisible.get(entity.id)) return null;
    if (entity.hidden && filters.hiddenObjects === 'omit') return { kind: 'hidden', entities: [entity], relations: [] };
    if (graph.entityFuture.get(entity.id)) return { kind: 'time', start: getEntityFirstSeen(entity) };
    return { kind: 'filtered', entityIds: entity.hidden ? [] : [entity.id] };
  }

  const relation = state.relationsById[target.id];
  const result = graph.relationState.get(target.id);
  if (!relation || !result || result.visible) return null;
  const endpoints = [...new Set([relation.from_entity, relation.to_entity])].map(id => state.entityById[id]);
  const hidden = endpoints.filter(entity => entity?.hidden);
  if (filters.hiddenObjects === 'omit' && (relation.hidden || hidden.length)) {
    return { kind: 'hidden', entities: hidden, relations: relation.hidden ? [relation] : [] };
  }
  const start = relation.display_valid_at_ts;
  // A temporary endpoint reveal cannot bypass the relation's own filters.
  if (!relationInTimelineRange(relation, timelineRange) || isMergeInternalRelation(relation) || !isValidRelationInterval(start, relation.invalid_at_ts) ||
      !relationPassesCanvas(relation, 'active', filters)) return { kind: 'relationFilter' };
  if (result.temporalStatus === 'future' || (result.temporalStatus === 'expired' && !filters.showHistory)) {
    return { kind: 'time', start };
  }
  const excluded = endpoints.filter(entity => entity && !graph.entityVisible.get(entity.id));
  if (!excluded.length || excluded.some(entity => entity.hidden) || endpoints.some(entity => !entity)) return { kind: 'relationFilter' };
  const future = excluded.filter(entity => graph.entityFuture.get(entity.id));
  if (future.length) return { kind: 'time', start: Math.max(...future.map(getEntityFirstSeen)) };
  return { kind: 'filtered', entityIds: excluded.map(entity => entity.id) };
}
