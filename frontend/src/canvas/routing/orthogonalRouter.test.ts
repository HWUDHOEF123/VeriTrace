import { expect, it } from 'vitest';
import { createOrthogonalRouter } from './orthogonalRouter';
import { assignPorts, validRoute, type RouteScene } from './routeScene';

it('[F2] preserves ordered ports and takes an orthogonal detour around a blocker', () => {
  const scene: RouteScene = {
    band: 'card',
    obstacles: {
      a: { x: 0, y: 0, width: 100, height: 60 },
      b: { x: 500, y: 0, width: 100, height: 60 },
      wall: { x: 220, y: -60, width: 130, height: 160 },
    },
    edges: [
      { id: 'first', source: 'a', target: 'b', start: 1 },
      { id: 'second', source: 'a', target: 'b', start: 2 },
    ],
  };
  const ports = assignPorts(scene);
  const route = createOrthogonalRouter(scene);
  const [first, second] = scene.edges.map(edge => route(edge, ports.get(edge.id)!)!);
  expect(validRoute(first, scene.obstacles)).toBe(true);
  expect(validRoute(second, scene.obstacles)).toBe(true);
  expect(first.points.length).toBeGreaterThan(2);
  expect(first.points[0].y).toBeLessThan(second.points[0].y);
  expect(first.points.at(-1)!.y).toBeLessThan(second.points.at(-1)!.y);
});
