import { useEffect, useLayoutEffect, useRef } from 'react';
import { useReactFlow, useStore } from '@xyflow/react';
import type { Entity, Snapshot } from '../../api/types';
import { analysis as copy } from '../../i18n/zh-CN/analysis';
import { canFocusEntity, entityIsFaded, type selectVisibleGraph } from '../../store/selectors/visibleGraph';
import { type InspectionTarget, useWorkbenchStore } from '../../store/workbenchStore';
import type { WorkbenchEdge } from '../labelPlacement';
import type { useCanvasCamera } from '../useCanvasCamera';
import { byVisibleDegree, visibleNeighbors } from '../viewport';

export function useCanvasFocus({
  inPreview, snapshot, visibility, entityById, edgesById, fit, focusInspection, onFocusHandled, onFocusRelationHandled,
}: {
  inPreview: boolean;
  snapshot: Snapshot | null;
  visibility: ReturnType<typeof selectVisibleGraph>;
  entityById: ReadonlyMap<string, Entity>;
  edgesById: ReadonlyMap<string, WorkbenchEdge>;
  fit: ReturnType<typeof useCanvasCamera>['fit'];
  focusInspection?: InspectionTarget | null;
  onFocusHandled?: () => void;
  onFocusRelationHandled?: () => void;
}) {
  const { viewportInitialized, setViewport } = useReactFlow();
  const didInitialFit = useRef(false);
  // With controlled nodes, ResizeObserver updates the lookup measurements
  // without updating React Flow's nodesInitialized flag.
  const nodesMeasured = useStore(({ nodeLookup }) => {
    if (!nodeLookup.size) return false;
    for (const { measured: { width, height } } of nodeLookup.values()) {
      if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height)) return false;
    }
    return true;
  });
  const analysisFocus = useWorkbenchStore(state => state.analysisFocusRequest);
  useEffect(() => {
    if (!analysisFocus || inPreview || !snapshot || snapshot.case.id !== analysisFocus.caseId || !visibility) return;
    const ids = analysisFocus.relationIds.filter(id => {
      const edge = edgesById.get(id);
      return edge && !edge.data?.faded && visibility.relationState.get(id)?.visible;
    });
    if (ids.length && (!nodesMeasured || !viewportInitialized)) return;
    if (useWorkbenchStore.getState().analysisFocusRequest !== analysisFocus) return;
    useWorkbenchStore.setState({ analysisFocusRequest: null });
    if (ids.length) void fit({ edgeIds: ids, isCurrent: () => useWorkbenchStore.getState().activeCaseId === analysisFocus.caseId });
    else useWorkbenchStore.getState().pushToast({ level: 'info', text: copy.noVisibleTargets });
  }, [analysisFocus, inPreview, snapshot, visibility, edgesById, nodesMeasured, viewportInitialized, fit]);
  const focusEntityId = focusInspection?.kind === 'entity' ? focusInspection.id : null;
  const focusRelationId = focusInspection?.kind === 'relation' ? focusInspection.id : null;
  useLayoutEffect(() => {
    if (inPreview || didInitialFit.current || !viewportInitialized || !snapshot) return;
    const caseId = snapshot.case.id;
    const remembered = useWorkbenchStore.getState().getCanvasViewport(caseId);
    if (remembered) {
      didInitialFit.current = true;
      void setViewport(remembered, { duration: 0 });
      return;
    }
    if (!nodesMeasured || !visibility) return;
    const ids = [...visibility.entityVisible].filter(([id, visible]) => visible && !entityIsFaded(visibility, id))
      .map(([id]) => id);
    if (!ids.length) return;
    didInitialFit.current = true;
    if (focusEntityId || focusRelationId) return;
    const neighbors = visibleNeighbors(ids, edgesById.values());
    const root = ids.sort(byVisibleDegree(neighbors))[0];
    const component = new Set([root]);
    for (const id of component) {
      for (const neighbor of neighbors.get(id)!) component.add(neighbor);
    }
    const initial = useWorkbenchStore.getState();
    void fit({ nodeIds: [...component], firstViewRoot: root, duration: 0, defer: true, isCurrent: () => {
      const state = useWorkbenchStore.getState();
      return !state.isPreview && state.activeCaseId === caseId &&
        state.snapshot?.entities === initial.snapshot?.entities && state.snapshot?.relations === initial.snapshot?.relations &&
        state.asOfTs === initial.asOfTs && state.filters === initial.filters && state.timelineRange === initial.timelineRange &&
        state.pathQuery === initial.pathQuery && state.manuallyRevealedEntityIds === initial.manuallyRevealedEntityIds;
    } });
  }, [inPreview, nodesMeasured, viewportInitialized, snapshot, visibility, edgesById,
    setViewport, fit, focusEntityId, focusRelationId]);

  // Hidden browser items open their inspector without touching the graph camera or selection.
  const handledEntity = useRef<InspectionTarget | null>(null);
  useEffect(() => {
    if (!focusEntityId || !focusInspection) { handledEntity.current = null; return; }
    const state = useWorkbenchStore.getState();
    if (state.isPreview) { handledEntity.current = focusInspection; return; }
    if (!snapshot || !visibility) return;
    if (
      focusInspection === handledEntity.current ||
      (focusInspection !== state.inspectionTarget && focusInspection !== state.inspectorFocus)
    ) return;
    const entity = entityById.get(focusEntityId);
    const visible = canFocusEntity(visibility, focusEntityId);
    if (visible && !viewportInitialized) return;
    handledEntity.current = focusInspection;
    if (entity && visible) {
      void fit({ nodeIds: [entity.id], isCurrent: () => {
        const state = useWorkbenchStore.getState();
        return !state.isPreview && state.selectedEntityIds.includes(entity.id) &&
          (focusInspection === state.inspectionTarget || focusInspection === state.inspectorFocus);
      } });
    }
    onFocusHandled?.();
  }, [inPreview, focusEntityId, focusInspection, snapshot, visibility, entityById, viewportInitialized, fit, onFocusHandled]);

  const handledRelation = useRef<InspectionTarget | null>(null);
  useEffect(() => {
    if (!focusRelationId || !focusInspection) { handledRelation.current = null; return; }
    const state = useWorkbenchStore.getState();
    if (state.isPreview) { handledRelation.current = focusInspection; return; }
    if (!snapshot || focusInspection === handledRelation.current ||
        (focusInspection !== state.inspectionTarget && focusInspection !== state.inspectorFocus)) return;
    const id = focusRelationId;
    const edge = edgesById.get(id);
    if (edge && (!nodesMeasured || !viewportInitialized)) return;
    handledRelation.current = focusInspection;
    if (edge && !edge.data?.faded) {
      const review = state.activeReviewId ? state.reviewsById[state.activeReviewId] : undefined;
      const edgeIds = review?.kind === 'conflict'
        ? [...new Set([id, ...review.conflict_relation_ids])].filter(relationId => edgesById.has(relationId)) : [id];
      void fit({ edgeIds, isCurrent: () => {
        const state = useWorkbenchStore.getState();
        return !state.isPreview && (focusInspection === state.inspectionTarget || focusInspection === state.inspectorFocus);
      } });
    }
    onFocusRelationHandled?.();
  }, [inPreview, focusRelationId, focusInspection, snapshot, edgesById, nodesMeasured,
    viewportInitialized, fit, onFocusRelationHandled]);
}
