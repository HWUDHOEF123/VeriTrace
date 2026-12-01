import type { Rect, XYPosition } from '@xyflow/react';
import type { Relation, Snapshot } from '../api/types';
import { isMergeInternalRelation } from '../engine/temporal';
import { alignedPortCoordinate, compareRouteEdges, CORNER_RADIUS, portPoint, type RouteEdge, type RoutedEdge } from './routing/routeScene';

export interface EdgeGeometry {
  path: string;
  label: XYPosition;
  arrowPoints: string;
  bounds: Rect;
  routed?: boolean;
}

type Axis = 'x' | 'y';
type Direction = 1 | -1;

const groupsByRelations = new WeakMap<Snapshot['relations'], ReadonlyMap<string, readonly RouteEdge[]>>();
const normalizeClaimText = (text: string | null) => (text ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');

export function groupedRelationEdges(relations: Snapshot['relations']): ReadonlyMap<string, readonly RouteEdge[]> {
  const cached = groupsByRelations.get(relations);
  if (cached) return cached;
  const candidates = new Map<string, Relation[]>();
  for (const relation of relations) {
    if (isMergeInternalRelation(relation)) continue;
    const { from_entity, to_entity, relation_type, modality, predicate, statement, asserted_by } = relation;
    // [F2] shortcut: Match normalized claim fields until snapshots expose synonym groups.
    const key = JSON.stringify([from_entity, to_entity, relation_type, modality, normalizeClaimText(predicate),
      normalizeClaimText(statement), normalizeClaimText(asserted_by)]);
    const group = candidates.get(key);
    if (group) group.push(relation);
    else candidates.set(key, [relation]);
  }
  const groups = new Map<string, readonly RouteEdge[]>();
  for (const group of candidates.values()) {
    const [first] = group;
    if (!group.some(relation => relation.raw_from_entity !== first.raw_from_entity ||
      relation.raw_to_entity !== first.raw_to_entity)) continue;
    const members = group.map(toRouteEdge).sort(compareRouteEdges);
    for (const member of members) groups.set(member.id, members);
  }
  groupsByRelations.set(relations, groups);
  return groups;
}

function toRouteEdge(relation: Relation): RouteEdge {
  return { id: relation.id, source: relation.from_entity, target: relation.to_entity, start: relation.display_valid_at_ts };
}

export function buildRouteEdges(relations: Snapshot['relations']): RouteEdge[] {
  const groups = groupedRelationEdges(relations);
  const edges: RouteEdge[] = [];
  for (const relation of relations) {
    if (isMergeInternalRelation(relation)) continue;
    const edge = toRouteEdge(relation);
    const first = groups.get(relation.id)?.[0];
    edges.push(first ? { ...edge, group: { id: first.id, start: first.start } } : edge);
  }
  return edges;
}

/** F2/F3: reserve lanes for the case snapshot so scrubbing and filtering
 * leave the paths of surviving relations unchanged. */
export function buildEdgeLanes(relations: Snapshot['relations']): ReadonlyMap<string, number> {
  const groups = new Map<string, RouteEdge[]>();
  for (const edge of buildRouteEdges(relations)) {
    const { source: from, target: to } = edge;
    const pair = JSON.stringify(from <= to ? [from, to] : [to, from]);
    const group = groups.get(pair);
    if (group) group.push(edge);
    else groups.set(pair, [edge]);
  }
  const lanes = new Map<string, number>();
  for (const group of groups.values()) {
    group.sort(compareRouteEdges);
    for (const [index, { id }] of group.entries()) {
      lanes.set(id, group.length === 1 ? 0 : 2 * index / (group.length - 1) - 1);
    }
  }
  return lanes;
}

function size(rect: Rect, axis: Axis): number {
  return axis === 'x' ? rect.width : rect.height;
}

function center(rect: Rect, axis: Axis): number {
  return rect[axis] + size(rect, axis) / 2;
}

function crossAxis(axis: Axis): Axis {
  return axis === 'x' ? 'y' : 'x';
}

function point(axis: Axis, axial: number, cross: number): XYPosition {
  return axis === 'x' ? { x: axial, y: cross } : { x: cross, y: axial };
}

function side(rect: Rect, axis: Axis, direction: Direction): number {
  return rect[axis] + (direction === 1 ? size(rect, axis) : 0);
}

function insetCoordinate(start: number, span: number, fraction: number): number {
  const half = span / 2;
  const cornerInset = Math.min(7, half * 0.45);
  return start + half + (half - cornerInset) * fraction;
}

function port(rect: Rect, axis: Axis, direction: Direction, fraction: number): XYPosition {
  const cross = crossAxis(axis);
  return point(axis, side(rect, axis, direction), insetCoordinate(rect[cross], size(rect, cross), fraction));
}

function arrow(tail: XYPosition, tip: XYPosition, size: number) {
  const dx = tip.x - tail.x;
  const dy = tip.y - tail.y;
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  const bx = tip.x - ux * size;
  const by = tip.y - uy * size;
  const wing = size * 0.55;
  const left = { x: bx - uy * wing, y: by + ux * wing };
  const right = { x: bx + uy * wing, y: by - ux * wing };
  return { points: [left, right], svg: `${tip.x},${tip.y} ${left.x},${left.y} ${right.x},${right.y}` };
}

function pathBounds(points: XYPosition[]): Rect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

const distance = (a: XYPosition, b: XYPosition) => Math.hypot(a.x - b.x, a.y - b.y);
const svgPoint = ({ x, y }: XYPosition) => `${x} ${y}`;
const samePoint = (a: XYPosition, b: XYPosition) => a.x === b.x && a.y === b.y;

function along(a: XYPosition, b: XYPosition, fraction: number): XYPosition {
  return { x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction };
}

function roundedPolyline(vertices: XYPosition[]): EdgeGeometry | null {
  const points: XYPosition[] = [];
  for (const vertex of vertices) {
    if (!Number.isFinite(vertex.x) || !Number.isFinite(vertex.y)) return null;
    const previous = points.at(-1);
    if (previous && samePoint(previous, vertex)) continue;
    const before = points.at(-2);
    if (before && previous &&
        ((before.x === previous.x && previous.x === vertex.x && (previous.y - before.y) * (vertex.y - previous.y) > 0) ||
         (before.y === previous.y && previous.y === vertex.y && (previous.x - before.x) * (vertex.x - previous.x) > 0))) {
      points[points.length - 1] = vertex;
    } else {
      points.push(vertex);
    }
  }
  if (points.length < 2) return null;
  const first = points[0];
  const last = points[points.length - 1];
  const lengths = points.slice(1).map((point, i) => distance(points[i], point));

  let path = `M ${svgPoint(first)}`;
  let pen = first;
  let halfway = lengths.reduce((total, length) => total + length, 0) / 2;
  let label = last;
  const corners = points.slice(1, -1).map((point, i) => {
    const radius = Math.min(CORNER_RADIUS, lengths[i] / 2, lengths[i + 1] / 2);
    const incoming = along(point, points[i], radius / lengths[i]);
    const outgoing = along(point, points[i + 2], radius / lengths[i + 1]);
    if (!samePoint(pen, incoming)) path += ` L ${svgPoint(incoming)}`;
    path += ` Q ${svgPoint(point)} ${svgPoint(outgoing)}`;
    pen = outgoing;
    return { incoming, outgoing, radius };
  });
  for (const [i, length] of lengths.entries()) {
    if (halfway <= length) {
      const incoming = corners[i - 1];
      const outgoing = corners[i];
      const start = incoming?.outgoing ?? points[i];
      const end = outgoing?.incoming ?? points[i + 1];
      const offset = halfway - (incoming?.radius ?? 0);
      const span = length - (incoming?.radius ?? 0) - (outgoing?.radius ?? 0);
      label = along(start, end, span ? Math.max(0, Math.min(1, offset / span)) : 0);
      break;
    }
    halfway -= length;
  }
  path += ` L ${svgPoint(last)}`;
  const tail = corners.at(-1)?.outgoing ?? first;
  const marker = arrow(tail, last, Math.min(7, distance(tail, last) * 0.9));
  return { path, label, arrowPoints: marker.svg, bounds: pathBounds([...points, ...marker.points]) };
}

export function computeRoutedGeometry(route: RoutedEdge, source: Rect, target: Rect): EdgeGeometry | null {
  if (route.points.length < 2) return null;
  const points = [...route.points];
  points[0] = portPoint(source, route.source);
  points[points.length - 1] = portPoint(target, route.target);
  const geometry = roundedPolyline(points);
  if (geometry) geometry.routed = true;
  return geometry;
}

function aim(delta: number, extent: number): number {
  return Math.max(-0.3, Math.min(0.3, delta / Math.max(extent, 1) * 0.4));
}

function exposedPort(rect: Rect, other: Rect, axis: Axis, direction: Direction, fraction: number) {
  const anchor = port(rect, axis, direction, fraction);
  if (direction * (anchor[axis] - side(other, axis, direction)) >= 0) return anchor;

  const cross = crossAxis(axis);
  const start = rect[cross];
  const end = start + size(rect, cross);
  const before = Math.min(end, other[cross]);
  const after = Math.max(start, other[cross] + size(other, cross));
  if (end <= before || after <= start) return anchor;
  // A recessed face can only escape through its span outside the other card.
  if (before > start && (after >= end || anchor[cross] < (before + after) / 2)) {
    return point(axis, anchor[axis], insetCoordinate(start, before - start, fraction));
  }
  if (after < end) return point(axis, anchor[axis], insetCoordinate(after, end - after, fraction));
}

function outsideLoop(source: Rect, target: Rect, axis: Axis, direction: Direction,
  out: XYPosition, into: XYPosition, lane: number): EdgeGeometry {
  const cross = crossAxis(axis);
  const delta = center(target, cross) - center(source, cross);
  const depth = 18 + (lane + 1) * 9 + Math.min(12, Math.abs(delta) / 3);
  const exterior = direction * (Math.max(direction * out[axis], direction * into[axis]) + depth);
  const departure = point(axis, exterior, out[cross]);
  if (out[cross] === into[cross]) {
    // An unmeasured card can have both ports at the same point.
    const detour = into[cross] + depth;
    return roundedPolyline([out, departure, point(axis, exterior, detour), point(axis, into[axis], detour), into])!;
  }
  return roundedPolyline([out, departure, point(axis, exterior, into[cross]), into])!;
}

/** A local orthogonal route with perpendicular endpoint tangents.
 * Fractions are measured in a common pair orientation, including on reverse edges. */
export function computeEdgeGeometry(
  source: Rect, target: Rect, from: string, to: string, lane = 0,
): EdgeGeometry {
  const horizontalGap = Math.max(target.x - source.x - source.width, source.x - target.x - target.width);
  const verticalGap = Math.max(target.y - source.y - source.height, source.y - target.y - target.height);
  const dx = center(target, 'x') - center(source, 'x');
  const dy = center(target, 'y') - center(source, 'y');
  const horizontal = Math.abs(dx) / Math.max(source.width + target.width, 1);
  const vertical = Math.abs(dy) / Math.max(source.height + target.height, 1);
  const forward = from <= to;

  if (from !== to && (horizontalGap > 0 || verticalGap > 0)) {
    const axis = horizontalGap > 0 && (verticalGap <= 0 || horizontal >= vertical) ? 'x' : 'y';
    const cross = crossAxis(axis);
    const delta = axis === 'x' ? dy : dx;
    const direction = (axis === 'x' ? dx : dy) > 0 ? 1 : -1;
    const opposite = direction === 1 ? -1 : 1;
    if (lane === 0) {
      const coordinate = alignedPortCoordinate(source, target, cross);
      if (coordinate !== undefined) {
        return roundedPolyline([
          point(axis, side(source, axis, direction), coordinate),
          point(axis, side(target, axis, opposite), coordinate),
        ])!;
      }
    }
    const departure = forward ? 0.55 * lane - 0.12 : 0.38 * lane + 0.13;
    const arrival = forward ? 0.38 * lane + 0.13 : 0.55 * lane - 0.12;
    const out = port(source, axis, direction, aim(delta, size(source, cross)) + departure);
    const into = port(target, axis, opposite, aim(-delta, size(target, cross)) + arrival);
    const midpoint = out[axis] + (into[axis] - out[axis]) / 2;
    return roundedPolyline([out, point(axis, midpoint, out[cross]), point(axis, midpoint, into[cross]), into])!;
  }

  const self = from === to;
  const preferred = self || horizontal >= vertical ? 'y' : 'x';
  let closest: { axis: Axis; direction: Direction; out: XYPosition; into: XYPosition; setback: number } | undefined;
  for (const axis of [preferred, crossAxis(preferred)] as const) {
    const cross = crossAxis(axis);
    const delta = center(target, cross) - center(source, cross);
    const order = (delta || (forward ? 1 : -1)) > 0 ? 1 : -1;
    const departure = -order * 0.55 + lane * 0.32;
    const arrival = order * 0.55 + lane * 0.32;
    const near = Math.abs(side(source, axis, -1) - side(target, axis, -1));
    const far = Math.abs(side(source, axis, 1) - side(target, axis, 1));
    const directions: Direction[] = !self && far < near ? [1, -1] : [-1, 1];
    for (const direction of directions) {
      const out = exposedPort(source, target, axis, direction, departure);
      const into = exposedPort(target, source, axis, direction, arrival);
      if (out && into) return outsideLoop(source, target, axis, direction, out, into, lane);
      const setback = direction === -1 ? near : far;
      if (!closest || setback < closest.setback) {
        closest = { axis, direction, out: out ?? port(source, axis, direction, departure),
          into: into ?? port(target, axis, direction, arrival), setback };
      }
    }
  }
  // A fully enclosed card has no exposed side. Exit through the least overlap.
  const { axis, direction, out, into } = closest!;
  return outsideLoop(source, target, axis, direction, out, into, lane);
}

export function unionBounds(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x, y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}
