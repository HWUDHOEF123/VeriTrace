import type { Rect, XYPosition } from '@xyflow/react';

type Side = 'left' | 'right' | 'top' | 'bottom';
type Axis = 'x' | 'y';

export interface RouteEdge {
  id: string;
  source: string;
  target: string;
  start: number;
  group?: { id: string; start: number };
}

function compareByStart(a: Pick<RouteEdge, 'id' | 'start'>, b: Pick<RouteEdge, 'id' | 'start'>) {
  return a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function compareRouteEdges(a: RouteEdge, b: RouteEdge): number {
  return compareByStart(a.group ?? a, b.group ?? b) || compareByStart(a, b);
}

export interface RouteScene {
  band: 'card' | 'dot';
  obstacles: Record<string, Rect>;
  edges: RouteEdge[];
}

export interface Port {
  side: Side;
  fraction: number;
}

export interface EdgePorts {
  source: Port;
  target: Port;
  aligned?: boolean;
}

export interface RoutedEdge extends EdgePorts {
  sourceId: string;
  targetId: string;
  points: XYPosition[];
}

export interface RouteRequest {
  caseId: string;
  generation: number;
  scene: RouteScene;
  orthogonal?: boolean;
}

export interface RouteReply {
  caseId: string;
  generation: number;
  band: RouteScene['band'];
  routes: [string, RoutedEdge][];
  orthogonal?: boolean;
}

export const CORNER_RADIUS = 5;
export const OBSTACLE_BUFFER = 9;

const MIN_GAP = 2 * OBSTACLE_BUFFER + 2;
const PORT_INSET = 8;
const PORT_SPACING = 9;
const EPSILON = 0.01;

const horizontal = (side: Side) => side === 'left' || side === 'right';
const center = (rect: Rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
const crossSpan = (rect: Rect, axis: Axis) => axis === 'y' ? rect.height : rect.width;

export function alignedPortCoordinate(first: Rect, second: Rect, axis: Axis, fixed?: Port): number | undefined {
  const firstHalf = crossSpan(first, axis) / 2;
  const secondHalf = crossSpan(second, axis) / 2;
  if (firstHalf <= 0 || secondHalf <= 0) return;
  const firstCenter = first[axis] + firstHalf;
  const secondCoordinate = fixed ? portPoint(second, fixed)[axis] : second[axis] + secondHalf;
  if (Math.abs(firstCenter - secondCoordinate) > PORT_SPACING) return;

  const firstInset = Math.max(0, firstHalf - PORT_INSET);
  const secondInset = fixed ? 0 : Math.max(0, secondHalf - PORT_INSET);
  const lower = Math.max(firstCenter - firstInset, secondCoordinate - secondInset);
  const upper = Math.min(firstCenter + firstInset, secondCoordinate + secondInset);
  if (lower <= upper) return Math.max(lower, Math.min(upper, (firstCenter + secondCoordinate) / 2));
}

export function sameRect(first: Rect, second: Rect): boolean {
  return first.x === second.x && first.y === second.y && first.width === second.width && first.height === second.height;
}

export function portPoint(rect: Rect, { side, fraction }: Port): XYPosition {
  return horizontal(side)
    ? { x: rect.x + (side === 'right' ? rect.width : 0), y: rect.y + rect.height * fraction }
    : { x: rect.x + rect.width * fraction, y: rect.y + (side === 'bottom' ? rect.height : 0) };
}

function outwardDistance(point: XYPosition, from: XYPosition, side: Side): number {
  if (side === 'top') return from.y - point.y;
  if (side === 'bottom') return point.y - from.y;
  if (side === 'left') return from.x - point.x;
  return point.x - from.x;
}

function chooseSides(from: Rect, to: Rect): [Side, Side] | undefined {
  const gapX = Math.max(to.x - from.x - from.width, from.x - to.x - to.width);
  const gapY = Math.max(to.y - from.y - from.height, from.y - to.y - to.height);
  if (gapX < MIN_GAP && gapY < MIN_GAP) return;
  const a = center(from);
  const b = center(to);
  const separationX = Math.abs(b.x - a.x) / (from.width + to.width);
  const separationY = Math.abs(b.y - a.y) / (from.height + to.height);
  if (gapX >= MIN_GAP && (gapY < MIN_GAP || separationX >= separationY)) {
    return a.x < b.x ? ['right', 'left'] : ['left', 'right'];
  }
  return a.y < b.y ? ['bottom', 'top'] : ['top', 'bottom'];
}

interface Incident {
  edge: RouteEdge;
  end: 'source' | 'target';
  projection: number;
}

/** F2/F3: Stable port order per face, including reverse links and grouped members. */
export function assignPorts({ edges, obstacles }: RouteScene): ReadonlyMap<string, EdgePorts> {
  const groups = new Map<string, { side: Side; rect: Rect; incident: Incident[] }>();
  const allocated = new Map<string, EdgePorts>();
  const singletons = new Set<Port>();

  function add(edge: RouteEdge, end: Incident['end'], side: Side, rect: Rect, other: Rect) {
    const key = JSON.stringify([edge[end], side]);
    let group = groups.get(key);
    if (!group) {
      group = { side, rect, incident: [] };
      groups.set(key, group);
    }
    const target = center(other);
    group.incident.push({ edge, end, projection: horizontal(side) ? target.y : target.x });
  }

  for (const edge of edges) {
    if (edge.source === edge.target || !Object.hasOwn(obstacles, edge.source) || !Object.hasOwn(obstacles, edge.target)) continue;
    const from = obstacles[edge.source];
    const to = obstacles[edge.target];
    const sides = chooseSides(from, to);
    if (!sides) continue;
    allocated.set(edge.id, { source: { side: sides[0], fraction: 0.5 }, target: { side: sides[1], fraction: 0.5 } });
    add(edge, 'source', sides[0], from, to);
    add(edge, 'target', sides[1], to, from);
  }

  for (const { side, rect, incident } of groups.values()) {
    incident.sort((a, b) => a.projection - b.projection || compareRouteEdges(a.edge, b.edge));
    const span = crossSpan(rect, horizontal(side) ? 'y' : 'x');
    const middle = (incident.length - 1) / 2;
    const spacing = middle ? Math.min(PORT_SPACING, Math.max(0, span - 2 * PORT_INSET) / (2 * middle)) : 0;
    for (const [index, { edge, end }] of incident.entries()) {
      const port = allocated.get(edge.id)![end];
      if (middle) port.fraction = span > 0 ? 0.5 + (index - middle) * spacing / span : 0.5;
      else singletons.add(port);
    }
  }

  // Move only singleton ports after every face has its stable slots.
  for (const edge of edges) {
    const ports = allocated.get(edge.id);
    if (!ports) continue;
    const { source, target } = ports;
    const sourceMoves = singletons.has(source);
    const targetMoves = singletons.has(target);
    if (!sourceMoves && !targetMoves) continue;
    const from = obstacles[edge.source];
    const to = obstacles[edge.target];
    const axis = horizontal(source.side) ? 'y' : 'x';
    const coordinate = sourceMoves
      ? alignedPortCoordinate(from, to, axis, targetMoves ? undefined : target)
      : alignedPortCoordinate(to, from, axis, source);
    if (coordinate === undefined) continue;
    ports.aligned = sourceMoves && targetMoves;
    if (sourceMoves) source.fraction = (coordinate - from[axis]) / crossSpan(from, axis);
    if (targetMoves) target.fraction = (coordinate - to[axis]) / crossSpan(to, axis);
  }
  return allocated;
}

function coincident(a: XYPosition, b: XYPosition): boolean {
  return Math.abs(a.x - b.x) <= EPSILON && Math.abs(a.y - b.y) <= EPSILON;
}

function intersects(a: XYPosition, b: XYPosition, box: Rect, buffer: number): boolean {
  return Math.max(a.x, b.x) > box.x - buffer + EPSILON && Math.min(a.x, b.x) < box.x + box.width + buffer - EPSILON &&
    Math.max(a.y, b.y) > box.y - buffer + EPSILON && Math.min(a.y, b.y) < box.y + box.height + buffer - EPSILON;
}

/** Validate orthogonal world-space segments, clearance and explicit boundary anchors. */
export function validRoute(route: RoutedEdge, obstacles: RouteScene['obstacles']): boolean {
  const { points, source, target, sourceId, targetId } = route;
  if (!Object.hasOwn(obstacles, sourceId) || !Object.hasOwn(obstacles, targetId)) return false;
  const from = obstacles[sourceId];
  const to = obstacles[targetId];
  if (points.length < 2 || points.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y))) {
    return false;
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (!coincident(first, portPoint(from, source)) || !coincident(last, portPoint(to, target)) ||
      outwardDistance(points[1], first, source.side) <= EPSILON ||
      outwardDistance(points[points.length - 2], last, target.side) <= EPSILON) return false;

  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (coincident(a, b) || (Math.abs(a.x - b.x) > EPSILON && Math.abs(a.y - b.y) > EPSILON)) return false;
    for (const id in obstacles) {
      const endpoint = id === sourceId || id === targetId;
      if (intersects(a, b, obstacles[id], endpoint ? 0 : CORNER_RADIUS + 1)) return false;
    }
  }
  return true;
}
