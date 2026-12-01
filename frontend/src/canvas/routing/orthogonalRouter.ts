import type { XYPosition } from '@xyflow/react';
import { CORNER_RADIUS, OBSTACLE_BUFFER, portPoint, type EdgePorts, type Port, type RouteEdge, type RouteScene, type RoutedEdge } from './routeScene';

const CLEARANCE = CORNER_RADIUS + 1;
type Interval = { start: number; end: number };
type Axis = 'x' | 'y';
const manhattan = (a: XYPosition, b: XYPosition) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

function escape(tip: XYPosition, { side }: Port): XYPosition {
  return {
    x: tip.x + (side === 'left' ? -OBSTACLE_BUFFER : side === 'right' ? OBSTACLE_BUFFER : 0),
    y: tip.y + (side === 'top' ? -OBSTACLE_BUFFER : side === 'bottom' ? OBSTACLE_BUFFER : 0),
  };
}

/** F2: share the blocked row/column intervals across every batch in a scene. */
export function createOrthogonalRouter({ obstacles }: RouteScene) {
  const boxes = Object.values(obstacles);
  const xGuides = [...new Set(boxes.flatMap(box => [box.x - CLEARANCE, box.x + box.width + CLEARANCE]))].sort((a, b) => a - b);
  const yGuides = [...new Set(boxes.flatMap(box => [box.y - CLEARANCE, box.y + box.height + CLEARANCE]))].sort((a, b) => a - b);
  const rows = new Map<number, Interval[]>();
  const columns = new Map<number, Interval[]>();
  const clear = (a: XYPosition, b: XYPosition) => {
    const axis: Axis = a.y === b.y ? 'x' : 'y';
    const across = axis === 'x' ? 'y' : 'x';
    if (a[across] !== b[across]) return false;
    const cache = axis === 'x' ? rows : columns;
    const coordinate = a[across];
    let blocked = cache.get(coordinate);
    if (!blocked) {
      const length = axis === 'x' ? 'width' : 'height';
      const crossLength = axis === 'x' ? 'height' : 'width';
      blocked = boxes.filter(box => coordinate > box[across] - CLEARANCE &&
        coordinate < box[across] + box[crossLength] + CLEARANCE)
        .map(box => ({ start: box[axis] - CLEARANCE, end: box[axis] + box[length] + CLEARANCE }))
        .sort((first, second) => first.start - second.start);
      cache.set(coordinate, blocked);
    }
    const start = Math.min(a[axis], b[axis]);
    const end = Math.max(a[axis], b[axis]);
    for (const segment of blocked) {
      if (segment.start >= end) break;
      if (segment.end > start) return false;
    }
    return true;
  };

  function connect(start: XYPosition, end: XYPosition): XYPosition[] | undefined {
    if (clear(start, end)) return [start, end];
    for (const elbow of [{ x: start.x, y: end.y }, { x: end.x, y: start.y }]) {
      if (clear(start, elbow) && clear(elbow, end)) return [start, elbow, end];
    }
    let dogleg: XYPosition[] | undefined;
    let distance = Infinity;
    for (const axis of ['x', 'y'] as const) {
      for (const guide of axis === 'x' ? xGuides : yGuides) {
        const a = { ...start, [axis]: guide }, b = { ...end, [axis]: guide };
        const length = manhattan(start, a) + manhattan(a, b) + manhattan(b, end);
        if (length >= distance || !clear(start, a) || !clear(a, b) || !clear(b, end)) continue;
        distance = length;
        dogleg = [start, a, b, end];
      }
    }
    if (dogleg) return dogleg;
    // Search only obstacle boundaries and endpoint lines when simple doglegs are blocked.
    const axes = {
      x: [...new Set([...xGuides, start.x, end.x])].sort((a, b) => a - b),
      y: [...new Set([...yGuides, start.y, end.y])].sort((a, b) => a - b),
    };
    type Step = { x: number; y: number; cost: number; estimate: number; previous?: Step };
    const origin = { x: axes.x.indexOf(start.x), y: axes.y.indexOf(start.y), cost: 0, estimate: manhattan(start, end) };
    const queue: Step[] = [origin];
    const keyOf = (x: number, y: number) => y * axes.x.length + x;
    const best = new Map([[keyOf(origin.x, origin.y), 0]]);
    const point = ({ x, y }: Step) => ({ x: axes.x[x], y: axes.y[y] });
    const neighbors = [[-1, 0], [1, 0], [0, -1], [0, 1]];
    while (queue.length) {
      const step = queue.pop()!;
      if (step.cost > best.get(keyOf(step.x, step.y))!) continue;
      const current = point(step);
      if (manhattan(current, end) === 0) {
        const points: XYPosition[] = [];
        for (let item: Step | undefined = step; item; item = item.previous) points.push(point(item));
        return points.reverse();
      }
      for (const [dx, dy] of neighbors) {
        const x = step.x + dx, y = step.y + dy;
        const next = { x: axes.x[x], y: axes.y[y] };
        if (next.x === undefined || next.y === undefined || !clear(current, next)) continue;
        const key = keyOf(x, y);
        const cost = step.cost + manhattan(current, next);
        if (cost >= (best.get(key) ?? Infinity)) continue;
        best.set(key, cost);
        const estimate = cost + manhattan(next, end);
        let low = 0, high = queue.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (queue[mid].estimate > estimate) low = mid + 1;
          else high = mid;
        }
        queue.splice(low, 0, { x, y, cost, estimate, previous: step });
      }
    }
  }

  return (edge: RouteEdge, ports: EdgePorts): RoutedEdge | undefined => {
    const source = portPoint(obstacles[edge.source], ports.source);
    const target = portPoint(obstacles[edge.target], ports.target);
    const route = connect(escape(source, ports.source), escape(target, ports.target));
    if (!route) return;
    const points: XYPosition[] = [];
    for (const next of [source, ...route, target]) {
      const last = points.at(-1);
      if (last && !manhattan(last, next)) continue;
      const before = points.at(-2);
      if (before && last && manhattan(before, last) + manhattan(last, next) === manhattan(before, next) &&
          (before.x === next.x || before.y === next.y)) points.pop();
      points.push(next);
    }
    return { ...ports, sourceId: edge.source, targetId: edge.target, points };
  };
}
