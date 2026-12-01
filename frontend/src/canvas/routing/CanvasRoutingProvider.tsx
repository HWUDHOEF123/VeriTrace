import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { getEntityDisplayName, type LayoutPosition, type Snapshot } from '../../api/types';
import type { CardSizes } from '../../engine/layout';
import { buildRouteEdges } from '../edgeGeometry';
import { EntityCardContent, type CanvasLodLevel } from '../EntityNode';
import type { RouteReply, RouteRequest, RouteScene, RoutedEdge } from './routeScene';
import './card-footprints.css';

const ROUTE_SETTLE_MS = 80;
const ROUTE_TIMEOUT_MS = 5_000;
const ORTHOGONAL_THRESHOLD = 800;
const DOT_SIZE = { width: 36, height: 36 };
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

interface Scene {
  key: string;
  value: RouteScene;
}

interface Routes {
  caseId: string;
  scene: Scene;
  routes: ReadonlyMap<string, RoutedEdge>;
  degraded: boolean;
}

const RoutingContext = createContext<Routes | null>(null);

export function useCanvasRoutes() {
  return useContext(RoutingContext);
}

/** F2: one in-flight transaction, with at most the newest settled geometry queued. */
class CaseRouting {
  private worker: Worker | undefined;
  private generation = 0;
  private pending: { generation: number; scene: Scene; orthogonal: boolean } | undefined;
  private desired: Scene | undefined;
  private queued: Scene | undefined;
  private resolved: Routes | undefined;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private timeout: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly caseId: string, private readonly publish: (routes: Routes) => void) {}

  schedule(scene: Scene) {
    this.cancelScheduled();
    this.desired = scene;
    if (this.resolved?.scene.key === scene.key) this.publish(this.resolved);
    this.settleTimer = setTimeout(() => {
      this.queued = scene;
      this.runNext();
    }, ROUTE_SETTLE_MS);
  }

  cancelScheduled() {
    clearTimeout(this.settleTimer);
    this.desired = undefined;
    this.queued = undefined;
  }

  dispose() {
    this.cancelScheduled();
    this.stopWorker();
  }

  private stopWorker() {
    clearTimeout(this.timeout);
    this.worker?.terminate();
    this.worker = undefined;
    this.pending = undefined;
  }

  private fail() {
    const pending = this.pending;
    this.stopWorker();
    if (pending && this.desired?.key === pending.scene.key) {
      if (!pending.orthogonal) {
        this.start(pending.scene, true);
        return;
      }
      this.finish(pending.scene, new Map(), true);
    }
    this.runNext();
  }

  private runNext() {
    if (this.pending || !this.queued) return;
    const scene = this.queued;
    this.queued = undefined;
    if (scene.key === this.resolved?.scene.key) return;
    this.start(scene, scene.value.edges.length > ORTHOGONAL_THRESHOLD);
  }

  private start(scene: Scene, orthogonal: boolean) {
    const generation = ++this.generation;
    this.pending = { generation, scene, orthogonal };
    try {
      if (!this.worker) {
        const worker = new Worker(new URL('./canvasRouting.worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }: MessageEvent<RouteReply>) => {
          if (worker === this.worker) this.onReply(data);
        };
        worker.onerror = (event) => {
          if (worker !== this.worker) return;
          event.preventDefault();
          this.fail();
        };
        worker.onmessageerror = () => {
          if (worker === this.worker) this.fail();
        };
        this.worker = worker;
      }

      this.timeout = setTimeout(() => this.fail(), ROUTE_TIMEOUT_MS + 2 * scene.value.edges.length);
      this.worker.postMessage({ generation, caseId: this.caseId, scene: scene.value, orthogonal } satisfies RouteRequest);
    } catch {
      this.fail();
    }
  }

  private onReply(reply: RouteReply) {
    const pending = this.pending;
    if (!pending || reply.caseId !== this.caseId || reply.generation !== pending.generation) return;
    if (reply.band !== pending.scene.value.band || !Array.isArray(reply.routes)) {
      this.fail();
      return;
    }
    clearTimeout(this.timeout);
    this.pending = undefined;
    this.finish(pending.scene, new Map(reply.routes), pending.orthogonal || Boolean(reply.orthogonal));
    this.runNext();
  }

  private finish(scene: Scene, routes: Routes['routes'], degraded: boolean) {
    this.resolved = { caseId: this.caseId, scene, routes, degraded };
    if (this.desired?.key === scene.key) this.publish(this.resolved);
  }
}

/** The name and glyph box use the visible card's CSS. Measure the complete
 * published graph, including nodes that have never been mounted by React Flow. */
const CardFootprints = memo(function CardFootprints({ names, lod, onMeasure }: {
  names: readonly string[];
  lod: Exclude<CanvasLodLevel, 'dot'>;
  onMeasure: (sizes: CardSizes) => void;
}) {
  const rack = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const cards = rack.current?.querySelectorAll<HTMLElement>('.vt-entity-card');
    if (!cards) return;
    let previous: CardSizes | undefined;
    const measure = () => {
      const next = new Map(names.map((name, index) => [name, {
        width: cards[index].offsetWidth,
        height: cards[index].offsetHeight,
      }]));
      if (previous && [...next].every(([name, size]) =>
        size.width === previous?.get(name)?.width && size.height === previous.get(name)?.height)) return;
      previous = next;
      onMeasure(next);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    cards.forEach((card) => observer.observe(card));
    return () => observer.disconnect();
  }, [names, lod, onMeasure]);

  return (
    <div ref={rack} aria-hidden="true" className="vt-routing-card-footprints">
      {names.map((name) => (
        <div className="vt-entity-node" data-lod={lod} key={name}>
          <div className="vt-entity-card">
            <EntityCardContent name={name} lod={lod} />
          </div>
        </div>
      ))}
    </div>
  );
});

export function CanvasRoutingProvider({ snapshot, positions, suspended, onCardSizes, children }: {
  snapshot: Snapshot | null;
  positions: Readonly<Record<string, LayoutPosition>>;
  suspended: boolean;
  onCardSizes?: (sizes: CardSizes) => void;
  children: ReactNode;
}) {
  const band = 'card';
  const caseId = snapshot?.case.id;
  const entities = snapshot?.entities;
  const names = useMemo(() => [...new Set(entities?.map(getEntityDisplayName))], [entities]);
  const [fullSizes, setFullSizes] = useState<CardSizes>(() => new Map());
  const [overviewSizes, setOverviewSizes] = useState<CardSizes>(() => new Map());
  const [compactSizes, setCompactSizes] = useState<CardSizes>(() => new Map());
  const sizes = useMemo<CardSizes>(() => {
    const maximum = new Map<string, { width: number; height: number }>();
    for (const [name, full] of fullSizes) {
      const overview = overviewSizes.get(name);
      const compact = compactSizes.get(name);
      if (!full.width || !overview?.width || !compact?.width) continue;
      maximum.set(name, {
        width: Math.max(DOT_SIZE.width, full.width, overview.width, compact.width),
        height: Math.max(DOT_SIZE.height, full.height, overview.height, compact.height),
      });
    }
    return maximum;
  }, [fullSizes, overviewSizes, compactSizes]);
  useLayoutEffect(() => {
    if (!onCardSizes) return;
    // Layouts must leave room for enlarged overview names when the user zooms back in.
    const layoutSizes = new Map(fullSizes);
    for (const [name, overview] of overviewSizes) {
      const full = fullSizes.get(name) ?? overview;
      layoutSizes.set(name, {
        width: Math.max(full.width, overview.width),
        height: Math.max(full.height, overview.height),
      });
    }
    onCardSizes(layoutSizes);
  }, [fullSizes, overviewSizes, onCardSizes]);
  const [result, setResult] = useState<Routes | null>(null);
  const session = useRef<CaseRouting>(null);

  const scene = useMemo<Scene | null>(() => {
    if (!snapshot?.relations.length) return null;
    const obstacles: RouteScene['obstacles'] = Object.create(null);
    for (const entity of [...snapshot.entities].sort(byId)) {
      const position = positions[entity.id];
      if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) continue;
      const size = sizes.get(getEntityDisplayName(entity));
      if (!size?.width || !size.height) return null;
      obstacles[entity.id] = { ...position, ...size };
    }
    const edges = buildRouteEdges(snapshot.relations).filter(edge => edge.source !== edge.target).sort(byId);
    if (!edges.length) return null;
    const value: RouteScene = { band, obstacles, edges };
    return { key: JSON.stringify(value), value };
  }, [snapshot, positions, band, sizes]);

  useEffect(() => {
    setResult(null);
    if (!caseId) return;
    const routing = new CaseRouting(caseId, setResult);
    session.current = routing;
    return () => {
      routing.dispose();
      session.current = null;
    };
  }, [caseId]);

  useEffect(() => {
    const routing = session.current;
    if (!routing || !scene || suspended) return;
    routing.schedule(scene);
    return () => routing.cancelScheduled();
  }, [caseId, scene, suspended]);

  const active = result && result.caseId === caseId && result.scene.key === scene?.key ? result : null;
  return (
    <RoutingContext.Provider value={active}>
      <span hidden data-canvas-routing={active ? active.degraded ? 'degraded' : 'ready' : scene ? 'pending' : 'idle'} />
      <CardFootprints names={names} lod="full" onMeasure={setFullSizes} />
      <CardFootprints names={names} lod="overview" onMeasure={setOverviewSizes} />
      <CardFootprints names={names} lod="compact" onMeasure={setCompactSizes} />
      {children}
    </RoutingContext.Provider>
  );
}
