import { inspectorBack, inspectorForward } from './inspectorNav';
import { expect, test, type Page } from '@playwright/test';
import type { CaseLayoutState, PatchLayoutRequest, Snapshot, UndoLayoutRequest } from '../src/api/types';
import { UI_STORAGE_KEY } from '../src/store/persistence/preferences';
import { serveBuiltCanvas } from './productionCanvas';
import { detail, entity, graphSnapshot, mockGraph, relation, relationRow } from './liveGraph';

const casePath = '/cases/scenario-a-nvidia';
const api = `**/api/v1${casePath}`;
const start = Date.UTC(2025, 0, 1);
const later = Date.UTC(2025, 0, 8);
const graph = (page: Page) => page.getByTestId('graph-canvas');
const dock = (page: Page) => graph(page).getByTestId('canvas-controls');
const node = (page: Page, id: string) => graph(page).getByTestId(`entity-node-${id}`);
const button = (page: Page, name: string) => dock(page).getByRole('button', { name, exact: true });
const pane = (page: Page) => graph(page).locator('.react-flow__pane');
const selectionRect = (page: Page) => graph(page).locator('.react-flow__nodesselection-rect');
const pathBanner = (page: Page) => graph(page).getByTestId('path-active-banner');
const inspector = (page: Page) => page.getByRole('complementary', { name: '检查器面板' });

function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

for (const theme of ['light', 'dark']) {
  test(`[F2][09] keeps all detail header actions in one row in ${theme} mode`, async ({ page }, testInfo) => {
    await page.addInitScript(({ key, themeMode }) => localStorage.setItem(key, JSON.stringify({ themeMode })),
      { key: UI_STORAGE_KEY, themeMode: theme });
    const snapshot = graphSnapshot();
    await mockGraph(page, snapshot, { fixture: true });
    await page.goto('/cases/' + snapshot.case.id);
    await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', theme);
    await node(page, 'a').click();
    await node(page, 'b').click();
    const back = inspectorBack(page);
    await back.press('Enter');
    await expect(back).toBeFocused();
    await expect(back).toHaveAttribute('title', snapshot.case.name);
    await expect(inspectorForward(page)).toHaveAttribute('title', snapshot.entities[1].name);

    const panel = inspector(page);
    const resize = panel.getByRole('separator', { name: '调整检查器宽度' });
    const header = panel.locator('.vt-detail-pane > header');
    const heading = header.getByRole('heading', { name: '实体详情', level: 2, exact: true });
    const locate = header.getByRole('button', { name: '定位', exact: true });
    const close = header.getByRole('button', { name: '关闭详情', exact: true });
    await expect(locate).toHaveAttribute('title', '定位画布');

    for (const [viewport, width] of [[1440, 360], [1440, 220], [900, 180], [375, 75]]) {
      await page.setViewportSize({ width: viewport, height: 900 });
      if (width !== 360) {
        await expect(resize).toHaveAttribute('aria-valuemin', String(width));
        await resize.press('Home');
      }
      await expect(resize).toHaveAttribute('aria-valuenow', String(width));
      await expect(panel).toHaveCSS('width', `${width}px`);
      await expect(heading).toBeVisible();
      for (const action of [back, inspectorForward(page), locate]) {
        await expect(action).toBeEnabled();
        if (width === 360) await expect(action.locator('span')).toBeVisible();
        else await expect(action.locator('span')).toBeHidden();
      }
      await resize.press('Tab');
      await expect(back).toBeFocused();
      await expect(back).toHaveCSS('outline-width', '2px');

      const { bounds, titleFits, colors } = await header.evaluate(el => {
        const title = el.querySelector('h2')!;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d', { willReadFrequently: true })!;
        const rgb = (color: string) => {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
        };
        const controls = [...el.querySelectorAll('button')];
        return {
          bounds: [el, title, ...controls].map(item => item.getBoundingClientRect().toJSON()),
          titleFits: title.scrollWidth <= title.clientWidth,
          colors: {
            surface: rgb(getComputedStyle(el).backgroundColor),
            title: rgb(getComputedStyle(title).color),
            controls: controls.map(control => rgb(getComputedStyle(control).color)),
            focus: rgb(getComputedStyle(controls[0]).outlineColor),
          },
        };
      });
      const [row, title, ...actions] = bounds;
      expect(actions).toHaveLength(4);
      if (width >= 180) expect(titleFits).toBe(true);
      let right = title.right;
      for (const action of actions) {
        expect(action.left).toBeGreaterThanOrEqual(right - 0.5);
        expect(action.right).toBeLessThanOrEqual(row.right);
        expect(Math.abs((action.top + action.bottom) / 2 - (title.top + title.bottom) / 2)).toBeLessThan(1);
        if (width >= 180) expect(action.width).toBeGreaterThanOrEqual(24);
        right = action.right;
      }
      expect((await close.boundingBox())!.x).toBe(actions[3].left);
      const contrast = (foreground: number[]) => {
        const a = luminance(foreground) + 0.05;
        const b = luminance(colors.surface) + 0.05;
        return Math.max(a, b) / Math.min(a, b);
      };
      expect(contrast(colors.title)).toBeGreaterThanOrEqual(4.5);
      for (const color of colors.controls) expect(contrast(color)).toBeGreaterThanOrEqual(width === 360 ? 4.5 : 3);
      expect(contrast(colors.focus)).toBeGreaterThanOrEqual(3);
      if (width === 180 || width === 360) await header.screenshot({ path: testInfo.outputPath(`detail-header-${theme}-${width}.png`) });
    }

    await locate.press('Enter');
    await expect(locate).toBeFocused();
    await close.press('Enter');
    await expect(page.getByTestId('rail-detail-toggle')).toBeFocused();
    await expect(header).toBeHidden();
  });
}

test('[F1][F2][09] opens source import from the toolbar on a writable empty canvas', async ({ page }) => {
  const snapshot = { ...graphSnapshot(), entities: [], layout: { version: 1, positions: {} } };
  await mockGraph(page, snapshot);
  await page.goto('/cases/' + snapshot.case.id);
  const empty = graph(page).getByTestId('graph-empty-state');
  await expect(empty.getByText('暂无信源', { exact: true })).toBeVisible();
  await expect(empty.getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(导入|导入信源)$/ })).toHaveCount(0);
  await button(page, '添加').press('Enter');
  const source = button(page, '信源');
  await expect(source).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: '添加信源', exact: true });
  await expect(dialog).toHaveCount(1);
  await expect(dialog).toBeVisible();
});

test('[F2] fixture canvas cards stay non-draggable', async ({ page }) => {
  const snapshot = graphSnapshot();
  await mockGraph(page, snapshot, { fixture: true });
  await page.goto('/cases/' + snapshot.case.id);
  await expect(node(page, 'a')).toBeVisible();
  await expect(graph(page).locator('.react-flow__node.draggable')).toHaveCount(0);
});

test('[F2][F3] applies a range consistently to canvas, browser, inspector and selection actions', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const snapshot = graphSnapshot();
  const rangeStart = Date.UTC(2025, 0, 2, 8);
  const futureStart = Date.UTC(2025, 0, 4, 8);
  snapshot.relations = [
    relation('carry', 'a', 'b', '既有交接安排'),
    relation('new', 'b', 'c', '新增交接安排', { display_valid_at_ts: rangeStart, valid_at_ts: rangeStart }),
    relation('closed', 'a', 'c', '已结束交接安排', { invalid_at_ts: rangeStart }),
    relation('future', 'a', 'c', '后续交接安排', { display_valid_at_ts: futureStart, valid_at_ts: futureStart }),
  ];
  await mockGraph(page, snapshot);
  await page.goto('/cases/' + snapshot.case.id);
  await page.getByTestId('timeline-drawer-toggle').click();
  const trigger = page.getByTestId('timeline-range-trigger');
  const popover = page.getByRole('dialog', { name: '起止范围' });
  const mode = popover.getByRole('checkbox', { name: '只看范围内新增' });
  const apply = popover.getByRole('button', { name: '应用范围' });
  await trigger.click();
  await expect(mode).not.toBeChecked();
  await popover.getByRole('button', { name: '开始时间', exact: true }).click();
  const calendar = popover.getByRole('dialog', { name: '开始时间' });
  await calendar.getByRole('button', { name: '2025-01-02', exact: true }).click();
  await calendar.getByRole('button', { name: '确定', exact: true }).click();
  await popover.getByRole('button', { name: '+1天', exact: true }).click();
  await apply.click();

  const edge = graph(page).getByTestId('relation-edge-carry');
  const counts = page.getByTestId('timeline-counts');
  const warning = detail(page).getByText('当前关系筛选条件下不显示此关系');
  await expect(counts).toContainText('关系 2/4');
  await expect(edge).toBeAttached();
  await expect(graph(page).getByTestId('relation-edge-closed')).toHaveCount(0);
  await expect(graph(page).getByTestId('relation-edge-future')).toHaveCount(0);
  await page.getByRole('searchbox').fill('既有交接安排');
  await relationRow(page, 'carry').click();
  await expect(detail(page).getByRole('heading', { name: '既有交接安排', exact: true })).toBeVisible();
  await expect(warning).toHaveCount(0);
  await expect(button(page, '删除')).toBeEnabled();

  await trigger.click();
  await mode.check();
  await apply.click();
  await expect(counts).toContainText('关系 1/4');
  await expect(edge).toHaveCount(0);
  await expect(relationRow(page, 'carry')).toHaveCount(0);
  await expect(warning).toBeVisible();
  await expect(button(page, '删除')).toBeDisabled();

  await page.getByTestId('timeline-range-reset').click();
  await expect(edge).toBeAttached();
  await expect(relationRow(page, 'carry')).toBeVisible();
  await expect(warning).toHaveCount(0);
  await expect(button(page, '删除')).toBeEnabled();
});

async function keepExtremeCanvasWidth(page: Page) {
  // Preserve the 169 px canvas at 375 px with the responsive object-browser drawer off-stage.
  await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({
    rightPanelOpen: true, sidebarWidths: { right: 166 },
  })), UI_STORAGE_KEY);
}

const originalPositions = {
  a: { x: 0, y: 0 }, b: { x: 230, y: 100 }, c: { x: 430, y: 210 }, d: { x: 60, y: 310 },
};
const names = { a: '甲公司', b: '乙研究与工程中心', c: '丙机构', d: '未来机构' };

type EntityTimes = Partial<Pick<Snapshot['entities'][number], 'first_seen_ts' | 'first_seen_override_ts'>>;

async function openCase(page: Page, url = casePath, { positions = originalPositions, hiddenEntity, sources = [], entityTimes, sample = false }: {
  positions?: CaseLayoutState['positions']; hiddenEntity?: keyof typeof names; sources?: Snapshot['sources'];
  entityTimes?: Partial<Record<keyof typeof names, EntityTimes>>; sample?: boolean;
} = {}) {
  const response = await page.request.get(`/api/v1${casePath}/snapshot`);
  expect(response.ok()).toBe(true);
  const fixture: Snapshot = await response.json();
  // The fixture's long-lived event stream advertises this revision.
  const snapshotVersion = fixture.version;
  let layout: CaseLayoutState = { version: 3, positions, undo_decision_id: null };
  let before: CaseLayoutState | null = null;
  const writes: PatchLayoutRequest[] = [];
  const undos: UndoLayoutRequest[] = [];
  await page.route('**/api/v1/health', (route) =>
    route.fulfill({ json: { status: 'ok', app_mode: 'live', auth_required: false } }));
  await page.route(`${api}/snapshot`, (route) => route.fulfill({ json: {
    ...fixture, version: snapshotVersion, entities: (Object.keys(names) as (keyof typeof names)[])
      .map(id => entity(id, names[id], { type: 'Organization', first_seen_ts: id === 'd' ? later : start,
        hidden: id === hiddenEntity, ...entityTimes?.[id] })),
    relations: [relation('ab', 'a', 'b', '合作 ab', { valid_at_ts: start, display_valid_at_ts: start }),
      relation('bc', 'b', 'c', '合作 bc', { valid_at_ts: start, display_valid_at_ts: start })],
    sources, reviews: [],
    case: { ...fixture.case, read_only: sample, is_sample: sample },
    layout: { version: layout.version, positions: layout.positions },
  } satisfies Snapshot }));
  await page.route(`${api}/sources`, (route) => route.fulfill({ json: sources }));
  await page.route(`${api}/layout`, (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: layout });
    expect(route.request().method()).toBe('PATCH');
    const patch: PatchLayoutRequest = route.request().postDataJSON();
    expect(patch.layout_version).toBe(layout.version);
    expect(patch.snapshot_version).toBe(snapshotVersion);
    writes.push(patch);
    before = layout;
    layout = { version: layout.version + 1, undo_decision_id: `decision-${layout.version + 1}`,
      positions: { ...layout.positions, ...patch.positions } };
    return route.fulfill({ json: layout });
  });
  await page.route(`${api}/layout/undo`, (route) => {
    expect(route.request().method()).toBe('POST');
    const undo: UndoLayoutRequest = route.request().postDataJSON();
    expect(undo).toEqual({ layout_version: layout.version, decision_id: layout.undo_decision_id });
    expect(before).not.toBeNull();
    undos.push(undo);
    layout = { version: layout.version + 1, positions: before!.positions, undo_decision_id: null };
    return route.fulfill({ json: layout });
  });
  await page.route('**/api/v1/**/agent/sessions', route => route.fulfill({ json: [] }));
  await page.goto(url);
  await expect(node(page, 'a')).toBeVisible();
  return { writes, undos, snapshotVersion, positions: () => layout.positions };
}

async function select(page: Page, ids: string[]) {
  for (const [index, id] of ids.entries()) {
    await node(page, id).click({ modifiers: index ? ['Shift'] : [] });
  }
  await expect(dock(page).getByTestId('selection-toolbar').getByText(`已选 ${ids.length}`, { exact: true }))
    .toHaveAttribute('title', `已选 ${ids.length} 个实体`);
}

async function boxSelectPair(page: Page) {
  await button(page, '适配视图').click();
  await page.keyboard.press('v');
  await expect(dock(page)).toHaveAttribute('data-canvas-mode', 'select');
  const start = () => node(page, 'a').evaluate(el => {
    const { right, top } = el.getBoundingClientRect();
    return { x: right - 5, y: top - 10 };
  });
  await expect.poll(async () => page.evaluate(({ x, y }) =>
    document.elementFromPoint(x, y)?.getAttribute('class'), await start())).toMatch(/^react-flow__pane\b/);
  const { x, y } = await start();
  const b = (await node(page, 'b').boundingBox())!;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width + 7, b.y + b.height + 7, { steps: 12 });
  await page.mouse.up();
  await expect(node(page, 'a')).toHaveAttribute('data-selected', 'true');
  await expect(node(page, 'b')).toHaveAttribute('data-selected', 'true');
  await expect(node(page, 'c')).toHaveAttribute('data-selected', 'false');
  await expect(selectionRect(page)).toBeVisible();
}

const flowNode = (page: Page, id: string) => graph(page).getByTestId(`rf__node-${id}`);
const position = (page: Page, id: string) => flowNode(page, id).evaluate((el) => {
  const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform);
  return { x: matrix.m41, y: matrix.m42 };
});
const camera = (page: Page) => graph(page).locator('.react-flow__viewport').evaluate((el) => el.style.transform);

test.describe('[F2][F3][F5][M2] canvas commands', () => {
  test.use({ reducedMotion: 'reduce' });

  test('plain canvas clicks replace and clear ordinary Shift selection', async ({ page }) => {
    const { writes } = await openCase(page);
    const toolbar = page.getByRole('group', { name: '画布工具' });
    const action = (name: string) => toolbar.getByRole('button', { name, exact: true });
    for (const [name, hint] of [
      ['隐藏', '请先选中画布上的实体或关系以隐藏'],
      ['合并', '请在画布上仅选择 2 个及以上同类型实体'],
      ['路径', '请先选中画布上 2 个实体以查找关联路径'],
      ['删除', '请先选中画布上的实体或关系以永久删除'],
    ]) {
      await expect(action(name)).toBeVisible();
      await expect(action(name)).toBeDisabled();
      await expect(action(name)).toHaveAccessibleDescription(hint);
    }
    await select(page, ['a', 'b']);
    await expect(action('合并')).toBeEnabled();
    await expect(action('隐藏')).toBeEnabled();
    await expect(action('删除')).toBeEnabled();
    await node(page, 'c').click();
    await expect(node(page, 'a')).toHaveAttribute('data-selected', 'false');
    await expect(node(page, 'b')).toHaveAttribute('data-selected', 'false');
    await expect(node(page, 'c')).toHaveAttribute('data-selected', 'true');
    await pane(page).click({ position: { x: 8, y: 8 } });
    await expect(node(page, 'c')).toHaveAttribute('data-selected', 'false');
    expect(writes).toHaveLength(0);
  });

  test('[F2][F3][F4][F5] checks the whole selection after scrubbing and rejects mixed conflict actions', async ({ page }) => {
    await openCase(page);
    const slider = page.getByTestId('timeline-slider');
    await slider.press('End');
    await button(page, '适配视图').click();
    await select(page, ['a', 'd']);
    await slider.press('Home');
    await expect(node(page, 'd')).toHaveCount(0);
    for (const name of ['隐藏', '合并', '删除']) {
      const action = button(page, name);
      await expect.soft(action).toBeDisabled({ timeout: 1000 });
      await expect.soft(action).toHaveAccessibleDescription('有选中项已不在当前画布，请重新选择或调整筛选', { timeout: 1000 });
    }
    await expect(button(page, '路径')).toBeEnabled();
    await button(page, '路径').click();
    await expect(pathBanner(page)).toContainText('当前条件下未找到路径');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '关闭详情' }).click();
    await page.keyboard.press('p');
    await expect(pathBanner(page)).toHaveCount(0);
    await expect(inspector(page)).toHaveCount(0);

    await node(page, 'a').click();
    for (const id of ['ab', 'bc']) {
      const edge = graph(page).getByTestId(`rf__edge-${id}`);
      await edge.press('Shift+Enter');
    }
    await expect(dock(page).getByText('已选 3', { exact: true })).toHaveAttribute('title', '已选 1 个实体、2 条关系');
    await expect(button(page, '冲突')).toBeDisabled();
    await expect(button(page, '冲突')).toHaveAccessibleDescription('请取消选择实体，仅保留要检查或标记的关系');
  });

  test('[F2][F3][F4] validates the canvas selection at the playing cursor', async ({ page }) => {
    const { snapshotVersion } = await openCase(page);
    const checks: unknown[] = [];
    await page.route(`${api}/relations/ab/check-conflicts`, route => {
      checks.push(route.request().postDataJSON());
      return route.fulfill({ json: { version: snapshotVersion, created_review_ids: [], existing_review_ids: [] } });
    });
    await page.getByTestId('timeline-slider').press('End');
    await button(page, '适配视图').click();
    await node(page, 'd').click();
    const play = page.getByRole('button', { name: '播放', exact: true });
    await play.click();
    await expect(node(page, 'd').locator('xpath=ancestor::*[@data-time-hidden]')).toHaveCount(1);
    await expect.soft(button(page, '删除')).toBeDisabled({ timeout: 1_000 });
    await graph(page).getByTestId('rf__edge-ab').press('Enter');
    await expect(button(page, '冲突')).toBeEnabled();
    await button(page, '冲突').click();
    await expect.poll(() => checks, { timeout: 2_000 }).toEqual([{ version: snapshotVersion }]);
    await expect(page.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
  });

  test('[F2][F4][09] a blank pane click returns from source details to the case overview', async ({ page }) => {
    const title = '联络记录';
    const notes = '调度中心提交的工作记录';
    await openCase(page, casePath, { sources: [{
      id: 'src-1', kind: 'document', title, notes, source_type: 'manual', reliability_tier: 2,
      synthetic: false, reference_time_ts: start, status: 'committed',
      current_chunk: 1, chunk_count: 1,
    }] });
    const panel = inspector(page);
    const context = panel.locator('.vt-detail-pane > header').getByRole('heading', { level: 2 });
    await expect(context).toHaveText('案件概况');
    const contextLeft = (await context.boundingBox())!.x;
    const browser = page.getByRole('complementary', { name: '对象浏览器' });
    await browser.getByRole('button', { name: '文档 1', exact: true }).click();
    const row = browser.getByRole('button', { name: title + ' T2', exact: true });
    await row.click();
    const detail = panel.getByRole('region', { name: '详情' });
    const sourceHeading = detail.getByRole('heading', { name: title, exact: true });
    const sourceNotes = detail.getByText(notes, { exact: true });
    await expect(sourceHeading).toBeVisible();
    await expect(sourceNotes).toBeVisible();
    await expect(row).toHaveAttribute('aria-pressed', 'true');
    await expect(context).toHaveText('信源详情');
    expect((await context.boundingBox())!.x).toBe(contextLeft);

    await pane(page).click({ position: { x: 8, y: 8 } });
    await expect(context).toHaveText('案件概况');
    await expect(sourceHeading).toHaveCount(0);
    await expect(sourceNotes).toHaveCount(0);
    await expect(row).toHaveAttribute('aria-pressed', 'false');

    await inspectorBack(page).click();
    await expect(sourceHeading).toBeVisible();
    await expect(sourceNotes).toBeVisible();
    await expect(row).toHaveAttribute('aria-pressed', 'true');
    expect((await context.boundingBox())!.x).toBe(contextLeft);

    await page.getByTestId('rail-analysis-toggle').click();
    const analysis = page.getByRole('region', { name: 'AI 分析' });
    await expect(analysis).toBeVisible();
    await expect(detail).toBeHidden();
    await pane(page).click({ position: { x: 8, y: 8 } });
    await expect(analysis).toBeVisible();
    await expect(row).toHaveAttribute('aria-pressed', 'false');
    await page.getByTestId('rail-detail-toggle').click();
    await expect(context).toHaveText('案件概况');
  });

  test('a blank pane click exits a path started from the canvas dock in an official read-only sample', async ({ page }) => {
    await openCase(page, casePath, { hiddenEntity: 'b', sample: true });
    const writes: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/v1/') && !['GET', 'HEAD'].includes(request.method())) {
        writes.push(`${request.method()} ${request.url()}`);
      }
    });
    await expect(button(page, '添加')).toHaveCount(0);
    await expect(node(page, 'b')).toHaveAttribute('data-faded', 'true');
    await select(page, ['a', 'c']);
    await button(page, '路径').click();
    const panel = inspector(page);
    await panel.getByRole('button', { name: /开启「已隐藏」/ }).click();
    await expect(pathBanner(page)).toContainText('2 跳');
    await expect(node(page, 'b')).toHaveAttribute('data-selected', 'false');
    for (const id of ['a', 'b', 'c']) await expect(node(page, id)).toHaveAttribute('data-highlight', 'path');

    // The banner occupies the top left while the path is active.
    const bounds = (await pane(page).boundingBox())!;
    await pane(page).click({ position: { x: bounds.width - 12, y: 12 } });
    await expect(pathBanner(page)).toHaveCount(0);
    await expect(node(page, 'a')).not.toHaveAttribute('data-highlight', 'path');
    await expect(node(page, 'b')).toHaveAttribute('data-faded', 'true');
    await inspectorBack(page).click();
    await expect(pathBanner(page)).toContainText('2 跳');
    await expect(node(page, 'b')).toHaveAttribute('data-highlight', 'path');
    expect(writes).toHaveLength(0);
  });

  test('a plain node click exits path emphasis and the inspector can return to the path and its hops', async ({ page }) => {
    const { writes } = await openCase(page);
    await select(page, ['a', 'b']);
    await page.keyboard.press('p');
    await expect(pathBanner(page)).toContainText('1 跳');
    await expect(node(page, 'a')).toHaveAttribute('data-highlight', 'path');
    await expect(node(page, 'b')).toHaveAttribute('data-highlight', 'path');

    await node(page, 'c').click();
    await expect(node(page, 'c')).toHaveAttribute('data-selected', 'true');
    for (const id of ['a', 'b']) {
      await expect(node(page, id)).toHaveAttribute('data-selected', 'false');
      await expect(node(page, id)).not.toHaveAttribute('data-highlight', 'path');
    }
    await expect(pathBanner(page)).toHaveCount(0);
    const panel = inspector(page);
    await expect(panel.getByRole('heading', { name: names.c })).toBeVisible();
    await inspectorBack(page).click();
    await expect(pathBanner(page)).toContainText('1 跳');
    await panel.getByRole('button', { name: /第 1 跳/ }).click();
    await expect(panel.getByText('合作 ab', { exact: true })).toBeVisible();
    await expect(pathBanner(page)).toContainText('1 跳');
    await inspectorBack(page).click();
    const destination = panel.getByRole('combobox', { name: '终点实体' });
    await expect(destination).toHaveValue(names.b);
    await expect(destination).toHaveAttribute('data-entity-id', 'b');
    await node(page, 'a').click({ modifiers: ['Shift'] });
    await expect(node(page, 'a')).toHaveAttribute('data-selected', 'true');
    await expect(pathBanner(page)).toContainText('1 跳');
    expect(writes).toHaveLength(0);
  });

  test('a blank click inside the released box clears selection after a genuine group drag', async ({ page }) => {
    const { writes, positions } = await openCase(page);
    await boxSelectPair(page);
    const emptyPoint = () => selectionRect(page).evaluate(el => {
      const { right, top } = el.getBoundingClientRect();
      const point = { x: right - 16, y: top + 16 };
      return document.elementFromPoint(point.x, point.y) === el ? point : null;
    });
    const point = (await emptyPoint())!;
    expect(point).not.toBeNull();
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 30, point.y + 30, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0].operation).toBe('move');
    expect(Object.keys(writes[0].positions).sort()).toEqual(['a', 'b']);
    expect(positions().a.x).toBeGreaterThan(originalPositions.a.x);
    expect(positions().b.x - positions().a.x).toBeCloseTo(230, 4);
    expect(positions().b.y - positions().a.y).toBeCloseTo(100, 4);
    await expect(node(page, 'a')).toHaveAttribute('data-selected', 'true');
    await expect(node(page, 'b')).toHaveAttribute('data-selected', 'true');

    await page.keyboard.press('p');
    await expect(pathBanner(page)).toContainText('1 跳');
    const blank = (await emptyPoint())!;
    expect(blank).not.toBeNull();
    await page.mouse.click(blank.x, blank.y);
    await expect(node(page, 'a')).toHaveAttribute('data-selected', 'false');
    await expect(node(page, 'b')).toHaveAttribute('data-selected', 'false');
    await expect(node(page, 'a')).not.toHaveAttribute('data-highlight', 'path');
    await expect(pathBanner(page)).toHaveCount(0);
    await expect(selectionRect(page)).toHaveCount(0);
    expect(writes).toHaveLength(1);
  });

  test('an unselected card under the released box receives a plain node click', async ({ page }) => {
    const { writes } = await openCase(page, casePath, {
      positions: { ...originalPositions, b: { x: 430, y: 100 }, c: { x: -15, y: 65 } },
    });
    await boxSelectPair(page);
    await page.keyboard.press('p');
    await expect(pathBanner(page)).toContainText('1 跳');
    const card = (await node(page, 'c').boundingBox())!;
    const box = (await selectionRect(page).boundingBox())!;
    const x = card.x + card.width / 2;
    const y = card.y + card.height / 2;
    expect(x).toBeGreaterThan(box.x);
    expect(x).toBeLessThan(box.x + box.width);
    expect(y).toBeGreaterThan(box.y);
    expect(y).toBeLessThan(box.y + box.height);
    await page.mouse.click(x, y);
    await expect(node(page, 'c')).toHaveAttribute('data-selected', 'true');
    await expect(node(page, 'a')).toHaveAttribute('data-selected', 'false');
    await expect(node(page, 'b')).toHaveAttribute('data-selected', 'false');
    await expect(pathBanner(page)).toHaveCount(0);
    await expect(selectionRect(page)).toHaveCount(0);
    expect(writes).toHaveLength(0);
  });

  for (const [stage, windowWidth] of [[760, 1450], [640, 1311]]) {
    test(`keeps tools in one row and opens keyboard-accessible overflow at a ${stage}px stage`, async ({ page }) => {
      await page.setViewportSize({ width: windowWidth, height: 900 });
      const initialLayout = page.waitForResponse(response => response.url().endsWith(`${casePath}/layout`)
        && response.request().method() === 'GET' && response.ok());
      await openCase(page);
      await initialLayout;
      await expect.poll(async () => Math.round((await graph(page).boundingBox())!.width)).toBe(stage);
      await select(page, ['a', 'b']);
      await expect(dock(page)).toHaveAttribute('data-compact', 'true');
      await expect(button(page, '路径')).toBeEnabled();
      await expect(button(page, '问 AI')).toHaveCount(0);
      const more = button(page, '更多');
      const timeline = page.locator('.vt-timeline-spine');
      const timelineBox = await timeline.boundingBox();
      const dockBox = await dock(page).boundingBox();
      const stageBox = (await graph(page).boundingBox())!;
      expect(dockBox!.x).toBeGreaterThanOrEqual(stageBox.x);
      expect(dockBox!.x + dockBox!.width).toBeLessThanOrEqual(stageBox.x + stageBox.width);
      for (const name of ['手型平移 H', '框选多选 V', '添加', '隐藏', '合并', '路径', '冲突', '删除', '画布筛选', '排版', '适配视图', '聚焦选择', '清除选择', '更多']) {
        const box = (await button(page, name).boundingBox())!;
        expect(box.y + box.height / 2).toBeCloseTo(dockBox!.y + dockBox!.height / 2, 0);
      }
      await more.focus();
      await page.keyboard.press('Enter');
      const menu = dock(page).getByRole('group', { name: '更多' });
      await expect(menu.getByRole('button', { name: '问 AI' })).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(menu.getByRole('button', { name: '问 AI' })).toBeFocused();
      await expect(menu.getByRole('button', { name: /^(路径|最短路径)$/ })).toHaveCount(0);
      expect((await menu.boundingBox())!.y + (await menu.boundingBox())!.height).toBeLessThan(dockBox!.y);
      expect(await timeline.boundingBox()).toEqual(timelineBox);
      expect(await dock(page).boundingBox()).toEqual(dockBox);
      await page.keyboard.press('Escape');
      await expect(more).toBeFocused();
      await expect(menu).toHaveCount(0);
      await expect(dock(page).getByTestId('selection-toolbar').getByText('已选 2', { exact: true }))
        .toHaveAttribute('title', '已选 2 个实体');
      const filter = button(page, '画布筛选');
      const filters = graph(page).getByRole('dialog', { name: '画布筛选' });
      const visibleCounts = filters.getByRole('status');
      const slider = page.getByTestId('timeline-slider');
      const initialViewport = await camera(page);
      const initialTime = await slider.inputValue();
      const initialPositions = await Promise.all([position(page, 'a'), position(page, 'b')]);
      const requests: string[] = [];
      page.on('request', request => {
        if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url());
      });
      await filter.press('Enter');
      await expect(filters.getByRole('radio', { name: '含历史' })).toBeFocused();
      await expect(visibleCounts).toContainText('实体 4/4');
      await expect(visibleCounts).toContainText('关系 2/2');
      await page.keyboard.press('Tab');
      const verification = filters.getByRole('combobox', { name: '核实' });
      await expect(verification).toBeFocused();
      await verification.press('End');
      await expect(verification).toBeFocused();
      await verification.selectOption('verified');
      await expect(visibleCounts).toContainText('关系 0/2');
      await expect(visibleCounts).toContainText('当前时间和筛选条件下没有可见关系');
      await verification.press('Escape');
      await expect(filters).toHaveCount(0);
      await expect(filter).toBeFocused();
      await expect(filter).toHaveAccessibleDescription('已启用 1 项筛选条件');
      await filter.click();
      await filters.locator('summary').click();
      const connected = filters.getByRole('checkbox', { name: '只显示有可见连线的实体' });
      await connected.check();
      await expect(visibleCounts).toContainText('实体 0/4');
      await expect(graph(page).getByTestId('filtered-empty-hint')).toBeVisible();
      for (const name of ['隐藏', '合并', '删除']) await expect(button(page, name)).toBeDisabled();
      await connected.press('Escape');
      await expect(filter).toBeFocused();
      await expect(filter).toHaveAccessibleDescription('已启用 2 项筛选条件');
      await filter.click();
      await expect(filters.locator('summary')).toContainText('已启用 1 项筛选条件');
      await filters.getByRole('button', { name: '清除筛选' }).click();
      await expect(visibleCounts).toContainText('关系 2/2');
      await expect(filter).toHaveAccessibleDescription('已启用 0 项筛选条件');
      expect(await Promise.all([position(page, 'a'), position(page, 'b')])).toEqual(initialPositions);
      await expect(slider).toHaveValue(initialTime);
      expect(await timeline.boundingBox()).toEqual(timelineBox);
      expect(await dock(page).boundingBox()).toEqual(dockBox);
      expect(await camera(page)).toEqual(initialViewport);
      await expect(node(page, 'a')).toHaveAttribute('data-selected', 'true');
      await expect(node(page, 'b')).toHaveAttribute('data-selected', 'true');
      await more.click();
      await expect(filters).toHaveCount(0);
      await expect(menu.getByRole('button', { name: '问 AI' })).toBeFocused();
      expect(requests).toEqual([]);
      await button(page, '适配视图').click();
      await expect(menu).toHaveCount(0);
    });
  }

  test('[F1][F2][F5][09] keeps selected canvas tools inside the dock with layout undo available', async ({ page }) => {
    await page.setViewportSize({ width: 1471, height: 900 });
    const { writes } = await openCase(page);
    await button(page, '排版').click();
    await button(page, '相连实体集中排列').click();
    await expect.poll(() => writes.length).toBe(1);
    await button(page, '适配视图').click();
    await select(page, ['a', 'b']);
    await expect(dock(page)).toHaveAttribute('data-compact', 'false');
    await expect(button(page, '问 AI')).toBeVisible();
    await expect(button(page, '路径')).toBeEnabled();
    await expect(dock(page).getByTestId('selection-toolbar').getByRole('button', { name: /^(路径|最短路径)$/ })).toHaveCount(0);
    await expect(button(page, '更多')).toHaveCount(0);
    await button(page, '排版').press('Enter');
    await expect(dock(page).getByRole('group', { name: '排版方式' }).getByRole('button').last()).toHaveText('撤销排版');
    await page.keyboard.press('Escape');
    await expect(button(page, '排版')).toHaveAttribute('aria-expanded', 'false');

    const checkDock = async (stage: number, iconOnly: boolean, singleRow = true) => {
      await expect.poll(async () => Math.round((await graph(page).boundingBox())!.width)).toBe(stage);
      for (const name of ['添加', '隐藏', '合并', '路径', '冲突', '删除', '画布筛选']) {
        const action = button(page, name);
        await expect(action).toHaveCount(1);
        await expect(action).toBeVisible();
        const label = action.locator('.vt-tool-label');
        if (iconOnly) {
          await expect(label).toBeHidden();
          await expect(action.locator('svg:visible')).toHaveCount(1);
        } else {
          await expect(label).toBeVisible();
        }
      }
      await expect(button(page, '排版').locator('.vt-tool-label')).toBeVisible();
      const { outside, rows, addLines, inStage } = await dock(page).evaluate(toolbar => {
        const { left, right, top, bottom } = toolbar.getBoundingClientRect();
        const stageBounds = toolbar.closest('.vt-canvas')!.getBoundingClientRect();
        const triggers = Array.from(toolbar.querySelectorAll('button'));
        const outside = triggers.flatMap(trigger => {
          const bounds = trigger.getBoundingClientRect();
          return bounds.left < left || bounds.right > right || bounds.top < top || bounds.bottom > bottom
            ? [trigger.getAttribute('aria-label') ?? trigger.textContent]
            : [];
        });
        const rows = new Set(triggers.map(trigger => Math.round(trigger.getBoundingClientRect().top))).size;
        const range = document.createRange();
        range.selectNodeContents(toolbar.querySelector('.vt-dock-add .vt-tool-label')!);
        return { outside, rows, addLines: range.getClientRects().length, inStage: left >= stageBounds.left && right <= stageBounds.right };
      });
      expect.soft(inStage, `${stage}px canvas, toolbar inside stage`).toBe(true);
      expect.soft(outside, `${stage}px canvas, trigger bounds relative to the toolbar border`).toEqual([]);
      expect.soft(addLines, `${stage}px canvas, visible 添加 text fragments`).toBe(iconOnly ? 0 : 1);
      if (singleRow) expect.soft(rows, `${stage}px canvas, trigger rows`).toBe(1);
      else expect.soft(rows, `${stage}px canvas, wrapped fallback`).toBeGreaterThan(1);
    };

    await checkDock(781, true);
    const widerText = await page.addStyleTag({ content: '.vt-canvas-tools { letter-spacing: 2px; }' });
    await checkDock(781, true);
    await widerText.evaluate(style => style.parentNode?.removeChild(style));

    const add = button(page, '添加');
    const addMenu = dock(page).getByRole('group', { name: '添加', exact: true });
    await expect(add).toHaveAttribute('title', '添加');
    await add.press('Enter');
    await expect(addMenu.getByRole('button')).toHaveCount(3);
    await expect(addMenu.getByRole('button', { name: '信源', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(addMenu.getByRole('button', { name: '实体', exact: true })).toBeFocused();
    const menuBox = (await addMenu.boundingBox())!;
    const stageBox = (await graph(page).boundingBox())!;
    expect(menuBox.x).toBeGreaterThanOrEqual(stageBox.x);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(stageBox.x + stageBox.width);
    expect(menuBox.y + menuBox.height).toBeLessThan((await dock(page).boundingBox())!.y);
    await page.keyboard.press('Escape');
    await expect(addMenu).toHaveCount(0);
    await expect(add).toBeFocused();
    const conflict = button(page, '冲突');
    await expect(conflict).toBeDisabled();
    await expect(conflict).toHaveAccessibleDescription(/^请先选中 1 条关系/);

    await button(page, '清除选择').click();
    await checkDock(781, false);
    const expandedText = await page.addStyleTag({ content: '.vt-canvas-tools { letter-spacing: 8px; }' });
    await checkDock(781, true);
    await expandedText.evaluate(style => style.remove());
    await checkDock(781, false);
    await select(page, ['a', 'b']);
    await checkDock(781, true);
    await page.getByRole('separator', { name: '调整对象浏览器宽度' }).press('Home');
    await page.getByRole('separator', { name: '调整检查器宽度' }).press('Home');
    await checkDock(1011, false);
    await page.setViewportSize({ width: 1891, height: 900 });
    await checkDock(1431, false);
    await page.setViewportSize({ width: 375, height: 900 });
    await expect(dock(page)).toHaveAttribute('data-compact', 'true');
    await checkDock(169, true, false);
  });

  test('[F2][F3][F4][09] scrolls canvas filters and distinguishes the open trigger from applied filters in both themes', async ({ page }) => {
    await keepExtremeCanvasWidth(page);
    await openCase(page);
    const filter = button(page, '画布筛选');
    const badge = filter.locator('.vt-filter-badge');
    const openMarker = () => filter.evaluate(el => getComputedStyle(el, '::after').content);
    const popup = graph(page).getByRole('dialog', { name: '画布筛选' });
    const timeline = page.locator('.vt-timeline-spine');
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.getByRole('button', { name: '案件设置' }).click();
        await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name: '深色' }).click();
        await page.keyboard.press('Escape');
      }
      await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', theme);
      await page.setViewportSize({ width: 375, height: 565 });
      await expect.poll(async () => Math.round((await graph(page).boundingBox())!.width)).toBe(169);
      await expect(filter.locator('.vt-tool-label')).toBeHidden();
      const overlay = (await graph(page).locator('.vt-canvas-overlays').boundingBox())!;
      const toolbar = (await dock(page).boundingBox())!;
      const timelineBounds = await timeline.boundingBox();
      const cameraBefore = await camera(page);
      await expect(badge).toHaveCount(0);
      await expect.poll(openMarker).toBe('none');
      await filter.press('Enter');
      await expect(popup.getByRole('radio', { name: '含历史' })).toBeFocused();
      await expect.poll(openMarker).toBe('""');
      await popup.locator('summary').click();
      const bounds = (await popup.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(overlay.x);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(overlay.x + overlay.width);
      expect(bounds.y).toBeGreaterThanOrEqual(overlay.y);
      expect(bounds.y + bounds.height).toBeLessThan(toolbar.y);
      expect(await popup.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight)).toBe(true);
      const before = await popup.evaluate(el => el.scrollTop);
      await popup.hover();
      await page.mouse.wheel(0, 200);
      await expect.poll(() => popup.evaluate(el => el.scrollTop)).toBeGreaterThan(before);
      const tiers = popup.getByRole('group', { name: '主要信源等级' });
      await tiers.getByRole('checkbox', { name: 'T3', exact: true }).uncheck();
      await tiers.getByRole('checkbox', { name: '无等级' }).uncheck();
      await expect(filter).toHaveAccessibleDescription('已启用 1 项筛选条件');
      await expect(badge).toHaveText('1');
      await expect.poll(openMarker).toBe('""');
      await page.keyboard.press('Escape');
      await expect(popup).toHaveCount(0);
      await expect(filter).toBeFocused();
      await expect(filter).toHaveCSS('outline-width', '2px');
      await expect(badge).toBeVisible();
      await filter.hover();
      await expect.poll(openMarker).toBe('none');
      await filter.click();
      await expect.poll(openMarker).toBe('""');
      await popup.getByRole('button', { name: '清除筛选' }).click();
      await expect(badge).toHaveCount(0);
      expect(await dock(page).boundingBox()).toEqual(toolbar);
      expect(await timeline.boundingBox()).toEqual(timelineBounds);
      expect(await camera(page)).toEqual(cameraBefore);
      await button(page, '手型平移 H').click();
      await expect(popup).toHaveCount(0);
      await expect(button(page, '手型平移 H')).toBeFocused();
    }
  });

  test('[F2][09] shows one gray disabled-action tooltip in the narrow dock in both themes', async ({ page }, testInfo) => {
    await keepExtremeCanvasWidth(page);
    await openCase(page);
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.getByRole('button', { name: '案件设置' }).click();
        await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name: '深色' }).click();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
      await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', theme);
      await page.setViewportSize({ width: 375, height: 900 });
      const remove = button(page, '删除');
      const path = button(page, '路径');
      const tooltip = graph(page).getByRole('tooltip');
      const timeline = page.locator('.vt-timeline-spine');
      await expect.poll(async () => Math.round((await graph(page).boundingBox())!.width)).toBe(169);
      await expect(remove.locator('.vt-tool-label')).toBeHidden();
      await expect(remove).toBeDisabled();
      await expect(remove).toHaveCSS('opacity', '1');
      await expect(button(page, '框选多选 V')).toBeEnabled();
      const original = await Promise.all([dock(page).boundingBox(), timeline.boundingBox(), remove.boundingBox()]);
      const palette = await remove.evaluate(action => {
        const toolbar = action.closest('.vt-canvas-tools')!;
        const select = toolbar.querySelector('button[aria-keyshortcuts="V"]')!;
        const style = getComputedStyle(action);
        const tooltipStyle = getComputedStyle(action.nextElementSibling!);
        const muted = style.getPropertyValue('--vt-text-muted');
        const surface = style.getPropertyValue('--vt-surface-elevated');
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d', { willReadFrequently: true })!;
        const rgb = (color: string) => {
          context.fillStyle = color.trim();
          context.fillRect(0, 0, 1, 1);
          return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
        };
        return {
          background: rgb(getComputedStyle(toolbar).backgroundColor),
          oldDisabled: rgb(`color-mix(in srgb, ${muted} 90%, ${surface})`),
          disabled: rgb(style.color),
          enabled: rgb(getComputedStyle(select).color),
          tooltip: rgb(tooltipStyle.color),
          tooltipBackground: rgb(tooltipStyle.backgroundColor),
          cssColor: style.color,
        };
      });
      const contrast = (foreground: number[], backgroundColor = palette.background) => {
        const text = luminance(foreground);
        const background = luminance(backgroundColor);
        return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
      };
      const ratio = contrast(palette.disabled);
      testInfo.annotations.push({ type: 'contrast', description: `${theme}: ${ratio.toFixed(3)}:1 ${JSON.stringify(palette)}` });
      expect(ratio, `${theme} disabled text contrast on the toolbar`).toBeGreaterThanOrEqual(3);
      expect.soft(ratio, `${theme} disabled contrast drops at least 20% from the previous 90% mix`).toBeLessThanOrEqual(contrast(palette.oldDisabled) * 0.8);
      expect(contrast(palette.enabled), `${theme} enabled control contrast`).toBeGreaterThanOrEqual(4.5);
      expect(ratio, `${theme} disabled text is dimmer than the enabled control`).toBeLessThan(contrast(palette.enabled));
      await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

      await button(page, '合并').focus();
      await page.keyboard.press('Tab');
      await expect.soft(path).toBeFocused({ timeout: 1000 });
      await expect(tooltip).toHaveText('请先选中画布上 2 个实体以查找关联路径');
      await remove.hover();
      await expect(tooltip).toHaveCount(1);
      await expect(tooltip).toHaveText('请先选中画布上的实体或关系以永久删除');
      expect(contrast(palette.tooltip, palette.tooltipBackground), `${theme} tooltip text contrast`).toBeGreaterThanOrEqual(4.5);
      await expect(remove).toHaveCSS('color', palette.cssColor);
      await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(remove).not.toHaveAttribute('title');
      const box = (await tooltip.boundingBox())!;
      const stage = (await graph(page).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(stage.x);
      expect(box.x + box.width).toBeLessThanOrEqual(stage.x + stage.width);
      expect(box.y + box.height).toBeLessThan(original[0]!.y);
      expect(box.height).toBeGreaterThan(32);
      await expect(tooltip).toHaveCSS('pointer-events', 'none');
      expect(await Promise.all([dock(page).boundingBox(), timeline.boundingBox(), remove.boundingBox()])).toEqual(original);
      await button(page, '手型平移 H').hover();
      await expect(tooltip).toHaveText('请先选中画布上 2 个实体以查找关联路径');
      await page.keyboard.press('Enter');
      await expect(pathBanner(page)).toHaveCount(0);
      await page.keyboard.press('Shift+Tab');
      await button(page, '手型平移 H').focus();
      await expect(tooltip).toHaveCount(0);
    }
  });

  test('uses the same path and mode shortcuts, yields to dialogs and restores the mode after Space', async ({ page }) => {
    const { writes } = await openCase(page);
    await select(page, ['a', 'b']);
    await page.keyboard.press('p');
    await expect(graph(page).getByTestId('path-active-banner')).toContainText('1 跳');
    await page.keyboard.press('Escape');
    await expect(graph(page).getByTestId('path-active-banner')).toHaveCount(0);
    await graph(page).locator('.react-flow__pane').click({ position: { x: 8, y: 8 } });
    await page.keyboard.press('v');
    await expect(dock(page)).toHaveAttribute('data-canvas-mode', 'select');
    await page.keyboard.down('Space');
    await expect(dock(page)).toHaveAttribute('data-canvas-mode', 'pan');
    await page.keyboard.up('Space');
    await expect(dock(page)).toHaveAttribute('data-canvas-mode', 'select');

    await button(page, '添加').focus();
    await page.keyboard.press('Space');
    await expect(dock(page)).toHaveAttribute('data-canvas-mode', 'select');
    await dock(page).getByRole('button', { name: '信源', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '添加信源', exact: true });
    await expect(dialog).toBeVisible();
    const close = dialog.getByRole('button', { name: '关闭', exact: true });
    await close.focus();
    await page.keyboard.press('h');
    await page.keyboard.press('q');
    await expect(dock(page)).toHaveAttribute('data-canvas-mode', 'select');
    await close.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.keyboard.press('h');
    await expect(dock(page)).toHaveAttribute('data-canvas-mode', 'pan');

    await select(page, ['a', 'b']);
    const organizer = button(page, '排版');
    const menu = dock(page).getByRole('group', { name: '排版方式' });
    await expect(dock(page).getByRole('button', { name: /^(排版|一键排版|排版方式)$/ })).toHaveCount(1);
    await expect(organizer).toHaveAttribute('title', '排版');
    await expect(organizer).toHaveText('排版');
    await expect(organizer.locator('svg.lucide-layout-grid')).toHaveCount(1);
    await expect(menu).toHaveCount(0);
    await organizer.press('Enter');
    await expect(menu.getByRole('button')).toHaveText([
      '相连实体集中排列', '围绕选中实体排列', '按关系方向横向排列', '按实体类型排列', '按时间先后排列', '紧凑排列',
    ]);
    expect(writes).toHaveLength(0);
    await expect(button(page, '围绕选中实体排列')).toBeDisabled();
    await expect(button(page, '围绕选中实体排列')).toHaveAttribute('title', '请选择一个可见实体作为中心');
    await expect(button(page, '相连实体集中排列')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(button(page, '按关系方向横向排列')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(button(page, '按实体类型排列')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(button(page, '按时间先后排列')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(organizer).toBeFocused();
    await expect(organizer).toHaveAttribute('aria-expanded', 'false');
    await expect(dock(page).getByTestId('selection-toolbar').getByText('已选 2', { exact: true }))
      .toHaveAttribute('title', '已选 2 个实体');
    await page.keyboard.press('Escape');
    await expect(dock(page).getByTestId('selection-toolbar')).toHaveCount(0);
  });

  test('[F2][09] renders illustrated arrangement tiles and keeps the short popup keyboard-scrollable', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1480, height: 900 });
    const { writes } = await openCase(page);
    await select(page, ['a']);
    const organizer = button(page, '排版');
    const menu = dock(page).getByRole('group', { name: '排版方式' });
    const tiles = menu.getByRole('button');
    const diagrams = menu.locator('[data-layout-preview]');
    await expect(organizer.locator('.vt-tool-label')).toBeVisible();
    await expect(organizer.locator('.vt-tool-chevron')).toBeVisible();
    await expect(graph(page).locator('[data-layout-preview]')).toHaveCount(0);
    await organizer.press('Enter');
    await expect(diagrams).toHaveCount(6);
    expect(await diagrams.evaluateAll(elements => elements.map(element => element.getAttribute('data-layout-preview'))))
      .toEqual(['grouped', 'focus', 'layered', 'types', 'chronological', 'compact']);
    await expect(diagrams.nth(1).locator('.vt-layout-center')).toHaveCount(1);
    await expect(diagrams.nth(2).locator('.vt-layout-link')).toHaveCount(4);
    await expect(diagrams.nth(3).locator('.vt-layout-lane')).toHaveCount(3);
    await expect(diagrams.nth(4).locator('.vt-layout-time-column')).toHaveCount(4);
    await expect(tiles.nth(0)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(tiles.nth(1)).toBeFocused();
    const [first, second, third, , fifth] = await tiles.evaluateAll(elements =>
      elements.map(element => element.getBoundingClientRect().toJSON()));
    expect(second.x).toBeGreaterThan(first.x);
    expect(second.y).toBe(first.y);
    expect(third.x).toBe(first.x);
    expect(third.y).toBeGreaterThan(first.y);
    expect(fifth.x).toBe(first.x);
    expect(fifth.y).toBeGreaterThan(third.y);
    expect(fifth.right).toBe(second.right);
    for (const diagram of await diagrams.all()) {
      const box = (await diagram.boundingBox())!;
      expect(box.width).toBeGreaterThan(60);
      expect(box.height).toBeGreaterThan(40);
      await expect(diagram).toHaveAttribute('aria-hidden', 'true');
      await expect(diagram.locator('svg')).toHaveCount(0);
    }
    expect((await menu.boundingBox())!.width).toBeLessThanOrEqual(340);
    await menu.screenshot({ path: testInfo.outputPath('arrangement-light-desktop.png') });
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: '案件设置' }).click();
    await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name: '深色' }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.setViewportSize({ width: 768, height: 800 });
    await organizer.press('Enter');
    await expect(menu).toBeVisible();
    await menu.screenshot({ path: testInfo.outputPath('arrangement-dark-narrow.png') });
    await page.keyboard.press('Escape');

    for (const style of ['document_canvas', 'investigation_board']) {
      for (const [theme, label] of [['light', '浅色'], ['dark', '深色']]) {
        await page.getByRole('button', { name: '案件设置' }).click();
        await page.getByRole('radio', { name: style === 'document_canvas' ? '纸面' : '软木板' }).click();
        await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name: label }).click();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-style', style);
        await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', theme);
        await organizer.press('Enter');
        await expect(diagrams.last()).toBeVisible();
        await menu.screenshot({ path: testInfo.outputPath(`arrangement-${style}-${theme}.png`) });
        await page.keyboard.press('Escape');
      }
    }

    await organizer.press('Enter');
    await page.setViewportSize({ width: 768, height: 350 });
    await expect.poll(() => menu.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
    await page.keyboard.press('End');
    await expect(tiles.last()).toBeFocused();
    await expect(tiles.last()).toBeInViewport({ ratio: 1 });
    await expect.poll(() => menu.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(organizer).toBeFocused();
    expect(writes).toHaveLength(0);
  });

  test('keeps the organizer and timeline in the workbench column without reflow when the organizer opens', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 800 });
    await openCase(page);
    const timeline = page.locator('.vt-timeline-spine');
    const organizer = button(page, '排版');
    const menu = dock(page).getByRole('group', { name: '排版方式' });
    await timeline.getByTestId('timeline-drawer-toggle').click();
    const frame = (await graph(page).locator('..').boundingBox())!;

    const timelineBox = (await timeline.boundingBox())!;
    const dockBox = (await dock(page).boundingBox())!;
    await organizer.click();
    await expect(menu).toBeVisible();
    const menuBox = (await menu.boundingBox())!;
    expect(menuBox.y + menuBox.height).toBeLessThan(dockBox.y);
    for (const box of [timelineBox, dockBox, menuBox]) {
      expect(box.x).toBeGreaterThanOrEqual(frame.x);
      expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width + 1);
      expect(box.y).toBeGreaterThanOrEqual(frame.y);
      expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height + 1);
    }
    expect(await timeline.boundingBox()).toEqual(timelineBox);
    expect(await dock(page).boundingBox()).toEqual(dockBox);
    await page.keyboard.press('Escape');
    await expect(organizer).toBeFocused();
  });

  test('[F2] undoes compact layout once and preserves hidden anchors', async ({ page }) => {
    const { writes, undos, positions, snapshotVersion } = await openCase(page);
    await page.getByTestId('timeline-slider').press('Home');
    await expect(node(page, 'd')).toHaveCount(0);
    await button(page, '排版').click();
    await button(page, '紧凑排列').click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ operation: 'relayout', layout_version: 3, snapshot_version: snapshotVersion });
    expect(Object.keys(writes[0].positions).sort()).toEqual(['a', 'b', 'c']);
    expect(positions().c.x - positions().a.x).toBeLessThan(originalPositions.c.x - originalPositions.a.x);
    expect(positions().d).toEqual(originalPositions.d);
    const toast = page.getByTestId('toast-success').filter({ hasText: '已应用排版' });
    await toast.getByRole('button', { name: '撤销', exact: true }).click();
    await expect.poll(() => undos.length).toBe(1);
    await expect.poll(() => position(page, 'b')).toEqual(originalPositions.b);
    expect(positions()).toEqual(originalPositions);
  });

  test('[F2] undoes grouped layout from its toast and keeps group drag undo independent', async ({ page }) => {
    const { writes, undos, positions, snapshotVersion } = await openCase(page);
    const slider = page.getByTestId('timeline-slider');
    await slider.press('Home');
    await expect(node(page, 'd')).toHaveCount(0);
    await button(page, '排版').click();
    expect(writes).toHaveLength(0);
    await button(page, '相连实体集中排列').click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ operation: 'relayout', layout_version: 3, snapshot_version: snapshotVersion });
    expect(Object.keys(writes[0].positions).sort()).toEqual(['a', 'b', 'c']);
    expect(positions().d).toEqual(originalPositions.d);
    const toast = page.getByTestId('toast-success').filter({ hasText: '已应用排版' });
    await toast.getByRole('button', { name: '撤销', exact: true }).click();
    await expect.poll(() => undos.length).toBe(1);
    await expect.poll(() => position(page, 'b')).toEqual(originalPositions.b);
    await button(page, '适配视图').click();
    await select(page, ['a', 'b', 'c']);
    const edge = graph(page).getByTestId('relation-edge-ab');
    const stroke = edge.locator('path[id]');
    await expect(edge).toHaveAttribute('data-routing', 'avoid');
    const originalStroke = await stroke.getAttribute('d');

    const drag = async (cancel = false) => {
      const box = (await node(page, 'b').boundingBox())!;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 54, y + 38, { steps: 8 });
      if (cancel) {
        await expect(edge).toHaveAttribute('data-routing', 'local');
        await expect(stroke).toHaveAttribute('d', /^M .+ L .+ Q /);
        const movingStroke = await stroke.getAttribute('d');
        expect(movingStroke).not.toBe(originalStroke);
        await expect(edge.locator('.react-flow__edge-interaction')).toHaveAttribute('d', movingStroke!);
        await page.keyboard.press('Escape');
      }
      await page.mouse.up();
    };
    await drag(true);
    await expect.poll(() => position(page, 'b')).toEqual(originalPositions.b);
    await expect(edge).toHaveAttribute('data-routing', 'avoid');
    await expect(stroke).toHaveAttribute('d', originalStroke!);
    expect(writes).toHaveLength(1);
    await drag();
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[1].operation).toBe('move');
    expect(Object.keys(writes[1].positions).sort()).toEqual(['a', 'b', 'c']);
    const moved = positions();
    expect(moved.a.x).toBeGreaterThan(originalPositions.a.x);
    expect(moved.b.x - moved.a.x).toBeCloseTo(230, 4);
    expect(moved.c.y - moved.a.y).toBeCloseTo(210, 4);
    await button(page, '排版').click();
    await button(page, '撤销排版').click();
    await expect.poll(() => undos.length).toBe(2);
    await expect.poll(() => position(page, 'c')).toEqual(originalPositions.c);
  });

  test('[F2][09] arranges visible cards by effective first appearance and restores them with one undo', async ({ page }) => {
    const { writes, undos, positions, snapshotVersion } = await openCase(page, casePath, {
      hiddenEntity: 'd',
      entityTimes: {
        b: { first_seen_ts: start + 2 },
        c: { first_seen_ts: start + 3, first_seen_override_ts: start - 1 },
      },
    });
    await page.getByTestId('timeline-slider').press('End');
    await expect(node(page, 'd')).toHaveCount(0);
    await button(page, '排版').click();
    await button(page, '按时间先后排列').click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ operation: 'relayout', layout_version: 3, snapshot_version: snapshotVersion });
    expect(Object.keys(writes[0].positions).sort()).toEqual(['a', 'b', 'c']);
    expect(positions().d).toEqual(originalPositions.d);
    const [c, a, b] = await Promise.all(['c', 'a', 'b'].map(id => position(page, id)));
    expect(c.x).toBeLessThan(a.x);
    expect(a.x).toBeLessThan(b.x);

    await button(page, '排版').click();
    await button(page, '撤销排版').click();
    await expect.poll(() => undos.length).toBe(1);
    await expect.poll(() => Promise.all(['a', 'b', 'c'].map(id => position(page, id))))
      .toEqual([originalPositions.a, originalPositions.b, originalPositions.c]);
    expect(positions()).toEqual(originalPositions);
    expect(writes).toHaveLength(1);
    await expect(button(page, '更多')).toHaveCount(0);
  });

  test('loads ELK lazily in the production worker and persists a layered layout across reload', async ({ page, baseURL }) => {
    test.skip(process.env.VERITRACE_CANVAS_PERF !== '1', 'Run pnpm build before the production canvas check');
    const server = await serveBuiltCanvas(baseURL!);
    let releaseElk!: () => void;
    const elkGate = new Promise<void>((resolve) => { releaseElk = resolve; });
    try {
      const workers: string[] = [];
      const elkResponses: { url: string; status: number }[] = [];
      await page.context().route('**/assets/elk.bundled-*.js', async (route) => {
        await elkGate;
        await route.continue();
      });
      page.on('worker', (worker) => workers.push(worker.url()));
      page.context().on('response', (response) => {
        if (/\/assets\/elk\.bundled-[^/]+\.js$/.test(response.url())) {
          elkResponses.push({ url: response.url(), status: response.status() });
        }
      });
      const { writes, undos, positions, snapshotVersion } = await openCase(page, server.url + casePath);
      await page.getByTestId('timeline-slider').press('Home');
      await expect(node(page, 'd')).toHaveCount(0);
      expect(elkResponses).toHaveLength(0);
      await expect(button(page, '排版')).toBeEnabled();
      await button(page, '排版').click();
      await button(page, '按关系方向横向排列').press('Enter');
      await expect(page.getByText('正在计算排版…')).toBeVisible();
      expect(writes).toEqual([]);
      expect(await position(page, 'b')).toEqual(originalPositions.b);
      const beforePan = await camera(page);
      const pane = (await graph(page).locator('.react-flow__pane').boundingBox())!;
      await page.mouse.move(pane.x + 8, pane.y + 8);
      await page.mouse.down();
      await page.mouse.move(pane.x + 66, pane.y + 54, { steps: 5 });
      await page.mouse.up();
      await expect.poll(() => camera(page)).not.toBe(beforePan);
      const panned = await camera(page);
      releaseElk();
      await expect.poll(() => writes.length).toBe(1);
      expect(workers.some((url) => /\/assets\/layout\.worker-[^/]+\.js$/.test(url))).toBe(true);
      expect(elkResponses).toEqual([expect.objectContaining({ url: expect.stringContaining(server.url + '/assets/'), status: 200 })]);
      const saved = positions();
      expect(writes[0]).toMatchObject({ operation: 'relayout', layout_version: 3, snapshot_version: snapshotVersion });
      expect(Object.keys(writes[0].positions).sort()).toEqual(['a', 'b', 'c']);
      expect(saved.a.x).toBeLessThan(saved.b.x);
      expect(saved.b.x).toBeLessThan(saved.c.x);
      expect(saved.d).toEqual(originalPositions.d);

      await expect(page.getByTestId('toast-success').filter({ hasText: '已应用排版' })).toBeVisible();
      expect(await camera(page)).toBe(panned);
      for (let repeat = 0; repeat < 2; repeat++) {
        await button(page, '排版').click();
        await button(page, '按关系方向横向排列').press('Enter');
        await expect(page.getByText('正在计算排版…')).toHaveCount(0);
      }
      expect(workers.filter((url) => /\/assets\/layout\.worker-[^/]+\.js$/.test(url))).toHaveLength(1);
      expect(elkResponses).toHaveLength(1);
      await page.reload();
      await expect.poll(() => position(page, 'b')).toEqual(saved.b);
      await button(page, '排版').click();
      await button(page, '撤销排版').click();
      await expect.poll(() => undos.length).toBe(1);
      await expect.poll(() => position(page, 'b')).toEqual(originalPositions.b);
      expect(positions()).toEqual(originalPositions);
      expect(writes).toHaveLength(1);
    } finally {
      releaseElk();
      await page.goto('about:blank');
      await server.close();
    }
  });

  test('inspects an entity hidden by time without moving the camera or changing the canvas selection', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openCase(page);
    const slider = page.getByTestId('timeline-slider');
    await slider.focus();
    await page.keyboard.press('Home');
    await expect(node(page, 'd')).toHaveCount(0);
    await select(page, ['a']);
    const initial = await camera(page);
    await button(page, '聚焦选择').click();
    await expect.poll(() => camera(page)).not.toBe(initial);
    const focused = await camera(page);
    const scope = page.getByRole('group', { name: '实体范围' });
    await scope.getByRole('button', { name: '全部范围 4', exact: true }).click();
    await page.getByRole('searchbox', { name: '搜索信源、实体或关系' }).fill('未来机构');
    await page.getByRole('button', { name: '未来机构', exact: true }).click();
    await expect(page.getByRole('heading', { name: '未来机构', exact: true })).toBeVisible();
    await expect(dock(page).getByTestId('selection-toolbar').getByText('已选 1', { exact: true }))
      .toHaveAttribute('title', '已选 1 个实体');
    expect(await camera(page)).toBe(focused);
    await expect(node(page, 'd')).toHaveCount(0);
  });
});
