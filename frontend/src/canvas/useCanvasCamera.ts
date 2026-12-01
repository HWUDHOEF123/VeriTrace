import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useReactFlow, useStoreApi, type Rect, type Viewport } from '@xyflow/react';
import type { EntityFlowNode, CanvasLodLevel } from './EntityNode';
import { computeEdgeGeometry, unionBounds } from './edgeGeometry';
import type { WorkbenchEdge } from './labelPlacement';
import { measuredNodeRect } from './useEdgeGeometry';
import { canvasFitViewport, FIRST_VIEW_ZOOM, MAX_ZOOM, MIN_ZOOM, motionDuration } from './viewport';

export function canvasLod(zoom: number): CanvasLodLevel {
  if (zoom < 0.35) return 'dot';
  if (zoom < 0.55) return 'compact';
  if (zoom < 0.92) return 'overview';
  return 'full';
}

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const sameViewport = (a: Viewport, b: Viewport) =>
  Math.abs(a.zoom - b.zoom) < 1e-6 && Math.hypot(a.x - b.x, a.y - b.y) < 0.01;

export function useCanvasCamera() {
  const canvas = useRef<HTMLDivElement>(null);
  const flow = useRef<HTMLDivElement>(null);
  const requestId = useRef(0);
  const [firstView, setFirstView] = useState<{ visible: number; total: number; isCurrent: () => boolean } | null>(null);
  const store = useStoreApi();
  const { getNodes, getNode, getInternalNode, getEdges, getEdge, getViewport, setViewport } =
    useReactFlow<EntityFlowNode, WorkbenchEdge>();
  const cancel = useCallback(() => { ++requestId.current; setFirstView(null); }, []);
  const capture = useCallback(() => {
    const id = requestId.current;
    return () => id === requestId.current;
  }, []);
  useLayoutEffect(() => () => { ++requestId.current; }, []);

  const readBounds = useCallback((nodeIds?: readonly string[], edgeIds?: readonly string[]) => {
    let bounds: Rect | null = null;
    const include = (rect: Rect) => { bounds = bounds ? unionBounds(bounds, rect) : rect; };
    const fitAll = nodeIds === undefined && edgeIds === undefined;
    const nodes = fitAll ? getNodes() : (nodeIds ?? []).map(getNode);
    for (const node of nodes) {
      if (!node || node.hidden || node.data.faded) continue;
      const rect = measuredNodeRect(getInternalNode(node.id));
      if (!rect) return null;
      include(rect);
    }
    const edges = fitAll ? getEdges().filter((edge) => edge.source === edge.target) : (edgeIds ?? []).map(getEdge);
    for (const edge of edges) {
      if (!edge || edge.hidden || edge.data?.faded || getNode(edge.source)?.hidden || getNode(edge.target)?.hidden) continue;
      const from = measuredNodeRect(getInternalNode(edge.source));
      const to = measuredNodeRect(getInternalNode(edge.target));
      if (!from || !to) return null;
      include(unionBounds(unionBounds(from, to),
        computeEdgeGeometry(from, to, edge.source, edge.target, edge.data?.lane).bounds));
    }
    return bounds;
  }, [getEdge, getEdges, getNode, getNodes, getInternalNode]);

  const fit = useCallback(async ({
    nodeIds, edgeIds, firstViewRoot, duration = 220, defer = false, isCurrent = () => true,
  }: {
    nodeIds?: readonly string[];
    edgeIds?: readonly string[];
    firstViewRoot?: string;
    duration?: number;
    defer?: boolean;
    isCurrent?: () => boolean;
  } = {}) => {
    const id = ++requestId.current;
    if (!firstViewRoot) setFirstView(null);
    let applied: Viewport | null = null;
    let maxZoom = !firstViewRoot && (nodeIds || edgeIds) ? (edgeIds?.length ? 1.25 : 1.15) : MAX_ZOOM;
    for (let attempt = 0; attempt < 12; attempt++) {
      if (attempt || duration || defer) {
        // Selection may open the inspector and resize the graph stage.
        await frame();
        await frame();
      }
      if (id !== requestId.current || !canvas.current || !flow.current || !isCurrent()) return;
      const current = getViewport();
      if (applied && !sameViewport(current, applied)) return;
      const box = flow.current.getBoundingClientRect();
      const { width, height } = store.getState();
      if (!box.width || !box.height || Math.abs(width - box.width) > 1 || Math.abs(height - box.height) > 1) continue;
      const bounds = readBounds(nodeIds, edgeIds);
      if (!bounds) continue;
      let next = canvasFitViewport(canvas.current, box, bounds, MIN_ZOOM, maxZoom);
      if (firstViewRoot && next && next.zoom < FIRST_VIEW_ZOOM) {
        const root = readBounds([firstViewRoot]);
        next = root && canvasFitViewport(canvas.current, box, root, FIRST_VIEW_ZOOM, FIRST_VIEW_ZOOM);
      }
      if (!next) return;
      if (!sameViewport(current, next)) await setViewport(next, { duration: applied ? 0 : motionDuration(duration) });
      if (canvasLod(current.zoom) === canvasLod(next.zoom)) {
        if (firstViewRoot && id === requestId.current && isCurrent()) {
          let visible = 0;
          let total = 0;
          for (const node of getNodes()) {
            if (node.hidden || node.data.faded) continue;
            total++;
            const rect = measuredNodeRect(getInternalNode(node.id));
            if (!rect) continue;
            const left = rect.x * next.zoom + next.x;
            const top = rect.y * next.zoom + next.y;
            if (left < width && top < height && left + rect.width * next.zoom > 0 && top + rect.height * next.zoom > 0) {
              visible++;
            }
          }
          setFirstView({ visible, total, isCurrent });
        }
        return;
      }
      // A correction can lower zoom as measured cards change across LODs.
      maxZoom = next.zoom;
      applied = next;
    }
  }, [getInternalNode, getNodes, getViewport, readBounds, setViewport, store]);

  const fitSelection = useCallback((
    entityIds: readonly string[], relationIds: readonly string[],
  ) => fit({ nodeIds: entityIds, edgeIds: relationIds }),
  [fit]);

  return { canvas, flow, fit, fitSelection, cancel, capture, firstView: firstView?.isCurrent() ? firstView : null };
}
