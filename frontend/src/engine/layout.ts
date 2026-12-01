import { getEntityDisplayName, type Entity, type EntityType, type Relation } from '../api/types';

export interface Position {
  x: number;
  y: number;
}

const IDEAL_EDGE_LENGTH = 180;
const RING_BASE_RADIUS = 180;
const RING_RADIUS_STEP = 60;
const MIN_CLEARANCE = 110;
const CARD_GAP = 16;
const GRID_OFFSET_X = 220;
const GRID_ROWS_PER_COL = 5;

// Match the full card in canvas/entity-node.css. Dot zoom does not affect placement.
const CARD_MAX_WIDTH = 216;
const CARD_INLINE_CHROME = 44;
const CARD_BLOCK_CHROME = 30;
const CARD_LINE_HEIGHT = 18;
const CARD_META_WIDTH = 100;
const CARD_NAME_WIDTH = CARD_MAX_WIDTH - CARD_INLINE_CHROME;
const ESTIMATED_WIDE_GLYPH = 16;
const ESTIMATED_SPACE = 6;
// Leave room for a glyph or a legal line break that prevents filling a line.
const ESTIMATED_WRAP_WIDTH = CARD_NAME_WIDTH - ESTIMATED_WIDE_GLYPH;

export interface CardSize {
  width: number;
  height: number;
}

export type LayoutEntity = Pick<Entity, 'id' | 'name' | 'display_name' | 'type'>
  & Partial<Pick<Entity, 'first_seen_ts' | 'first_seen_override_ts'>>;
export type LayoutLink = Pick<Relation, 'from_entity' | 'to_entity'>;
export type CardSizes = ReadonlyMap<string, CardSize>;

export const LAYOUT_GROUP_GAP = 80;
const TYPE_ORDER: readonly EntityType[] = ['Person', 'Organization', 'Location', 'Object', 'Event', 'Concept'];

type PlacedCard = Position & CardSize;

const RING_DIRECTIONS = Array.from({ length: 12 }, (_, index) => {
  const angle = index * Math.PI / 6;
  return { x: Math.cos(angle), y: Math.sin(angle) };
});

function estimateGlyphWidth(glyph: string): number {
  if (glyph.charCodeAt(0) > 127) return ESTIMATED_WIDE_GLYPH;
  if (/[MWmw%&@#]/.test(glyph)) return 14;
  if (/[A-Z]/.test(glyph)) return 12;
  return 10;
}

function estimateCardSize(entity: LayoutEntity): CardSize {
  const words = getEntityDisplayName(entity).split(/[ \t\r\n\f]+/).filter(Boolean);
  const wordWidths = words.map((word) => {
    let width = 0;
    for (const glyph of word) width += estimateGlyphWidth(glyph);
    return width;
  });
  const nameWidth = wordWidths.reduce((sum, width) => sum + width, 0)
    + Math.max(0, wordWidths.length - 1) * ESTIMATED_SPACE;

  let lines = 1;
  if (nameWidth > CARD_NAME_WIDTH) {
    let used = 0;
    for (const width of wordWidths) {
      if (used > 0) {
        if (used + ESTIMATED_SPACE + width <= ESTIMATED_WRAP_WIDTH) {
          used += ESTIMATED_SPACE + width;
          continue;
        }
        lines++;
      }
      // overflow-wrap:anywhere also breaks long names with no spaces.
      const extraLines = Math.ceil(width / ESTIMATED_WRAP_WIDTH) - 1;
      lines += extraLines;
      used = width - extraLines * ESTIMATED_WRAP_WIDTH;
    }
  }
  return {
    width: Math.min(CARD_MAX_WIDTH, CARD_INLINE_CHROME + Math.max(nameWidth, CARD_META_WIDTH)),
    height: CARD_BLOCK_CHROME + lines * CARD_LINE_HEIGHT,
  };
}

function placementClearance(position: Position, size: CardSize, placed: PlacedCard[]): number {
  let nearestSquared = Infinity;
  for (const card of placed) {
    const dx = position.x - card.x;
    const dy = position.y - card.y;
    const distanceSquared = dx * dx + dy * dy;
    if (distanceSquared < MIN_CLEARANCE * MIN_CLEARANCE) return -1;

    const gapX = dx >= 0 ? dx - card.width : -dx - size.width;
    const gapY = dy >= 0 ? dy - card.height : -dy - size.height;
    if (gapX < CARD_GAP && gapY < CARD_GAP) return -1;

    nearestSquared = Math.min(nearestSquared, distanceSquared);
  }
  return nearestSquared;
}

function findRingPlacement(
  anchor: Position,
  size: CardSize,
  placed: PlacedCard[],
  baseRadius: number,
  radiusStep: number,
  ringCount: number,
): Position | null {
  for (let ring = 0; ring < ringCount; ring++) {
    const radius = baseRadius + ring * radiusStep;
    let best: Position | null = null;
    let bestClearance = -1;
    for (const direction of RING_DIRECTIONS) {
      const candidate = {
        x: Math.round((anchor.x + radius * direction.x) * 100) / 100,
        y: Math.round((anchor.y + radius * direction.y) * 100) / 100,
      };
      const clearance = placementClearance(candidate, size, placed);
      if (clearance > bestClearance) {
        best = candidate;
        bestClearance = clearance;
      }
    }
    if (best) return best;
  }
  return null;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Mulberry32 deterministic 32-bit PRNG.
 */
function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function layoutCardSize(entity: LayoutEntity, sizes?: CardSizes): CardSize {
  const size = sizes?.get(getEntityDisplayName(entity));
  return size && size.width > 0 && size.height > 0 ? size : estimateCardSize(entity);
}

// Weak adjacency also deduplicates parallel and reverse links for force and ring placement.
function weakNeighbors(entities: readonly LayoutEntity[], links: readonly LayoutLink[]) {
  const neighbors = new Map(entities.map(({ id }) => [id, new Set<string>()]));
  for (const { from_entity: from, to_entity: to } of links) {
    if (from === to) continue;
    const a = neighbors.get(from);
    const b = neighbors.get(to);
    if (a && b) {
      a.add(to);
      b.add(from);
    }
  }
  return neighbors;
}

interface LayoutBlock extends PlacedCard {
  positions: Record<string, Position>;
}

function cardBounds(entities: readonly LayoutEntity[], positions: Record<string, Position>, sizes?: CardSizes): LayoutBlock {
  let x = Infinity;
  let y = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const entity of entities) {
    const point = positions[entity.id];
    const size = layoutCardSize(entity, sizes);
    x = Math.min(x, point.x);
    y = Math.min(y, point.y);
    right = Math.max(right, point.x + size.width);
    bottom = Math.max(bottom, point.y + size.height);
  }
  return { x, y, width: right - x, height: bottom - y, positions };
}

function shelf<T extends CardSize>(items: readonly T[], gap: number, place: (item: T, x: number, y: number) => void) {
  const area = items.reduce((sum, { width, height }) => sum + (width + gap) * (height + gap), 0);
  const maxWidth = items.reduce((max, { width }) => Math.max(max, width), Math.ceil(Math.sqrt(area * 1.5)));
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  for (const item of items) {
    if (x && x + item.width > maxWidth) {
      x = 0;
      y += rowHeight + gap;
      rowHeight = 0;
    }
    place(item, x, y);
    x += item.width + gap;
    rowHeight = Math.max(rowHeight, item.height);
  }
}

function wrapCards(entities: readonly LayoutEntity[], sizes?: CardSizes) {
  const positions: Record<string, Position> = {};
  const cards = entities.map((entity) => ({ id: entity.id, ...layoutCardSize(entity, sizes) }));
  shelf(cards, CARD_GAP, ({ id }, x, y) => { positions[id] = { x, y }; });
  return cardBounds(entities, positions, sizes);
}

function packBlocks(blocks: readonly LayoutBlock[], origin: Position = { x: 0, y: 0 }) {
  const positions: Record<string, Position> = {};
  shelf(blocks, LAYOUT_GROUP_GAP, (block, x, y) => {
    for (const [id, point] of Object.entries(block.positions)) {
      positions[id] = { x: origin.x + x + (point.x - block.x), y: origin.y + y + (point.y - block.y) };
    }
  });
  return positions;
}

function groupBlocks(entities: readonly LayoutEntity[], neighbors: Map<string, Set<string>>,
  seed: number, sizes?: CardSizes, visited = new Set<string>()) {
  const sorted = [...entities].sort((a, b) => compareIds(a.id, b.id));
  const byId = new Map(sorted.map((entity) => [entity.id, entity]));
  const blocks: LayoutBlock[] = [];
  const isolates: LayoutEntity[] = [];
  for (const entity of sorted) {
    if (visited.has(entity.id)) continue;
    const component = [entity];
    visited.add(entity.id);
    for (let i = 0; i < component.length; i++) {
      for (const id of neighbors.get(component[i].id)!) {
        if (visited.has(id)) continue;
        visited.add(id);
        component.push(byId.get(id)!);
      }
    }
    if (component.length === 1) isolates.push(entity);
    else blocks.push(cardBounds(component, forceLayout(component, neighbors, seed, sizes), sizes));
  }
  if (isolates.length) blocks.push(wrapCards(isolates, sizes));
  return blocks;
}

/** [F2] Seeded placement per weakly connected component, followed by full-card packing. */
export function computeInitialLayout(
  entities: readonly LayoutEntity[], links: readonly LayoutLink[], seed = 42, sizes?: CardSizes,
): Record<string, Position> {
  const blocks = groupBlocks(entities, weakNeighbors(entities, links), seed, sizes);
  return blocks.length === 1 ? blocks[0].positions : packBlocks(blocks);
}

/** [F2] Tighten the current layout while keeping each card's relative axis order. */
export function computeCompactLayout(
  entities: readonly LayoutEntity[], positions: Readonly<Record<string, Position>>, sizes?: CardSizes,
): Record<string, Position> {
  const cards = entities.map(entity => ({
    id: entity.id, ...positions[entity.id], ...layoutCardSize(entity, sizes),
  }));
  if (cards.length < 2) return Object.fromEntries(cards.map(({ id }) => [id, positions[id]]));

  const tighten = (axis: 'x' | 'y', other: 'x' | 'y', extent: 'width' | 'height', crossExtent: 'width' | 'height') => {
    cards.sort((a, b) => a[axis] - b[axis] || compareIds(a.id, b.id));
    const origin = cards[0][axis];
    const end = cards.reduce((max, card) => Math.max(max, card[axis] + card[extent]), -Infinity);
    for (let i = 1; i < cards.length; i++) {
      const card = cards[i];
      let point = Math.max(cards[i - 1][axis], origin + (card[axis] - origin) * 0.75);
      for (let j = 0; j < i; j++) {
        const previous = cards[j];
        if (card[other] < previous[other] + previous[crossExtent] + CARD_GAP &&
            previous[other] < card[other] + card[crossExtent] + CARD_GAP) {
          point = Math.max(point, previous[axis] + previous[extent] + CARD_GAP);
        }
      }
      card[axis] = point;
    }
    const compactEnd = cards.reduce((max, card) => Math.max(max, card[axis] + card[extent]), -Infinity);
    for (const card of cards) card[axis] += (end - compactEnd) / 2;
  };
  tighten('x', 'y', 'width', 'height');
  tighten('y', 'x', 'height', 'width');
  return Object.fromEntries(cards.map(({ id, x, y }) => [id, { x, y }]));
}

export function computeTypeLayout(entities: readonly LayoutEntity[], sizes?: CardSizes): Record<string, Position> {
  const blocks = TYPE_ORDER.flatMap((type) => {
    const group = entities.filter((entity) => entity.type === type).sort((a, b) =>
      compareIds(getEntityDisplayName(a), getEntityDisplayName(b)) || compareIds(a.id, b.id));
    return group.length ? [wrapCards(group, sizes)] : [];
  });
  return packBlocks(blocks);
}

function entityChronologyTs(entity: LayoutEntity): number {
  const ts = entity.first_seen_override_ts ?? entity.first_seen_ts ?? Infinity;
  return Number.isFinite(ts) ? ts : Infinity;
}

type ChronologicalCard = CardSize & { id: string; ts: number; typeOrder: number; name: string };

function chronologicalColumns(cards: readonly ChronologicalCard[]) {
  const groups: ChronologicalCard[][] = [];
  const undated: ChronologicalCard[] = [];
  for (const card of cards) {
    const last = groups.at(-1);
    if (card.ts === Infinity) undated.push(card);
    else if (last?.[0].ts === card.ts) last.push(card);
    else groups.push([card]);
  }

  let columns = groups;
  if (groups.length > 12) {
    const count = Math.min(12, Math.max(6, Math.ceil(Math.sqrt(cards.length) * 1.4)));
    const gaps = groups.slice(1).map(([card], index) => ({ at: index + 1, gap: card.ts - groups[index][0].ts }));
    const uniform = gaps.every(({ gap }) => gap === gaps[0].gap);
    const splits = uniform
      ? Array.from({ length: count - 1 }, (_, index) => Math.ceil(groups.length * (index + 1) / count))
      : gaps.sort((a, b) => b.gap - a.gap || a.at - b.at).slice(0, count - 1).map(({ at }) => at).sort((a, b) => a - b);
    let start = 0;
    columns = [...splits, groups.length].map((end) => {
      const column = groups.slice(start, end).flat();
      start = end;
      return column;
    });
  }
  if (undated.length) columns.push(undated);
  return columns;
}

/** [F2][09] Place effective first appearances in time columns with full-card spacing. */
export function computeChronologicalLayout(
  entities: readonly LayoutEntity[], links: readonly LayoutLink[], sizes?: CardSizes,
): Record<string, Position> {
  if (entities.length <= 1) {
    return entities.length ? { [entities[0].id]: { x: 0, y: 0 } } : {};
  }

  const neighbors = weakNeighbors(entities, links);
  const cards = entities.map(entity => ({
    id: entity.id, ts: entityChronologyTs(entity), typeOrder: TYPE_ORDER.indexOf(entity.type),
    name: getEntityDisplayName(entity), ...layoutCardSize(entity, sizes),
  })).sort((a, b) => a.ts - b.ts || compareIds(a.id, b.id));
  const columns = chronologicalColumns(cards);
  const compareRows = (a: ChronologicalCard, b: ChronologicalCard) =>
    a.ts - b.ts || a.typeOrder - b.typeOrder || compareIds(a.name, b.name) || compareIds(a.id, b.id);
  for (const column of columns) {
    column.sort((a, b) => a.ts - b.ts || neighbors.get(b.id)!.size - neighbors.get(a.id)!.size || compareRows(a, b));
  }

  const reorder = (column: ChronologicalCard[], adjacent: readonly ChronologicalCard[]) => {
    const rows = new Map(adjacent.map(({ id }, index) => [id, index]));
    const ranked: { card: ChronologicalCard; index: number; meanRow: number }[] = [];
    column.forEach((card, index) => {
      let sum = 0;
      let count = 0;
      for (const id of neighbors.get(card.id)!) {
        const row = rows.get(id);
        if (row === undefined) continue;
        sum += row;
        count++;
      }
      if (count) ranked.push({ card, index, meanRow: sum / count });
    });
    // Reorder only rows with an adjacent-column neighbor so the other rows stay in place.
    const ordered = [...ranked].sort((a, b) => a.meanRow - b.meanRow || compareRows(a.card, b.card));
    ranked.forEach(({ index }, rank) => { column[index] = ordered[rank].card; });
  };
  for (let sweep = 0; sweep < 2; sweep++) {
    for (let c = 1; c < columns.length; c++) reorder(columns[c], columns[c - 1]);
    for (let c = columns.length - 2; c >= 0; c--) reorder(columns[c], columns[c + 1]);
  }

  const columnGap = 64;
  const rowGap = CARD_GAP + 8;
  let columnX = 0;
  return Object.fromEntries(columns.flatMap((column) => {
    const width = column.reduce((max, card) => Math.max(max, card.width), 0);
    const height = column.reduce((sum, card) => sum + card.height, (column.length - 1) * rowGap);
    let rowY = -height / 2;
    const positions = column.map((card) => {
      const position = { x: Math.round(columnX + (width - card.width) / 2), y: Math.round(rowY) };
      rowY += card.height + rowGap;
      return [card.id, position] as const;
    });
    columnX += width + columnGap;
    return positions;
  }));
}

function seedComponent(adjacency: number[][], rotation: number) {
  const n = adjacency.length;
  const byDegree = (a: number, b: number) => adjacency[b].length - adjacency[a].length || a - b;
  const root = adjacency.reduce((best, _, i) => byDegree(i, best) < 0 ? i : best, 0);
  const order = [root];
  const children = Array.from({ length: n }, () => [] as number[]);
  const depth = new Int32Array(n);
  depth[root] = 1;
  for (let i = 0; i < order.length; i++) {
    const parent = order[i];
    for (const child of adjacency[parent].sort(byDegree)) {
      if (depth[child]) continue;
      depth[child] = depth[parent] + 1;
      children[parent].push(child);
      order.push(child);
    }
  }

  // Give each BFS branch a sector proportional to the size of its subtree.
  const weight = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    const index = order[i];
    weight[index] = 1 + children[index].reduce((sum, child) => sum + weight[child], 0);
  }
  const start = new Float64Array(n);
  const sweep = new Float64Array(n);
  start[root] = rotation;
  sweep[root] = 2 * Math.PI;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const straightHops = 12;
  for (const index of order) {
    // Bend deep branches inside their sectors to keep long chains compact.
    const hops = depth[index] - 1;
    const bend = Math.sqrt(1 + Math.max(0, hops - straightHops)) - 1;
    const angle = start[index] + sweep[index] * (0.5 + 0.4 * Math.sin(bend));
    const radius = IDEAL_EDGE_LENGTH * (Math.min(hops, straightHops) + 2 * bend);
    x[index] = radius * Math.cos(angle);
    y[index] = radius * Math.sin(angle);
    let left = start[index];
    for (const child of children[index]) {
      start[child] = left;
      sweep[child] = sweep[index] * weight[child] / (weight[index] - 1);
      left += sweep[child];
    }
  }
  return { x, y, order };
}

function forceLayout(
  entities: readonly LayoutEntity[], neighbors: Map<string, Set<string>>, seed: number, sizes?: CardSizes,
): Record<string, Position> {
  const sorted = [...entities].sort((a, b) => compareIds(a.id, b.id));
  const n = sorted.length;
  const rand = createMulberry32(seed);
  const idToIndex = new Map(sorted.map(({ id }, index) => [id, index]));
  const adjacency = sorted.map(({ id }) => [...neighbors.get(id)!].map(other => idToIndex.get(other)!)
    .sort((a, b) => a - b));
  const edgeU: number[] = [];
  const edgeV: number[] = [];
  for (let i = 0; i < n; i++) {
    for (const j of adjacency[i]) {
      if (j <= i) continue;
      edgeU.push(i);
      edgeV.push(j);
    }
  }

  const { x, y, order } = seedComponent(adjacency, rand() * 2 * Math.PI);
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);

  const iterations = 60;
  const k = IDEAL_EDGE_LENGTH;
  const kSq = k * k;
  const edgeCount = edgeU.length;

  for (let iter = 0; iter < iterations; iter++) {
    dx.fill(0);
    dy.fill(0);

    // Pairwise repulsion
    for (let i = 0; i < n; i++) {
      const xi = x[i];
      const yi = y[i];
      for (let j = i + 1; j < n; j++) {
        let vx = xi - x[j];
        let vy = yi - y[j];
        let distSq = vx * vx + vy * vy;
        if (distSq < 1e-6) {
          vx = 1;
          vy = 0;
          distSq = 1;
        }
        const force = kSq / (distSq + 400);
        const dist = Math.sqrt(distSq);
        const fx = (vx / dist) * force;
        const fy = (vy / dist) * force;
        dx[i] += fx;
        dy[i] += fy;
        dx[j] -= fx;
        dy[j] -= fy;
      }
    }

    // Spring attraction toward ideal edge length
    for (let e = 0; e < edgeCount; e++) {
      const u = edgeU[e];
      const v = edgeV[e];
      const vx = x[v] - x[u];
      const vy = y[v] - y[u];
      const dist = Math.hypot(vx, vy);
      if (dist < 1e-6) continue;
      const force = (dist - k) * 0.08;
      const fx = (vx / dist) * force;
      const fy = (vy / dist) * force;
      dx[u] += fx;
      dy[u] += fy;
      dx[v] -= fx;
      dy[v] -= fy;
    }

    // Mild centering gravity keeps the component compact
    for (let i = 0; i < n; i++) {
      dx[i] -= x[i] * 0.025;
      dy[i] -= y[i] * 0.025;
    }

    const temp = k * (1 - iter / iterations) + 4;
    let maxStep = 0;
    for (let i = 0; i < n; i++) {
      const disp = Math.hypot(dx[i], dy[i]);
      if (disp > 1e-6) {
        const step = Math.min(disp, temp);
        maxStep = Math.max(maxStep, step);
        x[i] += (dx[i] / disp) * step;
        y[i] += (dy[i] / disp) * step;
      }
    }
    if (iter >= 10 && maxStep < 0.5) break;
  }

  const cards = sorted.map(entity => layoutCardSize(entity, sizes));
  let edgeLength = 0;
  let targetLength = 0;
  for (let e = 0; e < edgeCount; e++) {
    const u = edgeU[e];
    const v = edgeV[e];
    const vx = Math.abs(x[v] - x[u]);
    const vy = Math.abs(y[v] - y[u]);
    const distance = Math.hypot(vx, vy);
    if (!distance) continue;
    edgeLength += distance;
    // Distance to clear either side of the two cards, plus a readable link gap.
    targetLength += distance * Math.min(
      (cards[u].width + cards[v].width) / (2 * vx),
      (cards[u].height + cards[v].height) / (2 * vy),
    ) + CARD_GAP * 3;
  }
  const scale = edgeLength > targetLength ? targetLength / edgeLength : 1;

  // Place inward cards first so clearance adjustments preserve the branch junctions.
  const placed: PlacedCard[] = [];
  const overflow: (CardSize & { index: number })[] = [];
  const minimumFootprint = MIN_CLEARANCE - CARD_GAP;
  for (const i of order) {
    const size = cards[i];
    const preferred = { x: x[i] * scale - size.width / 2, y: y[i] * scale - size.height / 2 };
    const position = placementClearance(preferred, size, placed) >= 0
      ? preferred
      : findRingPlacement(preferred, size, placed, 32, 32, 24);
    if (!position) {
      overflow.push({ index: i, width: Math.max(size.width, minimumFootprint),
        height: Math.max(size.height, minimumFootprint) });
      continue;
    }
    placed.push({ ...position, ...size });
    x[i] = position.x;
    y[i] = position.y;
  }
  if (overflow.length) {
    const left = placed.reduce((max, card) => Math.max(max, card.x + Math.max(card.width + CARD_GAP, MIN_CLEARANCE)), -Infinity);
    const top = placed.reduce((min, card) => Math.min(min, card.y), Infinity);
    shelf(overflow, CARD_GAP, ({ index }, column, row) => {
      x[index] = left + column;
      y[index] = top + row;
    });
  }

  // Recenter around (0, 0)
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += x[i];
    sumY += y[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  const positions: Record<string, Position> = {};
  for (let i = 0; i < n; i++) {
    const px = Math.round((x[i] - meanX) * 100) / 100;
    const py = Math.round((y[i] - meanY) * 100) / 100;
    positions[sorted[i].id] = { x: px, y: py };
  }
  return positions;
}

/**
 * Places newly arrived entities deterministically without modifying the coordinates
 * of any entity already present in `existingPositions`. [F2]
 */
export function computeAnchoredLayout(
  entities: Entity[],
  links: readonly LayoutLink[],
  existingPositions: Record<string, Position>,
): { positions: Record<string, Position>; newlyPlacedIds: string[] } {
  const positions: Record<string, Position> = {};
  const placed: PlacedCard[] = [];
  const entitiesById = new Map(entities.map((entity) => [entity.id, entity]));

  let minExistingY = Infinity;
  let rightOfExisting = -Infinity;

  const existingKeys = Object.keys(existingPositions);
  for (let i = 0; i < existingKeys.length; i++) {
    const id = existingKeys[i];
    const p = existingPositions[id];
    const cloned = { x: p.x, y: p.y };
    const entity = entitiesById.get(id);
    const size = entity ? estimateCardSize(entity) : {
      width: CARD_MAX_WIDTH,
      height: CARD_BLOCK_CHROME + CARD_LINE_HEIGHT,
    };
    positions[id] = cloned;
    placed.push({ ...cloned, ...size });
    rightOfExisting = Math.max(rightOfExisting, p.x + Math.max(GRID_OFFSET_X, size.width + CARD_GAP));
    minExistingY = Math.min(minExistingY, p.y);
  }

  let gridX = placed.length === 0 ? 0 : rightOfExisting;
  const gridStartY = placed.length === 0 ? 0 : minExistingY;
  let gridY = gridStartY;
  let gridRow = 0;
  let gridColumnWidth = MIN_CLEARANCE;

  const newEntities = entities
    .filter((e) => !Object.prototype.hasOwnProperty.call(existingPositions, e.id))
    .sort((a, b) => compareIds(a.id, b.id));

  if (newEntities.length === 0) {
    return { positions, newlyPlacedIds: [] };
  }

  // Build undirected neighbor sets and incident link degrees.
  const neighbors = new Map<string, Set<string>>();
  const degree = new Map<string, number>();

  for (let i = 0; i < links.length; i++) {
    const { from_entity, to_entity } = links[i];
    if (from_entity === to_entity) continue;

    degree.set(from_entity, (degree.get(from_entity) ?? 0) + 1);
    degree.set(to_entity, (degree.get(to_entity) ?? 0) + 1);

    let fromSet = neighbors.get(from_entity);
    if (!fromSet) {
      fromSet = new Set<string>();
      neighbors.set(from_entity, fromSet);
    }
    fromSet.add(to_entity);

    let toSet = neighbors.get(to_entity);
    if (!toSet) {
      toSet = new Set<string>();
      neighbors.set(to_entity, toSet);
    }
    toSet.add(from_entity);
  }

  const newlyPlacedIds: string[] = [];

  for (let i = 0; i < newEntities.length; i++) {
    const entity = newEntities[i];
    const size = estimateCardSize(entity);
    const nbrSet = neighbors.get(entity.id);

    // Find highest-degree already-placed neighbor (tie-break by neighbor.id ascending)
    let bestNeighborId: string | null = null;
    let bestNeighborDeg = -1;
    if (nbrSet) {
      for (const nbrId of nbrSet) {
        if (!Object.prototype.hasOwnProperty.call(positions, nbrId)) continue;
        const deg = degree.get(nbrId) ?? 0;
        if (
          bestNeighborId === null ||
          deg > bestNeighborDeg ||
          (deg === bestNeighborDeg && compareIds(nbrId, bestNeighborId) < 0)
        ) {
          bestNeighborId = nbrId;
          bestNeighborDeg = deg;
        }
      }
    }

    let chosenPos = bestNeighborId === null ? null : findRingPlacement(
      positions[bestNeighborId], size, placed, RING_BASE_RADIUS, RING_RADIUS_STEP, 64,
    );

    // Incoming grid columns and rows grow only where the cards need extra room.
    while (chosenPos === null) {
      const candidate = { x: gridX, y: gridY };
      if (placementClearance(candidate, size, placed) >= 0) {
        chosenPos = candidate;
        gridColumnWidth = Math.max(gridColumnWidth, size.width + CARD_GAP);
      }
      gridRow++;
      if (gridRow === GRID_ROWS_PER_COL) {
        gridX += gridColumnWidth;
        gridY = gridStartY;
        gridRow = 0;
        gridColumnWidth = MIN_CLEARANCE;
      } else {
        gridY += chosenPos ? Math.max(MIN_CLEARANCE, size.height + CARD_GAP) : MIN_CLEARANCE;
      }
    }

    positions[entity.id] = chosenPos;
    placed.push({ ...chosenPos, ...size });
    newlyPlacedIds.push(entity.id);
  }

  return { positions, newlyPlacedIds };
}

function cardReach({ width, height }: CardSize): number {
  // The tallest card is also the widest, since wrapped cards reach the inline cap.
  // Beyond its padded diagonal, top-left positions must clear at least one axis.
  return Math.hypot(width + CARD_GAP, height + CARD_GAP) + 2;
}

const FULL_TURN = 2 * Math.PI;

function focusRingAngles(ids: string[], neighbors: Map<string, Set<string>>, inward: ReadonlyMap<string, number>) {
  const step = FULL_TURN / ids.length;
  if (!inward.size) {
    ids.sort((a, b) => neighbors.get(b)!.size - neighbors.get(a)!.size || compareIds(a, b));
    return new Map(ids.map((id, i) => [id, i * step]));
  }
  const targets = ids.map(id => {
    const parents = [...neighbors.get(id)!].filter(other => inward.has(other)).sort(compareIds);
    let x = 0;
    let y = 0;
    for (const parent of parents) {
      const angle = inward.get(parent)!;
      x += Math.cos(angle);
      y += Math.sin(angle);
    }
    // Opposing inward directions can cancel. Use a stable parent in that case.
    const mean = Math.hypot(x, y) > parents.length * 1e-10 ? Math.atan2(y, x) : inward.get(parents[0])!;
    return { id, angle: (mean + FULL_TURN) % FULL_TURN };
  }).sort((a, b) => a.angle - b.angle || compareIds(a.id, b.id));

  // Unwrap at the widest gap so siblings on either side of zero stay together.
  let start = 0;
  let widest = targets[0].angle + FULL_TURN - targets[targets.length - 1].angle;
  for (let i = 1; i < targets.length; i++) {
    const gap = targets[i].angle - targets[i - 1].angle;
    if (gap > widest + 1e-10) {
      widest = gap;
      start = i;
    }
  }
  let offset = 0;
  for (let i = 0; i < targets.length; i++) {
    const index = (i + start) % targets.length;
    offset += targets[index].angle + (index < start ? FULL_TURN : 0) - i * step;
  }
  const rotation = offset / targets.length;
  return new Map(targets.map((_, i) =>
    [targets[(i + start) % targets.length].id, (rotation + i * step + FULL_TURN) % FULL_TURN]));
}

function compactFocusPositions(positions: Record<string, Position>, anchorId: string, cards: ReadonlyMap<string, CardSize>) {
  const anchor = positions[anchorId];
  const scale = 0.98;
  const compact: Record<string, Position> = {};
  const placed: PlacedCard[] = [];
  for (const [id, point] of Object.entries(positions)) {
    const position = id === anchorId ? anchor : {
      x: anchor.x + (point.x - anchor.x) * scale,
      y: anchor.y + (point.y - anchor.y) * scale,
    };
    const size = cards.get(id)!;
    if (placementClearance(position, size, placed) < 0) return positions;
    compact[id] = position;
    placed.push({ ...position, ...size });
  }
  return compact;
}

/** [F2] Keep the selected entity in place, with one ring per graph distance. */
export function computeFocusLayout(
  entities: readonly LayoutEntity[],
  links: readonly LayoutLink[],
  anchorId: string,
  anchor: Position,
  sizes?: CardSizes,
): Record<string, Position> {
  const neighbors = weakNeighbors(entities, links);
  if (!neighbors.has(anchorId)) return {};
  const cards = new Map(entities.map((entity) => [entity.id, layoutCardSize(entity, sizes)]));
  let positions: Record<string, Position> = { [anchorId]: { ...anchor } };
  const visited = new Set([anchorId]);
  let frontier = [anchorId];
  let angles = new Map<string, number>();
  let radius = 0;
  let previousReach = cardReach(cards.get(anchorId)!);
  let crowdedRing = false;
  while (frontier.length) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const neighbor of neighbors.get(id)!) {
        if (visited.has(neighbor)) continue;
        visited.add(neighbor);
        next.push(neighbor);
      }
    }
    if (!next.length) break;
    frontier = next;

    angles = focusRingAngles(next, neighbors, angles);
    const reach = next.reduce((max, id) => Math.max(max, cardReach(cards.get(id)!)), 0);
    const spacing = Math.max(GRID_OFFSET_X, previousReach, reach);
    const minRingRadius = next.length > 1 ? spacing / (2 * Math.sin(Math.PI / next.length)) : 0;
    crowdedRing ||= minRingRadius > radius + spacing;
    radius = Math.max(radius + spacing, minRingRadius);
    previousReach = reach;
    for (const [id, angle] of angles) {
      positions[id] = {
        x: Math.round(anchor.x + radius * Math.cos(angle)),
        y: Math.round(anchor.y + radius * Math.sin(angle)),
      };
    }
  }

  // shortcut: check full-card clearance at the 300-card reference size, use a spatial index for larger graphs if needed.
  if (crowdedRing && visited.size <= 300) positions = compactFocusPositions(positions, anchorId, cards);
  if (visited.size === entities.length) return positions;
  const focused = cardBounds(entities.filter(({ id }) => visited.has(id)), positions, sizes);
  const disconnected = groupBlocks(entities, neighbors, 42, sizes, visited);
  return { ...positions, ...packBlocks(disconnected, { x: focused.x + focused.width + LAYOUT_GROUP_GAP, y: focused.y }) };
}
