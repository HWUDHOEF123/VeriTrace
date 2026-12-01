import { describe, expect, it } from 'vitest';
import { buildEdgeLanes, computeEdgeGeometry, computeRoutedGeometry, groupedRelationEdges } from '../edgeGeometry';
import { makeRelation } from './relationFixture';

function pathPoints(path: string) {
  expect(path).toMatch(/^M [^MLQC]+(?:[LQ] [^MLQC]+)*L [^MLQC]+$/);
  const values = path.replace(/[MLQ]/g, '').trim().split(/\s+/).map(Number);
  expect(values.length % 2).toBe(0);
  expect(values.every(Number.isFinite)).toBe(true);
  return Array.from({ length: values.length / 2 }, (_, i) => ({ x: values[2 * i], y: values[2 * i + 1] }));
}

function tangents(path: string) {
  const points = pathPoints(path);
  return [points[0], points[1], points.at(-2)!, points.at(-1)!];
}

describe('Measured rounded relation geometry [F2][M2]', () => {
  const wide = { x: 10, y: 20, width: 175, height: 48 };
  const narrow = { x: 305, y: 20, width: 56, height: 48 };

  it('keeps projected members adjacent as distinct routes ordered by their common claim', () => {
    const first = makeRelation({ id: 'first', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 10 });
    const member = { ...first, id: 'member', raw_from_entity: 'merged-a', display_valid_at_ts: 30 };
    const other = { ...first, id: 'other', statement: '曾在另一机构任职', display_valid_at_ts: 20 };
    const lanes = buildEdgeLanes([member, other, first]);
    expect([...lanes]).toEqual([['first', -1], ['member', 0], ['other', 1]]);
    const paths = [...lanes.values()].map(lane => computeEdgeGeometry(wide, narrow, 'a', 'b', lane).path);
    expect(new Set(paths).size).toBe(3);
    expect(buildEdgeLanes([first, member, other])).toEqual(lanes);
  });

  it('keeps a real self-loop geometry independent of a matching merge-internal claim [F2][F3]', () => {
    const loop = makeRelation({ id: 'loop', from_entity: 'a', to_entity: 'a' });
    const internal = { ...loop, id: 'internal', raw_from_entity: 'member-a', raw_to_entity: 'member-b' };
    const relations = [internal, loop];
    const baseline = buildEdgeLanes([loop]);
    const lanes = buildEdgeLanes(relations);

    expect(computeEdgeGeometry(wide, wide, 'a', 'a', lanes.get(loop.id)))
      .toEqual(computeEdgeGeometry(wide, wide, 'a', 'a', baseline.get(loop.id)));
    expect(lanes).toEqual(baseline);
    expect(groupedRelationEdges(relations).size).toBe(0);
  });

  it('uses one straight boundary-to-boundary segment for near-aligned cards on the zero lane', () => {
    const lower = { ...narrow, y: 23 };
    const route = computeEdgeGeometry(wide, lower, 'a', 'b');
    expect(route).toMatchObject({ path: 'M 185 45.5 L 305 45.5', label: { x: 245, y: 45.5 } });
    expect(route.arrowPoints.split(' ')[0]).toBe('305,45.5');
    expect(computeEdgeGeometry(lower, wide, 'b', 'a').path).toBe('M 305 45.5 L 185 45.5');
    expect(computeEdgeGeometry(wide, lower, 'a', 'b', -1).path).toContain(' Q ');
    const below = { ...narrow, x: 72, y: 280 };
    expect(computeEdgeGeometry(wide, below, 'a', 'b').path).toBe('M 98.75 68 L 98.75 280');
  });

  it('departs and arrives perpendicular to inset side ports and stops its arrow at the boundary', () => {
    const lower = { ...narrow, y: 54 };
    const route = computeEdgeGeometry(wide, lower, 'a', 'b');
    expect(route.path).toContain(' Q ');
    const [start, out, into, end] = tangents(route.path);
    expect(start.x).toBe(185);
    expect(end.x).toBe(305);
    expect(start.y).toBeGreaterThan(wide.y + 7);
    expect(end.y).toBeLessThan(lower.y + lower.height - 7);
    expect(out.y).toBe(start.y);
    expect(into.y).toBe(end.y);
    expect(out.x).toBeGreaterThan(start.x);
    expect(into.x).toBeLessThan(end.x);
    expect(route.arrowPoints.split(' ')[0]).toBe(`${end.x},${end.y}`);
    expect(start.y).not.toBe(end.y);
  });

  it('prefers the stronger normalized separation for diagonals and compresses tangents in tight spaces', () => {
    const diagonal = { ...wide, x: 220, y: 185 };
    const [start, out, into, end] = tangents(computeEdgeGeometry(wide, diagonal, 'a', 'b').path);
    expect(start.y).toBe(wide.y + wide.height);
    expect(end.y).toBe(diagonal.y);
    expect(out.x).toBe(start.x);
    expect(into.x).toBe(end.x);

    const tight = { ...wide, x: 186, y: 31 };
    const path = computeEdgeGeometry(wide, tight, 'a', 'b').path;
    const [first, departure, arrival, last] = tangents(path);
    expect(first.x).toBe(wide.x + wide.width);
    expect(departure.x).toBeLessThan(tight.x);
    expect(arrival.x).toBeGreaterThan(wide.x + wide.width);
    expect(last.x).toBe(tight.x);
    expect(pathPoints(path).slice(1, -1).every(({ x }) => x > first.x && x < last.x)).toBe(true);
  });

  it('keeps parallel and reversed routes distinct inside a bounded band', () => {
    const routes = Array.from({ length: 40 }, (_, index) => {
      const forward = index % 2 === 0;
      return computeEdgeGeometry(
        forward ? wide : narrow, forward ? narrow : wide,
        forward ? 'a' : 'b', forward ? 'b' : 'a', index / 39 * 2 - 1,
      );
    });
    expect(new Set(routes.map(({ path }) => path)).size).toBe(40);
    expect(new Set(routes.map(({ label }) => label.y)).size).toBe(40);
    expect(routes.every(({ label }) => label.y > wide.y && label.y < wide.y + wide.height)).toBe(true);
  });

  it('routes an external self-loop with two ports and finite coincident and overlapping fallbacks', () => {
    const loop = computeEdgeGeometry(wide, wide, 'a', 'a');
    expect(loop.path).toContain(' Q ');
    const [start, out, into, end] = tangents(loop.path);
    expect(start.x).not.toBe(end.x);
    expect(out.x).toBe(start.x);
    expect(into.x).toBe(end.x);
    expect(out.y).toBeLessThan(start.y);
    expect(into.y).toBeLessThan(end.y);
    expect(end.y).toBe(wide.y);
    expect(loop.bounds.y).toBeLessThanOrEqual(loop.label.y);
    expect(loop.label.y).toBeLessThan(start.y);
    expect(loop.arrowPoints.split(' ')[0]).toBe(`${end.x},${end.y}`);
    expect(computeEdgeGeometry(wide, wide, 'a', 'a', 1).path).not.toBe(loop.path);

    for (const target of [wide, { ...wide, x: 40, y: 45 }]) {
      const geometry = computeEdgeGeometry(wide, target, 'a', 'b');
      pathPoints(geometry.path);
      expect(geometry).toEqual(computeEdgeGeometry(wide, target, 'a', 'b'));
    }
  });

  it('uses an exposed port when another card covers the default port', () => {
    const first = { x: 0, y: 0, width: 96, height: 36 };
    const second = { ...first, x: 12, y: 4 };
    const [start, out, into, end] = tangents(computeEdgeGeometry(first, second, 'a', 'b').path);
    expect(start.y).toBe(first.y);
    expect(out.x).toBe(start.x);
    expect(end.y).toBe(second.y);
    expect(into.x).toBe(end.x);
    expect(end.x).toBeGreaterThan(first.x + first.width);
    expect(end.x).toBeLessThan(second.x + second.width);
  });

  it('retains a finite loop for zero-sized coincident footprints and deduplicates collinear worker points', () => {
    const point = { x: 40, y: 12, width: 0, height: 0 };
    const local = computeEdgeGeometry(point, point, 'a', 'b');
    expect(local.path).toContain(' Q ');
    expect(local).toEqual(computeEdgeGeometry(point, point, 'a', 'b'));
    expect(local.bounds.width).toBeGreaterThan(0);
    expect(local.bounds.height).toBeGreaterThan(0);
    expect(tangents(local.path)[0]).toEqual(tangents(local.path)[3]);

    const start = { x: 185, y: 44 };
    const end = { x: 305, y: 44 };
    const routed = computeRoutedGeometry({
      sourceId: 'a', targetId: 'b', source: { side: 'right', fraction: 0.5 },
      target: { side: 'left', fraction: 0.5 }, points: [start, start, { x: 240, y: 44 }, end, end],
    }, wide, narrow);
    expect(routed).toMatchObject({ path: 'M 185 44 L 305 44', label: { x: 245, y: 44 }, routed: true });
  });
});
