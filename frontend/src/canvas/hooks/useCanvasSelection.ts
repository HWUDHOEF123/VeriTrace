import { useCallback, useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent } from 'react';
import { useReactFlow, useStoreApi, type EdgeChange, type NodeChange } from '@xyflow/react';
import { entityIsFaded, selectVisibleGraph } from '../../store/selectors/visibleGraph';
import { currentInspectorEntry, useWorkbenchStore } from '../../store/workbenchStore';
import type { EntityFlowNode } from '../EntityNode';
import { useRelationInteraction, type WorkbenchEdge } from '../labelPlacement';

export function useCanvasSelection(cancelCamera: () => void) {
  const flowStore = useStoreApi();
  const { screenToFlowPosition } = useReactFlow();
  const interaction = useRelationInteraction();
  const pendingSelection = useRef<{ baseline: ReturnType<typeof useWorkbenchStore.getState>; entities: string[]; relations: string[] } | null>(null);
  const boxPointer = useRef<{ target: Element; pointerId: number } | null>(null);
  const onSelectionStart = useCallback((event: ReactMouseEvent) => {
    const pointer = event.nativeEvent;
    if (pointer instanceof globalThis.PointerEvent && pointer.target instanceof Element) {
      boxPointer.current = { target: pointer.target, pointerId: pointer.pointerId };
    }
  }, []);
  useLayoutEffect(() => useWorkbenchStore.subscribe((state, previous) => {
    if (state.isPreview && !previous.isPreview) {
      pendingSelection.current = null;
      cancelCamera();
      const pointer = boxPointer.current;
      boxPointer.current = null;
      // Let React Flow stop the box gesture's pending auto-pan before its handlers are disabled.
      if (flowStore.getState().userSelectionActive && pointer?.target.hasPointerCapture(pointer.pointerId)) {
        pointer.target.dispatchEvent(new globalThis.PointerEvent('pointercancel', { bubbles: true, pointerId: pointer.pointerId }));
      }
    }
  }), [cancelCamera, flowStore]);

  const activateRelation = useCallback((edge: WorkbenchEdge, event: {
    shiftKey: boolean; metaKey: boolean; ctrlKey: boolean;
  }, selectRelation: boolean) => {
    const state = useWorkbenchStore.getState();
    if (state.isPreview) return;
    if (!edge.data?.faded && (event.shiftKey || event.metaKey || event.ctrlKey)) {
      // React Flow handles modified clicks on the stroke. Pills and key activation use the same toggle.
      if (selectRelation) {
        const ids = new Set(state.selectedRelationIds);
        if (!ids.delete(edge.id)) ids.add(edge.id);
        const graph = selectVisibleGraph(state);
        state.setSelection(state.selectedEntityIds.filter(id => !entityIsFaded(graph, id)),
          [...ids].filter(id => !graph?.relationState.get(id)?.faded), true);
      }
      return;
    }
    state.inspectTarget({ kind: 'relation', id: edge.id }, true);
  }, []);
  const makeEdgeAttributes = useCallback((edge: WorkbenchEdge): WorkbenchEdge['domAttributes'] => ({
    onFocus: (event) => {
      if (event.currentTarget.matches(':focus-visible')) interaction.focus(edge.id);
    },
    onBlur: () => interaction.blur(edge.id),
    onKeyDown: (event) => {
      if (event.key === 'Escape') event.currentTarget.blur();
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      activateRelation(edge, event, true);
    },
  }), [interaction, activateRelation]);

  const queueCanvasSelection = useCallback((entities: string[], relations: string[]) => {
    if (pendingSelection.current) {
      pendingSelection.current.entities = entities;
      pendingSelection.current.relations = relations;
      return;
    }
    const queued = { baseline: useWorkbenchStore.getState(), entities, relations };
    pendingSelection.current = queued;
    // React Flow can send separate node and edge changes for the same user gesture.
    queueMicrotask(() => {
      if (pendingSelection.current !== queued) return;
      pendingSelection.current = null;
      const state = useWorkbenchStore.getState();
      const { baseline } = queued;
      if (!state.isPreview && state.activeCaseId === baseline.activeCaseId && state.selectedEntityIds === baseline.selectedEntityIds &&
        state.selectedRelationIds === baseline.selectedRelationIds && state.inspectionTarget === baseline.inspectionTarget) {
        const graph = selectVisibleGraph(state);
        state.setSelection(queued.entities.filter(id => !entityIsFaded(graph, id)),
          queued.relations.filter(id => !graph?.relationState.get(id)?.faded), true);
      }
    });
  }, []);

  const onNodesSelectionChange = useCallback((changes: NodeChange<EntityFlowNode>[]) => {
    const state = useWorkbenchStore.getState();
    if (state.isPreview) return;
    const ids = new Set(pendingSelection.current?.entities ?? state.selectedEntityIds);
    let selectionChanged = false;
    for (const change of changes) {
      if (change.type === 'select') {
        if (change.selected && !ids.has(change.id)) {
          ids.add(change.id);
          selectionChanged = true;
        } else if (!change.selected && ids.delete(change.id)) selectionChanged = true;
      }
    }
    if (selectionChanged) queueCanvasSelection([...ids], pendingSelection.current?.relations ?? state.selectedRelationIds);
  }, [queueCanvasSelection]);

  const onEdgesChange = useCallback((changes: EdgeChange<WorkbenchEdge>[]) => {
    const state = useWorkbenchStore.getState();
    if (state.isPreview) return;
    const ids = new Set(pendingSelection.current?.relations ?? state.selectedRelationIds);
    let changed = false;
    for (const change of changes) {
      if (change.type !== 'select' || !Object.hasOwn(state.relationsById, change.id)) continue;
      if (change.selected && !ids.has(change.id)) {
        ids.add(change.id);
        changed = true;
      } else if (!change.selected && ids.delete(change.id)) changed = true;
    }
    if (changed) queueCanvasSelection(pendingSelection.current?.entities ?? state.selectedEntityIds, [...ids]);
  }, [queueCanvasSelection]);

  const clear = useCallback(() => {
    cancelCamera();
    interaction.clear();
    useWorkbenchStore.getState().clearSelection();
  }, [cancelCamera, interaction]);
  const onPaneClick = useCallback(() => {
    const state = useWorkbenchStore.getState();
    if (state.isPreview) return;
    const inspectingDetail = currentInspectorEntry(state).kind !== 'case';
    if (inspectingDetail || state.selectedEntityIds.length || state.selectedRelationIds.length || state.inspectionTarget) {
      state.setSelection([], [], true);
    }
    // [F5] Record the path in inspector history before dismissing its emphasis.
    if (state.pathQuery) state.clearPath();
  }, []);
  const onFlowClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.classList.contains('react-flow__nodesselection-rect')) {
      onPaneClick();
      flowStore.setState({ nodesSelectionActive: false });
    }
  }, [flowStore, onPaneClick]);
  const onNodeClick = useCallback((event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }, node: EntityFlowNode) => {
    if (node.data?.faded || (!event.shiftKey && !event.metaKey && !event.ctrlKey)) {
      const state = useWorkbenchStore.getState();
      if (state.isPreview) return;
      state.inspectTarget({ kind: 'entity', id: node.id }, true);
      if (state.pathQuery) state.clearPath();
    }
  }, []);
  const onRelationClick = useCallback((event: Parameters<typeof activateRelation>[1], edge: WorkbenchEdge) =>
    activateRelation(edge, event, false), [activateRelation]);
  const onRelationEnter = useCallback((event: { clientX: number; clientY: number }, edge: WorkbenchEdge) =>
    !edge.data?.faded && interaction.enter(edge.id, screenToFlowPosition({ x: event.clientX, y: event.clientY }, { snapToGrid: false })),
  [interaction, screenToFlowPosition]);
  const onRelationLeave = useCallback((_event: unknown, edge: WorkbenchEdge) => interaction.leave(edge.id), [interaction]);
  const onLabelActivate = useCallback((event: Parameters<typeof activateRelation>[1], edge: WorkbenchEdge, memberIds: string[]) => {
    const state = useWorkbenchStore.getState();
    if (state.isPreview) return;
    if (memberIds.length > 1 && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      state.navigateInspector({ kind: 'multi_relation', ids: memberIds });
    } else {
      activateRelation(edge, event, true);
    }
  }, [activateRelation]);

  return {
    interaction, makeEdgeAttributes, clear, onNodesSelectionChange, onEdgesChange, onSelectionStart,
    onPaneClick, onFlowClick, onNodeClick, onRelationClick, onRelationEnter, onRelationLeave, onLabelActivate,
  };
}
