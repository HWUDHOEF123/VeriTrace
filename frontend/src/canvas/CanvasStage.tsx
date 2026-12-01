import { memo, useCallback, useLayoutEffect, useMemo, useRef, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { Panel, ReactFlow, SelectionMode, useStore, useStoreApi } from '@xyflow/react';
import { shallow } from 'zustand/shallow';
import type { WorkbenchStyle } from '../api/types';
import type { CardSizes } from '../engine/layout';
import { EntityNode, type EntityFlowNode } from './EntityNode';
import { RelationEdge } from './RelationEdge';
import type { WorkbenchEdge } from './labelPlacement';
import { CanvasRoutingProvider } from './routing/CanvasRoutingProvider';
import type { Positions } from './arrangement';
import { CanvasBackground } from './CanvasBackground';
import { canvasLod } from './useCanvasCamera';
import { MAX_ZOOM, MIN_ZOOM } from './viewport';
import { useWorkbenchStore } from '../store/workbenchStore';
import { entityIsFaded, selectVisibleGraph } from '../store/selectors/visibleGraph';
import { useTimeVisibilityLayer } from './timeVisibilityLayer';
import { canvasTools as t } from '../i18n/zh-CN/canvas-tools';

export type CanvasMode = 'pan' | 'select';

const NODE_TYPES = { entity: EntityNode } as const;
const EDGE_TYPES = { relation: RelationEdge } as const;
const CanvasFlow = memo(ReactFlow<EntityFlowNode, WorkbenchEdge>);
const MULTI_SELECTION_KEYS = ['Shift', 'Meta', 'Control'];
const SECONDARY_PAN_BUTTONS = [1, 2];
const PRO_OPTIONS = { hideAttribution: true } as const;

const CanvasMiniMap = memo(function CanvasMiniMap({ nodes, positions }: {
  nodes: readonly EntityFlowNode[];
  positions: Positions;
}) {
  const [x, y, zoom, width, height] = useStore(
    ({ transform, width, height }) => [...transform, width, height] as const, shallow,
  );
  const map = useMemo(() => {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    let marks = '';
    for (const { id, hidden, data } of nodes) {
      const point = positions[id];
      if (hidden || data.faded || !point) continue;
      left = Math.min(left, point.x);
      top = Math.min(top, point.y);
      right = Math.max(right, point.x);
      bottom = Math.max(bottom, point.y);
      marks += `M${point.x},${point.y}h0.01`;
    }
    return { left, top, right, bottom, marks };
  }, [nodes, positions]);
  if (!map.marks || !width || !height) return null;
  const view = { x: -x / zoom, y: -y / zoom, width: width / zoom, height: height / zoom };
  const left = Math.min(map.left, view.x);
  const top = Math.min(map.top, view.y);
  const spanX = Math.max(map.right, view.x + view.width) - left;
  const spanY = Math.max(map.bottom, view.y + view.height) - top;
  const pad = Math.max(spanX, spanY) * 0.04;
  return (
    <Panel position="top-right" className="react-flow__minimap overflow-hidden rounded-md border border-[var(--vt-border)]"
      style={{ pointerEvents: 'none', background: 'var(--vt-surface-elevated)' }}>
      <svg width="110" height="68" viewBox={`${left - pad} ${top - pad} ${spanX + 2 * pad} ${spanY + 2 * pad}`}
        role="img" aria-label={t.minimap}>
        <path d={map.marks} fill="none" stroke="var(--vt-text-secondary)" strokeLinecap="round" strokeWidth="2.5"
          vectorEffect="non-scaling-stroke" data-minimap-nodes="" />
        <rect {...view} fill="none" stroke="var(--vt-accent)" vectorEffect="non-scaling-stroke" />
      </svg>
    </Panel>
  );
});

type FlowProps = Pick<ComponentProps<typeof CanvasFlow>,
  'nodes' | 'edges' | 'onNodesChange' | 'onEdgesChange' |
  'onNodeClick' | 'onEdgeClick' | 'onEdgeMouseEnter' | 'onEdgeMouseLeave' |
  'onPaneClick' | 'onClick' | 'onMoveStart' | 'onSelectionStart' |
  'nodesDraggable' | 'onNodeDragStart' | 'onNodeDragStop'>;

export function CanvasStage({
  flow, positions, routingSuspended, onCardSizes, inPreview, mode, workbenchStyle, children,
  onNodeClick, onEdgeClick, onPaneClick, onClick, onNodesChange, onEdgesChange, ...flowProps
}: FlowProps & {
  flow: RefObject<HTMLDivElement | null>;
  positions: Positions;
  routingSuspended: boolean;
  onCardSizes: (sizes: CardSizes) => void;
  inPreview: boolean;
  mode: CanvasMode;
  workbenchStyle: WorkbenchStyle;
  children: ReactNode;
}) {
  const snapshot = useWorkbenchStore(s => s.snapshot);
  const caseId = snapshot?.case.id;
  const flowStore = useStoreApi();
  const rememberViewport = useCallback<NonNullable<ComponentProps<typeof CanvasFlow>['onMoveEnd']>>((_event, viewport) => {
    if (caseId) useWorkbenchStore.getState().rememberCanvasViewport(caseId, viewport);
  }, [caseId]);
  useTimeVisibilityLayer(flow);
  useLayoutEffect(() => {
    const root = flow.current;
    if (!root) return;
    const update = (zoom: number) => {
      const lod = canvasLod(zoom);
      if (root.dataset.lod === lod) return;
      root.dataset.lod = lod;
      // Keep the existing node-level LOD inspection attribute for canvas consumers.
      root.querySelectorAll<HTMLElement>('.vt-entity-node:not([data-lod-override])')
        .forEach(node => { node.dataset.lod = lod; });
    };
    update(flowStore.getState().transform[2]);
    return flowStore.subscribe(state => update(state.transform[2]));
  }, [flow, flowStore]);
  const handleNodesChange = useCallback<NonNullable<FlowProps['onNodesChange']>>(changes => {
    onNodesChange?.(changes.filter(change => {
      if (change.type !== 'select' || !change.selected) return true;
      const graph = selectVisibleGraph(useWorkbenchStore.getState());
      return graph?.entityVisible.get(change.id) && !entityIsFaded(graph, change.id);
    }));
  }, [onNodesChange]);
  const handleEdgesChange = useCallback<NonNullable<FlowProps['onEdgesChange']>>(changes => {
    onEdgesChange?.(changes.filter(change => {
      if (change.type !== 'select' || !change.selected) return true;
      const relation = selectVisibleGraph(useWorkbenchStore.getState())?.relationState.get(change.id);
      return relation?.visible && !relation.faded;
    }));
  }, [onEdgesChange]);
  const selectionKeyCode = inPreview ? null : 'Shift';
  const previousSelectionKey = useRef(selectionKeyCode);
  useLayoutEffect(() => {
    const hadSelectionKey = previousSelectionKey.current !== null;
    previousSelectionKey.current = selectionKeyCode;
    if (selectionKeyCode !== null || !hadSelectionKey) return;
    // React Flow 12 keeps the pressed state after disabling its key. Release it before listener cleanup.
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' }));
    flowStore.setState({ nodesSelectionActive: false, userSelectionActive: false, userSelectionRect: null });
  }, [flowStore, selectionKeyCode]);
  const flowChildren = useMemo(() => <>
    <CanvasBackground workbenchStyle={workbenchStyle} />
    {children}
  </>, [workbenchStyle, children]);
  return (
    <CanvasRoutingProvider snapshot={snapshot} positions={positions} suspended={routingSuspended} onCardSizes={onCardSizes}>
      <CanvasFlow {...flowProps} ref={flow} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES} onMoveEnd={rememberViewport}
        onNodesChange={handleNodesChange} onEdgesChange={handleEdgesChange}
        onNodeClick={inPreview ? undefined : onNodeClick} onEdgeClick={inPreview ? undefined : onEdgeClick}
        onPaneClick={inPreview ? undefined : onPaneClick} onClick={inPreview ? undefined : onClick}
        panOnDrag={mode === 'pan' ? true : SECONDARY_PAN_BUTTONS}
        selectionOnDrag={mode === 'select'} selectionMode={SelectionMode.Partial}
        elementsSelectable={!inPreview} nodesFocusable={!inPreview} edgesFocusable={!inPreview}
        selectionKeyCode={selectionKeyCode} multiSelectionKeyCode={MULTI_SELECTION_KEYS}
        panActivationKeyCode={null} minZoom={MIN_ZOOM} maxZoom={MAX_ZOOM}
        proOptions={PRO_OPTIONS} nodesConnectable={false} deleteKeyCode={null}>
        {flowChildren}
        {!inPreview && flowProps.nodes?.length ? <CanvasMiniMap nodes={flowProps.nodes} positions={positions} /> : null}
      </CanvasFlow>
    </CanvasRoutingProvider>
  );
}
