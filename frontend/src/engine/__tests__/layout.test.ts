import { describe, expect, it } from 'vitest';
import { makeEntity as entityFixture, makeRelation as relationFixture } from '../../api/__tests__/fixtures';
import Elk from 'elkjs/lib/elk.bundled';
import type { Entity, Relation } from '../../api/types';
import { computeAnchoredLayout, computeChronologicalLayout, computeCompactLayout, computeFocusLayout, computeInitialLayout, computeTypeLayout,
  layoutCardSize, LAYOUT_GROUP_GAP, type CardSizes, type Position } from '../layout';
import { computeLayeredLayout } from '../layeredLayout';

function makeEntity(id: string): Entity {
  return entityFixture({ id });
}

function makeRelation(id: string, from: string, to: string): Relation {
  return relationFixture({ id, from_entity: from, to_entity: to });
}

function makeMixedCards(ids: string[]) {
  return ids.map((id, index) => ({
    ...makeEntity(id),
    name: '短',
    display_name: index % 3 === 2 ? '短' : '界'.repeat(100),
  }));
}

function expectCardClearance(entities: Entity[], positions: Record<string, Position>) {
  const bounds = entities.map((entity) => ({
    ...positions[entity.id],
    // 14 px CJK glyphs fit 12 to a line in the 172 px text area.
    width: entity.display_name === '短' ? 58 : 216,
    height: entity.display_name === '短' ? 36 : 196,
  }));
  for (let i = 0; i < bounds.length; i++) {
    const a = bounds[i];
    for (const b of bounds.slice(i + 1)) {
      const gapX = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width), 0);
      const gapY = Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height), 0);
      expect(Math.hypot(gapX, gapY)).toBeGreaterThanOrEqual(12);
    }
  }
}

function bounds(entities: readonly Entity[], positions: Record<string, Position>, sizes?: CardSizes) {
  const cards = entities.map((entity) => ({ ...positions[entity.id], ...layoutCardSize(entity, sizes) }));
  return { left: Math.min(...cards.map(({ x }) => x)), right: Math.max(...cards.map(({ x, width }) => x + width)),
    top: Math.min(...cards.map(({ y }) => y)), bottom: Math.max(...cards.map(({ y, height }) => y + height)) };
}

function gap(a: ReturnType<typeof bounds>, b: ReturnType<typeof bounds>) {
  return Math.max(b.left - a.right, a.left - b.right, b.top - a.bottom, a.top - b.bottom);
}

const interleavedRings = [['hub'], ['a', 'b', 'c'], ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'],
  ['z0', 'z1', 'z2', 'z3', 'z4', 'z5']];

function interleavedBranches() {
  const names: Record<string, string> = {
    m1: '蓝港跨境运输档案联合核查协调办公室',
    m2: 'Remote Mountain International Affiliate',
  };
  const entities = interleavedRings.flat().map(id => ({ ...makeEntity(id), name: names[id] ?? id }));
  const links = [
    ['hub', 'a'], ['hub', 'b'], ['hub', 'c'],
    ['a', 'm1'], ['a', 'm4'], ['b', 'm2'], ['b', 'm5'], ['c', 'm0'], ['c', 'm3'],
    ['m1', 'z5'], ['m4', 'z2'], ['m2', 'z4'], ['m5', 'z1'], ['m0', 'z3'], ['m3', 'z0'],
  ];
  return { entities, relations: links.map(([from, to], i) => makeRelation(`f-${i}`, from, to)) };
}

function measureLayout(entities: Entity[], relations: Relation[], positions: Record<string, Position>) {
  const centers = Object.fromEntries(entities.map(entity => {
    const { x, y } = positions[entity.id];
    const { width, height } = layoutCardSize(entity);
    return [entity.id, { x: x + width / 2, y: y + height / 2 }];
  }));
  const side = (a: Position, b: Position, c: Position) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  let crossings = 0;
  for (const [i, { from_entity: u, to_entity: v }] of relations.entries()) {
    const [a, b] = [centers[u], centers[v]];
    for (const { from_entity: w, to_entity: z } of relations.slice(i + 1)) {
      if (u === w || u === z || v === w || v === z) continue;
      const [c, d] = [centers[w], centers[z]];
      if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) crossings++;
    }
  }
  const lengths = relations.map(({ from_entity: u, to_entity: v }) =>
    Math.hypot(centers[u].x - centers[v].x, centers[u].y - centers[v].y)).sort((a, b) => a - b);
  return { crossings, median: lengths[Math.floor(lengths.length / 2)] };
}

function expectFullCardGap(entities: Entity[], positions: Record<string, Position>, sizes?: CardSizes) {
  const cards = entities.map(entity => bounds([entity], positions, sizes));
  let minimum = Infinity;
  for (const [i, card] of cards.entries()) {
    for (const other of cards.slice(i + 1)) minimum = Math.min(minimum, gap(card, other));
  }
  expect(minimum).toBeGreaterThanOrEqual(15.98);
}

describe('chronological layout [F2][09]', () => {
  it('places effective first appearances strictly left to right in distinct columns', () => {
    const entities = [
      { ...makeEntity('latest'), first_seen_ts: 300 },
      { ...makeEntity('earliest'), first_seen_ts: 400, first_seen_override_ts: 0 },
      { ...makeEntity('middle'), first_seen_ts: 200, first_seen_override_ts: null },
    ];
    const { earliest, middle, latest } = computeChronologicalLayout(entities, []);
    expect(earliest.x).toBe(0);
    expect(earliest.x).toBeLessThan(middle.x);
    expect(middle.x).toBeLessThan(latest.x);
  });

  it('centers variable-sized cards in each column and is independent of entity and link order', () => {
    const entities = makeMixedCards(['a', 'b', 'c', 'd', 'e', 'f'])
      .map((entity, index) => ({ ...entity, first_seen_ts: Math.floor(index / 3) }));
    const links = [makeRelation('af', 'a', 'f'), makeRelation('be', 'b', 'e'), makeRelation('cd', 'c', 'd'),
      makeRelation('ad', 'a', 'd'), makeRelation('ae', 'a', 'e')];
    const sizes = new Map([['短', { width: 63.5, height: 38.25 }]]);
    const positions = computeChronologicalLayout(entities, links, sizes);
    expect(computeChronologicalLayout([...entities].reverse(), [...links].reverse(), sizes)).toEqual(positions);
    expectFullCardGap(entities, positions, sizes);
    const left = bounds(entities.slice(0, 3), positions, sizes);
    const right = bounds(entities.slice(3), positions, sizes);
    expect(left.top + left.bottom).toBeCloseTo(0, 0);
    expect(right.top + right.bottom).toBeCloseTo(0, 0);
    expect(right.left - left.right).toBe(64);
    expect(positions.c.x).toBeGreaterThan(positions.a.x);
  });

  it.each(['uniform', 'clustered'])('keeps %s timestamps in compact monotonic columns', (distribution) => {
    const entities = Array.from({ length: 49 }, (_, index) => ({
      ...makeEntity(String(index)), display_name: '同名',
      first_seen_ts: (distribution === 'uniform' ? 0 : Math.floor(index / 7) * 10_000) + index,
    }));
    const positions = computeChronologicalLayout(entities, []);
    const xs = entities.map(({ id }) => positions[id].x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(new Set(xs).size).toBe(10);
    expect(xs.at(-1)).toBe(9 * (layoutCardSize(entities[0]).width + 64));
    if (distribution === 'uniform') {
      expect(xs.filter((x) => x === 0)).toHaveLength(5);
    } else {
      for (let index = 7; index < xs.length; index += 7) expect(xs[index]).toBeGreaterThan(xs[index - 1]);
    }
    expectFullCardGap(entities, positions);
  });

  it('reduces adjacent-column crossings and keeps the unconnected rows in order', () => {
    const entities = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id, index) =>
      ({ ...makeEntity(id), name: id, first_seen_ts: Math.floor(index / 4) }));
    const links = [makeRelation('af', 'a', 'f'), makeRelation('be', 'b', 'e')];
    const arbitrary = computeChronologicalLayout(entities, []);
    const positions = computeChronologicalLayout(entities, links);
    expect(measureLayout(entities, links, arbitrary).crossings).toBe(1);
    expect(measureLayout(entities, links, positions).crossings).toBe(0);
    expect(positions.c.y).toBeLessThan(positions.d.y);
    expect(positions.g.y).toBeLessThan(positions.h.y);
  });

  it('handles empty, singleton, equal-time, and undated entities', () => {
    expect(computeChronologicalLayout([], [])).toEqual({});
    const undated = { id: 'unknown', name: '未知', display_name: '同名', type: 'Person' as const };
    expect(computeChronologicalLayout([undated], [])).toEqual({ unknown: { x: 0, y: 0 } });
    const entities = [
      { ...makeEntity('a'), display_name: '同名', first_seen_ts: 100 },
      { ...makeEntity('b'), display_name: '同名', first_seen_ts: 100 },
      { ...undated, id: 'invalid', first_seen_ts: 50, first_seen_override_ts: NaN },
      undated,
    ];
    const positions = computeChronologicalLayout(entities, []);
    expect(positions.a.x).toBe(positions.b.x);
    expect(positions.a.y).toBeLessThan(positions.b.y);
    expect(positions.unknown.x).toBe(positions.invalid.x);
    expect(positions.a.x).toBeLessThan(positions.unknown.x);
  });
});

describe('layout engine [F2]', () => {
  it('tightens the current card arrangement deterministically without overlaps or changing the input', () => {
    const entities = makeMixedCards(['a', 'b', 'c', 'd']);
    const anchors = {
      a: { x: -420, y: -420 }, b: { x: 420, y: -420 },
      c: { x: -420, y: 420 }, d: { x: 420, y: 420 },
    };
    const before = structuredClone(anchors);
    const compact = computeCompactLayout(entities, anchors);
    expect(compact).toEqual(computeCompactLayout([...entities].reverse(), anchors));
    expect(anchors).toEqual(before);
    expectFullCardGap(entities, compact);
    expect(compact.a.x).toBeLessThan(compact.b.x);
    expect(compact.a.y).toBeLessThan(compact.c.y);
    const original = bounds(entities, anchors);
    const result = bounds(entities, compact);
    expect(result.right - result.left).toBeLessThan(original.right - original.left);
    expect(result.bottom - result.top).toBeLessThan(original.bottom - original.top);
    const overlapping = Object.fromEntries(entities.map(({ id }) => [id, { x: 0, y: 0 }]));
    expectFullCardGap(entities, computeCompactLayout(entities, overlapping));
  });

  it('separates the full bounds of disconnected A-C-E and B-D-F chains at seed 42', () => {
    const entities = ['A', 'B', 'C', 'D', 'E', 'F'].map(makeEntity);
    const relations = [makeRelation('ac', 'A', 'C'), makeRelation('ce', 'C', 'E'),
      makeRelation('bd', 'B', 'D'), makeRelation('df', 'D', 'F')];
    const positions = computeInitialLayout(entities, relations, 42);
    const a = bounds(entities.filter(({ id }) => 'ACE'.includes(id)), positions);
    const b = bounds(entities.filter(({ id }) => 'BDF'.includes(id)), positions);
    expect(gap(a, b)).toBeGreaterThanOrEqual(LAYOUT_GROUP_GAP - 0.01);
    const noise = [makeRelation('self', 'A', 'A'), makeRelation('repeat', 'A', 'C'), makeRelation('back', 'C', 'A')];
    expect(computeInitialLayout([...entities].reverse(), [...relations, ...noise].reverse(), 42)).toEqual(positions);
  });

  it('computes deterministic initial layout with finite coordinates', () => {
    const entities = ['e-c', 'e-a', 'e-b', 'e-d'].map(makeEntity);
    const relations = [
      makeRelation('f1', 'e-a', 'e-b'),
      makeRelation('f2', 'e-b', 'e-c'),
      makeRelation('f3', 'e-c', 'e-d'),
    ];

    const layout1 = computeInitialLayout(entities, relations, 42);
    const layout2 = computeInitialLayout([...entities].reverse(), relations, 42);

    expect(layout1).toEqual(layout2);
    for (const ent of entities) {
      const pos = layout1[ent.id];
      expect(pos).toBeDefined();
      expect(Number.isFinite(pos.x)).toBe(true);
      expect(Number.isFinite(pos.y)).toBe(true);
    }

    expect(computeInitialLayout([], [])).toEqual({});
    expect(computeInitialLayout([makeEntity('solo')], [])).toEqual({ solo: { x: 0, y: 0 } });
  });

  it('places focus rings by graph distance and preserves the selected anchor [F2]', () => {
    const entities = ['a', 'b', 'c', 'd', 'e'].map(makeEntity);
    const relations = [makeRelation('1', 'a', 'b'), makeRelation('2', 'c', 'a'), makeRelation('3', 'c', 'd')];
    const anchor = { x: -153, y: 47 };
    const positions = computeFocusLayout(entities, relations, 'a', anchor);
    expect(positions).toEqual(computeFocusLayout([...entities].reverse(), [...relations].reverse(), 'a', anchor));
    expect(positions.a).toEqual(anchor);
    const radius = (id: string) => Math.hypot(positions[id].x - anchor.x, positions[id].y - anchor.y);
    expect(radius('b')).toBe(radius('c'));
    expect(radius('d')).toBeGreaterThan(radius('b'));
    expect(gap(bounds(entities.slice(0, 4), positions), bounds(entities.slice(4), positions)))
      .toBeGreaterThanOrEqual(LAYOUT_GROUP_GAP);
  });

  it('keeps interleaved branches together through the second and third focus rings [F2]', () => {
    const { entities, relations } = interleavedBranches();
    const anchor = { x: -52.5, y: 103.75 };
    const positions = computeFocusLayout(entities, relations, 'hub', anchor);
    expect(positions.hub).toEqual(anchor);
    expect(computeFocusLayout([...entities].reverse(), [...relations].reverse(), 'hub', anchor)).toEqual(positions);
    let previousMax = -1;
    for (const ring of interleavedRings) {
      const radii = ring.map(id => Math.hypot(positions[id].x - anchor.x, positions[id].y - anchor.y));
      expect(Math.min(...radii)).toBeGreaterThan(previousMax);
      previousMax = Math.max(...radii);
      expect(previousMax - Math.min(...radii)).toBeLessThan(1.5);
    }
    expectFullCardGap(entities, positions);
    // On this tree all crossings between rings are avoidable.
    expect(measureLayout(entities, relations, positions).crossings).toBe(0);
  });

  it('uses both inward parents across the angular seam in a focus ring [F2]', () => {
    const entities = ['hub', 'a', 'b', 'c', 'd', 'e'].map(makeEntity);
    const relations = ['a', 'b', 'c'].map(id => makeRelation(id, 'hub', id)).concat([
      makeRelation('ad', 'a', 'd'), makeRelation('cd', 'c', 'd'), makeRelation('be', 'b', 'e'),
    ]);
    const anchor = { x: 0, y: 0 };
    const positions = computeFocusLayout(entities, relations, 'hub', anchor);
    const parallel = makeRelation('da', 'd', 'a');
    expect(computeFocusLayout([...entities].reverse(), [parallel, ...relations].reverse(), 'hub', anchor)).toEqual(positions);
    expect(positions.d.x).toBeGreaterThan(0);
    expect(positions.d.y).toBeLessThan(0);
    expect(positions.e.x).toBe(-positions.d.x);
    expect(positions.e.y).toBe(-positions.d.y);
  });

  it('reduces crossings and long links in a grouped component with interleaved branch IDs [F2]', () => {
    const { entities, relations } = interleavedBranches();
    const positions = computeInitialLayout(entities, relations, 42);
    expect(computeInitialLayout([...entities].reverse(), [...relations].reverse(), 42)).toEqual(positions);
    expectFullCardGap(entities, positions);
    const { crossings, median } = measureLayout(entities, relations, positions);
    expect(crossings).toBe(0);
    expect(median).toBeLessThan(190);
  });

  it('keeps a deep grouped chain compact without tangling its links [F2]', () => {
    const entities = Array.from({ length: 80 }, (_, i) => ({
      ...makeEntity(`n${String(i).padStart(3, '0')}`),
      name: `核查对象 ${i}`,
    }));
    const relations = entities.slice(1).map((entity, i) => makeRelation(entity.id, entities[i].id, entity.id));
    const positions = computeInitialLayout(entities, relations, 42);
    const frame = bounds(entities, positions);
    expect(Math.max(frame.right - frame.left, frame.bottom - frame.top)).toBeLessThan(3000);
    expect(measureLayout(entities, relations, positions).crossings).toBe(0);
    expectFullCardGap(entities, positions);
  });

  it('clears long and short cards in the seeded initial layout', () => {
    const entities = makeMixedCards(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
    const relations = entities.slice(1).map(({ id }) => makeRelation(id, 'a', id));
    const positions = computeInitialLayout(entities, relations, 42);

    expect(positions).toEqual(computeInitialLayout([...entities].reverse(), relations, 42));
    expectCardClearance(entities, positions);
  });

  it('clears neighboring cards in and across focus rings', () => {
    const entities = makeMixedCards(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']);
    const relations = [
      ...entities.slice(1, -2).map(({ id }) => makeRelation(id, 'a', id)),
      makeRelation('j-k', 'j', 'k'),
    ];
    const anchor = { x: -31.2, y: 22.4 };
    const positions = computeFocusLayout(entities, relations, 'a', anchor);

    expect(positions.a).toEqual(anchor);
    expect(positions).toEqual(computeFocusLayout([...entities].reverse(), [...relations].reverse(), 'a', anchor));
    expectCardClearance(entities, positions);
    const disconnected = bounds(entities.slice(-2), positions);
    expect(gap(bounds(entities.slice(0, -2), positions), disconnected)).toBeGreaterThanOrEqual(LAYOUT_GROUP_GAP);
  });

  it('uses spare clearance to compact a crowded focus ring [F2]', () => {
    const entities = Array.from({ length: 25 }, (_, i) => makeEntity(`n-${i}`));
    const anchorId = entities[0].id;
    const relations = entities.slice(1).map(({ id }) => makeRelation(id, anchorId, id));
    const anchor = { x: -33.2, y: 47.8 };
    const positions = computeFocusLayout(entities, relations, anchorId, anchor);
    const radii = entities.slice(1).map(({ id }) =>
      Math.hypot(positions[id].x - anchor.x, positions[id].y - anchor.y));
    expect(positions[anchorId]).toEqual(anchor);
    expect(Math.max(...radii)).toBeLessThan(835);
    expect(Math.max(...radii) - Math.min(...radii)).toBeLessThan(1.5);
    expectFullCardGap(entities, positions);
  });

  it('keeps the full focus radius when compacting would crowd wide cards [F2]', () => {
    const entities = Array.from({ length: 49 }, (_, i) => makeEntity(`n-${i}`));
    const anchorId = entities[0].id;
    const relations = entities.slice(1).map(({ id }) => makeRelation(id, anchorId, id));
    const sizes = new Map(entities.map(({ name }) => [name, { width: 216, height: 36 }]));
    const positions = computeFocusLayout(entities, relations, anchorId, { x: 0, y: 0 }, sizes);
    expect(Math.hypot(positions['n-1'].x, positions['n-1'].y)).toBeGreaterThan(1820);
    expectFullCardGap(entities, positions, sizes);
  });

  it('keeps overflow cards within a compact area for a crowded grouped hub [F2]', () => {
    const entities = Array.from({ length: 300 }, (_, i) => ({
      ...makeEntity(`n${String(i).padStart(3, '0')}`), name: `核查对象 ${i}`,
    }));
    const relations = entities.slice(1).map(({ id }) => makeRelation(id, entities[0].id, id));
    const positions = computeInitialLayout(entities, relations, 42);
    const frame = bounds(entities, positions);
    const hub = positions[entities[0].id];
    const lengths = entities.slice(1).map(({ id }) =>
      Math.hypot(positions[id].x - hub.x, positions[id].y - hub.y)).sort((a, b) => a - b);
    expect(lengths[Math.ceil(lengths.length * 0.9) - 1]).toBeLessThan(3000);
    expect(Math.max(frame.right - frame.left, frame.bottom - frame.top)).toBeLessThan(4500);
    expect(computeInitialLayout([...entities].reverse(), [...relations].reverse(), 42)).toEqual(positions);
    expectFullCardGap(entities, positions);
  });

  it('wraps an imbalanced type into measured rows in stable name and category order', () => {
    const tallName = '极长名称'.repeat(20);
    const wideName = 'Wide Environmental Engineering Laboratory and Manufacturing Center';
    const people = Array.from({ length: 22 }, (_, index) => ({ ...makeEntity(`person-${index}`),
      name: index === 0 ? tallName : index === 1 ? wideName : 'Same' }));
    const org: Entity = { ...makeEntity('org'), type: 'Organization' };
    const concept: Entity = { ...makeEntity('concept'), type: 'Concept' };
    const entities = [concept, org, ...people];
    const sizes = new Map([[tallName, { width: 216, height: 150 }], [wideName, { width: 216, height: 76 }]]);
    const positions = computeTypeLayout(entities, sizes);
    expect(computeTypeLayout([...entities].reverse(), sizes)).toEqual(positions);
    const before = (a: string, b: string) => positions[a].y < positions[b].y ||
      (positions[a].y === positions[b].y && positions[a].x < positions[b].x);
    expect(before('person-10', 'person-11')).toBe(true);
    expect(before('person-11', 'person-1')).toBe(true);
    expect(new Set(people.map(({ id }) => positions[id].y)).size).toBeGreaterThan(1);
    const typeGap = (a: Entity[], b: Entity[]) => gap(bounds(a, positions, sizes), bounds(b, positions, sizes));
    expect(typeGap(people, [org])).toBeGreaterThanOrEqual(LAYOUT_GROUP_GAP);
    expect(typeGap([org], [concept])).toBeGreaterThanOrEqual(LAYOUT_GROUP_GAP);
    for (const [i, entity] of entities.entries()) {
      for (const other of entities.slice(i + 1)) expect(typeGap([entity], [other])).toBeGreaterThanOrEqual(16);
    }
  });

  it('uses ELK Layered for a directed cycle and another component with full-card spacing', async () => {
    const entities = makeMixedCards(['a', 'b', 'c', 'd', 'e', 'f']);
    const relations = [makeRelation('ab', 'a', 'b'), makeRelation('bc', 'b', 'c'), makeRelation('ca', 'c', 'a'),
      makeRelation('de', 'd', 'e'), makeRelation('ba', 'b', 'a')];
    const elk = new Elk();
    const positions = await computeLayeredLayout(elk, entities, relations);
    expect(positions.e.x).toBeGreaterThan(positions.d.x);
    expect(new Set(['a', 'b', 'c'].map((id) => positions[id].x)).size).toBeGreaterThan(1);
    expectCardClearance(entities, positions);
    const first = bounds(entities.slice(0, 3), positions);
    const second = bounds(entities.slice(3, 5), positions);
    expect(gap(first, second)).toBeGreaterThanOrEqual(LAYOUT_GROUP_GAP - 0.01);
    const noise = [makeRelation('ab-again', 'a', 'b'), makeRelation('self', 'd', 'd'), makeRelation('missing', 'z', 'a')];
    expect(await computeLayeredLayout(elk, [...entities].reverse(), [...relations, ...noise].reverse())).toEqual(positions);
  });

  it('clears existing cards, connected arrivals and disconnected grid columns without moving anchors', () => {
    const entities = makeMixedCards([
      'anchor-a', 'anchor-b', 'connected',
      'isolated-1', 'isolated-2', 'isolated-3', 'isolated-4', 'isolated-5', 'isolated-6', 'isolated-7',
    ]);
    const relations = [makeRelation('link', 'anchor-b', 'connected')];
    const existing = { 'anchor-a': { x: -360.5, y: 31 }, 'anchor-b': { x: 0, y: 32.25 } };
    const result = computeAnchoredLayout(entities, relations, existing);

    expect(result.positions['anchor-a']).toEqual({ x: -360.5, y: 31 });
    expect(result.positions['anchor-b']).toEqual({ x: 0, y: 32.25 });
    expect(existing).toEqual({ 'anchor-a': { x: -360.5, y: 31 }, 'anchor-b': { x: 0, y: 32.25 } });
    expect(result).toEqual(computeAnchoredLayout([...entities].reverse(), relations, existing));
    expectCardClearance(entities, result.positions);
  });

  it('completes initial layout under 100 ms for 300 nodes and 1,000 edges', () => {
    const entities = Array.from({ length: 300 }, (_, i) => makeEntity(`n-${i}`));
    const relations = Array.from({ length: 1_000 }, (_, i) =>
      makeRelation(`f-${i}`, `n-${i % 300}`, `n-${(i * 11 + 5) % 300}`),
    );

    const t0 = performance.now();
    const positions = computeInitialLayout(entities, relations, 42);
    const elapsedMs = performance.now() - t0;

    expect(Object.keys(positions)).toHaveLength(300);
    expect(elapsedMs).toBeLessThan(100);
    for (const pos of Object.values(positions)) {
      expect(Number.isFinite(pos.x)).toBe(true);
      expect(Number.isFinite(pos.y)).toBe(true);
    }
  });

  it('never modifies existing node positions and deterministically anchors new nodes', () => {
    const existingEntities = [makeEntity('hub-a'), makeEntity('hub-b'), makeEntity('leaf')];
    const existingPositions: Record<string, Position> = {
      'hub-a': { x: 100, y: 100 },
      'hub-b': { x: 450, y: 100 },
      leaf: { x: 100, y: 300 },
    };
    const existingSnapshot = structuredClone(existingPositions);

    // hub-a has degree 3, hub-b has degree 1 -> new-connected must anchor near hub-a
    const newEntities = [
      makeEntity('new-connected'),
      makeEntity('new-iso-1'),
      makeEntity('new-iso-2'),
    ];
    const relations = [
      makeRelation('f1', 'hub-a', 'leaf'),
      makeRelation('f2', 'hub-a', 'hub-b'),
      makeRelation('f3', 'hub-a', 'new-connected'),
      makeRelation('f4', 'hub-b', 'new-connected'),
    ];

    const res1 = computeAnchoredLayout(
      [...existingEntities, ...newEntities],
      relations,
      existingPositions,
    );
    const res2 = computeAnchoredLayout(
      [...existingEntities, ...newEntities].reverse(),
      relations,
      existingPositions,
    );

    // Existing positions untouched (both input and output)
    expect(existingPositions).toEqual(existingSnapshot);
    expect(res1.positions['hub-a']).toEqual(existingSnapshot['hub-a']);
    expect(res1.positions['hub-b']).toEqual(existingSnapshot['hub-b']);
    expect(res1.positions.leaf).toEqual(existingSnapshot.leaf);

    // Deterministic output regardless of entity array order
    expect(res1).toEqual(res2);
    expect(res1.newlyPlacedIds).toEqual(['new-connected', 'new-iso-1', 'new-iso-2']);

    // Connected node anchored on 180px ring around hub-a (higher degree than hub-b)
    const distToHubA = Math.hypot(
      res1.positions['new-connected'].x - 100,
      res1.positions['new-connected'].y - 100,
    );
    expect(distToHubA).toBeCloseTo(180, 1);

    // Isolated nodes placed in incoming grid to the right of maxX (450 + 220 = 670)
    expect(res1.positions['new-iso-1']).toEqual({ x: 670, y: 100 });
    expect(res1.positions['new-iso-2']).toEqual({ x: 670, y: 210 });
  });

  it('expands to outer rings (+60 px) and preserves >= 110 px clearance without overlaps', () => {
    const hub = makeEntity('hub');
    const existingPositions: Record<string, Position> = { hub: { x: 0, y: 0 } };
    // Add 16 new nodes all connected to hub (12 angles fit at most ~9 at r=180 with >=110px gap)
    const satellites = Array.from({ length: 16 }, (_, i) =>
      makeEntity(`sat-${String(i).padStart(2, '0')}`),
    );
    const relations = satellites.map((s, i) => makeRelation(`f-${i}`, 'hub', s.id));

    const { positions, newlyPlacedIds } = computeAnchoredLayout(
      [hub, ...satellites],
      relations,
      existingPositions,
    );

    expect(newlyPlacedIds).toHaveLength(16);
    expect(positions.hub).toEqual({ x: 0, y: 0 });

    const allCoords = Object.values(positions);
    for (let i = 0; i < allCoords.length; i++) {
      for (let j = i + 1; j < allCoords.length; j++) {
        const dist = Math.hypot(allCoords[i].x - allCoords[j].x, allCoords[i].y - allCoords[j].y);
        expect(dist).toBeGreaterThanOrEqual(110 - 0.05);
      }
    }

    // Verify at least one satellite expanded to ring radius >= 240
    const radii = satellites.map((s) => Math.hypot(positions[s.id].x, positions[s.id].y));
    expect(Math.max(...radii)).toBeGreaterThanOrEqual(239.9);
  });
});
