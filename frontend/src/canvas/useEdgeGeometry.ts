import { useCallback, useMemo } from 'react';
import { useStore, type InternalNode, type Rect, type ReactFlowState, type XYPosition } from '@xyflow/react';
import { shallow } from 'zustand/shallow';
import { computeEdgeGeometry, computeRoutedGeometry } from './edgeGeometry';
import { useCanvasRoutes } from './routing/CanvasRoutingProvider';
import { alignedPortCoordinate, portPoint, type Port, type RoutedEdge } from './routing/routeScene';

export function measuredNodeRect(node: InternalNode | undefined): Rect | null {
  if (!node?.measured.width || !node.measured.height) return null;
  return { ...node.internals.positionAbsolute, width: node.measured.width, height: node.measured.height };
}

function insidePlannedRect(measured: Rect, planned: Rect) {
  return Math.abs(measured.x - planned.x) < 1e-6 && Math.abs(measured.y - planned.y) < 1e-6 &&
    measured.width <= planned.width + 0.5 && measured.height <= planned.height + 0.5;
}

const crossAxis = (port: Port) => port.side === 'left' || port.side === 'right' ? 'y' : 'x';
const samePoint = (a: XYPosition, b: XYPosition) => a.x === b.x && a.y === b.y;

function adaptRoute(route: RoutedEdge, from: Rect, to: Rect) {
  const { points, source, target } = route;
  const first = portPoint(from, source);
  const last = portPoint(to, target);
  if (samePoint(first, points[0]) && samePoint(last, points.at(-1)!)) return route;
  const axis = crossAxis(source);
  if (route.aligned && points.length === 2 && axis === crossAxis(target)) {
    const aligned = alignedPortCoordinate(from, to, axis);
    if (aligned !== undefined && Math.abs(aligned - points[0][axis]) <= 1) {
      const length = axis === 'x' ? 'width' : 'height';
      return { ...route, source: { ...source, fraction: (aligned - from[axis]) / from[length] },
        target: { ...target, fraction: (aligned - to[axis]) / to[length] },
        points: [{ ...first, [axis]: aligned }, { ...last, [axis]: aligned }] };
    }
  }
  const connect = (tip: XYPosition, port: Port, anchor: XYPosition, neighbor: XYPosition) => {
    const cross = crossAxis(port);
    if (tip[cross] === anchor[cross]) return [tip];
    const along = cross === 'x' ? 'y' : 'x';
    const bridge = anchor[along] + Math.sign(neighbor[along] - anchor[along]) *
      Math.min(2, Math.abs(neighbor[along] - anchor[along]) / 4);
    return [tip, { ...tip, [along]: bridge }, { ...anchor, [along]: bridge }];
  };
  return { ...route, points: [
    ...connect(first, source, points[0], points[1]), ...points.slice(1, -1),
    ...connect(last, target, points.at(-1)!, points.at(-2)!).reverse(),
  ] };
}

export function useEdgeGeometry(
  relationId: string, source: string, target: string, lane: number,
  sourceX?: number, sourceY?: number, targetX?: number, targetY?: number,
) {
  const coordinates = useStore(useCallback((state: ReactFlowState) => {
    const from = state.nodeLookup.get(source);
    const to = state.nodeLookup.get(target);
    return [
      from?.internals.positionAbsolute.x, from?.internals.positionAbsolute.y,
      from?.measured.width, from?.measured.height,
      to?.internals.positionAbsolute.x, to?.internals.positionAbsolute.y,
      to?.measured.width, to?.measured.height,
    ];
  }, [source, target]), shallow);

  const routing = useCanvasRoutes();
  const routed = routing?.routes.get(relationId);
  const plannedFrom = routing?.scene.value.obstacles[source];
  const plannedTo = routing?.scene.value.obstacles[target];

  return useMemo(() => {
    const [x, y, width, height, tx, ty, tw, th] = coordinates;
    const from = x !== undefined && y !== undefined && width && height
      ? { x, y, width, height }
      : sourceX !== undefined && sourceY !== undefined ? { x: sourceX, y: sourceY, width: 0, height: 0 } : null;
    const to = tx !== undefined && ty !== undefined && tw && th
      ? { x: tx, y: ty, width: tw, height: th }
      : targetX !== undefined && targetY !== undefined ? { x: targetX, y: targetY, width: 0, height: 0 } : null;
    if (!from || !to) return null;
    if (routed?.sourceId === source && routed.targetId === target && plannedFrom && plannedTo &&
        insidePlannedRect(from, plannedFrom) && insidePlannedRect(to, plannedTo)) {
      const geometry = computeRoutedGeometry(adaptRoute(routed, from, to), from, to);
      if (geometry) return geometry;
    }
    return computeEdgeGeometry(from, to, source, target, lane);
  }, [coordinates, source, target, lane, sourceX, sourceY, targetX, targetY, routed, plannedFrom, plannedTo]);
}
