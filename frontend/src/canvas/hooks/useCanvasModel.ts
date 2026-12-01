import { useCallback, useMemo } from 'react';
import { useReactFlow } from '@xyflow/react';
import { useShallow } from 'zustand/react/shallow';
import { resolveWorkbenchPath } from '../../engine/pathfinder';
import { entityIsFaded, selectVisibleGraph, selectVisibleGraphAtSettledTime } from '../../store/selectors/visibleGraph';
import { useWorkbenchStore } from '../../store/workbenchStore';
import type { Positions } from '../arrangement';
import { buildEdgeDescriptors, buildNodeDescriptors, describeCanvasRelations, useDragPreview, useEdgeDescriptors, useNodeDescriptors } from '../canvasRender';
import { buildEdgeLanes, groupedRelationEdges } from '../edgeGeometry';
import type { EntityFlowNode } from '../EntityNode';
import type { WorkbenchEdge } from '../labelPlacement';
import { useCanvasLayout } from '../useCanvasLayout';
import { useRetainedTime } from '../timeVisibilityLayer';

const NO_IDS: string[] = [];

function useGraphSnapshot() {
  // Canvas calculations use these collections. Intake status, evidence and layout
  // publication should leave the graph descriptors alone when its inputs are stable.
  const graph = useWorkbenchStore(useShallow(({ snapshot }) => snapshot
    ? [snapshot.case.id, snapshot.entities, snapshot.relations, snapshot.sources] as const : null));
  return useMemo(() => graph ? useWorkbenchStore.getState().snapshot : null, [graph]);
}

export function useCanvasModel({
  canWrite, inPreview, dragPositions, refreshMeasurements, makeEdgeAttributes,
}: {
  canWrite: boolean;
  inPreview: boolean;
  dragPositions: Positions;
  refreshMeasurements?: ReadonlySet<string>;
  makeEdgeAttributes: (edge: WorkbenchEdge) => WorkbenchEdge['domAttributes'];
}) {
  const snapshot = useGraphSnapshot();
  const { getInternalNode } = useReactFlow<EntityFlowNode, WorkbenchEdge>();
  const activeCaseId = useWorkbenchStore(s => s.activeCaseId);
  const style = useWorkbenchStore((s) => s.workbenchStyle);
  const filters = useWorkbenchStore((s) => s.filters);
  const timelineRange = useWorkbenchStore((s) => s.timelineRange);
  const retain = useRetainedTime();
  const selectedTime = useWorkbenchStore((s) => retain || s.isScrubbing || s.isPlaying ? s.settledAsOfTs : s.asOfTs);
  const selectedEntityIds = useWorkbenchStore((s) => s.selectedEntityIds);
  const selectedRelationIds = useWorkbenchStore((s) => s.selectedRelationIds);
  const pathQuery = useWorkbenchStore((s) => s.pathQuery);
  const analysisHighlightedRelationIds = useWorkbenchStore((s) =>
    !s.isPreview ? s.analysisHighlightedRelationIds : undefined);
  const recentIds = useWorkbenchStore((s) => s.recentAddedIds);
  const revealedEntityIds = useWorkbenchStore((s) => s.manuallyRevealedEntityIds);

  // F3/F5 operate on the case revision in memory. Path reveals remain independent of the ordinary filters.
  const path = useWorkbenchStore((s) => resolveWorkbenchPath(s.snapshot, s.pathQuery, s.asOfTs, s.filters.entityTypes));
  const renderedPath = useMemo(() => resolveWorkbenchPath(snapshot, pathQuery, selectedTime, filters.entityTypes),
    [snapshot, pathQuery, selectedTime, filters.entityTypes]);
  const pathEntityIds = useMemo(() => new Set(renderedPath?.found ? renderedPath.entityIds : NO_IDS), [renderedPath]);
  const pathRelationIds = useMemo(() => new Set(renderedPath?.found ? renderedPath.relationIds : NO_IDS), [renderedPath]);
  const pathActive = Boolean(renderedPath?.found);
  const visibility = useMemo(() => {
    const state = useWorkbenchStore.getState();
    return selectedTime === state.asOfTs
      ? selectVisibleGraph(state) : selectVisibleGraphAtSettledTime(state, selectedTime);
  }, [snapshot, selectedTime, filters, timelineRange, revealedEntityIds, pathQuery]);
  const visibleEntityIds = useMemo(() => selectedEntityIds.filter((id) => visibility?.entityVisible.get(id)),
    [selectedEntityIds, visibility]);
  const focusAnchor = visibleEntityIds.length === 1 && !entityIsFaded(visibility, visibleEntityIds[0]) ? visibleEntityIds[0] : null;
  const { base, positions } = useCanvasLayout(snapshot, !canWrite);
  const hasPositions = base !== null;

  const relations = snapshot?.relations;
  const lanes = useMemo(() => relations ? buildEdgeLanes(relations) : null, [relations]);
  const visibleRelations = useMemo(() => snapshot?.relations.filter(({ id }) => {
    const state = visibility?.relationState.get(id);
    return state?.visible;
  }) ?? [], [snapshot, visibility]);
  const qaRelationIds = useMemo(() => new Set(analysisHighlightedRelationIds), [analysisHighlightedRelationIds]);
  const relationVisuals = useMemo(() => describeCanvasRelations(visibleRelations, visibleEntityIds),
    [visibleRelations, visibleEntityIds]);
  const qaEntityIds = useMemo(() => {
    const ids = new Set<string>();
    for (const relation of visibleRelations) {
      if (qaRelationIds.has(relation.id)) {
        ids.add(relation.from_entity);
        ids.add(relation.to_entity);
      }
    }
    return ids;
  }, [visibleRelations, qaRelationIds]);

  const committedNodes = useNodeDescriptors(useCallback((previous) => buildNodeDescriptors(
    previous, hasPositions ? snapshot?.entities ?? [] : [], visibility?.entityVisible, positions, new Set(selectedEntityIds),
    { pathActive, pathIds: pathEntityIds, qaIds: qaEntityIds, recentIds }, relationVisuals, getInternalNode, refreshMeasurements,
  ), [hasPositions, snapshot, visibility, positions, selectedEntityIds, pathActive, pathEntityIds, qaEntityIds,
    recentIds, relationVisuals, getInternalNode, refreshMeasurements]));
  const edges = useEdgeDescriptors(useCallback((previous) => buildEdgeDescriptors(
    previous, visibility, hasPositions ? visibleRelations : [], new Set(selectedRelationIds),
    { pathActive, pathIds: pathRelationIds, qaIds: qaRelationIds, recentIds }, relationVisuals, lanes, makeEdgeAttributes,
  ), [hasPositions, visibility, visibleRelations, selectedRelationIds, pathActive, pathRelationIds,
    qaRelationIds, recentIds, relationVisuals, lanes, makeEdgeAttributes]));

  const entityById = useMemo(() => new Map(snapshot?.entities.map((entity) => [entity.id, entity])), [snapshot]);
  const edgesById = useMemo(() => new Map(edges.map((edge) => [edge.id, edge])), [edges]);
  const selectedRelation = !selectedEntityIds.length && selectedRelationIds.length === 1 ? selectedRelationIds[0] : null;

  const relationGroups = useMemo(() => relations ? groupedRelationEdges(relations) : undefined, [relations]);
  const positionedEntities = useMemo(() => snapshot?.entities.filter(({ id }) => Object.hasOwn(positions, id)) ?? [],
    [snapshot, positions]);
  const positionedIds = useMemo(() => new Map(positionedEntities.map(({ id }) => [id, true])), [positionedEntities]);
  const positionedRelations = useMemo(() => relations?.filter(({ from_entity, to_entity }) =>
    positionedIds.has(from_entity) && positionedIds.has(to_entity)) ?? [], [positionedIds, relations]);
  const retainedNodes = useNodeDescriptors(useCallback(() => retain
    ? buildNodeDescriptors(new Map(committedNodes.map(node => [node.id, node])), positionedEntities, positionedIds, positions,
      new Set(selectedEntityIds), { pathActive, pathIds: pathEntityIds, qaIds: qaEntityIds, recentIds },
      relationVisuals, getInternalNode, refreshMeasurements)
    : committedNodes, [retain, committedNodes, positionedEntities, positionedIds, positions, selectedEntityIds,
    pathActive, pathEntityIds, qaEntityIds, recentIds, relationVisuals, getInternalNode, refreshMeasurements]));
  const nodes = useDragPreview(retainedNodes, dragPositions, getInternalNode);
  const retainedEdges = useEdgeDescriptors(useCallback(() => retain
    ? buildEdgeDescriptors(new Map(edges.map(edge => [edge.id, edge])), visibility, positionedRelations,
      new Set(selectedRelationIds), { pathActive, pathIds: pathRelationIds, qaIds: qaRelationIds, recentIds },
      relationVisuals, lanes, makeEdgeAttributes, true)
    : edges, [retain, edges, visibility, positionedRelations, selectedRelationIds, pathActive, pathRelationIds,
    qaRelationIds, recentIds, relationVisuals, lanes, makeEdgeAttributes]));
  const flowEdges = useMemo(() => inPreview
    ? retainedEdges.map((edge) => ({ ...edge, ariaRole: 'img' as const, domAttributes: undefined }))
    : retainedEdges, [retainedEdges, inPreview]);

  const visibleRelationIds = useMemo(() => selectedRelationIds.filter(id => edgesById.has(id) && !edgesById.get(id)?.data?.faded), [selectedRelationIds, edgesById]);

  return {
    snapshot, activeCaseId, style, path, showPath: Boolean(pathQuery && snapshot), visibility, base, positions, hasPositions,
    nodes, committedNodes, edges, flowEdges, edgesById, entityById, relationGroups, selectedRelation,
    selectedEntityIds, selectedRelationIds, visibleEntityIds, visibleRelationIds, focusAnchor,
  };
}
