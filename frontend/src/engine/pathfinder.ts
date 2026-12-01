import type { EntityType, Relation, Snapshot, ReliabilityTier } from '../api/types';
import { DEFAULT_CANVAS_FILTERS, hiddenInGraph, isValidRelationInterval } from './temporal';

export interface PathOptions {
  includeHistory: boolean;
  includeHypotheses: boolean;
  includeHidden?: boolean;
  includeRefuted?: boolean;
}

export interface PathQuery extends PathOptions {
  fromId: string;
  toId: string;
}

export interface PathHop {
  fromEntityId: string;
  toEntityId: string;
  relation: Relation;
  reversed: boolean;
  extraRelationCount: number;
  isHistorical: boolean;
}

export interface PathResult {
  found: boolean;
  fromId: string;
  toId: string;
  hops: PathHop[];
  entityIds: string[];
  relationIds: string[];
  reason?: 'no_path_within_6_hops' | 'disconnected' | 'disconnected_under_filters' | 'not_yet_connected';
  earliestConnectedTs?: number;
  unlockHint?: {
    enableHistory: boolean;
    enableHypotheses: boolean;
    enableHidden?: boolean;
    enableRefuted?: boolean;
    hopCount: number;
  };
  elapsedMs: number;
}

const MAX_HOPS = 6;
const HISTORY = 1;
const HYPOTHESIS = 2;
const REFUTED = 4;
const HIDDEN = 8;

interface Candidate {
  relation: Relation;
  requirements: number;
}

interface AdjacencyEdge extends Candidate {
  neighborId: string;
}

type Adjacency = Map<string, AdjacencyEdge[]>;

function tierRank(tier: ReliabilityTier | null): number {
  return tier ?? 4;
}

function syntheticRank(relation: Relation): number {
  return Number(relation.has_synthetic_evidence ?? relation.evidences.some(evidence => evidence.synthetic));
}

const verificationRank = { verified: 0, unverified: 1, refuted: 2 };

function compareParallelRelations(a: AdjacencyEdge, b: AdjacencyEdge): number {
  const ar = a.relation;
  const br = b.relation;
  return (a.requirements & HISTORY) - (b.requirements & HISTORY)
    || tierRank(ar.best_source_tier) - tierRank(br.best_source_tier)
    || syntheticRank(ar) - syntheticRank(br)
    || verificationRank[ar.verification_state] - verificationRank[br.verification_state]
    || ar.display_valid_at_ts - br.display_valid_at_ts
    || (ar.id < br.id ? -1 : ar.id > br.id ? 1 : 0);
}

function collectCandidates(snapshot: Snapshot, entityTypeFilter: Record<EntityType, boolean>): Candidate[] {
  const entities = new Map(snapshot.entities.filter(entity => entityTypeFilter[entity.type]).map(entity => [entity.id, entity]));
  const candidates: Candidate[] = [];
  for (const relation of snapshot.relations) {
    if (relation.from_entity === relation.to_entity) continue;
    const from = entities.get(relation.from_entity);
    const to = entities.get(relation.to_entity);
    if (!from || !to || !isValidRelationInterval(relation.display_valid_at_ts, relation.invalid_at_ts)) continue;
    const requirements = (relation.is_unsourced_hypothesis ? HYPOTHESIS : 0)
      | (relation.verification_state === 'refuted' ? REFUTED : 0)
      | (hiddenInGraph(relation, from, to) ? HIDDEN : 0);
    candidates.push({ relation, requirements });
  }
  return candidates;
}

function currentAdjacency(candidates: Candidate[], asOfTs: number): { adjacency: Adjacency; availableOptions: number } {
  const adjacency: Adjacency = new Map();
  let availableOptions = 0;
  function addEdge(id: string, edge: AdjacencyEdge) {
    const edges = adjacency.get(id);
    if (edges) edges.push(edge);
    else adjacency.set(id, [edge]);
  }
  for (const { relation, requirements } of candidates) {
    if (relation.display_valid_at_ts > asOfTs) continue;
    const required = requirements | (relation.invalid_at_ts !== null && asOfTs >= relation.invalid_at_ts ? HISTORY : 0);
    availableOptions |= required;
    addEdge(relation.from_entity, { relation, requirements: required, neighborId: relation.to_entity });
    addEdge(relation.to_entity, { relation, requirements: required, neighborId: relation.from_entity });
  }
  return { adjacency, availableOptions };
}

// Map iteration preserves BFS order. Every preceding layer is complete when the destination is discovered.
function bfsLayers(adjacency: Adjacency, origin: string, destination: string, allowed: number, limit: number) {
  const depths = new Map([[origin, 0]]);
  for (const [id, depth] of depths) {
    if (depth >= limit) break;
    for (const edge of adjacency.get(id) ?? []) {
      if ((edge.requirements & ~allowed) || depths.has(edge.neighborId)) continue;
      depths.set(edge.neighborId, depth + 1);
      if (edge.neighborId === destination) return depths;
    }
  }
  return depths;
}

function preferredHops(adjacency: Adjacency, depths: Map<string, number>, fromId: string, toId: string, allowed: number): PathHop[] {
  const layers = new Map<string, Map<string, { best: AdjacencyEdge; count: number }>>();
  const weakest = new Map([[toId, 0]]);

  for (const [id, depth] of depths) {
    if (depth === 0) continue;
    const parallel = new Map<string, { best: AdjacencyEdge; count: number }>();
    for (const edge of adjacency.get(id) ?? []) {
      if ((edge.requirements & ~allowed) || depths.get(edge.neighborId) !== depth - 1) continue;
      const entry = parallel.get(edge.neighborId);
      if (!entry) parallel.set(edge.neighborId, { best: edge, count: 1 });
      else {
        entry.count++;
        if (compareParallelRelations(edge, entry.best) < 0) entry.best = edge;
      }
    }
    layers.set(id, parallel);
    let bestTier = Infinity;
    for (const [neighbor, { best }] of parallel) {
      bestTier = Math.min(bestTier, Math.max(tierRank(best.relation.best_source_tier), weakest.get(neighbor)!));
    }
    weakest.set(id, bestTier);
  }

  // A weak hop can erase a suffix's tier advantage. Fix the whole path's bottleneck before scoring suffixes.
  const threshold = weakest.get(fromId)!;
  const scores = new Map([[toId, 0]]);
  const nextHop = new Map<string, PathHop>();
  const scoreBase = MAX_HOPS + 1;
  for (const [id, parallel] of layers) {
    let bestScore = Infinity;
    for (const [neighbor, { best, count }] of parallel) {
      const suffixScore = scores.get(neighbor);
      const { relation, requirements } = best;
      if (suffixScore === undefined || tierRank(relation.best_source_tier) > threshold) continue;
      const isHistorical = Boolean(requirements & HISTORY);
      // Base seven keeps the three hop counts independent even on six-hop paths.
      const score = suffixScore + syntheticRank(relation) * scoreBase ** 2
        + Number(relation.verification_state !== 'verified') * scoreBase + Number(isHistorical);
      const previous = nextHop.get(id);
      if (score > bestScore || (score === bestScore && previous && neighbor >= previous.toEntityId)) continue;
      bestScore = score;
      nextHop.set(id, {
        fromEntityId: id, toEntityId: neighbor, relation,
        reversed: relation.from_entity !== id, extraRelationCount: count - 1, isHistorical,
      });
    }
    if (bestScore < Infinity) scores.set(id, bestScore);
  }

  const hops: PathHop[] = [];
  for (let id = fromId; id !== toId;) {
    const hop = nextHop.get(id)!;
    hops.push(hop);
    id = hop.toEntityId;
  }
  return hops;
}

function lowerBound(times: number[], ts: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] < ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function earliestConnection(
  candidates: Candidate[], fromId: string, toId: string, asOfTs: number, allowed: number,
): number | undefined {
  const includeHistory = Boolean(allowed & HISTORY);
  const eligible = candidates.filter(({ relation, requirements }) => !(requirements & ~allowed)
    && (includeHistory || relation.invalid_at_ts === null || relation.invalid_at_ts > asOfTs));
  const times = [...new Set(eligible.map(({ relation }) => relation.display_valid_at_ts).filter(ts => ts > asOfTs))]
    .sort((a, b) => a - b);
  if (!times.length) return undefined;

  const indices = new Map<string, number>();
  function indexOf(id: string) {
    if (!indices.has(id)) indices.set(id, indices.size);
    return indices.get(id)!;
  }
  const edges = eligible.map(({ relation }) => ({
    from: indexOf(relation.from_entity),
    to: indexOf(relation.to_entity),
    start: lowerBound(times, relation.display_valid_at_ts),
    end: includeHistory || relation.invalid_at_ts === null ? times.length : lowerBound(times, relation.invalid_at_ts),
    mask: 0,
  }));
  const start = indices.get(fromId);
  const finish = indices.get(toId);
  if (start === undefined || finish === undefined) return undefined;

  // A future route can first appear only at a relation start. Track reachability for 32 starts per word,
  // keeping each hop's half-open eligibility window instead of combining edges from different times.
  let reached = new Uint32Array(indices.size);
  let next = new Uint32Array(indices.size);
  for (let offset = 0; offset < times.length; offset += 32) {
    for (const edge of edges) {
      const lo = Math.max(edge.start - offset, 0);
      const hi = Math.min(edge.end - offset, 32);
      edge.mask = hi > lo ? (0xffffffff >>> (32 - hi + lo)) << lo : 0;
    }
    reached.fill(0);
    reached[start] = 0xffffffff;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      next.set(reached);
      for (const { from, to, mask } of edges) {
        next[from] |= reached[to] & mask;
        next[to] |= reached[from] & mask;
      }
      [reached, next] = [next, reached];
      if (reached[finish] & 1) return times[offset];
    }
    const reachable = reached[finish];
    if (reachable) return times[offset + 31 - Math.clz32(reachable & -reachable)];
  }
}

/**
 * Finds the shortest undirected path (max 6 hops), preferring stronger evidence at equal length.
 * Runs on the in-memory snapshot with zero server calls. [F5][10]
 */
export function findShortestPath(
  snapshot: Snapshot,
  fromId: string,
  toId: string,
  asOfTs: number,
  entityTypeFilter: Record<EntityType, boolean>,
  options?: Partial<PathOptions>,
): PathResult {
  const startMs = performance.now();
  const elapsed = () => Math.max(0, performance.now() - startMs);
  const allowed = ((options?.includeHistory ?? true) ? HISTORY : 0)
    | (options?.includeHypotheses ? HYPOTHESIS : 0)
    | (options?.includeRefuted ? REFUTED : 0)
    | (options?.includeHidden ? HIDDEN : 0);
  const empty = { fromId, toId, hops: [], entityIds: [], relationIds: [] };
  if (fromId === toId) {
    const entity = snapshot.entities.find(item => item.id === fromId);
    const allowedType = entity && entityTypeFilter[entity.type];
    if (allowedType && (!entity.hidden || options?.includeHidden)) {
      return { ...empty, found: true, entityIds: [fromId], elapsedMs: elapsed() };
    }
    if (allowedType) {
      return { ...empty, found: false, reason: 'disconnected_under_filters', elapsedMs: elapsed(),
        unlockHint: { enableHistory: false, enableHypotheses: false, enableHidden: true, hopCount: 0 } };
    }
    return { ...empty, found: false, reason: entity ? 'disconnected_under_filters' : 'disconnected', elapsedMs: elapsed() };
  }

  const candidates = collectCandidates(snapshot, entityTypeFilter);
  const { adjacency, availableOptions } = currentAdjacency(candidates, asOfTs);
  const search = (mask: number) => bfsLayers(adjacency, toId, fromId, mask, MAX_HOPS).get(fromId);
  const depths = bfsLayers(adjacency, toId, fromId, allowed, Infinity);
  const distance = depths.get(fromId);
  if (distance !== undefined && distance <= MAX_HOPS) {
    const hops = preferredHops(adjacency, depths, fromId, toId, allowed);
    return {
      found: true, fromId, toId, hops, entityIds: [fromId, ...hops.map(hop => hop.toEntityId)],
      relationIds: hops.map(hop => hop.relation.id), elapsedMs: elapsed(),
    };
  }

  // Test the fewest toggle changes first, sharing adjacency across all 16 combinations. [F5]
  const missing = availableOptions & ~allowed;
  const relaxedDistance = missing ? search(allowed | missing) : undefined;
  if (relaxedDistance !== undefined) {
    const combinations: { mask: number; count: number }[] = [{ mask: 0, count: 0 }];
    for (const flag of [HISTORY, HYPOTHESIS, REFUTED, HIDDEN]) {
      if (missing & flag) combinations.push(...combinations.map(({ mask, count }) => ({ mask: mask | flag, count: count + 1 })));
    }
    for (const { mask } of combinations.slice(1).sort((a, b) => a.count - b.count)) {
      const hopCount = mask === missing ? relaxedDistance : search(allowed | mask);
      if (hopCount === undefined) continue;
      return {
        ...empty, found: false, reason: 'disconnected_under_filters',
        unlockHint: {
          enableHistory: Boolean(mask & HISTORY),
          enableHypotheses: Boolean(mask & HYPOTHESIS),
          ...((mask & REFUTED) && { enableRefuted: true }),
          ...((mask & HIDDEN) && { enableHidden: true }),
          hopCount,
        },
        elapsedMs: elapsed(),
      };
    }
  }

  if (distance !== undefined) {
    return { ...empty, found: false, reason: 'no_path_within_6_hops', elapsedMs: elapsed() };
  }
  if (Object.values(entityTypeFilter).includes(false)) {
    const unfiltered = currentAdjacency(collectCandidates(snapshot, DEFAULT_CANVAS_FILTERS.entityTypes), asOfTs);
    if (bfsLayers(unfiltered.adjacency, toId, fromId, unfiltered.availableOptions, MAX_HOPS).has(fromId)) {
      return { ...empty, found: false, reason: 'disconnected_under_filters', elapsedMs: elapsed() };
    }
  }
  const earliestConnectedTs = earliestConnection(candidates, fromId, toId, asOfTs, allowed);
  return {
    ...empty, found: false,
    ...(earliestConnectedTs === undefined
      ? { reason: 'disconnected' }
      : { reason: 'not_yet_connected', earliestConnectedTs }),
    elapsedMs: elapsed(),
  };
}

const latestPathByRelations = new WeakMap<Snapshot['relations'], {
  entities: Snapshot['entities'];
  query: PathQuery;
  asOfTs: number;
  entityTypes: Record<EntityType, boolean>;
  result: PathResult;
}>();

export function resolveWorkbenchPath(
  snapshot: Snapshot | null,
  query: PathQuery | null,
  timelineTs: number | null,
  entityTypes: Record<EntityType, boolean>,
): PathResult | null {
  if (!snapshot || !query?.fromId || !query.toId) return null;
  const { entities, relations } = snapshot;
  // At the latest event time, every relation start and end has been reached.
  const asOfTs = timelineTs ?? Number.MAX_SAFE_INTEGER;
  const lastPath = latestPathByRelations.get(relations);
  if (lastPath && lastPath.entities === entities &&
    lastPath.asOfTs === asOfTs && lastPath.entityTypes === entityTypes &&
    lastPath.query.fromId === query.fromId && lastPath.query.toId === query.toId &&
    lastPath.query.includeHistory === query.includeHistory &&
    lastPath.query.includeHypotheses === query.includeHypotheses &&
    lastPath.query.includeRefuted === query.includeRefuted &&
    lastPath.query.includeHidden === query.includeHidden) {
    return lastPath.result;
  }

  const result = findShortestPath(snapshot, query.fromId, query.toId, asOfTs, entityTypes, query);
  latestPathByRelations.set(relations, { entities, query, asOfTs, entityTypes, result });
  return result;
}
