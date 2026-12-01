import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { expect, test, type Locator, type Page, type Worker } from '@playwright/test';
import { makeEvidence } from '../src/api/__tests__/fixtures';
import type { Entity, EntityType, LayoutPosition, Relation, Snapshot } from '../src/api/types';
import { findShortestPath } from '../src/engine/pathfinder';
import { DEFAULT_CANVAS_FILTERS, computeVisibleGraph } from '../src/engine/temporal';
import { zhCN } from '../src/i18n/zh-CN';
import { canvasTools as canvasCopy } from '../src/i18n/zh-CN/canvas-tools';
import { serveBuiltCanvas } from './productionCanvas';
import { detail, entity as graphEntity, relation } from './liveGraph';

const caseUrl = '/cases/scenario-a-nvidia';
const snapshotUrl = `/api/v1${caseUrl}/snapshot`;
const startTs = Date.UTC(2025, 0, 1);
const entityTypes = ['Person', 'Organization', 'Location', 'Object', 'Event', 'Concept'] as const;
const styles = ['temporal_graph', 'document_canvas', 'investigation_board'] as const;
const themes = [['light', '浅色'], ['dark', '深色']] as const;

const canvas = (page: Page) => page.getByTestId('graph-canvas');
const node = (page: Page, id: string) => canvas(page).getByTestId(`entity-node-${id}`);
const footprint = (page: Page, id: string) => node(page, id).locator('[data-node-footprint]');
const relationEdge = (page: Page, id: string) => canvas(page).getByTestId(`relation-edge-${id}`);
const edgeLabels = (page: Page) => canvas(page).getByTestId(/^relation-edge-label-/);

function entity(id: string, name: string, type: EntityType = 'Organization'): Entity {
  return graphEntity(id, name, { type, first_seen_ts: startTs });
}

function makeLink(id: string, from: string, to: string, category = 'AFFILIATED_WITH', at = startTs): Relation {
  return relation(id, from, to, `受控图谱关系 ${id}`, {
    relation_type: category, valid_at_ts: at, display_valid_at_ts: at,
  });
}

function controlledGraph(entities: Entity[], relations: Relation[], positions: Record<string, LayoutPosition>) {
  return { entities, relations, sources: [], reviews: [], layout: { version: 1, positions } };
}

async function prepareSnapshot(page: Page, graph: ReturnType<typeof controlledGraph>): Promise<Snapshot> {
  const response = await page.request.get(snapshotUrl);
  expect(response.ok()).toBe(true);
  const fixture: Snapshot = await response.json();
  // The workbench reconciles the snapshot with a separate source list on startup.
  await page.route(`**/api/v1${caseUrl}/sources`, (route) => route.fulfill({ json: graph.sources }));
  return { ...fixture, ...graph };
}

async function mockSnapshot(page: Page, graph: ReturnType<typeof controlledGraph>) {
  const snapshot = await prepareSnapshot(page, graph);
  await page.route(`**${snapshotUrl}`, (route) => route.fulfill({ json: snapshot }));
}

async function fit(page: Page) {
  await page.getByRole('button', { name: '适配视图', exact: true }).click();
}

test('[F2][09] opens the fixture at a readable zoom and restores the case camera in this session', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 840 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(caseUrl);
  const notice = page.getByTestId('canvas-first-view');
  await expect(notice).toHaveText(/显示 \d+\/\d+ ·适配全部/);
  const minimap = page.getByRole('img', { name: canvasCopy.minimap });
  await expect(minimap).toBeVisible();
  await expect(minimap.locator('[data-minimap-nodes]')).toHaveAttribute('d', /^M.+M/);
  const viewportSelector = '[data-testid="graph-canvas"] .react-flow__viewport';
  const viewport = page.locator(viewportSelector);
  const zoom = () => viewport.evaluate(element => new DOMMatrix(getComputedStyle(element).transform).a);
  expect(await zoom()).toBeGreaterThanOrEqual(0.6);
  const inView = await canvas(page).locator('.react-flow .vt-entity-node:not([data-faded]) .vt-entity-name').evaluateAll(names => {
    const frame = names[0]?.closest('.react-flow')?.getBoundingClientRect();
    if (!frame) return 0;
    return names.filter(name => {
      const rect = name.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.left >= frame.left && rect.right <= frame.right &&
        rect.top >= frame.top && rect.bottom <= frame.bottom;
    }).length;
  });
  expect(inView).toBeGreaterThanOrEqual(3);
  await notice.getByRole('button', { name: canvasCopy.fitAll }).click();
  await expect(notice).toHaveCount(0);
  await expect.poll(zoom).toBeLessThan(0.6);
  const directoryLink = page.getByRole('link', { name: '全部案件' });
  const departure = await directoryLink.evaluateHandle((link, selector) => {
    let transform = '';
    // Fit can recenter after the zoom crosses the detail threshold.
    link.addEventListener('click', () => {
      transform = getComputedStyle(document.querySelector(selector)!).transform;
    }, { capture: true, once: true });
    return () => transform;
  }, viewportSelector);
  await directoryLink.click();
  const departureTransform = await departure.evaluate(read => read());
  expect(departureTransform).not.toBe('');
  await page.locator(`a[href="${caseUrl}"]`).click();
  await expect(viewport).toHaveCSS('transform', departureTransform);
  await expect(notice).toHaveCount(0);
});

test('[F2][09] shows low-zoom entity names only on compact cards or deliberate dot interactions', async ({ page }) => {
  const entities = [entity('hub', '中心实体'), entity('a', '邻居甲'), entity('b', '邻居乙'), entity('c', '邻居丙')];
  const links = entities.slice(1).map(({ id }) => makeLink(id, 'hub', id));
  await mockSnapshot(page, controlledGraph(entities, links, {
    hub: { x: 0, y: 0 }, a: { x: 0, y: 180 }, b: { x: 360, y: 0 }, c: { x: 1750, y: 0 },
  }));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openCanvas(page);
  const flow = canvas(page).locator('.react-flow');
  const visibleName = (name: string) => flow.getByText(name, { exact: true }).filter({ visible: true });
  await expect(flow).toHaveAttribute('data-lod', 'compact');
  for (const { id, name } of entities) {
    await expect(footprint(page, id).getByText(name, { exact: true }).filter({ visible: true })).toBeInViewport();
    await expect(visibleName(name)).toHaveCount(1);
  }

  const zoomOut = page.getByRole('button', { name: '缩小', exact: true });
  for (let step = 0; step < 4 && (await flow.getAttribute('data-lod')) !== 'dot'; step++) await zoomOut.click();
  await expect(flow).toHaveAttribute('data-lod', 'dot');
  for (const { id, name } of entities) {
    await expect(footprint(page, id)).toBeInViewport();
    await expect(visibleName(name)).toHaveCount(0);
  }

  const [hub, neighbor] = entities;
  await footprint(page, hub.id).hover();
  await expect(visibleName(hub.name)).toBeVisible();
  await zoomOut.hover();
  await expect(visibleName(hub.name)).toHaveCount(0);

  await flow.getByRole('group', { name: hub.name, exact: true }).press('Tab');
  await expect(flow.getByRole('group', { name: neighbor.name, exact: true })).toBeFocused();
  await expect(visibleName(neighbor.name)).toBeVisible();
  await zoomOut.focus();
  await expect(visibleName(neighbor.name)).toHaveCount(0);

  await footprint(page, hub.id).click();
  await zoomOut.hover();
  await expect(node(page, hub.id)).toHaveAttribute('data-selected', 'true');
  await expect(visibleName(hub.name)).toBeVisible();
  for (const { name } of entities.slice(1)) await expect(visibleName(name)).toHaveCount(0);
});

async function openCanvas(page: Page) {
  await page.goto(caseUrl);
  await expect(canvas(page)).toBeVisible();
  await expect(canvas(page).locator('.react-flow__node').first()).toBeVisible();
  await fit(page);
}

async function setAppearance(page: Page, style: typeof styles[number], [theme, name]: typeof themes[number]) {
  await page.getByRole('button', { name: '案件设置' }).click();
  const appearance = page.getByRole('dialog', { name: '案件设置' });
  const skin = { temporal_graph: '网格点', document_canvas: '纸面', investigation_board: '软木板' }[style];
  await appearance.getByRole('radio', { name: skin }).click();
  await appearance.getByRole('radio', { name }).click();
  await page.keyboard.press('Escape');
  const root = page.getByTestId('workbench-root');
  await expect(root).toHaveAttribute('data-workbench-style', style);
  await expect(root).toHaveAttribute('data-workbench-theme', theme);
  await fit(page);
}

function glyphAppearance(glyph: Locator) {
  return glyph.evaluate((svg: SVGElement) => {
    const { color, stroke, strokeWidth, strokeLinecap, strokeLinejoin, fill } = getComputedStyle(svg);
    return { color, stroke, strokeWidth, strokeLinecap, strokeLinejoin, fill, shape: svg.innerHTML };
  });
}

function textLayout(text: Locator) {
  return text.evaluate((el) => {
    const card = el.closest<HTMLElement>('[data-node-footprint]')!;
    const cardRect = card.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const lines = [...range.getClientRects()];
    const within = (box: DOMRect) => lines.every((line) => line.left >= box.left - 1 && line.right <= box.right + 1 &&
      line.top >= box.top - 1 && line.bottom <= box.bottom + 1);
    let unclipped = within(cardRect);
    for (let ancestor: Element | null = el; ancestor && ancestor !== card; ancestor = ancestor.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(ancestor);
      if (overflowX !== 'visible' || overflowY !== 'visible') unclipped &&= within(ancestor.getBoundingClientRect());
    }
    return { unclipped, lineCount: new Set(lines.map((line) => line.top)).size, cardWidth: card.offsetWidth };
  });
}

function screenPoint(path: Locator, fraction: number) {
  return path.evaluate((svg: SVGPathElement, fraction) => {
    const point = svg.getPointAtLength(svg.getTotalLength() * fraction).matrixTransform(svg.getScreenCTM()!);
    return { x: point.x, y: point.y };
  }, fraction);
}

function measuredRoute(path: Locator, from: string, to: string) {
  return path.evaluate((svg: SVGPathElement, { from, to }) => {
    const measure = (id: string) => {
      const element = document.querySelector(`[data-testid="entity-node-${id}"] [data-node-footprint]`);
      if (!element) throw new Error(`Missing measured node box for ${id}`);
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, right: x + width, bottom: y + height };
    };
    const matrix = svg.getScreenCTM()!;
    const length = svg.getTotalLength();
    const points = Array.from({ length: 13 }, (_, index) => {
      const { x, y } = svg.getPointAtLength(length * index / 12).matrixTransform(matrix);
      return { x, y };
    });
    const arrow = svg.parentElement!.querySelector('polygon');
    const arrowPoints = arrow ? Array.from(arrow.points, (point) => {
      const { x, y } = point.matrixTransform(arrow.getScreenCTM()!);
      return { x, y };
    }) : [];
    return {
      from: measure(from), to: measure(to), points, arrowPoints, length, scale: Math.hypot(matrix.a, matrix.b),
      stroke: svg.getAttribute('d')!,
      hit: svg.closest('[data-routing]')!.querySelector('.react-flow__edge-interaction')?.getAttribute('d'),
    };
  }, { from, to });
}

type Point = { x: number; y: number };
type Box = { x: number; y: number; right: number; bottom: number };

function boundaryDistance(point: Point, box: Box) {
  const dx = Math.max(box.x - point.x, point.x - box.right, 0);
  const dy = Math.max(box.y - point.y, point.y - box.bottom, 0);
  if (dx || dy) return Math.hypot(dx, dy);
  return -Math.min(point.x - box.x, box.right - point.x, point.y - box.y, box.bottom - point.y);
}

function denseGraph(entityCount: number, relationCount: number, relationIntervalMs = 60_000) {
  const entities = Array.from({ length: entityCount }, (_, i) =>
    entity(`entity-${i}`, `核查对象 ${i + 1}`, entityTypes[i % entityTypes.length]));
  const relations = Array.from({ length: relationCount }, (_, i) => {
    const from = i % entityCount;
    const to = (from + 1 + Math.floor(i / entityCount)) % entityCount;
    return makeLink(`dense-${i}`, entities[from].id, entities[to].id, 'AFFILIATED_WITH', startTs + i * relationIntervalMs);
  });
  const columns = Math.ceil(Math.sqrt(entityCount));
  const positions = Object.fromEntries(entities.map(({ id }, i) => [id, {
    x: (i % columns) * 178, y: Math.floor(i / columns) * 88,
  }]));
  relations[0] = { ...relations[0], origin: 'manual', is_unsourced_hypothesis: true };
  return controlledGraph(entities, relations, positions);
}

test.use({ reducedMotion: 'reduce' });

test('[F2][M2] grows cards to the width limit, wraps full names and matches sidebar glyphs', async ({ page }) => {
  const typeSamples = entityTypes.map((type, i) => entity(`type-${i}`, `核查对象 ${i + 1}`, type));
  const longNames = [
    entity('long-cjk', '跨境货物查验与运输记录联合调查协调工作组'.repeat(3)),
    { ...entity('long-latin', '原始登记名称'), display_name: 'InternationalTransportInvestigation'.repeat(4) },
    entity('long-mixed', '港口联合核查InternationalTransportHub北区转运与登记协调小组'.repeat(2)),
  ];
  const entities = [...typeSamples, ...longNames];
  const positions = Object.fromEntries(entities.map(({ id }, i) => [id, {
    x: (i % 3) * 255, y: Math.floor(i / 3) * 110,
  }]));
  const relations = entities.slice(1).map(({ id }, i) => makeLink(`name-${i}`, entities[0].id, id));
  await mockSnapshot(page, controlledGraph(entities, relations, positions));
  await openCanvas(page);
  const sidebar = page.getByRole('complementary', { name: '对象浏览器' });
  const groups = sidebar.getByRole('group', { name: '实体类别' });
  await expect(groups).toBeVisible();

  for (const style of styles) {
    for (const theme of themes) {
      await test.step(`${style} / ${theme[0]}`, async () => {
        await setAppearance(page, style, theme);
        const short = typeSamples[1];
        const shortText = footprint(page, short.id).getByText(short.name, { exact: true });
        await expect(shortText).toBeVisible();
        const shortLayout = await textLayout(shortText);
        expect(shortLayout).toMatchObject({ unclipped: true, lineCount: 1 });

        for (const sample of longNames) {
          const name = sample.display_name ?? sample.name;
          const text = footprint(page, sample.id).getByText(name, { exact: true });
          await expect(text).toBeVisible();
          const { unclipped, lineCount, cardWidth } = await textLayout(text);
          expect(unclipped, sample.id).toBe(true);
          expect(lineCount, sample.id).toBeGreaterThan(1);
          expect(cardWidth, sample.id).toBeGreaterThan(shortLayout.cardWidth);
          expect(cardWidth, sample.id).toBeLessThanOrEqual(216);
        }

        for (const sample of typeSamples) {
          const group = groups.getByRole('button', { name: new RegExp(`^${zhCN.entityTypes[sample.type]} \\d+$`) });
          const legendGlyph = group.locator('svg:not(.lucide-chevron-right)');
          const cardGlyph = footprint(page, sample.id).locator('svg.lucide');
          await expect(cardGlyph).toBeVisible();
          expect(await glyphAppearance(cardGlyph), sample.type).toEqual(await glyphAppearance(legendGlyph));
        }
      });
    }
  }
});

test('[F2][M2] shares straight segments and rounded bends across measured worker routes and local fallbacks', async ({ page }) => {
  const entities = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id, i) => entity(id, `核查对象 ${i + 1}`));
  entities[1].name = '跨境货物查验与运输记录联合调查协调工作组'.repeat(2);
  const forward = makeLink('horizontal', 'a', 'b');
  const reverse = makeLink('reverse', 'b', 'a');
  const parallel = makeLink('parallel', 'a', 'b');
  const vertical = makeLink('vertical', 'b', 'c');
  const loop = makeLink('loop', 'c', 'c');
  const overlap = makeLink('overlap', 'd', 'e');
  const aligned = makeLink('aligned', 'f', 'g');
  const links = [forward, reverse, parallel, vertical, loop, overlap, aligned];
  await mockSnapshot(page, controlledGraph(entities, links, {
    a: { x: 0, y: 100 }, b: { x: 285, y: 100 }, c: { x: 285, y: 330 },
    d: { x: 510, y: 100 }, e: { x: 516, y: 105 },
    f: { x: 0, y: 495 }, g: { x: 285, y: 498 },
  }));
  await openCanvas(page);

  const routes = new Map<string, Awaited<ReturnType<typeof measuredRoute>>>();
  const attachmentTolerance = 0.5;
  const clearance = (scale: number) => 5 * scale + attachmentTolerance;
  for (const { id, from_entity, to_entity } of links) {
    const edge = relationEdge(page, id);
    await expect(edge).toHaveAttribute('data-routing', id === loop.id || id === overlap.id ? 'local' : 'avoid');
    const path = edge.locator('path[id]');
    await expect(path).toBeAttached();
    const route = await measuredRoute(path, from_entity, to_entity);
    routes.set(id, route);
    expect(route.length, id).toBeGreaterThan(0);
    expect(route.points.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)), id).toBe(true);
    const begin = route.points[0];
    const end = route.points.at(-1)!;
    for (const [side, point, box] of [['source', begin, route.from], ['target', end, route.to]] as const) {
      const offset = boundaryDistance(point, box);
      expect(Math.abs(offset), `${id} ${side} attaches to the measured node`).toBeLessThanOrEqual(attachmentTolerance);
    }
    expect(route.arrowPoints).toHaveLength(3);
    expect(Math.min(...route.arrowPoints.map((point) => Math.hypot(point.x - end.x, point.y - end.y))),
      `${id} arrow tip`).toBeLessThanOrEqual(1);
    expect(route.hit, `${id} interaction path`).toBe(route.stroke);
  }
  const rounded = expect.stringMatching(/^MLQ[LQ]*L$/);
  expect(Object.fromEntries([...routes].map(([id, { stroke }]) => [id, stroke.match(/[MLQC]/g)?.join('')])))
    .toEqual({ horizontal: rounded, reverse: rounded, parallel: rounded, vertical: rounded, loop: rounded, overlap: rounded,
      aligned: 'ML' });

  const straight = routes.get(aligned.id)!;
  const first = straight.points[0];
  const last = straight.points.at(-1)!;
  const sharedY = (straight.from.y + straight.from.bottom + straight.to.y + straight.to.bottom) / 4;
  expect(Math.abs(first.x - straight.from.right)).toBeLessThanOrEqual(attachmentTolerance);
  expect(Math.abs(last.x - straight.to.x)).toBeLessThanOrEqual(attachmentTolerance);
  expect(first.y).toBeCloseTo(sharedY, 2);
  expect(last.y).toBeCloseTo(sharedY, 2);

  const horizontal = routes.get(forward.id)!;
  expect(Math.abs(horizontal.points[0].x - horizontal.from.right)).toBeLessThanOrEqual(attachmentTolerance);
  expect(Math.abs(horizontal.points.at(-1)!.x - horizontal.to.x)).toBeLessThanOrEqual(attachmentTolerance);
  const upright = routes.get(vertical.id)!;
  expect(Math.abs(upright.points[0].y - upright.from.bottom)).toBeLessThanOrEqual(attachmentTolerance);
  expect(Math.abs(upright.points.at(-1)!.y - upright.to.y)).toBeLessThanOrEqual(attachmentTolerance);

  const midpoints = [forward, reverse, parallel].map(({ id }) => routes.get(id)!.points[6]);
  const verticalSeparation = midpoints.map(({ y }) => y).sort((a, b) => a - b);
  expect(verticalSeparation[1] - verticalSeparation[0]).toBeGreaterThan(2);
  expect(verticalSeparation[2] - verticalSeparation[1]).toBeGreaterThan(2);

  const self = routes.get(loop.id)!;
  expect(self.points.slice(1, -1).some((point) => boundaryDistance(point, self.from) > clearance(self.scale))).toBe(true);

  const overlapping = routes.get(overlap.id)!;
  expect(overlapping.from.right).toBeGreaterThan(overlapping.to.x);
  expect(overlapping.from.bottom).toBeGreaterThan(overlapping.to.y);
  expect(overlapping.points.slice(1, -1).some((point) =>
    boundaryDistance(point, overlapping.from) > clearance(overlapping.scale) &&
    boundaryDistance(point, overlapping.to) > clearance(overlapping.scale))).toBe(true);
  for (const route of routes.values()) {
    for (const point of route.points.slice(1, -1)) {
      expect(boundaryDistance(point, route.from)).toBeGreaterThanOrEqual(-attachmentTolerance);
      expect(boundaryDistance(point, route.to)).toBeGreaterThanOrEqual(-attachmentTolerance);
    }
  }

  const selected = relationEdge(page, overlap.id);
  await selected.locator('..').press('Enter');
  await expect(selected.getByTestId(`relation-edge-highlight-${overlap.id}`)).toHaveAttribute('d', overlapping.stroke);
  await expect(selected.locator('path[id]')).toHaveAttribute('d', overlapping.stroke);
});

async function captureRoutingTransactions(page: Page) {
  await page.addInitScript(() => {
    const transactions: number[] = [];
    Object.defineProperty(window, '__canvasRoutingTransactions', { value: transactions });
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.scene?.obstacles && Array.isArray(message.scene.edges)) transactions.push(message.generation);
      return Reflect.apply(post, this, [message, ...args]);
    };
  });
  return () => page.evaluate(() => Reflect.get(window, '__canvasRoutingTransactions') as number[]);
}

test('[F2][F3][M2] loads same-origin WASM, avoids an unrelated card and preserves crowded ports while scrubbing', async ({ page }) => {
  const workerTransactions = await captureRoutingTransactions(page);
  const workers: Worker[] = [];
  page.on('worker', (worker) => workers.push(worker));

  const entities = [entity('hub', '核查中心'), entity('across', '目的地'), entity('upper', '上游核查点'),
    entity('lower', '下游核查点'), entity('blocker', '不相连的遮挡卡片')];
  const links = [makeLink('upper-report', 'upper', 'hub'), makeLink('across-report', 'hub', 'across'),
    ...Array.from({ length: 4 }, (_, i) => makeLink(`parallel-${i}`, 'hub', 'across', 'AFFILIATED_WITH', startTs + (i + 1) * 60_000)),
    makeLink('lower-report', 'hub', 'lower')];
  await mockSnapshot(page, controlledGraph(entities, [
    ...links, { ...makeLink('h', 'across', 'hub'), statement: '反向核查假设', origin: 'manual', is_unsourced_hypothesis: true },
  ], {
    hub: { x: 0, y: 177 }, across: { x: 560, y: 177 }, upper: { x: 560, y: 90 },
    lower: { x: 560, y: 264 }, blocker: { x: 260, y: 173 },
  }));
  await openCanvas(page);

  const path = (id: string) => relationEdge(page, id).locator('path[id]');
  const hypothesis = canvas(page).getByTestId('relation-edge-h');
  for (const { id } of links) await expect(relationEdge(page, id)).toHaveAttribute('data-routing', 'avoid');
  await expect(hypothesis).toHaveAttribute('data-routing', 'avoid');

  const routingWorker = workers.find((worker) => /canvasRouting\.worker/.test(worker.url()));
  expect(routingWorker, 'dedicated routing worker was created').toBeDefined();
  const wasm = await routingWorker!.evaluate(() => performance.getEntriesByType('resource')
    .filter((entry): entry is PerformanceResourceTiming => /libavoid(?:-[^/]+)?\.wasm(?:\?|$)/.test(entry.name))
    .map((entry) => ({ sameOrigin: new URL(entry.name).origin === self.location.origin, decoded: entry.decodedBodySize })));
  expect(wasm).toEqual([{ sameOrigin: true, decoded: expect.any(Number) }]);
  expect(wasm[0].decoded).toBeGreaterThan(100_000);

  const report = path('across-report');
  const detour = await report.getAttribute('d');
  expect(detour).toContain(' Q ');
  const collision = await report.evaluate((svg: SVGPathElement) => {
    const blocker = document.querySelector('[data-testid="entity-node-blocker"] [data-node-footprint]')!;
    const box = blocker.getBoundingClientRect();
    const matrix = svg.getScreenCTM()!;
    const length = svg.getTotalLength();
    const start = svg.getPointAtLength(0).matrixTransform(matrix);
    const end = svg.getPointAtLength(length).matrixTransform(matrix);
    const atBlocker = (box.left + box.width / 2 - start.x) / (end.x - start.x);
    const directY = start.y + (end.y - start.y) * atBlocker;
    let crossings = 0;
    for (let tick = 1; tick < length; tick++) {
      const { x, y } = svg.getPointAtLength(tick).matrixTransform(matrix);
      if (x > box.left && x < box.right && y > box.top && y < box.bottom) crossings++;
    }
    return { directCrosses: atBlocker > 0 && atBlocker < 1 && directY > box.top && directY < box.bottom, crossings };
  });
  expect(collision).toEqual({ directCrosses: true, crossings: 0 });

  const pins = await Promise.all([
    screenPoint(path('upper-report'), 1), screenPoint(path('across-report'), 0),
    screenPoint(hypothesis.locator('path').last(), 1),
    ...links.slice(2).map(({ id }) => screenPoint(path(id), 0)),
  ]);
  const hub = (await footprint(page, 'hub').boundingBox())!;
  for (const [i, pin] of pins.entries()) {
    expect(Math.abs(pin.x - hub.x - hub.width)).toBeLessThanOrEqual(0.5);
    if (i > 0) expect(pin.y - pins[i - 1].y).toBeGreaterThan(0.75);
  }

  const submitted = await workerTransactions();
  expect(submitted.length).toBeGreaterThan(0);
  const slider = page.getByTestId('timeline-slider');
  await slider.press('Home');
  await expect(relationEdge(page, 'parallel-3')).toHaveCount(0);
  await expect(report).toHaveAttribute('d', detour!);
  await slider.press('End');
  await expect(relationEdge(page, 'parallel-3')).toHaveAttribute('data-routing', 'avoid');
  // Observe beyond the routing debounce so a delayed rebuild also fails.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 240)));
  expect(await workerTransactions()).toEqual(submitted);
  await expect(report).toHaveAttribute('d', detour!);
});

test('[F3][F5] steps and scrubs an open path without requesting unrevealed images', async ({ page }) => {
  const day = 86_400_000;
  const stages = ['初始照片', '第二阶段照片', '第三阶段照片'];
  const relations = stages.map((title, index) => ({
    ...makeLink(`stage-${index}`, 'a', 'b', 'AFFILIATED_WITH', startTs + index * day),
    invalid_at_ts: startTs + (index + 1) * day,
    evidences: [makeEvidence({ id: `evidence-${index}`, image_id: `image-${index}`, title })],
  }));
  await mockSnapshot(page, controlledGraph([entity('a', '港口'), entity('b', '调度站')], relations, {
    a: { x: 0, y: 0 }, b: { x: 260, y: 0 },
  }));
  const imageUrl = `/api/v1${caseUrl}/images/`;
  await page.route(`**${imageUrl}*`, route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>',
  }));
  await openCanvas(page);
  const slider = page.getByTestId('timeline-slider');
  await slider.press('Home');
  await node(page, 'a').click();
  await node(page, 'b').click({ modifiers: ['Shift'] });
  await page.getByRole('button', { name: '路径', exact: true }).click();
  const panel = detail(page);
  await panel.getByRole('button', { name: inspectorCopy.pathIncludeHistory, exact: true }).click();
  const images = panel.getByRole('button', { name: '图片证据', exact: true });
  const firstImageRequest = page.waitForResponse(`**${imageUrl}image-0`);
  await images.click();
  expect((await firstImageRequest).ok()).toBe(true);
  await expect(panel.getByRole('img', { name: stages[0] })).toBeVisible();

  const apiCalls: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/v1/')) apiCalls.push(pathname);
  });

  await page.getByTestId('timeline-console').getByRole('button', { name: '下一步', exact: true }).click();
  await expect(slider).toHaveValue(String(startTs + day));
  await expect(panel.getByText(stages[1], { exact: true })).toBeVisible();
  await expect(images).toHaveAttribute('aria-pressed', 'false');
  await expect(panel.getByRole('img')).toHaveCount(0);

  const box = await slider.boundingBox();
  if (!box) throw new Error('Expected a visible timeline slider');
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 3, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.9, y, { steps: 4 });
  await page.mouse.up();
  await expect(panel.getByText(stages[2], { exact: true })).toBeVisible();
  await expect(panel.getByRole('img')).toHaveCount(0);
  expect(apiCalls).toEqual([]);

  const thirdImageRequest = page.waitForResponse(`**${imageUrl}image-2`);
  await images.click();
  expect((await thirdImageRequest).ok()).toBe(true);
  await expect(panel.getByRole('img', { name: stages[2] })).toBeVisible();
});

test('[F2][M2] shows one category caption on hover, keyboard focus or unique selection and opens the inspector', async ({ page }) => {
  const entities = ['a', 'b', 'c', 'd'].map((id, i) => entity(id, `核查对象 ${i + 1}`));
  const known = { ...makeLink('known', 'a', 'b'), verification_state: 'verified' as const, confidence: 'high' as const };
  const unknown = makeLink('unknown', 'c', 'd', 'LEGACY_LINK');
  const hypothesis = relation('context-hypothesis', 'b', 'd', '检查人员可能借用了同一件工具', {
    is_unsourced_hypothesis: true, relation_type: 'OWNS',
  });
  await mockSnapshot(page, controlledGraph(entities, [known, unknown, hypothesis], {
    a: { x: 0, y: 0 }, b: { x: 300, y: 45 }, c: { x: 0, y: 160 }, d: { x: 300, y: 205 },
  }));
  await openCanvas(page);

  const inspector = page.getByRole('complementary', { name: '检查器面板' });
  const settings = page.getByRole('button', { name: '案件设置' });
  const fitButton = page.getByRole('button', { name: '适配视图', exact: true });
  const knownPath = relationEdge(page, known.id).locator('path[id]');
  const unknownPath = relationEdge(page, unknown.id).locator('path[id]');
  const hypothesisPath = canvas(page).getByTestId(`relation-edge-${hypothesis.id}`).locator('path[stroke-dasharray]');
  const knownCaption = canvas(page).getByTestId(`relation-edge-label-${known.id}`);
  const unknownCaption = canvas(page).getByTestId(`relation-edge-label-${unknown.id}`);
  const hypothesisCaption = canvas(page).getByTestId(`relation-edge-label-${hypothesis.id}`);
  const wrapper = (id: string) => canvas(page).locator('.react-flow__edge').filter({ has: page.getByTestId(`relation-edge-${id}`) });
  const unknownWrapper = wrapper(unknown.id);

  await expect(hypothesisPath).toBeAttached();
  await expect(relationEdge(page, known.id)).toHaveAttribute('data-routing', 'avoid');
  await expect(edgeLabels(page)).toHaveCount(0);
  const knownPoint = await screenPoint(knownPath, 0.3);
  await page.mouse.move(knownPoint.x, knownPoint.y);
  await expect(knownCaption).toHaveText('归属与任职');
  await expect(edgeLabels(page)).toHaveCount(1);
  await settings.hover();
  await expect(edgeLabels(page)).toHaveCount(0);

  // Enter the canvas edge through the keyboard focus order.
  const knownWrapper = wrapper(known.id);
  await knownWrapper.press('Tab');
  await expect(unknownWrapper).toBeFocused();
  await expect(unknownCaption).toHaveText('其他类型');
  await expect(edgeLabels(page)).toHaveCount(1);
  await unknownWrapper.press('Enter');
  await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
  await fitButton.focus();
  await expect(unknownCaption).toBeVisible();
  await expect(edgeLabels(page)).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(edgeLabels(page)).toHaveCount(0);

  const focusedKnownPoint = await screenPoint(knownPath, 0.3);
  await page.mouse.move(focusedKnownPoint.x, focusedKnownPoint.y);
  await knownCaption.click();
  await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
  await settings.hover();
  await fitButton.focus();
  await expect(knownCaption).toBeVisible();
  await expect(edgeLabels(page)).toHaveCount(1);
  await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
  await expect(inspector.getByText(known.statement!, { exact: true })).toBeVisible();
  await expect(inspector.getByText('已证实', { exact: true })).toBeVisible();
  await expect(inspector.getByText('高', { exact: true })).toBeVisible();

  const unknownPoint = await screenPoint(unknownPath, 0.3);
  await page.mouse.move(unknownPoint.x, unknownPoint.y);
  await expect(edgeLabels(page)).toHaveCount(1);
  await page.keyboard.down('Shift');
  try {
    await page.mouse.click(unknownPoint.x, unknownPoint.y);
  } finally {
    await page.keyboard.up('Shift');
  }
  await expect(knownWrapper).toHaveClass(/\bselected\b/);
  await expect(unknownWrapper).toHaveClass(/\bselected\b/);
  await settings.hover();
  await fitButton.focus();
  await expect(edgeLabels(page)).toHaveCount(0);
  await page.keyboard.press('Escape');

  const hypothesisPoint = await screenPoint(hypothesisPath, 0.3);
  await page.mouse.move(hypothesisPoint.x, hypothesisPoint.y);
  await expect(hypothesisCaption).toHaveText('持有');
  await expect(edgeLabels(page)).toHaveCount(1);
  await page.mouse.click(hypothesisPoint.x, hypothesisPoint.y);
  await expect(inspector.getByRole('heading', { name: hypothesis.statement! })).toBeVisible();
  await expect(inspector.getByText('人工猜想', { exact: true })).toBeVisible();
  await settings.hover();
  await expect(hypothesisCaption).toBeVisible();
  await expect(edgeLabels(page)).toHaveCount(1);
});

test('[F2][M2] scales the selected relation caption with the entity cards', async ({ page }) => {
  const entities = [entity('a', '登记方'), entity('b', '接收方')];
  const link = makeLink('caption-scale', 'a', 'b');
  await mockSnapshot(page, controlledGraph(entities, [link], { a: { x: 0, y: 0 }, b: { x: 340, y: 0 } }));
  await openCanvas(page);

  const edge = relationEdge(page, link.id);
  await expect(edge).toHaveAttribute('data-routing', 'avoid');
  const selectableEdge = canvas(page).locator('.react-flow__edge').filter({ has: page.getByTestId(`relation-edge-${link.id}`) });
  await selectableEdge.press('Enter');
  const caption = canvas(page).getByTestId(`relation-edge-label-${link.id}`);
  await expect(caption).toBeVisible();

  const card = footprint(page, 'a');
  const path = edge.locator('path[id]');
  const zoom = () => path.evaluate((svg: SVGPathElement) => svg.getScreenCTM()!.a);
  const zoomOut = page.getByRole('button', { name: '缩小', exact: true });
  for (let step = 0; step < 5 && await zoom() > 1.15; step++) await zoomOut.click();
  const measure = async () => {
    const [captionBox, cardBox, scale] = await Promise.all([caption.boundingBox(), card.boundingBox(), zoom()]);
    if (!captionBox || !cardBox) throw new Error('Expected rendered caption and entity footprints');
    return { captionHeight: captionBox.height, cardHeight: cardBox.height, scale };
  };

  await expect(node(page, 'a')).toHaveAttribute('data-lod', 'full');
  await expect(card.getByText('登记方')).toBeVisible();
  const normal = await measure();
  expect(normal.scale).toBeGreaterThanOrEqual(0.92);
  expect(normal.scale).toBeLessThanOrEqual(1.15);

  for (let step = 0; step < 3; step++) await zoomOut.click();
  await expect(card.getByText('登记方')).toBeVisible();
  const overview = await measure();
  expect(overview.scale).toBeGreaterThan(0.35);
  expect(overview.cardHeight / normal.cardHeight).toBeLessThan(0.65);
  expect.soft(overview.captionHeight / normal.captionHeight).toBeCloseTo(overview.cardHeight / normal.cardHeight, 2);
  expect.soft(overview.captionHeight / overview.cardHeight).toBeCloseTo(20 / 48, 2);
  expect.soft(normal.captionHeight / normal.scale).toBeCloseTo(20, 1);
  expect(normal.cardHeight / normal.scale).toBeCloseTo(48, 1);

  for (let step = 0; step < 4; step++) await zoomOut.click();
  await expect(node(page, 'a')).toHaveAttribute('data-lod', 'dot');
  const glyph = await measure();
  expect(glyph.scale).toBeLessThan(0.35);
  expect(glyph.captionHeight / normal.captionHeight).toBeCloseTo(glyph.scale / normal.scale, 2);
});

test('[F2][09] emphasizes a selected neighborhood and hovered relation while preserving readable compact names', async ({ page }, testInfo) => {
  const hub = entity('hub', '港口联合核查与物流登记协调工作组', 'Organization');
  const entities = [hub, entity('a', '到港登记', 'Event'), entity('b', '海关办公室', 'Location'),
    entity('c', '运输台账', 'Object'), entity('d', '报关专员', 'Person')];
  const relations = [
    { ...makeLink('hub-a', 'hub', 'a', 'PARTICIPATED_IN'), has_open_conflict: true, verification_state: 'verified' as const },
    { ...makeLink('hub-b', 'hub', 'b', 'LOCATED_AT', startTs - 60_000), invalid_at_ts: startTs },
    { ...makeLink('hub-c', 'c', 'hub', 'RELATED_TO'), verification_state: 'refuted' as const },
    makeLink('other', 'c', 'd', 'RELATED_TO'),
  ];
  await mockSnapshot(page, controlledGraph(entities, relations, {
    hub: { x: 0, y: 130 }, a: { x: 270, y: 0 }, b: { x: 270, y: 130 }, c: { x: 270, y: 260 }, d: { x: 515, y: 260 },
  }));
  await openCanvas(page);
  for (const style of styles) {
    for (const theme of themes) {
      await setAppearance(page, style, theme);
      await expect(node(page, hub.id)).toHaveAttribute('data-lod', 'full');
      await expect(relationEdge(page, 'hub-a')).toHaveAttribute('data-routing', 'avoid');
      await page.screenshot({ path: testInfo.outputPath(`workbench-${style}-${theme[0]}-1440x900.png`) });
    }
  }
  await setAppearance(page, styles[0], themes[0]);
  const incident = relationEdge(page, 'hub-a');
  const unrelated = relationEdge(page, 'other');
  const conflict = incident.locator('.vt-relation-conflict');
  await expect(conflict).toHaveCSS('animation-name', 'none');
  await expect(conflict).toHaveCSS('filter', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(conflict).toHaveCSS('animation-name', 'vt-dispute-pulse');
  await page.emulateMedia({ reducedMotion: 'reduce' });

  await footprint(page, hub.id).click();
  await expect(node(page, hub.id)).toHaveAttribute('data-focus', 'focus');
  for (const id of ['hub-a', 'hub-b', 'hub-c']) {
    await expect(relationEdge(page, id)).toHaveAttribute('data-focus', 'neighbor');
    await expect(relationEdge(page, id)).toHaveCSS('opacity', '1');
  }
  await expect(unrelated).toHaveAttribute('data-focus', 'muted');
  await expect(unrelated).toHaveCSS('opacity', '0.25');
  await expect(node(page, 'a')).toHaveAttribute('data-focus', 'neighbor');
  await expect(footprint(page, 'd')).toHaveCSS('opacity', '0.35');
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('selected-hub-1440x900.png') });

  const core = incident.locator('path[id]');
  await expect(core).toHaveCSS('stroke-width', '2px');
  const point = await screenPoint(core, 0.5);
  await page.mouse.move(point.x, point.y);
  await expect(incident).toHaveAttribute('data-hovered', 'true');
  await expect(core).toHaveCSS('stroke-width', '3.5px');
  await expect(node(page, hub.id)).toHaveAttribute('data-relation-endpoint', 'true');
  await expect(node(page, 'a')).toHaveAttribute('data-relation-endpoint', 'true');
  await expect(node(page, 'b')).not.toHaveAttribute('data-relation-endpoint', 'true');
  const edgeLayer = (id: string) => canvas(page).locator('.react-flow__edges > svg')
    .filter({ has: page.getByTestId(`relation-edge-${id}`) });
  await expect(edgeLayer('hub-a')).toHaveCSS('z-index', '2000');
  await expect(edgeLayer('other')).toHaveCSS('opacity', '0.55');
  await page.mouse.move(1, 1);
  await expect(core).toHaveCSS('stroke-width', '2px');

  const zoomOut = page.getByRole('button', { name: '缩小', exact: true });
  for (let step = 0; step < 12 && (await node(page, hub.id).getAttribute('data-lod')) !== 'compact'; step++) {
    await zoomOut.click();
  }
  await expect(node(page, hub.id)).toHaveAttribute('data-lod', 'compact');
  await expect(node(page, hub.id)).toHaveAttribute('title', hub.name);
  await expect(canvas(page).getByRole('group', { name: hub.name, exact: true })).toBeAttached();
  const name = footprint(page, hub.id).locator('.vt-entity-name');
  await expect(name).toHaveCSS('text-overflow', 'ellipsis');
  expect(await name.evaluate(el => el.scrollWidth)).toBeGreaterThan(await name.evaluate(el => el.clientWidth));
  expect((await footprint(page, hub.id).evaluate(el => (el as HTMLElement).offsetWidth))).toBeLessThanOrEqual(140);
});

test('[F2][M2] captures a caption-free dense graph across styles, themes and widths', async ({ page }, testInfo) => {
  const graph = denseGraph(36, 100);
  await mockSnapshot(page, graph);
  await openCanvas(page);
  await page.getByTestId('timeline-drawer-toggle').click();
  const counts = page.getByTestId('timeline-counts');
  const initialCounts = await counts.innerText();
  const unexpectedCaptions: { view: string; count: number }[] = [];

  for (const [size, width] of [['desktop', 1440], ['narrow', 640]] as const) {
    await page.setViewportSize({ width, height: 900 });
    for (const style of styles) {
      for (const theme of themes) {
        await setAppearance(page, style, theme);
        await expect(counts).toHaveText(initialCounts);
        await expect(canvas(page).getByTestId(/^entity-node-/)).toHaveCount(graph.entities.length);
        await expect(canvas(page).locator('[data-testid^="relation-edge-"] path[id]')).toHaveCount(graph.relations.length);
        await expect(canvas(page).getByTestId('relation-edge-dense-0')).toHaveAttribute('data-verification-state', 'unverified');
        await expect(canvas(page).getByTestId('relation-edge-dense-0').locator('path[id]')).toHaveAttribute('stroke-dasharray', '5 4');
        const view = `${size}-${style}-${theme[0]}`;
        await page.screenshot({ path: testInfo.outputPath(`${view}.png`) });
        const count = await edgeLabels(page).count();
        if (count) unexpectedCaptions.push({ view, count });
      }
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await fit(page);
  const zoomIn = page.getByRole('button', { name: '放大', exact: true });
  for (let i = 0; i < 8; i++) await zoomIn.click();
  await expect(node(page, graph.entities[0].id)).toHaveAttribute('data-lod', 'full');
  const count = await edgeLabels(page).count();
  if (count) unexpectedCaptions.push({ view: 'detail zoom', count });
  expect(unexpectedCaptions).toEqual([]);
});

function percentile(samples: number[], ratio: number) {
  const sorted = [...samples].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(sorted.length * ratio) - 1].toFixed(2));
}

// Run with VERITRACE_CANVAS_PERF=1 pnpm e2e e2e/canvas-readability.spec.ts -g diagnostic --trace off.
// The reference-scale frame budget is enforced only in the opt-in production run.
let snapshotServer: Server | undefined;
let productionServer: Awaited<ReturnType<typeof serveBuiltCanvas>> | undefined;
test.afterEach(async ({ page }) => {
  if (productionServer) {
    const server = productionServer;
    productionServer = undefined;
    await page.goto('about:blank');
    await server.close();
  }
  if (snapshotServer) {
    const server = snapshotServer;
    snapshotServer = undefined;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

for (const [entityCount, relationCount] of [[300, 1_000], [600, 2_000]]) {
  test(`[F2][F3][M2] production diagnostic for ${entityCount} entities and ${relationCount} relations`, async ({ page, browser, baseURL }) => {
    test.skip(process.env.VERITRACE_CANVAS_PERF !== '1', 'Opt-in local performance measurement');
    test.setTimeout(60_000);
    productionServer = await serveBuiltCanvas(baseURL!);
    const workerTransactions = await captureRoutingTransactions(page);
    // Keep the time span under two hours so dragging visits enough minute ticks.
    const relationIntervalMs = 6_000_000 / relationCount;
    const graph = denseGraph(entityCount, relationCount, relationIntervalMs);
    const snapshot = await prepareSnapshot(page, graph);
    const body = gzipSync(JSON.stringify(snapshot));
    // The browser decodes gzip on a real HTTP response. Playwright's route.fulfill supplies a decoded body.
    const server = createServer((_request, response) => {
      response.writeHead(200, {
        'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': body.length,
        'Access-Control-Allow-Origin': '*', 'Timing-Allow-Origin': '*',
      });
      response.end(body);
    });
    await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
    snapshotServer = server;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected an IPv4 snapshot endpoint');
    await page.route(`**${snapshotUrl}`, (route) => route.continue({ url: `http://127.0.0.1:${address.port}${snapshotUrl}` }));
    await page.goto(productionServer.url + caseUrl, { waitUntil: 'commit' });
    const ready = await page.waitForFunction(({ url, lastNode, lastRelation }) => {
      const request = performance.getEntriesByName(new URL(url, location.href).href, 'resource')[0];
      const finalNode = document.querySelector(`[data-testid="entity-node-${lastNode}"]`);
      const finalPath = document.querySelector<SVGPathElement>(`[data-testid="relation-edge-${lastRelation}"] path[id]`);
      const slider = document.querySelector<HTMLInputElement>('[data-testid="timeline-slider"]');
      if (!request || !finalNode?.getBoundingClientRect().width || !finalPath?.getTotalLength() || slider?.disabled !== false) {
        return false;
      }
      return performance.now() - request.startTime;
    }, { url: snapshotUrl, lastNode: graph.entities.at(-1)!.id, lastRelation: graph.relations.at(-1)!.id });
    const elapsed = await ready.jsonValue();
    if (typeof elapsed !== 'number') throw new Error('Expected a snapshot readiness timestamp');
    const snapshotStartMs = Number(elapsed.toFixed(2));

    await page.getByTestId('timeline-drawer-toggle').click();
    const counts = page.getByTestId('timeline-counts');
    const initialCounts = `实体 ${entityCount}/${entityCount} · 关系 ${relationCount}/${relationCount}`;
    await expect(counts).toHaveText(initialCounts);
    await fit(page);
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame);
    });
    await expect(canvas(page).locator('.react-flow')).toHaveAttribute('data-lod', 'dot');
    const expectedRoutes = graph.relations.length;
    const routed = await page.waitForFunction((url) => {
      const request = performance.getEntriesByName(new URL(url, location.href).href, 'resource')[0];
      const status = document.querySelector('[data-canvas-routing]')?.getAttribute('data-canvas-routing');
      return request && (status === 'ready' || status === 'degraded') &&
        { status, elapsed: performance.now() - request.startTime };
    }, snapshotUrl, { timeout: 15_000 });
    const readiness = await routed.jsonValue();
    if (!readiness) throw new Error('Expected a terminal routing state');
    const routingReadyMs = Number(readiness.elapsed.toFixed(2));
    const workerRoutes = canvas(page).locator('[data-routing="avoid"]');
    if (entityCount === 300) await expect(workerRoutes).toHaveCount(expectedRoutes);
    const initialRoutedEdges = await workerRoutes.count();
    const submitted = await workerTransactions();
    expect(submitted.length).toBeGreaterThan(0);

    const slider = page.getByTestId('timeline-slider');
    const box = await slider.boundingBox();
    if (!box) throw new Error('Expected a visible timeline slider');
    const y = box.y + box.height / 2;
    const initialTs = await slider.inputValue();
    const apiCalls: string[] = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/v1/')) apiCalls.push(pathname);
    });

    const measure = await slider.evaluateHandle((input: HTMLInputElement) => {
      let frame = 0;
      let previous: number | undefined;
      const frames: number[] = [];
      const inputs = new Set<string>();
      const recordInput = () => inputs.add(input.value);
      const recordFrame = (time: number) => {
        if (previous !== undefined) frames.push(time - previous);
        previous = time;
        frame = requestAnimationFrame(recordFrame);
      };
      return {
        start() {
          input.addEventListener('input', recordInput);
          frame = requestAnimationFrame(recordFrame);
        },
        stop() {
          input.removeEventListener('input', recordInput);
          cancelAnimationFrame(frame);
          return { frames, inputs: inputs.size };
        },
      };
    });
    await page.mouse.move(box.x + box.width * 0.9, y);
    await page.mouse.down();
    await measure.evaluate((sample) => sample.start());
    try {
      for (let step = 0; step < 120; step++) {
        const ratio = 0.2 + Math.abs(step - 79) * 0.7 / 79;
        await page.mouse.move(box.x + box.width * ratio, y);
        await page.evaluate(() => new Promise(requestAnimationFrame));
      }
    } finally {
      await page.mouse.up();
    }
    const drag = await measure.evaluate((sample) => sample.stop());
    await measure.dispose();
    expect(drag.frames.length).toBeGreaterThanOrEqual(100);
    expect(drag.inputs).toBeGreaterThan(40);
    await expect(slider).not.toHaveValue(initialTs);
    await expect(counts).not.toHaveText(initialCounts);
    expect(apiCalls).toEqual([]);

    const visibilityMs = [];
    const pathMs = [];
    const latestTs = graph.relations.at(-1)!.display_valid_at_ts;
    for (let attempt = 0; attempt < 60; attempt++) {
      const now = performance.now();
      const evaluated = computeVisibleGraph(snapshot, latestTs - attempt * relationIntervalMs, DEFAULT_CANVAS_FILTERS);
      const evaluatedAt = performance.now();
      const path = findShortestPath(snapshot, 'entity-0', 'entity-10', latestTs, DEFAULT_CANVAS_FILTERS.entityTypes);
      const foundAt = performance.now();
      expect(evaluated.relationState.size).toBe(relationCount);
      expect(path.found).toBe(true);
      if (attempt >= 10) {
        visibilityMs.push(evaluatedAt - now);
        pathMs.push(foundAt - evaluatedAt);
      }
    }

    const renderedEdges = canvas(page).locator('[data-routing]');
    // Allow the post-release debounce to remove the retained DOM wrappers.
    await expect(canvas(page).locator('[data-time-hidden]')).toHaveCount(0);
    await expect.poll(() => renderedEdges.count()).toBeLessThan(expectedRoutes);
    const routedEdges = await workerRoutes.count();
    const renderedCount = await renderedEdges.count();
    expect(renderedCount).toBeGreaterThan(0);
    expect(renderedCount).toBeLessThan(expectedRoutes);
    if (entityCount === 300) expect(routedEdges).toBe(renderedCount);
    expect(await workerTransactions()).toEqual(submitted);
    const dragFrameP95Ms = percentile(drag.frames, 0.95);
    const visibilityP95Ms = percentile(visibilityMs, 0.95);
    const pathP95Ms = percentile(pathMs, 0.95);
    console.log(JSON.stringify({
      chromium: browser.version(), node: process.version, arch: process.arch, platform: process.platform,
      viewport: page.viewportSize(), entities: graph.entities.length, relations: graph.relations.length, compressedBytes: body.length,
      snapshotStartMs, routingReadyMs, routingStatus: readiness.status,
      dragFrames: drag.frames.length, dragInputs: drag.inputs, dragFrameP95Ms,
      visibilityP95Ms, pathP95Ms,
      initialRoutedEdges, routedEdges, renderedEdges: renderedCount,
    }));
    if (entityCount === 300) {
      expect(dragFrameP95Ms).toBeLessThanOrEqual(18);
      expect(visibilityP95Ms).toBeLessThanOrEqual(2);
      expect(pathP95Ms).toBeLessThanOrEqual(50);
    }
  });
}
import { inspector as inspectorCopy } from '../src/i18n/zh-CN/inspector';
