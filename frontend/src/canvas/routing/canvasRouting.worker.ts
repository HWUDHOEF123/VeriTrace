import { AvoidRouter } from './avoidRouter';
import { loadAvoid } from './libavoid';
import { createOrthogonalRouter } from './orthogonalRouter';
import { assignPorts, validRoute, type RouteReply, type RouteRequest } from './routeScene';

let router: Promise<AvoidRouter> | undefined;
const BATCH_SIZE = 128;

// The provider sends one transaction at a time and terminates this worker when
// switching cases, releasing the Emscripten heap and its router together.
self.onmessage = async ({ data }: MessageEvent<RouteRequest>) => {
  try {
    const { scene, orthogonal } = data;
    const ports = assignPorts(scene);
    let avoid: AvoidRouter | undefined;
    if (!orthogonal) {
      router ??= loadAvoid().then((api) => new AvoidRouter(api));
      avoid = await router;
    }
    const fallback = createOrthogonalRouter(scene);
    const routes: RouteReply['routes'] = [];
    let degraded = Boolean(orthogonal);
    for (let offset = 0; offset < scene.edges.length; offset += BATCH_SIZE) {
      const edges = scene.edges.slice(offset, offset + BATCH_SIZE);
      const routed = new Map(avoid?.update({ ...scene, edges }, ports));
      for (const edge of edges) {
        const native = routed.get(edge.id);
        if (native) {
          routes.push([edge.id, native]);
        } else {
          degraded = true;
          const ends = ports.get(edge.id);
          if (!ends) continue;
          const route = fallback(edge, ends);
          if (route && validRoute(route, scene.obstacles)) routes.push([edge.id, route]);
        }
      }
    }
    const reply: RouteReply = { caseId: data.caseId, generation: data.generation, band: scene.band,
      orthogonal: degraded, routes };
    self.postMessage(reply);
  } catch (error) {
    // Leave termination and fallback to the client, which owns this worker.
    self.postMessage({ caseId: data.caseId, generation: data.generation, error: String(error) });
  }
};
