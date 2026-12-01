// @vitest-environment node

import { beforeAll, describe, expect, it } from 'vitest';
import { computeRoutedGeometry } from '../edgeGeometry';
import { AvoidRouter } from './avoidRouter';
import type { Avoid } from './libavoid';
import { assignPorts, portPoint, validRoute, type RouteScene } from './routeScene';

let api: Avoid;

beforeAll(async () => {
  // Use the pinned package's Node loader in this test. The production browser
  // loader and standalone WASM response are covered by canvas-readability E2E.
  const packageName = 'libavoid-js';
  const { AvoidLib } = await import(/* @vite-ignore */ packageName) as {
    AvoidLib: { load(): Promise<void>; getInstance(): Avoid };
  };
  await AvoidLib.load();
  api = AvoidLib.getInstance();
});

const scene: RouteScene = {
  band: 'card',
  obstacles: {
    a: { x: 0, y: 0, width: 120, height: 36 },
    b: { x: 520, y: 0, width: 100, height: 36 },
    blocker: { x: 250, y: 120, width: 120, height: 56 },
  },
  edges: [{ id: 'report', source: 'a', target: 'b', start: 0 }],
};

describe('[F2][F3][M2] WASM routing', () => {
  it.each([3, 9])('routes a %dpx height difference as a straight native connector', (offset) => {
    const a = { ...scene.obstacles.a, height: 42 };
    const b = { ...scene.obstacles.b, height: 42, y: offset };
    const near = { ...scene, obstacles: { a, b } };
    const router = new AvoidRouter(api);
    const straight = new Map(router.update(near)).get('report')!;
    expect(straight.points).toHaveLength(2);
    expect(straight.points.map(({ x }) => x)).toEqual([120, 520]);
    for (const { y } of straight.points) expect(y).toBeCloseTo(21 + offset / 2, 10);
    expect(validRoute(straight, near.obstacles)).toBe(true);

    const blocked = { ...near, obstacles: { a, b, blocker: { ...scene.obstacles.blocker, y: 0 } } };
    const detour = new Map(router.update(blocked)).get('report')!;
    expect(detour.points.length).toBeGreaterThan(2);
    expect(detour.points[0]).toEqual(straight.points[0]);
    expect(detour.points.at(-1)).toEqual(straight.points.at(-1));
    expect(validRoute(detour, blocked.obstacles)).toBe(true);
  });

  it('aligns the singleton with an unchanged busy slot in either direction and respects the card inset', () => {
    const a = { ...scene.obstacles.a, height: 42 };
    const b = { ...scene.obstacles.b, height: 42 };
    const lower = { ...b, y: 80 };
    for (const report of [scene.edges[0], { ...scene.edges[0], source: 'b', target: 'a' }]) {
      const edges = [report, { id: 'lower', source: 'a', target: 'lower', start: 0 }];
      const near = { ...scene, edges, obstacles: { a, b, lower } };
      const route = new Map(new AvoidRouter(api).update(near)).get('report')!;
      const points = [{ x: 120, y: 16.5 }, { x: 520, y: 16.5 }];
      expect(route.points).toEqual(report.source === 'a' ? points : points.reverse());

      const short = { ...b, y: 11, height: 20 };
      const shortPorts = assignPorts({ ...near, obstacles: { a, b: short, lower } }).get('report')!;
      const singleton = shortPorts[report.source === 'b' ? 'source' : 'target'];
      expect(portPoint(short, singleton).y).toBe(21);
    }
  });

  it('retains a straight route and the exact allocated busy port through proportional pin roundoff', () => {
    const a = { ...scene.obstacles.a, y: -10 };
    const b = { ...scene.obstacles.b, y: -10, height: 42 };
    const lower = { ...b, y: 80 };
    const edges = [...scene.edges, { id: 'lower', source: 'a', target: 'lower', start: 0 }];
    const near = { ...scene, edges, obstacles: { a, b, lower } };
    const route = new Map(new AvoidRouter(api).update(near)).get('report')!;
    expect(route.source.fraction).toBe(0.375);
    expect(route.points).toHaveLength(2);
    expect(route.points[0]).toEqual({ x: 120, y: 3.5 });
    expect(route.points[1].y).toBeCloseTo(3.5, 10);
    expect(computeRoutedGeometry(route, a, b)!.path).toMatch(/^M [^MLQC]+L [^MLQC]+$/);
  });

  it('keeps actual offsets and both busy faces at their allocated slots', () => {
    const a = { ...scene.obstacles.a, height: 42 };
    const b = { ...scene.obstacles.b, height: 42, y: 10 };
    const offset = { ...scene, obstacles: { a, b } };
    const bent = new Map(new AvoidRouter(api).update(offset)).get('report')!;
    expect(bent.points.length).toBeGreaterThan(2);
    expect(bent.points[0]).toEqual({ x: 120, y: 21 });
    expect(bent.points.at(-1)).toEqual({ x: 520, y: 31 });

    const shifted = { ...b, y: 3 };
    const edges = [...scene.edges, { id: 'reverse', source: 'b', target: 'a', start: 1 }];
    const ports = assignPorts({ ...scene, obstacles: { a, b: shifted }, edges });
    const report = ports.get('report')!;
    const reverse = ports.get('reverse')!;
    expect([report.source.fraction, reverse.target.fraction]).toEqual([0.5 - 4.5 / 42, 0.5 + 4.5 / 42]);
    expect([report.target.fraction, reverse.source.fraction]).toEqual([0.5 - 4.5 / 42, 0.5 + 4.5 / 42]);
  });

  it('aligns near vertical ports with different spans', () => {
    const a = { ...scene.obstacles.a };
    const b = { ...scene.obstacles.b, x: 16, y: 450 };
    const upright = { ...scene, obstacles: { a, b } };
    const route = new Map(new AvoidRouter(api).update(upright)).get('report')!;
    expect(route.points).toEqual([{ x: 63, y: 36 }, { x: 63, y: 450 }]);
  });

  it('reconciles an unrelated moved obstacle, topology removal and changed card dimensions', () => {
    const router = new AvoidRouter(api);
    const straight = new Map(router.update(scene)).get('report')!;
    expect(straight.points).toHaveLength(2);

    const moved: RouteScene = { ...scene, obstacles: { ...scene.obstacles,
      blocker: { ...scene.obstacles.blocker, y: -8 },
    } };
    expect(validRoute(straight, moved.obstacles)).toBe(false);
    const detour = new Map(router.update(moved)).get('report')!;
    expect(detour.points.length).toBeGreaterThan(2);
    expect(validRoute(detour, moved.obstacles)).toBe(true);
    const geometry = computeRoutedGeometry(detour, moved.obstacles.a, moved.obstacles.b)!;
    expect(geometry.path).toContain(' Q ');
    expect(geometry.arrowPoints.split(' ')[0]).toBe('520,18');

    const resized = { ...scene, obstacles: { a: scene.obstacles.a, b: { ...scene.obstacles.b, height: 76 } } };
    const detached = new Map(router.update(resized)).get('report')!;
    expect(detached.points.at(-1)).toEqual({ x: 520, y: 38 });
    expect(validRoute(detached, resized.obstacles)).toBe(true);
    expect(router.update({ ...resized, edges: [] })).toEqual([]);
    expect(router.update(scene)[0][1].points).toEqual(straight.points);
  });

  it('orders dense ports by remote projection then stable topology metadata', () => {
    const { a, b } = scene.obstacles;
    const edges = [
      { id: 'last', source: 'a', target: 'lower', start: 0 },
      { id: 'upper', source: 'upper', target: 'a', start: 0 },
      ...Array.from({ length: 8 }, (_, start) => ({ id: `report-${start}`, source: 'a', target: 'b', start })),
      { id: 'h', source: 'b', target: 'a', start: 0 },
    ];
    const dense = { ...scene, edges, obstacles: { a, b, upper: { ...b, y: -70 }, lower: { ...b, y: 70 } } };
    const ports = assignPorts(dense);
    expect(ports).toEqual(assignPorts({ ...dense, edges: [...edges].reverse() }));
    const values = [ports.get('upper')!.target, ports.get('h')!.target,
      ...edges.slice(2, -1).map(({ id }) => ports.get(id)!.source), ports.get('last')!.source];
    expect(values.every(({ side }) => side === 'right')).toBe(true);
    const points = values.map((port) => portPoint(a, port).y);
    expect(points).toEqual([...points].sort((x, y) => x - y));
    expect(new Set(points).size).toBe(edges.length);
    expect(points[0]).toBeCloseTo(8);
    expect(points.at(-1)).toBeCloseTo(a.height - 8);
  });

  it('assigns adjacent ports to grouped relations and keeps each port distinct', () => {
    const group = { id: 'first', start: 10 };
    const edges = [
      { id: 'third', source: 'a', target: 'b', start: 20 },
      { id: 'second', source: 'a', target: 'b', start: 30, group },
      { id: 'first', source: 'a', target: 'b', start: 10, group },
    ];
    const ports = assignPorts({ ...scene, edges });
    for (const end of ['source', 'target'] as const) {
      const fractions = ['first', 'second', 'third'].map(id => ports.get(id)![end].fraction);
      expect(fractions[0]).toBeLessThan(fractions[1]);
      expect(fractions[1]).toBeLessThan(fractions[2]);
    }
  });

  it('leaves self-linked, overlapping, tight and inaccessible endpoints to the local route', () => {
    const router = new AvoidRouter(api);
    const { a, b } = scene.obstacles;
    const covered = {
      ...scene,
      obstacles: { a, b, cover: { x: 80, y: -20, width: 120, height: 90 },
        close: { ...b, x: a.width + 2 }, overlap: { ...a, x: 5, y: 5 } },
      edges: [...scene.edges, ...['a', 'close', 'overlap'].map((target) => ({ id: target, source: 'a', target, start: 0 }))],
    };
    expect([...assignPorts(covered).keys()]).toEqual(['report']);
    expect(router.update(covered)).toEqual([]);
  });
});
