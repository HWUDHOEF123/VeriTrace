import { describe, expect, it } from 'vitest';
import type { Entity, EntityType, Relation, Snapshot } from '../../api/types';
import { makeCaseInfo, makeEntity as entityFixture, makeEvidence, makeRelation as relationFixture } from '../../api/__tests__/fixtures';
import { findShortestPath, resolveWorkbenchPath } from '../pathfinder';
import vectors from '../../../../fixtures/contracts/path-vectors.json';

const ALL_ENTITY_TYPES: Record<EntityType, boolean> = {
  Person: true,
  Organization: true,
  Location: true,
  Object: true,
  Event: true,
  Concept: true,
};

function makeEntity(id: string, type: EntityType = 'Person'): Entity {
  return entityFixture({ id, type, first_seen_ts: 100 });
}

function makeRelation(overrides: Parameters<typeof relationFixture>[0]): Relation {
  return relationFixture({ display_valid_at_ts: 100, ...overrides });
}

function makeSnapshot(entities: Entity[], relations: Relation[]): Snapshot {
  return {
    schema_version: '2.1',
    case: makeCaseInfo(),
    version: 1,
    entities,
    relations,
    reviews: [],
    sources: [],
    layout: { version: 1, positions: {} },
  };
}

describe('shared F5/F6 path vectors', () => {
  for (const vector of vectors) {
    it(vector.name, () => {
      const entities = vector.entities.map(id => ({ ...makeEntity(id), hidden: vector.hidden_entities?.includes(id) ?? false }));
      const relations = vector.relations.map(row => makeRelation(row as Parameters<typeof makeRelation>[0]));
      const opts = vector.options;
      const result = findShortestPath(makeSnapshot(entities, relations), vector.from, vector.to, 1000, ALL_ENTITY_TYPES,
        { includeHistory: opts?.include_history });
      const actual = {
        found: result.found, entity_ids: result.entityIds,
        hops: result.hops.map(h => [h.relation.id, h.reversed, h.extraRelationCount, h.isHistorical]),
        ...(result.reason && { reason: result.reason }),
        ...(result.earliestConnectedTs !== undefined && { earliest_connected_ts: result.earliestConnectedTs }),
        ...(result.unlockHint && { unlock_hint: {
          enable_history: result.unlockHint.enableHistory, enable_hypotheses: result.unlockHint.enableHypotheses,
          ...(result.unlockHint.enableRefuted && { enable_refuted: true }),
          ...(result.unlockHint.enableHidden && { enable_hidden: true }), hop_count: result.unlockHint.hopCount,
        } }),
      };
      expect(actual).toEqual(vector.expected);
    });
  }
});

describe('pathfinder engine [F5][10]', () => {
  it('shares the latest workbench path by graph, endpoint order, time and options [F3][F5]', () => {
    const historical = makeRelation({ id: 'history', from_entity: 'A', to_entity: 'B', invalid_at_ts: 500 });
    const snapshot = makeSnapshot([makeEntity('A'), makeEntity('B')], [historical]);
    const query = { fromId: 'A', toId: 'B', includeHistory: true, includeHypotheses: true };
    const resolve = (ts: number | null, options = query, graph = snapshot, types = ALL_ENTITY_TYPES) =>
      resolveWorkbenchPath(graph, options, ts, types);

    const latest = resolve(null);
    expect(latest?.hops[0].isHistorical).toBe(true);
    expect(resolve(null, { ...query }, { ...snapshot, layout: { version: 2, positions: {} } })).toBe(latest);
    expect(resolve(99)?.found).toBe(false);
    expect(resolve(499)?.hops[0].isHistorical).toBe(false);
    expect(resolve(500, { ...query, includeHistory: false })?.found).toBe(false);
    expect(resolve(500, { ...query, fromId: 'B', toId: 'A' })?.hops[0].reversed).toBe(true);
    expect(resolve(500, query, snapshot, { ...ALL_ENTITY_TYPES, Person: false })?.found).toBe(false);
    const conjecture = makeRelation({
      id: historical.id, from_entity: 'A', to_entity: 'B', invalid_at_ts: 500, is_unsourced_hypothesis: true,
    });
    const speculative: Snapshot = { ...snapshot, relations: [conjecture] };
    expect(resolve(500, query, speculative)?.found).toBe(true);
    expect(resolve(500, { ...query, includeHypotheses: false }, speculative)?.found).toBe(false);
  });

  it('unlocks a hidden route locally while respecting history, hypotheses and cache keys [F5]', () => {
    const graph = makeSnapshot([makeEntity('a'), { ...makeEntity('b'), hidden: true }, makeEntity('c')], [
      makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b', invalid_at_ts: 300 }),
      makeRelation({ id: 'bc', from_entity: 'b', to_entity: 'c', is_unsourced_hypothesis: true, hidden: true }),
    ]);
    const query = { fromId: 'a', toId: 'c', includeHistory: false, includeHypotheses: false };
    const resolve = (options: typeof query & { includeHidden?: boolean }, time = 400) =>
      resolveWorkbenchPath(graph, options, time, ALL_ENTITY_TYPES);
    expect(resolve(query)).toMatchObject({ found: false, unlockHint: {
      enableHidden: true, enableHistory: true, enableHypotheses: true, hopCount: 2,
    } });
    const allowed = { ...query, includeHistory: true, includeHypotheses: true, includeHidden: true };
    const path = resolve(allowed);
    expect(path?.relationIds).toEqual(['ab', 'bc']);
    expect(resolve({ ...allowed })).toBe(path);
    expect(resolve({ ...allowed, includeHidden: false })?.found).toBe(false);
    expect(resolve(allowed, 99)?.found).toBe(false);
  });

  it('selects the all-active T2 three-hop path in the A4 shape [F5][A4]', () => {
    const active = { best_source_tier: 2, has_synthetic_evidence: true } as const;
    const graph = makeSnapshot(['A', 'B', 'C', 'D', 'X'].map(id => makeEntity(id)), [
      makeRelation({ ...active, id: 'ab', from_entity: 'A', to_entity: 'B', invalid_at_ts: 500 }),
      makeRelation({ ...active, id: 'bc', from_entity: 'B', to_entity: 'C' }),
      makeRelation({ ...active, id: 'ax', from_entity: 'A', to_entity: 'X' }),
      makeRelation({ ...active, id: 'xc', from_entity: 'X', to_entity: 'C' }),
      makeRelation({ ...active, id: 'dc', from_entity: 'D', to_entity: 'C', verification_state: 'verified' }),
    ]);
    const result = findShortestPath(graph, 'A', 'D', 1_000, ALL_ENTITY_TYPES);
    expect(result.found).toBe(true);
    expect(result.entityIds).toEqual(['A', 'X', 'C', 'D']);
    expect(result.relationIds).toEqual(['ax', 'xc', 'dc']);
    expect(result.hops.map(hop => hop.relation.best_source_tier)).toEqual([2, 2, 2]);
    expect(result.hops.map(hop => hop.isHistorical)).toEqual([false, false, false]);
    expect(result.hops[2].reversed).toBe(true);
  });

  it('marks a first historical hop and preserves reverse traversal and its filter hint [F5]', () => {
    const entities = [
      makeEntity('A', 'Person'),
      makeEntity('B', 'Organization'),
      makeEntity('C', 'Organization'),
      makeEntity('D', 'Person'),
    ];
    const relations = [
      // Hop 1: historical (expired before asOfTs = 1000)
      makeRelation({
        id: 'f-hop1',
        from_entity: 'A',
        to_entity: 'B',
        display_valid_at_ts: 100,
        invalid_at_ts: 500,
      }),
      // Hop 2: reversed direction C -> B
      makeRelation({
        id: 'f-hop2',
        from_entity: 'C',
        to_entity: 'B',
        display_valid_at_ts: 200,
        invalid_at_ts: null,
      }),
      // Hop 3: active C -> D
      makeRelation({
        id: 'f-hop3',
        from_entity: 'C',
        to_entity: 'D',
        display_valid_at_ts: 300,
        invalid_at_ts: null,
      }),
    ];

    const res = findShortestPath(makeSnapshot(entities, relations), 'A', 'D', 1_000, ALL_ENTITY_TYPES);
    expect(res.found).toBe(true);
    expect(res.entityIds).toEqual(['A', 'B', 'C', 'D']);
    expect(res.relationIds).toEqual(['f-hop1', 'f-hop2', 'f-hop3']);
    expect(res.hops).toHaveLength(3);

    expect(res.hops[0]).toMatchObject({
      fromEntityId: 'A',
      toEntityId: 'B',
      reversed: false,
      isHistorical: true,
      extraRelationCount: 0,
    });
    expect(res.hops[1]).toMatchObject({
      fromEntityId: 'B',
      toEntityId: 'C',
      reversed: true,
      isHistorical: false,
    });
    expect(res.hops[2]).toMatchObject({
      fromEntityId: 'C',
      toEntityId: 'D',
      reversed: false,
      isHistorical: false,
    });

    // With includeHistory: false -> disconnected_under_filters with enableHistory hint
    const resNoHist = findShortestPath(
      makeSnapshot(entities, relations),
      'A',
      'D',
      1_000,
      ALL_ENTITY_TYPES,
      { includeHistory: false },
    );
    expect(resNoHist.found).toBe(false);
    expect(resNoHist.reason).toBe('disconnected_under_filters');
    expect(resNoHist.unlockHint).toEqual({
      enableHistory: true,
      enableHypotheses: false,
      hopCount: 3,
    });
  });

  it('handles Scenario B2 hypothesis shortcut: absent by default, unlocked when enabled', () => {
    const entities = [
      makeEntity('suspect', 'Person'),
      makeEntity('motive', 'Concept'),
      makeEntity('victim', 'Person'),
    ];
    const relations = [
      makeRelation({
        id: 'f-spec-1',
        from_entity: 'suspect',
        to_entity: 'motive',
        is_unsourced_hypothesis: true,
      }),
      makeRelation({
        id: 'f-stated-2',
        from_entity: 'motive',
        to_entity: 'victim',
        verification_state: 'unverified',
        best_source_tier: 1,
      }),
    ];
    const snapshot = makeSnapshot(entities, relations);

    const defaultRes = findShortestPath(snapshot, 'suspect', 'victim', 1_000, ALL_ENTITY_TYPES);
    expect(defaultRes.found).toBe(false);
    expect(defaultRes.reason).toBe('disconnected_under_filters');
    expect(defaultRes.unlockHint).toEqual({
      enableHistory: false,
      enableHypotheses: true,
      hopCount: 2,
    });

    const specRes = findShortestPath(snapshot, 'suspect', 'victim', 1_000, ALL_ENTITY_TYPES, {
      includeHypotheses: true,
    });
    expect(specRes.found).toBe(true);
    expect(specRes.relationIds).toEqual(['f-spec-1', 'f-stated-2']);

    const withExcerpt = makeSnapshot(entities, [{
      ...relations[0], is_unsourced_hypothesis: false, best_source_tier: 3, confidence: 'low',
      evidence_count: 1, evidences: [makeEvidence({ reliability_tier: 3 })],
    }, relations[1]]);
    expect(findShortestPath(withExcerpt, 'suspect', 'victim', 1_000, ALL_ENTITY_TYPES).relationIds)
      .toEqual(['f-spec-1', 'f-stated-2']);
  });

  it('excludes refuted and future relations, applies entityTypeFilter, and breaks parallel-edge ties', () => {
    const entities = [
      makeEntity('A', 'Person'),
      makeEntity('B', 'Organization'),
      makeEntity('C', 'Person'),
      makeEntity('X', 'Location'),
    ];
    const relations = [
      // Refuted direct edge A -> C must be excluded
      makeRelation({ id: 'f-refuted', from_entity: 'A', to_entity: 'C', verification_state: 'refuted' }),
      // Future direct edge A -> C must be excluded
      makeRelation({
        id: 'f-future',
        from_entity: 'A',
        to_entity: 'C',
        display_valid_at_ts: 2_000,
      }),
      // Parallel edges between A and B: pick best tier (1), then earliest start, then id
      makeRelation({ id: 'f-ab-t2', from_entity: 'A', to_entity: 'B', best_source_tier: 2, display_valid_at_ts: 50 }),
      makeRelation({ id: 'f-ab-t1-late', from_entity: 'A', to_entity: 'B', best_source_tier: 1, display_valid_at_ts: 300 }),
      makeRelation({ id: 'f-ab-t1-early-b', from_entity: 'A', to_entity: 'B', best_source_tier: 1, display_valid_at_ts: 100 }),
      makeRelation({ id: 'f-ab-t1-early-a', from_entity: 'B', to_entity: 'A', best_source_tier: 1, display_valid_at_ts: 100 }),
      makeRelation({ id: 'f-bc', from_entity: 'B', to_entity: 'C', best_source_tier: 2 }),
      // Alternate via X (Location)
      makeRelation({ id: 'f-ax', from_entity: 'A', to_entity: 'X' }),
      makeRelation({ id: 'f-xc', from_entity: 'X', to_entity: 'C' }),
    ];

    const snapshot = makeSnapshot(entities, relations);

    // Deterministic tie-breaking chooses B over X ('B' < 'X'), and picks f-ab-t1-early-a with extraRelationCount = 3
    const res = findShortestPath(snapshot, 'A', 'C', 1_000, ALL_ENTITY_TYPES);
    expect(res.found).toBe(true);
    expect(res.entityIds).toEqual(['A', 'B', 'C']);
    expect(res.hops[0].relation.id).toBe('f-ab-t1-early-a');
    expect(res.hops[0].reversed).toBe(true);
    expect(res.hops[0].extraRelationCount).toBe(3);

    // Hiding Organization forces path via Location X
    const noOrgRes = findShortestPath(snapshot, 'A', 'C', 1_000, {
      ...ALL_ENTITY_TYPES,
      Organization: false,
    });
    expect(noOrgRes.found).toBe(true);
    expect(noOrgRes.entityIds).toEqual(['A', 'X', 'C']);
  });

  it('unlocks refuted relations explicitly and ignores merged self-loops [F5]', () => {
    const graph = makeSnapshot([makeEntity('a'), makeEntity('b')], [
      makeRelation({ id: 'loop', from_entity: 'a', to_entity: 'a', raw_to_entity: 'a-member' }),
      makeRelation({ id: 'refuted', from_entity: 'b', to_entity: 'a', verification_state: 'refuted' }),
    ]);
    const query = { fromId: 'a', toId: 'b', includeHistory: true, includeHypotheses: false };
    expect(resolveWorkbenchPath(graph, query, 100, ALL_ENTITY_TYPES)).toMatchObject({
      found: false, unlockHint: { enableRefuted: true, hopCount: 1 },
    });
    expect(resolveWorkbenchPath(graph, { ...query, includeRefuted: true }, 100, ALL_ENTITY_TYPES)).toMatchObject({
      found: true, relationIds: ['refuted'], hops: [{ reversed: true, extraRelationCount: 0 }],
    });
  });

  it('reduces parallel relations by active status, tier, provenance, verification, start and ID [F5]', () => {
    const base = { from_entity: 'a', to_entity: 'b', best_source_tier: 2 } as const;
    const graph = makeSnapshot(['a', 'b'].map(id => makeEntity(id)), [
      makeRelation({ ...base, id: 'historical-t1', best_source_tier: 1, invalid_at_ts: 500 }),
      makeRelation({ ...base, id: 'active-t3', best_source_tier: 3, verification_state: 'verified' }),
      makeRelation({ ...base, id: 'synthetic-verified', has_synthetic_evidence: true, verification_state: 'verified' }),
      makeRelation({ ...base, id: 'clean-refuted', verification_state: 'refuted' }),
      makeRelation({ ...base, id: 'clean-unverified', verification_state: 'unverified' }),
      makeRelation({ ...base, id: 'clean-verified-late', verification_state: 'verified', display_valid_at_ts: 200 }),
      makeRelation({ ...base, id: 'clean-verified-b', verification_state: 'verified' }),
      makeRelation({ ...base, id: 'clean-verified-a', verification_state: 'verified' }),
    ]);
    const search = (relations: Relation[]) =>
      findShortestPath({ ...graph, relations }, 'a', 'b', 1_000, ALL_ENTITY_TYPES, { includeRefuted: true });
    expect(search(graph.relations)).toMatchObject({
      relationIds: ['clean-verified-a'], hops: [{ isHistorical: false, extraRelationCount: 7 }],
    });
    expect(search(graph.relations.slice(0, 2)).relationIds).toEqual(['active-t3']);
    expect(search(graph.relations.slice(1, 3)).relationIds).toEqual(['synthetic-verified']);
    expect(search(graph.relations.slice(2, 5)).relationIds).toEqual(['clean-unverified']);
  });

  it('uses the whole shortest path bottleneck before counting synthetic and verified hops [F5]', () => {
    const graph = makeSnapshot(['start', 'junction', 'a', 'z', 'end'].map(id => makeEntity(id)), [
      makeRelation({ id: 'prefix', from_entity: 'start', to_entity: 'junction', best_source_tier: 3 }),
      makeRelation({ id: 'ja', from_entity: 'junction', to_entity: 'a', best_source_tier: 1, has_synthetic_evidence: true, verification_state: 'verified' }),
      makeRelation({ id: 'ae', from_entity: 'a', to_entity: 'end', best_source_tier: 1, verification_state: 'verified' }),
      makeRelation({ id: 'jz', from_entity: 'junction', to_entity: 'z', best_source_tier: 2 }),
      makeRelation({ id: 'ze', from_entity: 'z', to_entity: 'end', best_source_tier: 2 }),
    ]);
    const search = (from = 'start', relations = graph.relations) =>
      findShortestPath({ ...graph, relations }, from, 'end', 1_000, ALL_ENTITY_TYPES).relationIds;
    expect(search('junction')).toEqual(['ja', 'ae']);
    expect(search()).toEqual(['prefix', 'jz', 'ze']);
    const noSynthetic = graph.relations.map(relation => ({ ...relation, has_synthetic_evidence: false }));
    expect(search('start', noSynthetic)).toEqual(['prefix', 'ja', 'ae']);
    const sameVerification = noSynthetic.map(relation => ({ ...relation, verification_state: 'verified' as const }));
    expect(search('start', sameVerification.reverse())).toEqual(['prefix', 'ja', 'ae']);
  });

  it('identifies the first future connection under the current history and hop settings [F5]', () => {
    const graph = makeSnapshot(['a', 'b', 'c', 'x'].map(id => makeEntity(id)), [
      makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b', invalid_at_ts: 200 }),
      makeRelation({ id: 'bc', from_entity: 'b', to_entity: 'c', display_valid_at_ts: 200 }),
      makeRelation({ id: 'ab-again', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 350 }),
      makeRelation({ id: 'ac-later', from_entity: 'a', to_entity: 'c', display_valid_at_ts: 400 }),
      // Fill the first time word with eligible starts that do not connect the endpoints.
      ...Array.from({ length: 35 }, (_, i) => makeRelation({
        id: `ax-${i}`, from_entity: 'a', to_entity: 'x', display_valid_at_ts: 120 + i,
      })),
    ]);
    const search = (time: number, includeHistory: boolean, relations = graph.relations) =>
      findShortestPath({ ...graph, relations }, 'a', 'c', time, ALL_ENTITY_TYPES, { includeHistory });
    expect(search(100, true)).toMatchObject({ found: false, reason: 'not_yet_connected', earliestConnectedTs: 200 });
    expect(search(100, false)).toMatchObject({ found: false, reason: 'not_yet_connected', earliestConnectedTs: 350 });
    expect(search(350, false).relationIds).toEqual(['ab-again', 'bc']);
    expect(search(100, false, graph.relations.slice(0, 2)).reason).toBe('disconnected');
    expect(search(200, false)).toMatchObject({ reason: 'disconnected_under_filters', unlockHint: { enableHistory: true } });
  });

  it('meets the F5 budget across all 16 filter combinations at 600 entities and 2,000 relations', () => {
    const entities = Array.from({ length: 600 }, (_, i) => makeEntity(`e-${i}`));
    const relations = Array.from({ length: 1_999 }, (_, i) => makeRelation({
      id: `f-${i}`,
      from_entity: i < 598 ? 'e-0' : `e-${1 + i % 598}`,
      to_entity: i < 598 ? `e-${i + 1}` : `e-${1 + (i + 1 + Math.floor(i / 598)) % 598}`,
    }));
    relations.push(makeRelation({
      id: 'locked', from_entity: 'e-1', to_entity: 'e-599', invalid_at_ts: 500,
      is_unsourced_hypothesis: true, hidden: true, verification_state: 'refuted',
    }));
    // All misses can walk the full cluster from e-0 before failing to reach the locked endpoint.
    const result = findShortestPath(makeSnapshot(entities, relations), 'e-599', 'e-0', 1_000, ALL_ENTITY_TYPES, {
      includeHistory: false,
    });
    expect(result.unlockHint).toEqual({
      enableHistory: true, enableHypotheses: true, enableHidden: true, enableRefuted: true, hopCount: 2,
    });
    expect(result.elapsedMs).toBeLessThanOrEqual(50);
  });

  it('enforces the 6-hop BFS cap and distinguishes no_path_within_6_hops from disconnected', () => {
    // 8 nodes -> 7 hops from n0 to n7, plus disconnected node isolated
    const entities = [
      ...Array.from({ length: 8 }, (_, i) => makeEntity(`n${i}`)),
      makeEntity('isolated'),
    ];
    const relations = Array.from({ length: 7 }, (_, i) =>
      makeRelation({ id: `f${i}`, from_entity: `n${i}`, to_entity: `n${i + 1}` }),
    );
    const snapshot = makeSnapshot(entities, relations);

    // 6 hops (n0 -> n6) succeeds
    const sixHops = findShortestPath(snapshot, 'n0', 'n6', 1_000, ALL_ENTITY_TYPES);
    expect(sixHops.found).toBe(true);
    expect(sixHops.hops).toHaveLength(6);

    // 7 hops (n0 -> n7) fails with no_path_within_6_hops because n7 is reachable in >6 hops
    const sevenHops = findShortestPath(snapshot, 'n0', 'n7', 1_000, ALL_ENTITY_TYPES);
    expect(sevenHops.found).toBe(false);
    expect(sevenHops.reason).toBe('no_path_within_6_hops');

    // Truly unreachable node fails with disconnected
    const disconnected = findShortestPath(snapshot, 'n0', 'isolated', 1_000, ALL_ENTITY_TYPES);
    expect(disconnected.found).toBe(false);
    expect(disconnected.reason).toBe('disconnected');

    // The entity-type filter is the barrier, even when path toggles cannot remove it.
    const typedEntities = [makeEntity('p1', 'Person'), makeEntity('org1', 'Organization')];
    const typedRelations = [makeRelation({ id: 'f-po', from_entity: 'p1', to_entity: 'org1' })];
    const filteredOut = findShortestPath(
      makeSnapshot(typedEntities, typedRelations),
      'p1',
      'org1',
      1_000,
      { ...ALL_ENTITY_TYPES, Organization: false },
    );
    expect(filteredOut.found).toBe(false);
    expect(filteredOut.reason).toBe('disconnected_under_filters');
    expect(filteredOut.unlockHint).toBeUndefined();
  });

  it('meets <= 50 ms budget on 300 entities and 1,000 relations [10][F5]', () => {
    const entities = Array.from({ length: 300 }, (_, i) => makeEntity(`e-${i}`));
    const relations = Array.from({ length: 1_000 }, (_, i) =>
      makeRelation({
        id: `f-${i}`,
        from_entity: `e-${i % 300}`,
        to_entity: `e-${(i * 13 + 7) % 300}`,
        display_valid_at_ts: 100,
        is_unsourced_hypothesis: i % 5 === 0,
      }),
    );
    const snapshot = makeSnapshot(entities, relations);

    const res = findShortestPath(snapshot, 'e-0', 'e-149', 1_000, ALL_ENTITY_TYPES);
    expect(res.elapsedMs).toBeLessThanOrEqual(50);
  });
});
