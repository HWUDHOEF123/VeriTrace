import { resolveWorkbenchPath } from '../../engine/pathfinder';
import { computeTimeSpan, computeVisibleGraph } from '../../engine/temporal';
import type { WorkbenchState } from '../workbenchStore';

type VisibilityState = Pick<WorkbenchState,
  'snapshot' | 'asOfTs' | 'filters' | 'timelineRange' | 'manuallyRevealedEntityIds' | 'pathQuery'>;
type VisibilityInputs = readonly [
  VisibilityState['snapshot'], VisibilityState['asOfTs'], VisibilityState['filters'],
  VisibilityState['timelineRange'], VisibilityState['manuallyRevealedEntityIds'], VisibilityState['pathQuery'],
];

function createVisibleGraphSelector() {
  let lastInputs: VisibilityInputs | undefined;
  let lastGraph: ReturnType<typeof computeVisibleGraph> | null = null;

  return (state: VisibilityState, asOfTs = state.asOfTs) => {
    const { snapshot, filters, timelineRange, manuallyRevealedEntityIds, pathQuery } = state;
    const inputs = [snapshot, asOfTs, filters, timelineRange, manuallyRevealedEntityIds, pathQuery] as const;
    if (lastInputs?.every((value, index) => Object.is(value, inputs[index]))) return lastGraph;
    const path = snapshot && resolveWorkbenchPath(snapshot, pathQuery, asOfTs, filters.entityTypes);
    lastGraph = snapshot ? computeVisibleGraph(snapshot, asOfTs ?? computeTimeSpan(snapshot).maxTs, filters, {
      revealEntityIds: manuallyRevealedEntityIds,
      timeRange: timelineRange,
      pathEntityIds: path?.found ? new Set(path.entityIds) : undefined,
      pathRelationIds: path?.found ? new Set(path.relationIds) : undefined,
    }) : null;
    lastInputs = inputs;
    return lastGraph;
  };
}

export const selectVisibleGraph = createVisibleGraphSelector();
export const selectVisibleGraphAtSettledTime = createVisibleGraphSelector();

export function entityIsFaded(graph: ReturnType<typeof selectVisibleGraph>, id: string) {
  return Boolean(graph?.hiddenEntities.has(id) && !graph.pathEntityIds?.has(id));
}

export function canFocusEntity(graph: ReturnType<typeof selectVisibleGraph>, id: string) {
  return graph?.entityVisible.get(id) === true && !entityIsFaded(graph, id);
}

export function selectEntityVisible(state: VisibilityState, id: string): boolean {
  return selectVisibleGraph(state)?.entityVisible.get(id) === true;
}
