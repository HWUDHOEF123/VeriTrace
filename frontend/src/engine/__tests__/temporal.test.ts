import { describe, expect, it } from 'vitest';
import type { Entity, Relation, Snapshot, Source } from '../../api/types';
import { makeCaseInfo, makeEntity, makeEvidence, makeRelation, makeReview } from '../../api/__tests__/fixtures';
import { formatCaseTime, stepCalendarBoundary } from '../time/format';
import {
  DEFAULT_CANVAS_FILTERS,
  getRelationTemporalStatus,
  isValidRelationInterval,
  buildHistogram,
  buildPlaybackCurve,
  buildTimelineScale,
  buildTimelineTransitionIndex,
  computeSelectedLifespan,
  computeTimeSpan,
  computeVisibleGraph,
  formatCaseLocalDateTimeInput,
  formatTimestamp,
  parseAsOfInput,
  parseCaseLocalDateTime,
  queryMomentSummary,
  type CanvasFilters,
} from '../temporal';

function makeSource(overrides: Partial<Source> & { id: string }): Source {
  return {
    kind: 'document',
    title: overrides.id,
    source_type: 'news',
    reliability_tier: 2,
    synthetic: false,
    reference_time_ts: 1_000,
    status: 'committed',
    stage: null,
    current_chunk: 1,
    chunk_count: 1,
    ...overrides,
  };
}

function makeSnapshot(partial: Partial<Snapshot> = {}): Snapshot {
  return {
    schema_version: '2.1',
    case: makeCaseInfo(),
    version: 1,
    entities: [],
    relations: [],
    reviews: [],
    sources: [],
    layout: { version: 1, positions: {} },
    ...partial,
  };
}

function cloneFilters(overrides: Partial<CanvasFilters> = {}): CanvasFilters {
  return {
    ...DEFAULT_CANVAS_FILTERS,
    entityTypes: { ...DEFAULT_CANVAS_FILTERS.entityTypes, ...overrides.entityTypes },
    tiers: { ...DEFAULT_CANVAS_FILTERS.tiers, ...overrides.tiers },
    ...overrides,
  };
}

describe('temporal engine [05][09][F2][F3]', () => {
  it('uses aggregate synthetic evidence with a fallback for older snapshots [FE-08][F3]', () => {
    const entities = [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })];
    const relation = makeRelation({ id: 'r', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 1_000 });
    const preview = [makeEvidence({ synthetic: true })];
    const { has_synthetic_evidence: _, ...legacyRelation } = relation;
    const visible = (candidate: Relation) => computeVisibleGraph(makeSnapshot({ entities, relations: [candidate] }),
      1_000, cloneFilters({ hideSynthetic: true })).relationState.get('r')?.visible;

    expect(visible({ ...relation, has_synthetic_evidence: true, evidences: [] })).toBe(false);
    expect(visible({ ...legacyRelation, evidences: preview } as Relation)).toBe(false);
    expect(visible({ ...relation, has_synthetic_evidence: false, evidences: preview })).toBe(true);
  });

  it('uses the projected appearance time of manual, linked and extracted entities [F2][F3]', () => {
    const manual = makeEntity({ id: 'manual', origin: 'manual', first_seen_ts: 3_000, manual_created_at_ts: 3_000 });
    const linked = makeEntity({ id: 'linked', origin: 'manual_linked', first_seen_ts: 2_000 });
    const snapshot = makeSnapshot({ entities: [makeEntity({ id: 'extracted' }), manual, linked] });
    expect(computeTimeSpan(snapshot)).toEqual({ minTs: 1_000, maxTs: 3_000 });
    const before = computeVisibleGraph(snapshot, 1_999, cloneFilters());
    expect(before.entityFuture.get(manual.id)).toBe(true);
    expect(before.entityVisible.get(manual.id)).toBe(false);
    expect(before.entityVisible.get(linked.id)).toBe(false);
    expect(computeVisibleGraph(snapshot, 3_000, cloneFilters()).entityVisible.get(manual.id)).toBe(true);
    const filters = cloneFilters();
    filters.entityTypes.Person = false;
    expect(computeVisibleGraph(snapshot, 3_000, filters).entityVisible.get(manual.id)).toBe(false);
  });

  it('keeps verification, time and conflict channels independent [F2][F3]', () => {
    const entities = [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })];
    const common = { from_entity: 'a', to_entity: 'b', display_valid_at_ts: 1_000 };
    const expired = makeRelation({
      ...common, id: 'expired', verification_state: 'refuted', invalid_at_ts: 2_000, has_open_conflict: true,
    });
    const active = makeRelation({ ...common, id: 'active', verification_state: 'verified' });
    const future = makeRelation({ ...common, id: 'future', display_valid_at_ts: 2_001, is_unsourced_hypothesis: true });
    const snapshot = makeSnapshot({ entities, relations: [expired, active, future] });

    expect(getRelationTemporalStatus(expired, 999)).toBe('future');
    expect(getRelationTemporalStatus(expired, 1_000)).toBe('active');
    expect(getRelationTemporalStatus(expired, 1_999)).toBe('active');
    expect(getRelationTemporalStatus(expired, 2_000)).toBe('expired');
    const { relationState } = computeVisibleGraph(snapshot, 2_000, DEFAULT_CANVAS_FILTERS);
    expect(relationState.get('expired')).toEqual({
      faded: false, visible: true, temporalStatus: 'expired', verificationState: 'refuted', hasOpenConflict: true,
    });
    expect(relationState.get('active')).toEqual({
      faded: false, visible: true, temporalStatus: 'active', verificationState: 'verified', hasOpenConflict: false,
    });
    expect(relationState.get('future')).toEqual({
      faded: false, visible: false, temporalStatus: 'future', verificationState: 'unverified', hasOpenConflict: false,
    });
    const currentOnly = cloneFilters({ showHistory: false, verification: 'refuted' });
    expect(computeVisibleGraph(snapshot, 1_999, currentOnly).relationState.get('expired')?.visible).toBe(true);
    expect(computeVisibleGraph(snapshot, 2_000, currentOnly).relationState.get('expired')?.visible).toBe(false);
  });

  it('intersects verification, review, category and primary source tier conditions [F2][F4]', () => {
    const endpoints = { from_entity: 'a', to_entity: 'b' };
    const snapshot = makeSnapshot({
      entities: ['a', 'b'].map(id => makeEntity({ id })),
      relations: [
        makeRelation({ ...endpoints, id: 'both', verification_state: 'verified', has_open_conflict: true, has_open_timeline_proposal: true }),
        makeRelation({ ...endpoints, id: 'conflict', verification_state: 'refuted', has_open_conflict: true, best_source_tier: 3 }),
        makeRelation({ ...endpoints, id: 'proposal', relation_type: '__proto__', has_open_timeline_proposal: true, best_source_tier: null }),
        makeRelation({ ...endpoints, id: 'neither', relation_type: 'constructor', best_source_tier: 1 }),
      ],
    });
    const visible = (patch: Partial<CanvasFilters>) => [...computeVisibleGraph(snapshot, 1_000, cloneFilters(patch)).relationState]
      .filter(([, state]) => state.visible).map(([id]) => id);
    expect(visible({ review: 'pending' })).toEqual(['both', 'conflict', 'proposal']);
    expect(visible({ review: 'conflict', verification: 'verified' })).toEqual(['both']);
    expect(visible({ review: 'timeline_proposal' })).toEqual(['both', 'proposal']);
    expect(visible({ review: 'pending', verification: 'not_refuted' })).toEqual(['both', 'proposal']);
    expect(visible({ relationCategory: 'RELATED_TO' })).toEqual(['both', 'conflict']);
    expect(visible({ relationCategory: 'other', includeUntiered: false })).toEqual(['neither']);
    expect(visible({ relationCategory: 'other', verification: 'unverified', tiers: { 1: false, 2: false, 3: false } })).toEqual(['proposal']);
  });

  it.each([
    { name: 'overlapping lifetimes by default', mode: {}, beforeEnd: ['before', 'ending-inside', 'start', 'pinned'],
      atEnd: ['before', 'ending-inside', 'start', 'end', 'pinned'] },
    { name: 'only starts when opted in', mode: { startsOnly: true }, beforeEnd: ['start', 'pinned'],
      atEnd: ['start', 'end', 'pinned'] },
  ])('includes $name while preserving entity visibility and path pins [F3]', ({ mode, beforeEnd, atEnd }) => {
    const snapshot = makeSnapshot({
      entities: ['a', 'b', 'isolated'].map(id => makeEntity({ id, first_seen_ts: 1_000 })),
      relations: [
        ['before', 1_999], ['start', 2_000], ['end', 3_000], ['after', 3_001], ['pinned', 1_000],
        ['ending-at-start', 1_500, 2_000], ['ending-inside', 1_500, 2_001],
      ].map(([id, ts, end]) => makeRelation({
        id: String(id), from_entity: 'a', to_entity: 'b', valid_at_ts: 1_000, display_valid_at_ts: Number(ts),
        invalid_at_ts: end === undefined ? null : Number(end),
      })),
    });
    const options = { timeRange: { minTs: 2_000, maxTs: 3_000, ...mode }, pathRelationIds: new Set(['pinned', 'end']) };
    const shown = (ts: number, connectedOnly = false) =>
      computeVisibleGraph(snapshot, ts, cloneFilters({ connectedOnly }), options);
    const visibleRelations = (ts: number) => [...shown(ts).relationState]
      .filter(([, relation]) => relation.visible).map(([id]) => id).sort();
    expect(visibleRelations(2_999)).toEqual(beforeEnd.sort());
    expect(visibleRelations(3_000)).toEqual(atEnd.sort());
    expect(visibleRelations(4_000)).toEqual(atEnd.sort());
    expect(computeVisibleGraph(snapshot, 3_000, cloneFilters({ showHistory: false }), options)
      .relationState.get('ending-inside')?.visible).toBe(false);
    expect(shown(4_000).entityVisible.get('isolated')).toBe(true);
    expect(shown(4_000, true).entityVisible.get('isolated')).toBe(false);
  });

  it('keeps incident endpoints and eligible reveals when hiding isolated entities [F2][F5]', () => {
    const snapshot = makeSnapshot({
      entities: [
        ...['a', 'b', 'loop', 'internal', 'isolated'].map(id => makeEntity({ id })),
        makeEntity({ id: 'manual', first_seen_ts: 2_000 }), makeEntity({ id: 'hidden', hidden: true }),
      ],
      relations: [
        makeRelation({ id: 'path', from_entity: 'a', to_entity: 'b', invalid_at_ts: 2_000, verification_state: 'refuted' }),
        makeRelation({ id: 'loop', from_entity: 'loop', to_entity: 'loop', verification_state: 'verified' }),
        makeRelation({ id: 'internal', from_entity: 'internal', to_entity: 'internal', raw_from_entity: 'member', verification_state: 'verified' }),
      ],
    });
    const filters = cloneFilters({ connectedOnly: true, verification: 'verified', showHistory: false });
    const options = { revealEntityIds: new Set(['manual', 'hidden']) };
    const path = { pathEntityIds: new Set(['a', 'b']), pathRelationIds: new Set(['path']) };
    const visible = (evaluation: ReturnType<typeof computeVisibleGraph>) => [...evaluation.entityVisible]
      .filter(([, shown]) => shown).map(([id]) => id);
    expect(visible(computeVisibleGraph(snapshot, 2_000, filters, options))).toEqual(['loop', 'manual']);
    const revealed = computeVisibleGraph(snapshot, 2_000, filters, { ...options, ...path });
    expect(visible(revealed)).toEqual(['a', 'b', 'loop', 'manual']);
    expect(revealed.relationState.get('path')?.visible).toBe(true);
    expect(revealed.relationState.get('internal')?.visible).toBe(false);
    expect(computeVisibleGraph(snapshot, 1_000, filters, options).entityVisible.get('manual')).toBe(true);
  });

  it('keeps otherwise connected entities visible when their relation starts outside the range [F3]', () => {
    const snapshot = makeSnapshot({
      entities: ['a', 'b', 'isolated'].map(id => makeEntity({ id, first_seen_ts: 1_000 })),
      relations: [makeRelation({ id: 'outside', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 1_000 })],
    });
    const filters = cloneFilters({ connectedOnly: true });
    const full = computeVisibleGraph(snapshot, 3_000, filters);
    const timeRange = { minTs: 2_000, maxTs: 3_000 };
    const overlap = computeVisibleGraph(snapshot, 3_000, filters, { timeRange });
    expect(overlap.entityVisible).toEqual(full.entityVisible);
    expect(overlap.relationState.get('outside')?.visible).toBe(true);
    const ranged = computeVisibleGraph(snapshot, 3_000, filters, { timeRange: { ...timeRange, startsOnly: true } });
    expect(ranged.entityVisible).toEqual(full.entityVisible);
    expect([...ranged.relationState.values()].every(relation => !relation.visible)).toBe(true);
  });

  it('keeps merged internal relations in density and totals but out of the visible graph [F2][F3]', () => {
    const entities = [makeEntity({ id: 'root' }), makeEntity({ id: 'outside' })];
    const internal = makeRelation({ id: 'internal', from_entity: 'root', to_entity: 'root',
      raw_from_entity: 'member-a', raw_to_entity: 'member-b', invalid_at_ts: 2_000, has_open_conflict: true });
    const loop = makeRelation({ id: 'loop', from_entity: 'root', to_entity: 'root', invalid_at_ts: 2_000 });
    const outgoing = makeRelation({ id: 'out', from_entity: 'root', to_entity: 'outside', raw_from_entity: 'member-a' });
    const incoming = makeRelation({ id: 'in', from_entity: 'outside', to_entity: 'root', raw_to_entity: 'member-b' });
    const snapshot = makeSnapshot({ entities, relations: [internal, loop, outgoing, incoming] });

    for (const showHistory of [false, true]) {
      const { relationState } = computeVisibleGraph(snapshot, 2_000, cloneFilters({ showHistory }), {
        pathRelationIds: new Set([internal.id]),
      });
      expect(relationState.get(internal.id)).toMatchObject({ visible: false, temporalStatus: 'expired', hasOpenConflict: true });
      expect([...relationState].filter(([, state]) => state.visible).map(([id]) => id))
        .toEqual(showHistory ? ['loop', 'out', 'in'] : ['out', 'in']);
    }
    expect(snapshot.relations).toHaveLength(4);
    expect(buildHistogram(snapshot, 1).buckets[0]).toMatchObject({ count: 4, hasOpenConflict: true });
  });

  it('requires a concrete end to be strictly after the display start [F3]', () => {
    expect(isValidRelationInterval(1_000, 999)).toBe(false);
    expect(isValidRelationInterval(1_000, 1_000)).toBe(false);
    expect(isValidRelationInterval(1_000, 1_001)).toBe(true);
    expect(isValidRelationInterval(1_000, null)).toBe(true);
    const invalid = makeRelation({ id: 'invalid', from_entity: 'a', to_entity: 'b', invalid_at_ts: 1_000 });
    const snapshot = makeSnapshot({ entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })], relations: [invalid] });
    expect(computeVisibleGraph(snapshot, 1_000, DEFAULT_CANVAS_FILTERS).relationState.get('invalid')?.visible).toBe(false);
  });

  it('handles entity visibility, revealEntityIds, and all canvas filters', () => {
    const entities = [
      makeEntity({ id: 'e1', type: 'Person', first_seen_ts: 100 }),
      makeEntity({ id: 'e2', type: 'Organization', first_seen_ts: 100 }),
      makeEntity({ id: 'e3-future', type: 'Person', first_seen_ts: 2_000 }),
    ];

    const relations = [
      makeRelation({
        id: 'f-org',
        from_entity: 'e1',
        to_entity: 'e2',
        display_valid_at_ts: 500,
        best_source_tier: 1,
      }),
      makeRelation({
        id: 'f-future-node',
        from_entity: 'e1',
        to_entity: 'e3-future',
        display_valid_at_ts: 500,
      }),
      makeRelation({
        id: 'f-expired',
        from_entity: 'e1',
        to_entity: 'e2',
        display_valid_at_ts: 200,
        invalid_at_ts: 800,
        has_open_conflict: true,
      }),
      makeRelation({
        id: 'f-refuted',
        from_entity: 'e1',
        to_entity: 'e2',
        display_valid_at_ts: 200,
        verification_state: 'refuted',
      }),
      makeRelation({
        id: 'f-synthetic',
        from_entity: 'e1',
        to_entity: 'e2',
        display_valid_at_ts: 200,
        evidences: [makeEvidence({ synthetic: true })],
      }),
      makeRelation({
        id: 'f-null-tier',
        from_entity: 'e1',
        to_entity: 'e2',
        display_valid_at_ts: 200,
        best_source_tier: null,
        is_unsourced_hypothesis: true,
        has_open_timeline_proposal: true,
      }),
    ];

    const snapshot = makeSnapshot({ entities, relations });

    // Future entity hidden by default, revealed via revealEntityIds
    const resDefault = computeVisibleGraph(snapshot, 1_000, DEFAULT_CANVAS_FILTERS);
    expect(resDefault.entityFuture.get('e3-future')).toBe(true);
    expect(resDefault.entityVisible.get('e3-future')).toBe(false);
    expect(resDefault.relationState.get('f-future-node')?.visible).toBe(false);

    const resRevealed = computeVisibleGraph(snapshot, 1_000, DEFAULT_CANVAS_FILTERS, {
      revealEntityIds: new Set(['e3-future']),
    });
    expect(resRevealed.entityFuture.get('e3-future')).toBe(true);
    expect(resRevealed.entityVisible.get('e3-future')).toBe(true);
    expect(resRevealed.relationState.get('f-future-node')?.visible).toBe(true);

    const withoutHypotheses = computeVisibleGraph(snapshot, 1_000, cloneFilters({ showHypotheses: false }));
    expect(resDefault.relationState.get('f-null-tier')?.visible).toBe(true);
    expect(withoutHypotheses.relationState.get('f-null-tier')?.visible).toBe(false);
    expect(withoutHypotheses.relationState.get('f-org')?.visible).toBe(true);

    // Filter toggles
    const resFiltered = computeVisibleGraph(
      snapshot,
      1_000,
      cloneFilters({
        showHistory: false,
        verification: 'not_refuted',
        review: 'conflict',
        showHypotheses: false,
        hideSynthetic: true,
      }),
    );
    expect(resFiltered.relationState.get('f-expired')?.visible).toBe(false);
    expect(resFiltered.relationState.get('f-refuted')?.visible).toBe(false);
    expect(resFiltered.relationState.get('f-synthetic')?.visible).toBe(false);
    expect(resFiltered.relationState.get('f-null-tier')?.visible).toBe(false);
    expect(resFiltered.relationState.get('f-org')?.visible).toBe(false);

    // A timeline proposal does not confer an open conflict.
    const resConflictsOnly = computeVisibleGraph(
      snapshot,
      1_000,
      cloneFilters({ review: 'conflict' }),
    );
    expect(resConflictsOnly.relationState.get('f-expired')?.visible).toBe(true);
    expect(resConflictsOnly.relationState.get('f-null-tier')?.visible).toBe(false);
    expect(resConflictsOnly.relationState.get('f-org')?.visible).toBe(false);

    // Entity type filter hides relations connected to hidden node
    const resNoOrg = computeVisibleGraph(
      snapshot,
      1_000,
      cloneFilters({ entityTypes: { ...DEFAULT_CANVAS_FILTERS.entityTypes, Organization: false } }),
    );
    expect(resNoOrg.entityVisible.get('e2')).toBe(false);
    expect(resNoOrg.relationState.get('f-org')?.visible).toBe(false);
  });

  it('fades explicitly and implicitly hidden relations and excludes them from connected-only filtering [F2][F3]', () => {
    const snapshot = makeSnapshot({
      entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b', hidden: true, first_seen_ts: 2_000 }), makeEntity({ id: 'c' })],
      relations: [
        makeRelation({ id: 'direct', from_entity: 'a', to_entity: 'c', hidden: true, display_valid_at_ts: 3_000 }),
        makeRelation({ id: 'incident', from_entity: 'a', to_entity: 'b', has_open_conflict: true }),
        makeRelation({ id: 'visible', from_entity: 'a', to_entity: 'c' }),
      ],
    });
    const evaluation = (hiddenObjects: 'fade' | 'omit', asOf = 3_000) => computeVisibleGraph(snapshot, asOf,
      cloneFilters({ hiddenObjects }), { revealEntityIds: new Set(['b']) });
    expect(evaluation('omit').entityVisible.get('b')).toBe(false);
    expect(evaluation('omit').relationState.get('incident')?.visible).toBe(false);
    expect(evaluation('omit').relationState.get('direct')?.visible).toBe(false);
    const shown = evaluation('fade');
    expect(shown.entityVisible.get('b')).toBe(true);
    expect(evaluation('fade', 1_999).entityVisible.get('b')).toBe(false);
    expect(shown.relationState.get('incident')).toMatchObject({ visible: true, faded: true });
    expect(shown.relationState.get('direct')).toMatchObject({ visible: true, faded: true });
    const connected = computeVisibleGraph(snapshot, 3_000, cloneFilters({ connectedOnly: true }));
    expect(connected.entityVisible.get('b')).toBe(false);
    expect(connected.relationState.get('incident')?.visible).toBe(false);
    expect(shown.relationState.get('direct')?.visible).toBe(true);
    expect(shown.relationState.get('visible')).toEqual(evaluation('omit').relationState.get('visible'));
    expect(evaluation('fade', 2_999).relationState.get('direct')?.visible).toBe(false);
    const ordinary = buildHistogram(snapshot, 2);
    const including = buildHistogram(snapshot, 2, true);
    expect([ordinary.minTs, ordinary.maxTs]).toEqual([1_000, 1_000]);
    expect([including.minTs, including.maxTs]).toEqual([1_000, 3_000]);
    expect(ordinary.buckets.map(bucket => [bucket.count, bucket.hasOpenConflict])).toEqual([[1, false], [0, false]]);
    expect(including.buckets.map(bucket => [bucket.count, bucket.hasOpenConflict])).toEqual([[2, true], [1, false]]);
  });

  it('computes time span and histogram with T1 and open-conflict markers', () => {
    const entities = [
      makeEntity({ id: 'e1', first_seen_ts: 1_000 }),
      makeEntity({ id: 'e2', first_seen_ts: 2_000 }),
    ];
    const relations = [
      makeRelation({
        id: 'f1',
        from_entity: 'e1',
        to_entity: 'e2',
        display_valid_at_ts: 1_200,
        invalid_at_ts: 4_500,
        has_open_conflict: true,
      }),
      makeRelation({
        id: 'f2',
        from_entity: 'e1',
        to_entity: 'e2',
        display_valid_at_ts: 1_500,
        invalid_at_ts: null,
        verification_state: 'verified',
      }),
      makeRelation({
        id: 'f3',
        from_entity: 'e1',
        to_entity: 'e2',
        display_valid_at_ts: 4_800,
        invalid_at_ts: null,
      }),
    ];
    const sources = [
      makeSource({ id: 's1', reliability_tier: 1, reference_time_ts: 3_500 }),
      makeSource({ id: 's2', reliability_tier: 2, reference_time_ts: 5_000 }),
    ];
    const reviews = [
      makeReview({ id: 'c-open', conflict_relation_ids: ['f1', 'f2'] }),
      makeReview({ id: 'c-resolved', conflict_relation_ids: ['f2', 'f3'], status: 'resolved' }),
    ];

    const snapshot = makeSnapshot({ entities, relations, sources, reviews });
    expect(computeTimeSpan(snapshot)).toEqual({ minTs: 1_000, maxTs: 5_000 });

    const hist = buildHistogram(snapshot, 4);
    expect(hist.buckets).toHaveLength(4);
    expect(hist.minTs).toBe(1_000);
    expect(hist.maxTs).toBe(5_000);
    expect(hist.maxCount).toBe(2);

    // Bucket 0: [1000, 2000) -> f1 (1200, open conflict) & f2 (1500)
    expect(hist.buckets[0].count).toBe(2);
    expect(hist.buckets[0].hasOpenConflict).toBe(true);
    expect(hist.buckets[0].hasT1Source).toBe(false);

    // Bucket 2: [3000, 4000) -> s1 (3500, tier 1)
    expect(hist.buckets[2].count).toBe(0);
    expect(hist.buckets[2].hasT1Source).toBe(true);
    expect(hist.buckets[2].hasOpenConflict).toBe(false);

    // Bucket 3: [4000, 5000] -> f3 (4800)
    expect(hist.buckets[3].count).toBe(1);
    expect(hist.buckets[3].hasOpenConflict).toBe(false);
  });

  it('formats and parses absolute timestamps at calendar granularities', () => {
    const anchorTs = Date.parse('2026-01-01T00:00:00+08:00');
    const day1Evening = Date.parse('2026-01-01T21:10:00+08:00');
    expect(formatTimestamp(day1Evening, 'UTC+8')).toBe('2026-01-01 21:10');
    expect(parseAsOfInput('第1天 21:15', 'Asia/Shanghai')).toBeNull();

    expect(formatTimestamp(day1Evening, 'Asia/Shanghai', 'minute')).toBe(
      '2026-01-01 21:10',
    );
    expect(formatTimestamp(day1Evening, 'Asia/Shanghai', 'day')).toBe(
      '2026-01-01',
    );
    expect(formatTimestamp(day1Evening, 'Asia/Shanghai', 'month')).toBe(
      '2026-01',
    );
    expect(formatTimestamp(day1Evening, 'UTC', 'minute')).toBe(
      '2026-01-01 13:10',
    );

    expect(parseAsOfInput('2026-01-01 21:10', 'Asia/Shanghai')).toBe(day1Evening);
    expect(parseAsOfInput('2026-01-01', 'Asia/Shanghai')).toBe(anchorTs);
    expect(parseAsOfInput('2026-02-30', 'Asia/Shanghai')).toBeNull();
  });

  it('parses and formats case-local datetime inputs strictly in case timezone including DST', () => {
    const shanghaiTs = Date.parse('2026-06-15T14:30:00+08:00');
    expect(formatCaseLocalDateTimeInput(shanghaiTs, 'Asia/Shanghai')).toBe('2026-06-15T14:30');
    expect(formatCaseLocalDateTimeInput(shanghaiTs, 'America/New_York')).toBe('2026-06-15T02:30');
    expect(formatCaseLocalDateTimeInput(shanghaiTs, 'UTC')).toBe('2026-06-15T06:30');

    expect(parseCaseLocalDateTime('2026-06-15T14:30', 'Asia/Shanghai')).toBe(shanghaiTs);
    expect(parseCaseLocalDateTime('2026-06-15T02:30', 'America/New_York')).toBe(shanghaiTs);
    expect(parseCaseLocalDateTime('2026-06-15 06:30', 'UTC')).toBe(shanghaiTs);
    expect(parseCaseLocalDateTime('2026-02-30T10:00', 'Asia/Shanghai')).toBeNull();
    expect(parseCaseLocalDateTime('2026-02-30T10:00Z', 'Asia/Shanghai')).toBeNull();
    expect(parseCaseLocalDateTime('2026-01-01T25:00', 'Asia/Shanghai')).toBeNull();
    expect(parseCaseLocalDateTime('not-a-date', 'Asia/Shanghai')).toBeNull();

    // Spring-forward in America/New_York (2026-03-08 02:00 EST -> 03:00 EDT at 07:00Z)
    expect(parseCaseLocalDateTime('2026-03-08T01:30', 'America/New_York')).toBe(
      Date.parse('2026-03-08T06:30:00Z'),
    );
    expect(parseCaseLocalDateTime('2026-03-08T03:00', 'America/New_York')).toBe(
      Date.parse('2026-03-08T07:00:00Z'),
    );
    expect(parseCaseLocalDateTime('2026-03-08T03:30', 'America/New_York')).toBe(
      Date.parse('2026-03-08T07:30:00Z'),
    );
    // Spring-forward gap times (non-existent local wall-clock times) must be rejected as null [P1-6]
    expect(parseCaseLocalDateTime('2026-03-08T02:00', 'America/New_York')).toBeNull();
    expect(parseCaseLocalDateTime('2026-03-08T02:30', 'America/New_York')).toBeNull();
    expect(parseCaseLocalDateTime('2026-03-29T01:30', 'Europe/London')).toBeNull();

    // Fall-back in America/New_York (2026-11-01 02:00 EDT -> 01:00 EST at 06:00Z)
    expect(parseCaseLocalDateTime('2026-11-01T00:30', 'America/New_York')).toBe(
      Date.parse('2026-11-01T04:30:00Z'),
    );
    // Ambiguous 01:30 deterministically selects earlier occurrence (EDT)
    expect(parseCaseLocalDateTime('2026-11-01T01:30', 'America/New_York')).toBe(
      Date.parse('2026-11-01T05:30:00Z'),
    );
    expect(parseCaseLocalDateTime('2026-11-01T02:00', 'America/New_York')).toBe(
      Date.parse('2026-11-01T07:00:00Z'),
    );
    // Fall-back in Europe/London (2026-10-25 02:00 BST -> 01:00 GMT at 01:00Z)
    expect(parseCaseLocalDateTime('2026-10-25T01:30', 'Europe/London')).toBe(
      Date.parse('2026-10-25T00:30:00Z'),
    );
  });

  it('meets <= 2 ms visibility evaluation budget for 300 entities and 1,000 relations [10][F3]', () => {
    const entities: Entity[] = Array.from({ length: 300 }, (_, i) =>
      makeEntity({
        id: `e-${i}`,
        type: (['Person', 'Organization', 'Location', 'Object', 'Event', 'Concept'] as const)[
          i % 6
        ],
        first_seen_ts: i * 100,
      }),
    );
    const relations: Relation[] = Array.from({ length: 1_000 }, (_, i) =>
      makeRelation({
        id: `f-${i}`,
        from_entity: `e-${i % 300}`,
        to_entity: `e-${(i * 7 + 13) % 300}`,
        display_valid_at_ts: (i % 500) * 100,
        invalid_at_ts: i % 3 === 0 ? (i % 500) * 100 + 5_000 : null,
        verification_state: (['unverified', 'verified', 'unverified', 'refuted'] as const)[i % 4],
        is_unsourced_hypothesis: i % 4 === 2,
        best_source_tier: i % 4 === 2 ? null : ((i % 3) + 1) as 1 | 2 | 3,
        has_open_conflict: i % 10 === 0,
        evidences: i % 4 !== 2 && i % 15 === 0 ? [makeEvidence({ synthetic: true })] : [],
      }),
    );

    const snapshot = makeSnapshot({ entities, relations });

    // Warm-up run for JIT
    computeVisibleGraph(snapshot, 20_000, DEFAULT_CANVAS_FILTERS);

    const timings: number[] = [];
    for (let run = 0; run < 10; run++) {
      const t0 = performance.now();
      computeVisibleGraph(snapshot, 10_000 + run * 1_000, DEFAULT_CANVAS_FILTERS);
      timings.push(performance.now() - t0);
    }
    timings.sort((a, b) => a - b);
    const medianMs = timings[Math.floor(timings.length / 2)];
    expect(medianMs).toBeLessThanOrEqual(2);
  });
});

it.each([
  ['Asia/Shanghai', '2025-01-01T16:00:00Z'],
  ['America/New_York', '2025-03-09T05:00:00Z'],
  ['UTC', '2025-01-01T00:00:00Z'],
  ['UTC+05:45', '2024-12-31T18:15:00Z'],
])('formats read-only midnight, clock time and inferred starts in %s [05][09]', (timezone, iso) => {
  const midnight = Date.parse(iso);
  const date = timezone === 'Asia/Shanghai' ? '2025-01-02' :
    timezone === 'America/New_York' ? '2025-03-09' : '2025-01-01';
  expect(formatCaseTime(midnight, timezone)).toBe(date);
  expect(formatCaseTime(midnight + 1, timezone)).toBe(`${date} 00:00`);
  expect(formatCaseTime(midnight + 43 * 60_000, timezone)).toBe(`${date} 00:43`);
  expect(formatCaseTime(midnight, timezone, { inferred: true })).toBe(`≈ ${date}`);
  expect(formatCaseTime(midnight, timezone, { inferred: true, fallbackReferenceStart: true }))
    .toBe(`≈ ${date}（起点为导入时间）`);
});

it('steps to actual calendar boundaries through New York daylight saving changes [F3][09]', () => {
  const zone = 'America/New_York';
  expect(stepCalendarBoundary(Date.parse('2025-03-09T06:30:00Z'), zone, 'hour', 1))
    .toBe(Date.parse('2025-03-09T07:00:00Z'));
  expect(stepCalendarBoundary(Date.parse('2025-03-09T05:00:00Z'), zone, 'day', 1))
    .toBe(Date.parse('2025-03-10T04:00:00Z'));
  expect(stepCalendarBoundary(Date.parse('2025-11-02T05:30:00Z'), zone, 'hour', 1))
    .toBe(Date.parse('2025-11-02T06:00:00Z'));
});

it('round-trips the early calendar years in fixed-offset timezones [F1][F3]', () => {
  const ts = Date.parse('0089-06-01T00:00:00.000Z');
  expect(parseAsOfInput('0089-06-01T08:00', '+08:00')).toBe(ts);
});

describe('timeline histogram and playback [F3]', () => {
  const makeEvent = (overrides: Partial<Relation> & { id: string }) =>
    makeRelation({ from_entity: 'a', to_entity: 'b', ...overrides });

  it('records the latest relation start without using the exclusive bucket boundary [05]', () => {
    const later = makeEvent({ id: 'later', display_valid_at_ts: 25, invalid_at_ts: 30 });
    const earlier = makeEvent({ id: 'earlier', display_valid_at_ts: 22, invalid_at_ts: 30 });
    const { buckets: [populated, empty] } = buildHistogram(makeSnapshot({
      relations: [later, earlier],
    }), 2, false, { minTs: 20, maxTs: 40 });

    expect(populated).toMatchObject({ endTs: 30, latestEventTs: 25, firstEventTs: 22, lastEventTs: 25 });
    expect(getRelationTemporalStatus(later, populated.latestEventTs!)).toBe('active');
    expect(getRelationTemporalStatus(later, populated.endTs)).toBe('expired');
    expect(empty).toMatchObject({ count: 0, expiredCount: 2, latestEventTs: null });
  });

  it('bins start, expiry and eligible T1 signals inside the inclusive viewport', () => {
    const relations = Array.from({ length: 6 }, (_, i) => makeEvent({
      id: String(i), display_valid_at_ts: 20, invalid_at_ts: 40,
      has_open_conflict: i === 0, has_open_timeline_proposal: i === 1,
    }));
    const sources = Array.from({ length: 6 }, (_, i) => makeSource({
      id: String(i), reliability_tier: 1, reference_time_ts: 20,
    }));
    const result = buildHistogram(makeSnapshot({
      relations: [...relations,
        makeEvent({ id: 'ends-in-view', display_valid_at_ts: 5, invalid_at_ts: 25 }),
        makeEvent({ id: 'outside', display_valid_at_ts: 10, invalid_at_ts: 80, has_open_conflict: true }),
      ],
      sources: [...sources,
        makeSource({ id: 'failed', reference_time_ts: 40, reliability_tier: 1, status: 'failed' }),
        makeSource({ id: 'outside', reference_time_ts: 100, reliability_tier: 1 }),
      ],
    }), 2, false, { minTs: 20, maxTs: 40 });
    expect(result.maxCount).toBe(6);
    expect(result.buckets[0]).toMatchObject({
      count: 6, expiredCount: 1, hasT1Source: true, hasOpenConflict: true, hasTimelineProposal: true,
      relationIds: ['0', '1', '2', '3', '4'], t1SourceIds: ['0', '1', '2', '3', '4'],
    });
    expect(result.buckets[1]).toMatchObject({
      count: 0, expiredCount: 6, hasT1Source: false, hasOpenConflict: false, relationIds: ['0', '1', '2', '3', '4'],
    });
  });

  it('spreads clustered starts across more buckets and compresses the empty gap [F3]', () => {
    const events = [0, 900, 901, 910, 914, 1_000];
    const view = { minTs: 0, maxTs: 1_000 };
    const snapshot = makeSnapshot({ relations: events.map(ts => makeEvent({ id: String(ts), display_valid_at_ts: ts })) });
    const linear = buildHistogram(snapshot, 10, false, view);
    const scale = buildTimelineScale('event', events, view.minTs, view.maxTs);
    const weighted = buildHistogram(snapshot, 10, false, view, scale);
    expect(weighted.maxCount).toBeLessThan(linear.maxCount);
    expect(linear.buckets.filter(bucket => bucket.count > 0)).toHaveLength(2);
    expect(weighted.buckets.filter(bucket => bucket.count > 0)).toHaveLength(events.length);
    expect(weighted.buckets[0].endTs).toBeGreaterThan(linear.buckets[0].endTs);
    expect(weighted.buckets[0].startTs).toBe(view.minTs);
    expect(weighted.buckets.at(-1)).toMatchObject({ endTs: view.maxTs, latestEventTs: view.maxTs });
  });

  it('uses projected first-seen and extends activity to the span end for an open relation [F3]', () => {
    const snapshot = makeSnapshot({
      entities: [makeEntity({ id: 'a', name: '档案', display_name: '旧档案', first_seen_ts: 10 })],
      relations: [
        makeEvent({ id: 'bounded', from_entity: 'a', display_valid_at_ts: 12, invalid_at_ts: 20 }),
        makeEvent({ id: 'open', to_entity: 'a', predicate: '提到', display_valid_at_ts: 15, valid_at_inferred: true }),
        makeEvent({ id: 'unrelated', from_entity: 'c', to_entity: 'd', display_valid_at_ts: 14, invalid_at_ts: 30 }),
      ],
    });
    const span = computeTimeSpan(snapshot);
    expect(computeSelectedLifespan(snapshot, { kind: 'entity', id: 'a' }, span)).toEqual({
      kind: 'entity', label: '旧档案', startTs: 10, endTs: 30, openEnded: true, inferredStart: false, markers: [12, 15],
    });
    expect(computeSelectedLifespan(snapshot, { kind: 'relation', id: 'open' }, span)).toEqual({
      kind: 'relation', label: '一般关联 · open', startTs: 15, endTs: 30, openEnded: true,
      inferredStart: true, fallbackReferenceStart: false,
    });
    expect(computeSelectedLifespan(snapshot, { kind: 'review' }, span)).toBeNull();
  });

  it('queries a right-closed transition window and counts each conflicted relation once', () => {
    const snapshot = makeSnapshot({
      entities: [makeEntity({ id: 'hidden', hidden: true })],
      relations: [
        makeEvent({ id: 'long', display_valid_at_ts: 10, invalid_at_ts: 25, has_open_conflict: true, statement: '已有关系' }),
        makeEvent({ id: 'new', display_valid_at_ts: 20, invalid_at_ts: 30, statement: '新关系' }),
        makeEvent({ id: 'hidden', to_entity: 'hidden', display_valid_at_ts: 25, has_open_conflict: true }),
      ],
    });
    const index = buildTimelineTransitionIndex(snapshot);
    expect(queryMomentSummary(index, 25, 16)).toEqual({
      addedCount: 2, expiredCount: 1, conflictCount: 1, headline: '已有关系', primaryRelationId: 'long',
    });
    expect(queryMomentSummary(index, 25, 5)).toEqual(queryMomentSummary(index, 25));
    expect(queryMomentSummary(index, 26).primaryRelationId).toBeNull();
    expect(queryMomentSummary(buildTimelineTransitionIndex(snapshot, true), 25).addedCount).toBe(1);
  });

  it('mixes event progress with elapsed time and inverts the piecewise curve at pause time', () => {
    const curve = buildPlaybackCurve([0, 10, 10, 20, 100, 300], 0, 100);
    expect(curve.progressAt(10)).toBeCloseTo(0.7 / 3 + 0.03);
    expect(curve.progressAt(20)).toBeCloseTo(0.7 * 2 / 3 + 0.06);
    let lastTime = -1;
    for (let i = 0; i <= 100; i++) {
      const progress = i / 100;
      const time = curve.timeAt(progress);
      expect(time).toBeGreaterThan(lastTime);
      expect(curve.progressAt(time)).toBeCloseTo(progress, 12);
      lastTime = time;
    }
    expect(curve.timeAt(1)).toBe(100);
    const linear = buildPlaybackCurve([20, 20, 110], 0, 100);
    expect(linear.timeAt(0.25)).toBe(25);
    expect(linear.progressAt(25)).toBe(0.25);
  });

  it.each(['event', 'linear'] as const)('round-trips and clamps %s scale coordinates [F3]', (mode) => {
    const scale = buildTimelineScale(mode, [90, 20, 20, 120, 30, 0], 10, 110);
    expect(scale.mode).toBe(mode);
    expect(scale.isNonlinear).toBe(mode === 'event');
    expect(scale.progressAt(20)).toBeCloseTo(mode === 'event' ? 0.7 / 4 + 0.03 : 0.1);
    expect(scale.progressAt(-1)).toBe(0);
    expect(scale.progressAt(111)).toBe(1);
    expect(scale.timeAt(-1)).toBe(10);
    expect(scale.timeAt(2)).toBe(110);
    let lastProgress = -1;
    for (let ts = 10; ts <= 110; ts++) {
      const progress = scale.progressAt(ts);
      expect(progress).toBeGreaterThan(lastProgress);
      expect(scale.timeAt(progress)).toBeCloseTo(ts, 12);
      lastProgress = progress;
    }
  });

  it.each(['event', 'linear'] as const)('handles empty and single-point spans on the %s scale [F3]', (mode) => {
    for (const max of [0, 42]) {
      const point = buildTimelineScale(mode, [42], 42, max);
      expect(point.isNonlinear).toBe(false);
      expect(point.timeAt(0.5)).toBe(42);
      expect(point.progressAt(42)).toBe(0);
    }
    for (const events of [[], [-1, 0, 100, 200]]) {
      const empty = buildTimelineScale(mode, events, 0, 100);
      expect(empty.isNonlinear).toBe(false);
      expect(empty.timeAt(0.25)).toBe(25);
      expect(empty.progressAt(25)).toBe(0.25);
    }
  });

  it('uses a single interior event as a knot even when neither bound is an event [F3]', () => {
    const scale = buildTimelineScale('event', [20, 20, 110], 0, 100);
    expect(scale.isNonlinear).toBe(true);
    expect(scale.progressAt(20)).toBeCloseTo(0.41);
    expect(scale.timeAt(scale.progressAt(20))).toBe(20);
  });
});
