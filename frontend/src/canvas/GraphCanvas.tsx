import { useCallback, useLayoutEffect, useMemo, type RefObject } from 'react';
import { ReactFlowProvider, type NodeChange } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { ObjectDeleteTargets } from '../api/types';
import type { RelationCreateOptions } from '../panels/RelationCreateDialog';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { selectTimeMotion } from '../store/selectors/timeline';
import { type InspectionTarget, useWorkbenchStore } from '../store/workbenchStore';
import { CanvasStage } from './CanvasStage';
import type { EntityFlowNode } from './EntityNode';
import { useCanvasDrag } from './hooks/useCanvasDrag';
import { useCanvasFocus } from './hooks/useCanvasFocus';
import { useCanvasModel } from './hooks/useCanvasModel';
import { useCanvasSelection } from './hooks/useCanvasSelection';
import { usePreviewCamera } from './hooks/usePreviewCamera';
import { ContextualEdgeLabel, RelationInteractionContext } from './labelPlacement';
import { CanvasNotices, CanvasEmptyState } from './overlays/CanvasNotices';
import { CanvasToolbar } from './tools/CanvasToolbar';
import { useCanvasTools } from './tools/useCanvasTools';
import { useCanvasCamera } from './useCanvasCamera';
import './canvas.css';

export interface GraphCanvasProps {
  stageRef?: RefObject<HTMLDivElement | null>;
  onOpenMergeModal: (entityIds: string[]) => void;
  onOpenAddSource?: () => void;
  onOpenAddEntity?: () => void;
  onOpenAddRelation?: (options?: RelationCreateOptions) => void;
  onOpenDeleteObjects?: (targets: ObjectDeleteTargets) => void;
  readOnly?: boolean;
  onFocusRelationHandled?: () => void;
  onFocusHandled?: () => void;
  focusInspection?: InspectionTarget | null;
}

function GraphCanvasInner(props: GraphCanvasProps) {
  const { onFocusHandled, onFocusRelationHandled, focusInspection, readOnly = false, stageRef } = props;
  const camera = useCanvasCamera();
  const { canvas, flow, fit, cancel: cancelCamera, capture: captureCamera } = camera;
  const setStage = useCallback((element: HTMLDivElement | null) => {
    canvas.current = element;
    if (stageRef) stageRef.current = element;
  }, [canvas, stageRef]);
  const mode = useWorkbenchStore(selectWorkspaceMode);
  const canWrite = mode.canWrite && !readOnly;
  const inPreview = mode.kind === 'preview';
  const qaAllowed = mode.canAsk && (!readOnly || mode.kind === 'live_sample');
  const selection = useCanvasSelection(cancelCamera);
  const { interaction, makeEdgeAttributes, onLabelActivate, onNodesSelectionChange } = selection;
  const drag = useCanvasDrag(canWrite || mode.layoutDraftOnly, cancelCamera);
  const { dragging, dragPositions, refreshMeasurements, onNodesPositionChange, onDragStop } = drag;
  const model = useCanvasModel({ canWrite, inPreview, dragPositions, refreshMeasurements, makeEdgeAttributes });
  const {
    snapshot, activeCaseId, style, path, showPath, visibility, base, positions, nodes, flowEdges,
    edgesById, entityById, relationGroups, selectedRelation,
  } = model;
  const canEditLayout = mode.canEditLayout && (mode.layoutDraftOnly || !readOnly) && snapshot?.case.id === activeCaseId;
  const { toolbar, pending, effectiveMode, canDrag, onCardSizes } = useCanvasTools({
    ...props, model, drag, camera, selection, canWrite, inPreview, qaAllowed, canEditLayout, layoutDraftOnly: mode.layoutDraftOnly,
  });
  const timeMotion = useWorkbenchStore(selectTimeMotion);
  usePreviewCamera({ inPreview, activeCaseId, snapshot, visibility, hasNodes: nodes.length > 0, fit, captureCamera });
  useLayoutEffect(() => interaction.prune(edgesById), [interaction, edgesById]);
  useCanvasFocus({
    inPreview, snapshot, visibility, entityById, edgesById, fit, focusInspection, onFocusHandled, onFocusRelationHandled,
  });

  const onNodesChange = useCallback((changes: NodeChange<EntityFlowNode>[]) => {
    onNodesSelectionChange(changes);
    onNodesPositionChange(changes, base, pending);
  }, [onNodesSelectionChange, onNodesPositionChange, base, pending]);
  const handleDragStop = useCallback((_event: unknown, node: EntityFlowNode, nodes: EntityFlowNode[]) =>
    onDragStop(node, nodes, base, pending), [onDragStop, base, pending]);
  const onMoveStart = useCallback((event: MouseEvent | TouchEvent | null) => {
    if (event) cancelCamera();
  }, [cancelCamera]);
  const label = useMemo(() => <ContextualEdgeLabel interaction={interaction} edges={edgesById}
    groups={relationGroups} selectedId={selectedRelation} onActivate={inPreview ? undefined : onLabelActivate} />,
  [interaction, edgesById, relationGroups, selectedRelation, onLabelActivate, inPreview]);
  const isEmpty = !snapshot?.entities.length;
  return (
    <div data-testid="graph-canvas" data-workbench-style={style}
      className="vt-canvas h-full min-h-0 w-full flex-1"
      style={{ background: 'var(--vt-canvas-bg)', border: 'var(--vt-canvas-frame-width) solid var(--vt-canvas-frame)' }}>
      <div ref={setStage} className="vt-canvas-stage"
        onPointerDownCapture={inPreview ? cancelCamera : undefined}
        onWheelCapture={inPreview ? cancelCamera : undefined}
        onKeyDownCapture={inPreview ? cancelCamera : undefined}
        onClickCapture={inPreview ? cancelCamera : undefined}>
        <RelationInteractionContext.Provider value={interaction.store}>
          <CanvasStage flow={flow} positions={positions} routingSuspended={dragging || timeMotion !== 'idle'}
            onCardSizes={onCardSizes} inPreview={inPreview} mode={effectiveMode} workbenchStyle={style}
            nodes={nodes} edges={flowEdges} onNodesChange={onNodesChange} onEdgesChange={selection.onEdgesChange}
            onNodeClick={selection.onNodeClick} onEdgeClick={selection.onRelationClick}
            onEdgeMouseEnter={selection.onRelationEnter} onEdgeMouseLeave={selection.onRelationLeave}
            nodesDraggable={canDrag} onNodeDragStart={drag.onDragStart} onNodeDragStop={handleDragStop}
            onPaneClick={selection.onPaneClick} onClick={selection.onFlowClick} onMoveStart={onMoveStart}
            onSelectionStart={selection.onSelectionStart}>
            {label}
          </CanvasStage>
        </RelationInteractionContext.Provider>

        {isEmpty && <CanvasEmptyState readOnly={!canWrite} />}

        <div className="vt-canvas-overlays">
          {!inPreview && <CanvasToolbar {...toolbar} />}
        </div>
        {!inPreview && <CanvasNotices showPath={showPath} path={path}
          filteredEmpty={!isEmpty && Boolean(base) && nodes.length === 0}
          firstView={camera.firstView} fitAll={toolbar.fit.run} />}
      </div>
    </div>
  );
}

export function GraphCanvas(props: GraphCanvasProps) {
  const caseId = useWorkbenchStore((s) => s.snapshot?.case.id);
  return <ReactFlowProvider key={caseId}><GraphCanvasInner {...props} /></ReactFlowProvider>;
}
