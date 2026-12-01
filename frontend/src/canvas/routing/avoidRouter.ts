import type { Rect, XYPosition } from '@xyflow/react';
import { forgetBinding, makePin, withRectangle, type Avoid, type Connector, type Pin, type Router, type Shape } from './libavoid';
import { assignPorts, OBSTACLE_BUFFER, portPoint, sameRect, validRoute, type Port, type RouteScene, type RoutedEdge } from './routeScene';

interface Connection {
  native: Connector;
  sourceId: string;
  targetId: string;
  source: Port;
  target: Port;
  aligned?: boolean;
  pins: [Pin, Pin];
}

const samePort = (a: Port, b: Port) => a.side === b.side && a.fraction === b.fraction;
const POINT_ROUNDOFF = 1e-9;

export class AvoidRouter {
  private readonly router: Router;
  private readonly shapes = new Map<string, { native: Shape; bounds: Rect }>();
  private readonly connections = new Map<string, Connection>();
  private nextPin = 1;

  constructor(private readonly api: Avoid) {
    this.router = new api.Router(api.OrthogonalRouting);
    this.router.setRoutingParameter(api.shapeBufferDistance, OBSTACLE_BUFFER);
    this.router.setRoutingParameter(api.idealNudgingDistance, 4);
    // Ports are already offset across the whole face. Preserve their orthogonal exits.
    this.router.setRoutingOption(api.nudgeOrthogonalSegmentsConnectedToShapes, false);
    // F2/M2: skip the shared-channel preprocessing pass. Native route search
    // and final orthogonal nudging still run for the seeded ports.
    this.router.setRoutingOption(api.performUnifyingNudgingPreprocessingStep, false);
  }

  update(scene: RouteScene, ports = assignPorts(scene)): [string, RoutedEdge][] {
    const { obstacles, edges } = scene;
    const byId = new Map(edges.map((edge) => [edge.id, edge]));

    for (const [id, connection] of this.connections) {
      const edge = byId.get(id);
      const next = ports.get(id);
      if (edge && next && edge.source === connection.sourceId && edge.target === connection.targetId &&
          samePort(next.source, connection.source) && samePort(next.target, connection.target)) {
        connection.aligned = next.aligned;
        continue;
      }
      this.router.deleteConnector(connection.native);
      forgetBinding(this.api, connection.native);
      for (const pin of connection.pins) this.api.destroy(pin);
      this.connections.delete(id);
    }

    for (const [id, shape] of this.shapes) {
      if (Object.hasOwn(obstacles, id)) continue;
      this.router.deleteShape(shape.native);
      forgetBinding(this.api, shape.native);
      this.shapes.delete(id);
    }
    for (const [id, bounds] of Object.entries(obstacles)) {
      const shape = this.shapes.get(id);
      if (shape) {
        if (sameRect(shape.bounds, bounds)) continue;
        withRectangle(this.api, bounds, (poly) => this.router.moveShape(shape.native, poly));
        shape.bounds = bounds;
      } else {
        const native = withRectangle(this.api, bounds, (poly) => new this.api.ShapeRef(this.router, poly));
        this.shapes.set(id, { native, bounds });
      }
    }

    for (const edge of edges) {
      const plan = ports.get(edge.id);
      if (!plan || this.connections.has(edge.id)) continue;
      const a = this.shapes.get(edge.source)!.native;
      const b = this.shapes.get(edge.target)!.native;
      const aId = this.nextPin++;
      const bId = this.nextPin++;
      const sourcePin = makePin(this.api, a, aId, plan.source);
      const targetPin = makePin(this.api, b, bId, plan.target);
      const sourceEnd = new this.api.ConnEnd(a, aId);
      const targetEnd = new this.api.ConnEnd(b, bId);
      try {
        const native = new this.api.ConnRef(this.router, sourceEnd, targetEnd);
        this.connections.set(edge.id, { native, sourceId: edge.source, targetId: edge.target,
          ...plan, pins: [sourcePin, targetPin] });
      } finally {
        this.api.destroy(sourceEnd);
        this.api.destroy(targetEnd);
      }
    }

    // libavoid processes obstacle changes as well as endpoint edits. In particular,
    // an unrelated moved card can invalidate a cached connector's visibility graph.
    this.router.processTransaction();
    const routes: [string, RoutedEdge][] = [];
    for (const [id, connection] of this.connections) {
      const route = this.readRoute(connection, obstacles);
      if (route) routes.push([id, route]);
    }
    return routes;
  }

  private readRoute({ native, source, target, sourceId, targetId, aligned }: Connection,
    obstacles: RouteScene['obstacles']): RoutedEdge | undefined {
    const polyline = native.displayRoute();
    const points: XYPosition[] = [];
    const length = polyline.size();
    for (let i = 0; i < length; i++) {
      const point = polyline.get_ps(i);
      const previous = points.at(-1);
      const before = points.at(-2);
      const next = { x: point.x, y: point.y };
      // Proportional pins can differ by roundoff and introduce a zero-length turn.
      if (previous && Math.abs(next.x - previous.x) <= POINT_ROUNDOFF &&
          Math.abs(next.y - previous.y) <= POINT_ROUNDOFF) {
        if (i === length - 1) points[points.length - 1] = next;
      } else if (before && previous &&
          ((Math.abs(before.y - previous.y) <= POINT_ROUNDOFF && Math.abs(before.y - next.y) <= POINT_ROUNDOFF &&
              (previous.x - before.x) * (next.x - previous.x) > 0) ||
           (Math.abs(before.x - previous.x) <= POINT_ROUNDOFF && Math.abs(before.x - next.x) <= POINT_ROUNDOFF &&
              (previous.y - before.y) * (next.y - previous.y) > 0))) {
        points[points.length - 1] = next;
      } else {
        points.push(next);
      }
      forgetBinding(this.api, point);
    }
    forgetBinding(this.api, polyline);
    if (!points.length) return;

    // Check the native pins before snapping rounding noise off the two tips.
    const route = { source, target, sourceId, targetId, aligned, points };
    if (!validRoute(route, obstacles)) return;
    points[0] = portPoint(obstacles[sourceId], source);
    points[points.length - 1] = portPoint(obstacles[targetId], target);
    return route;
  }
}
