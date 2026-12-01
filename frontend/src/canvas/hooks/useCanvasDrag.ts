import { useCallback, useEffect, useRef, useState } from 'react';
import { useStoreApi, type NodeChange, type OnNodeDrag } from '@xyflow/react';
import { selectWorkspaceMode } from '../../store/selectors/workspaceMode';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { projectPositions, type Positions } from '../arrangement';
import type { EntityFlowNode } from '../EntityNode';

const EMPTY_POSITIONS: Positions = {};

type DragGesture = { nodeId: string; ids: ReadonlySet<string>; touch: boolean; cancelled: boolean };

export function useCanvasDrag(canDrag: boolean, cancelCamera: () => void) {
  const flow = useStoreApi();
  const [dragPositions, setDragPositions] = useState<Positions>(EMPTY_POSITIONS);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<DragGesture | null>(null);
  const dragIds = useRef(new Set<string>());
  const [refreshMeasurements, setRefreshMeasurements] = useState<ReadonlySet<string>>();

  const clearDragPreview = useCallback(() => {
    if (dragIds.current.size) setRefreshMeasurements(dragIds.current);
    dragIds.current = new Set();
    setDragging(false);
    setDragPositions(EMPTY_POSITIONS);
  }, []);

  const cancelDrag = useCallback(() => {
    const gesture = drag.current;
    if (!gesture || gesture.cancelled) return false;
    gesture.cancelled = true;
    clearDragPreview();
    return true;
  }, [clearDragPreview]);

  useEffect(() => {
    const releaseTouch = (event: TouchEvent) => {
      const gesture = drag.current;
      if (!gesture?.cancelled || !gesture.touch || event.touches.length) return;
      // D3 can send a final for each finger, even when it never calls onNodeDragStop.
      setTimeout(() => { if (drag.current === gesture) drag.current = null; }, 0);
    };
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('touchend', releaseTouch, true);
    window.addEventListener('touchcancel', releaseTouch, true);
    return () => {
      window.removeEventListener('blur', cancelDrag);
      window.removeEventListener('touchend', releaseTouch, true);
      window.removeEventListener('touchcancel', releaseTouch, true);
    };
  }, [cancelDrag]);

  useEffect(() => flow.subscribe(({ nodeLookup }) => {
    // Removing the grabbed card can detach the listener before it delivers a final batch.
    const gesture = drag.current;
    if (!gesture || nodeLookup.has(gesture.nodeId)) return;
    cancelDrag();
    const { entityById } = useWorkbenchStore.getState();
    if ([...gesture.ids].every(id => !Object.hasOwn(entityById, id))) drag.current = null;
  }), [flow, cancelDrag]);

  const writePositions = useCallback((base: Positions, patch: Positions) => {
    const state = useWorkbenchStore.getState();
    const mode = selectWorkspaceMode(state);
    if (!canDrag || !mode.canEditLayout) return;
    const next = projectPositions(base, patch);
    const positions = Object.fromEntries(Object.keys(patch).filter(id =>
      Object.hasOwn(state.entityById, id) && next[id] !== base[id]).map(id => [id, next[id]]));
    if (!Object.keys(positions).length) return;
    state.updateLocalPositions(positions, { persist: !mode.layoutDraftOnly, saveUndo: true, operation: 'move' });
  }, [canDrag]);

  const onNodesPositionChange = useCallback((
    changes: NodeChange<EntityFlowNode>[], base: Positions | null, pending: boolean,
  ) => {
    const gesture = drag.current;
    const canMove = canDrag && !pending && !useWorkbenchStore.getState().isPreview;
    if (gesture?.cancelled || (!gesture && !canMove)) return;
    const patch: Positions = {};
    let finished = false;
    for (const change of changes) {
      if (change.type !== 'position' || (gesture ? !gesture.ids.has(change.id) : change.dragging === true)) continue;
      if (change.dragging === false) finished = true;
      if (change.position) patch[change.id] = change.position;
    }
    if (gesture && finished) {
      // Both release and abort send final positions. Only release goes on to call onNodeDragStop.
      drag.current = null;
      clearDragPreview();
    }
    if (!canMove) return;
    const ids = Object.keys(patch);
    if (ids.length === 0) return;
    if (gesture && !finished) {
      for (const id of ids) dragIds.current.add(id);
      setDragPositions(old => ({ ...old, ...patch }));
    } else if (base) writePositions(base, patch);
  }, [canDrag, clearDragPreview, writePositions]);

  const onDragStart = useCallback<OnNodeDrag<EntityFlowNode>>((event, node, nodes) => {
    cancelCamera();
    drag.current = {
      nodeId: node.id, ids: new Set([node.id, ...nodes.map(({ id }) => id)]),
      touch: 'touches' in event, cancelled: false,
    };
    setDragging(true);
  }, [cancelCamera]);
  const onDragStop = useCallback((node: EntityFlowNode | undefined, _nodes: EntityFlowNode[], _base: Positions | null, _pending: boolean) => {
    const gesture = drag.current;
    if (!gesture || (node && !gesture.ids.has(node.id))) return;
    drag.current = null;
    if (!gesture.cancelled) clearDragPreview();
  }, [clearDragPreview]);

  const dragIsActive = useCallback(() => Boolean(drag.current && !drag.current.cancelled), []);

  return {
    dragging, dragPositions: canDrag ? dragPositions : EMPTY_POSITIONS, refreshMeasurements, dragIsActive,
    cancelDrag, onNodesPositionChange, onDragStart, onDragStop,
  };
}
