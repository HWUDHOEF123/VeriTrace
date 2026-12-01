import { mockAgent } from '../src/analysis/__tests__/mockAgent';
import { recordedAnswer } from '../src/analysis/__tests__/golden';
import { inspectorBack } from './inspectorNav';
import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import type { CaseSummary, CaseLayoutState, CreateCaseRequest, DecisionRecord, EntityType, PatchCaseRequest, PatchLayoutRequest, RenameCaseRequest, Snapshot, UndoLayoutRequest, PatchEntityOverlayRequest } from '../src/api/types';
import { toCaseSummary } from '../src/api/__tests__/fixtures';
import { getEntityTypeColor } from '../src/components/EntityTypeIcon';
import { RELATION_CATEGORIES, relationColor } from '../src/engine/relationColors';
import { computeTimeSpan } from '../src/engine/temporal';
import { UI_STORAGE_KEY } from '../src/store/persistence/preferences';
import { objectBrowser } from '../src/i18n/zh-CN/object-browser';
import { zhCN } from '../src/i18n/zh-CN';
import { asOf as timelineDate, caseInfo, entity, graphSnapshot, mockGraph, relation, start as graphStart } from './liveGraph';

const NVIDIA = 'scenario-a-nvidia';
const LK99 = 'scenario-b-lk99';
const SECONDARY = 'port-investigation';

async function addSecondCase(page: Page) {
  const seed = graphSnapshot();
  seed.case = caseInfo({ id: SECONDARY, name: '港口调查'.repeat(15), read_only: true });
  seed.entities = [entity('port', '港口仓库')];
  seed.layout.positions = { port: { x: 0, y: 0 } };
  await page.route('**/api/v1/cases', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    return route.fulfill({ json: [...await response.json() as CaseSummary[], toCaseSummary(seed.case)] });
  });
  await page.route('**/api/v1/cases/' + SECONDARY + '/**', route => {
    const suffix = apiPath(route.request()).split('/').at(-1);
    switch (suffix) {
      case 'snapshot': return route.fulfill({ json: seed });
      case 'layout': return route.fulfill({ json: { ...seed.layout, undo_decision_id: null } });
      case 'brief': return route.fulfill({ json: { version: 0, text: '', updated_at_ts: 0 } });
      case 'events': return route.fulfill({ contentType: 'text/event-stream', body: 'event: hello\ndata: {"version":1}\n\n' });
      default: return route.fulfill({ json: [] });
    }
  });
}

interface NvidiaRefs {
  jensenId: string;
  nvidiaId: string;
  mercerId: string;
  uxlId: string;
  ceoFactId: string;
  planFactId: string;
}

async function resolveNvidiaRefs(page: Page): Promise<NvidiaRefs> {
  const response = await page.request.get(`/api/v1/cases/${NVIDIA}/snapshot`);
  expect(response.ok()).toBe(true);
  const snapshot: Snapshot = await response.json();

  const findEntity = (name: string) => {
    const entity = snapshot.entities.find(
      (item) => item.name === name || item.aliases.includes(name),
    );
    if (!entity) throw new Error(`Entity "${name}" not found in ${NVIDIA} snapshot`);
    return entity.id;
  };

  const jensenId = findEntity('Jensen Huang');
  const nvidiaId = findEntity('Nvidia');
  const mercerId = findEntity('Mercer');
  const uxlId = findEntity('UXL Foundation');

  const isJensenNvidiaFact = (fact: Snapshot['relations'][number]) =>
    (fact.from_entity === jensenId && fact.to_entity === nvidiaId) ||
    (fact.from_entity === nvidiaId && fact.to_entity === jensenId);

  const ceoFact = snapshot.relations.find(
    (fact) =>
      isJensenNvidiaFact(fact) &&
      fact.evidences.some((evidence) => evidence.source_id === 'S0') &&
      fact.statement?.includes('首席执行官'),
  );
  if (!ceoFact) throw new Error(`CEO fact not found in ${NVIDIA} snapshot`);

  const planFact = snapshot.relations.find(
    (fact) => isJensenNvidiaFact(fact) && fact.modality === 'planned' && fact.evidences.some((evidence) => evidence.source_id === 'S1'),
  );
  if (!planFact) throw new Error(`Planned resignation fact not found in ${NVIDIA} snapshot`);

  return {
    jensenId,
    nvidiaId,
    mercerId,
    uxlId,
    ceoFactId: ceoFact.id,
    planFactId: planFact.id,
  };
}

function casePath(caseId: string) {
  return `/cases/${caseId}`;
}

function apiPath(request: Request) {
  return new URL(request.url()).pathname;
}

const filterTrigger = (page: Page) => page.getByRole('button', { name: '画布筛选' });

async function openCanvasFilters(page: Page) {
  await filterTrigger(page).click();
  const popup = page.getByRole('dialog', { name: '画布筛选' });
  await popup.locator('summary').click();
  return popup;
}

async function expectImmersiveCanvas(page: Page) {
  await expect(page.getByRole('complementary', { name: /对象浏览器|检查器/ })).toHaveCount(0);
  await expect(page.getByTestId('right-tool-rail')).toHaveCount(0);
  await expect(page.getByRole('separator', { name: /调整.+宽度/ })).toHaveCount(0);
  await expect(page.getByRole('group', { name: '画布工具', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '案件设置', exact: true })).toBeEnabled();
  const canvas = page.getByTestId('graph-canvas');
  await expect(canvas).toBeVisible();
  const main = await page.getByRole('main').boundingBox();
  expect(await canvas.locator('..').boundingBox()).toEqual(main);
}

async function expectPreviewTimelineDocked(page: Page) {
  const canvas = page.getByTestId('graph-canvas');
  const frame = (await canvas.boundingBox())!;
  const column = (await canvas.locator('..').boundingBox())!;
  const timeline = (await page.locator('.vt-timeline-spine').boundingBox())!;
  const stage = (await canvas.locator('.vt-canvas-stage').boundingBox())!;
  expect(timeline.x).toBeCloseTo(column.x, 0);
  expect(timeline.width).toBeCloseTo(column.width, 0);
  expect(timeline.y).toBeCloseTo(frame.y + frame.height, 0);
  expect(timeline.y - stage.y - stage.height).toBeCloseTo(stage.x - frame.x, 0);
  expect(timeline.y + timeline.height).toBeCloseTo(column.y + column.height, 0);
}

async function dragSidebar(page: Page, separator: Locator, delta: number) {
  const box = await separator.boundingBox();
  if (!box) throw new Error('Expected an expanded sidebar separator');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x + delta, y, { steps: 6 });
  } finally {
    await page.mouse.up();
  }
}

function contrastRatio(foreground: string, background: string) {
  const luminance = (rgb: string) => {
    const channels = rgb.match(/^rgb\((\d+), (\d+), (\d+)\)$/)?.slice(1).map(channel => Number(channel) / 255)
      ?? rgb.match(/^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)\)$/)?.slice(1).map(Number);
    if (!channels) throw new Error(`Expected an opaque sRGB color, got ${rgb}`);
    const [red, green, blue] = channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function trackBrowserErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
  });

  return { consoleErrors, pageErrors };
}

async function waitForCaseReady(page: Page, caseId: string) {
  await expect(page).toHaveURL((url) => url.pathname === casePath(caseId));
  await expect(page.getByTestId('workbench-loading')).toHaveCount(0);
  await expect(page.getByTestId('graph-canvas')).toBeVisible();
  await expect(page.locator('.react-flow__node').first()).toBeVisible();
  await expect(page.getByTestId('timeline-slider')).toBeAttached();
}

async function openCase(page: Page, caseId: string) {
  await page.goto(casePath(caseId));
  await waitForCaseReady(page, caseId);
}

async function mockLiveHealth(page: Page) {
  await page.route('**/api/v1/health', (route) => route.fulfill({
    json: { status: 'ok', app_mode: 'live', auth_required: false },
  }));
  await page.route('**/api/v1/cases', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const cases = (await response.json()) as Array<Record<string, unknown>>;
    await route.fulfill({
      response,
      json: cases.map((item) => ({ ...item, read_only: false, is_sample: false })),
    });
  });
  await page.route('**/api/v1/cases/*/snapshot', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const snapshot = (await response.json()) as Snapshot;
    await route.fulfill({
      response,
      json: {
        ...snapshot,
        case: { ...snapshot.case, read_only: false, is_sample: false },
      },
    });
  });
}

async function mockLiveLayout(page: Page, caseId: string) {
  const apiCase = `**/api/v1${casePath(caseId)}`;
  const writes: PatchLayoutRequest[] = [];
  const undos: UndoLayoutRequest[] = [];
  let layout: CaseLayoutState;
  let previousPositions: CaseLayoutState['positions'] | undefined;
  let snapshotVersion: number;

  await mockLiveHealth(page);
  await page.route(`${apiCase}/snapshot`, async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const snapshot: Snapshot = await response.json();
    snapshotVersion = snapshot.version;
    layout ??= {
      version: snapshot.layout.version,
      positions: Object.fromEntries(snapshot.entities.map(({ id }, index) => [id, {
        x: (index % 4) * 220,
        y: Math.floor(index / 4) * 180,
      }])),
      undo_decision_id: null,
    };
    await route.fulfill({
      response,
      json: {
        ...snapshot,
        case: { ...snapshot.case, read_only: false, is_sample: false },
        layout,
      },
    });
  });
  await page.route(`${apiCase}/layout`, async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: layout });
      return;
    }
    expect(route.request().method()).toBe('PATCH');
    const update: PatchLayoutRequest = route.request().postDataJSON();
    expect(update.layout_version).toBe(layout.version);
    expect(update.snapshot_version).toBe(snapshotVersion);
    expect(Object.keys(update.positions).length).toBeGreaterThan(0);
    for (const [id, position] of Object.entries(update.positions)) {
      expect(position).not.toEqual(layout.positions[id]);
    }
    writes.push(update);
    const version = layout.version + 1;
    if (update.operation !== 'anchor') previousPositions = layout.positions;
    layout = {
      version,
      positions: { ...layout.positions, ...update.positions },
      undo_decision_id: update.operation === 'anchor' ? layout.undo_decision_id : `layout-${version}`,
    };
    await route.fulfill({ json: layout });
  });
  await page.route(`${apiCase}/layout/undo`, async (route) => {
    expect(route.request().method()).toBe('POST');
    const update: UndoLayoutRequest = route.request().postDataJSON();
    expect(update.layout_version).toBe(layout.version);
    expect(update.decision_id).toBe(layout.undo_decision_id);
    expect(previousPositions).toBeDefined();
    undos.push(update);
    layout = {
      version: layout.version + 1,
      positions: previousPositions!,
      undo_decision_id: null,
    };
    await route.fulfill({ json: layout });
  });

  return { writes, undos, getLayout: () => layout };
}

test.describe('VeriTrace v2 Workbench E2E (APP_MODE=fixture)', () => {
  test.use({ reducedMotion: 'reduce' });

  test('[M2][F2] directory defers case data and opens both official fixtures without eager requests', async ({
    page,
  }) => {
    const { consoleErrors, pageErrors } = trackBrowserErrors(page);
    const caseRequests: string[] = [];
    page.on('request', (request) => {
      const path = apiPath(request);
      if (path.startsWith('/api/v1/cases/')) {
        caseRequests.push(path);
      }
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: '全部案件' })).toBeVisible();
    const directoryPath = new URL(page.url()).pathname;
    const response = await page.request.get('/api/v1/cases');
    expect((await response.json() as CaseSummary[]).map(row => row.id)).toEqual([NVIDIA, LK99]);
    for (const caseId of [NVIDIA, LK99]) {
      await expect(page.locator(`a[href="${casePath(caseId)}"]`)).toBeVisible();
    }
    await expect(page.getByText('离线演示 · 只读', { exact: true })).toBeVisible();
    await expect(page.getByTestId('graph-canvas')).toHaveCount(0);
    await expect(page.getByTestId('timeline-console')).toHaveCount(0);
    expect(caseRequests).toEqual([]);

    for (const caseId of [NVIDIA, LK99]) {
      await page.locator(`a[href="${casePath(caseId)}"]`).click();
      await waitForCaseReady(page, caseId);
      expect(caseRequests).toContain(`/api/v1${casePath(caseId)}/snapshot`);
      await expect.poll(() => caseRequests).toContain(`/api/v1${casePath(caseId)}/events`);
      const nodeCount = await page.locator('.react-flow__node').count();
      expect(nodeCount).toBeGreaterThan(0);
      await page.getByTestId('timeline-drawer-toggle').click();
      await expect(page.getByTestId('timeline-counts')).toContainText('实体');
      await expect(page.getByTestId('timeline-counts')).toContainText('关系');
      await page.goBack();
      await expect(page).toHaveURL((url) => url.pathname === directoryPath);
      await expect(page.getByTestId('graph-canvas')).toHaveCount(0);
    }

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('[M2][F2] direct case URLs, directory navigation and browser history select the correct case', async ({ page }) => {
    const { jensenId } = await resolveNvidiaRefs(page);
    await addSecondCase(page);
    await openCase(page, SECONDARY);
    await expect(page.getByTestId('entity-node-port')).toBeVisible();
    const guide = page.getByRole('complementary', { name: '新手指引' });
    await expect(guide.getByText('1/5', { exact: true })).toBeVisible();

    await page.getByRole('link', { name: '全部案件' }).click();
    await expect(page.getByRole('heading', { name: '全部案件' })).toBeVisible();
    await expect(page.getByTestId('graph-canvas')).toHaveCount(0);
    await page.locator(`a[href="${casePath(NVIDIA)}"]`).click();
    await waitForCaseReady(page, NVIDIA);
    await expect(page.getByTestId(`entity-node-${jensenId}`)).toBeVisible();
    await expect(page.getByTestId('entity-node-port')).toHaveCount(0);

    await page.goBack();
    await expect(page.getByRole('heading', { name: '全部案件' })).toBeVisible();
    await page.goBack();
    await waitForCaseReady(page, SECONDARY);
    await expect(page.getByTestId('entity-node-port')).toBeVisible();
    await expect(page.getByTestId(`entity-node-${jensenId}`)).toHaveCount(0);
    await guide.getByRole('button', { name: '下一步' }).click();
    await expect(guide.getByText('2/5', { exact: true })).toBeVisible();

    const switcher = page.getByRole('button', { name: '切换案件' });
    await expect(switcher).toHaveText('港口调查'.repeat(15));
    await switcher.click();
    const search = page.getByRole('combobox', { name: '搜索案件' });
    await expect(search).toBeFocused();
    await expect(page.getByRole('option', { name: '港口调查'.repeat(15) })).toBeVisible();
    await search.fill(NVIDIA);
    await search.press('ArrowDown');
    await search.press('Enter');
    await waitForCaseReady(page, NVIDIA);
    await expect(page.getByTestId(`entity-node-${jensenId}`)).toBeVisible();
    await expect(guide.getByText('1/5', { exact: true })).toBeVisible();
  });

  test('[M2][F2][09] renames a case from the TopBar and its edit dialog while retaining URL and metadata', async ({ page }) => {
    const { jensenId, ceoFactId } = await resolveNvidiaRefs(page);
    await mockLiveHealth(page);
    const target = casePath(NVIDIA);
    const endpoint = `/api/v1${target}`;
    const longName = '英伟达 CEO 离职与召回风波：关于公司治理与开放算力生态的调查';
    const nextName = '英伟达调查 · 已复核';
    const dialogName = '英伟达调查 · 已归档';
    const patches: (RenameCaseRequest | PatchCaseRequest)[] = [];
    const decisions: DecisionRecord[] = [];
    const servedVersions: number[] = [];
    let snapshot: Snapshot | undefined;
    let failNextPatch = true;

    await page.route('**/api/v1/cases', async (route) => {
      const response = await route.fetch();
      const cases: CaseSummary[] = await response.json();
      await route.fulfill({ json: cases.map((entry) => ({
        ...entry, name: longName, read_only: false, is_sample: false,
      })) });
    });

    await page.route((url) => url.pathname === `${endpoint}/snapshot`, async (route) => {
      if (!snapshot) {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        const raw = (await response.json()) as Snapshot;
        snapshot = { ...raw, case: { ...raw.case, name: longName, read_only: false, is_sample: false } };
      }
      servedVersions.push(snapshot.version);
      await route.fulfill({ json: snapshot });
    });
    await page.route(url => url.pathname === `${endpoint}/decisions`, async route => {
      if (route.request().method() !== 'GET') return route.fallback();
      expect(new URL(route.request().url()).searchParams.get('include_layout')).toBe('false');
      await route.fulfill({ json: decisions });
    });
    await page.route(`**${endpoint}`, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fallback();
        return;
      }
      expect(route.request().method()).toBe('PATCH');
      const patch: RenameCaseRequest | PatchCaseRequest = route.request().postDataJSON();
      patches.push(patch);
      if (failNextPatch) {
        failNextPatch = false;
        await route.abort('failed');
        return;
      }
      if (!snapshot) throw new Error('Expected the case snapshot before renaming');
      if ('version' in patch) expect(patch.version).toBe(snapshot.version);
      if (!patch.name) throw new Error('Expected a changed case name');
      decisions.unshift({
        id: `rename-${snapshot.version}`, case_id: NVIDIA, object_type: 'case', object_id: NVIDIA,
        actor: 'analyst', action: 'rename_case', inputs: {}, before: { name: snapshot.case.name }, after: { name: patch.name },
        note: null, caused_by_decision_id: null, undone: false, undone_by_decision_id: null, created_at_ts: Date.now(),
        undo: { eligible: false, reason: 'irreversible' },
      });
      snapshot = { ...snapshot, version: snapshot.version + 1, case: { ...snapshot.case, name: patch.name } };
      await route.fulfill({ json: { version: snapshot.version } });
    });

    await page.goto('/');
    const caseRow = page.locator(`a[href="${target}"]`);
    await expect(caseRow).toBeVisible();
    const originalRowText = await caseRow.innerText();
    await caseRow.click();
    await waitForCaseReady(page, NVIDIA);

    const switcher = page.getByRole('button', { name: '切换案件' });
    const originalName = await switcher.innerText();
    expect(originalRowText).toContain(originalName);
    const asOf = timelineDate(page);
    const originalTime = await asOf.innerText();
    const banner = page.getByRole('banner');
    const rename = banner.getByRole('button', { name: '重命名案件', exact: true });
    const details = page.getByRole('region', { name: '详情' });
    const editCase = details.getByRole('button', { name: '编辑案件', exact: true });
    await expect(editCase).toBeVisible();

    await page.getByRole('button', { name: '预览', exact: true }).click();
    await expect(rename).toHaveCount(0);
    await expect(details).toHaveCount(0);
    await page.getByRole('button', { name: '退出预览' }).click();
    await expect(switcher).toHaveText(originalName);
    await expect(editCase).toBeVisible();
    const switcherBox = (await switcher.boundingBox())!;
    expect(switcherBox.width).toBeLessThanOrEqual(320);
    expect(switcherBox.width).toBeGreaterThan(300);
    await rename.click();
    const input = banner.getByRole('textbox', { name: '案件名称' });
    await expect(input).toHaveValue(originalName);
    await expect(input).toBeFocused();
    expect(await input.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, originalName.length]);
    expect(await input.boundingBox()).toEqual(switcherBox);
    await expect(switcher).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await input.fill('取消这次改名');
    await input.press('Escape');
    await expect(input).toHaveCount(0);
    await expect(rename).toBeFocused();
    await rename.press('Enter');
    await input.fill(`  ${originalName}  `);
    await input.press('Enter');
    await expect(input).toHaveCount(0);
    await rename.click();

    await input.fill('   ');
    await input.press('Enter');
    await expect(page.getByRole('alert').filter({ hasText: '名称不能为空。' })).toBeVisible();
    await expect(input).toHaveValue('   ');
    await input.fill('𠮷'.repeat(121));
    await input.press('Enter');
    await expect(page.getByRole('alert').filter({ hasText: '名称最多 120 个字符。' })).toBeVisible();
    expect(patches).toEqual([]);

    await input.fill(`  ${nextName}  `);
    await input.dispatchEvent('compositionstart');
    await input.press('Enter');
    await expect(input).toHaveValue(`  ${nextName}  `);
    expect(patches).toEqual([]);
    await input.dispatchEvent('compositionend');
    await input.press('Enter');
    await expect(page.getByRole('alert').filter({ hasText: '保存失败，请重试。' })).toBeVisible();
    await expect(input).toHaveValue(`  ${nextName}  `);
    expect(patches).toEqual([{ name: nextName }]);

    await page.getByRole('button', { name: '案件设置' }).click();
    await expect(page.getByRole('dialog', { name: '案件设置' })).toBeVisible();
    await expect(input).toHaveCount(0);
    expect(patches).toEqual([{ name: nextName }, { name: nextName }]);
    await page.getByRole('dialog', { name: '案件设置' }).getByRole('button', { name: '关闭', exact: true }).click();
    expect(servedVersions).toContain(servedVersions[0] + 1);
    await expect(page).toHaveURL((url) => url.pathname === target);
    await expect(switcher).toHaveText(nextName);
    await expect(asOf).toHaveText(originalTime);
    await expect(page.getByTestId(`entity-node-${jensenId}`)).toBeVisible();
    await expect(page.getByTestId(`relation-edge-${ceoFactId}`)).toHaveAttribute('data-temporal-status', 'active');

    await editCase.click();
    const dialog = page.getByRole('dialog', { name: '编辑案件' });
    const caseName = dialog.getByRole('textbox', { name: '案件名称' });
    const saveName = dialog.getByRole('button', { name: '保存', exact: true });
    await expect(caseName).toHaveValue(nextName);
    await expect(caseName).toBeFocused();
    await expect(caseName).toHaveAttribute('maxlength', '120');
    for (const field of ['时区', '模板/版本', '模式']) {
      await expect(dialog.getByRole('textbox', { name: field, exact: true })).toBeDisabled();
    }
    await expect(dialog.getByRole('textbox', { name: '模式' })).toHaveValue('正常');
    await expect(saveName).toBeDisabled();
    const aliasRules = dialog.getByRole('region', { name: '名称归并规则' });
    await aliasRules.getByRole('button', { name: '添加归并规则' }).click();
    const alias = aliasRules.getByRole('textbox', { name: '其他称呼' });
    await alias.fill('黄仁勋');
    await alias.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: false });
    await expect(alias).toHaveValue('黄仁勋');
    await expect(aliasRules.getByRole('button', { name: '移除称呼 黄仁勋' })).toHaveCount(0);
    await alias.press('Enter');
    await expect(aliasRules.getByRole('button', { name: '移除称呼 黄仁勋' })).toBeVisible();
    await aliasRules.getByRole('button', { name: '取消' }).click();
    await caseName.fill(`  ${dialogName}  `);
    await saveName.click();
    await expect(dialog).toBeHidden();
    await expect(editCase).toBeFocused();
    await expect(details.getByRole('heading', { name: dialogName })).toBeVisible();
    await expect(switcher).toHaveText(dialogName);
    await expect(page).toHaveURL((url) => url.pathname === target);
    await expect(asOf).toHaveText(originalTime);
    await expect(details.getByRole('region', { name: '近期操作' })).toContainText(dialogName);
    expect(patches).toEqual([{ name: nextName }, { name: nextName }, { version: servedVersions[0] + 1, name: dialogName }]);

    await page.getByRole('link', { name: '全部案件' }).click();
    await expect(caseRow).toHaveText(originalRowText.replace(originalName, dialogName), { useInnerText: true });
    await caseRow.click();
    await waitForCaseReady(page, NVIDIA);
    await expect(switcher).toHaveText(dialogName);

    await page.setViewportSize({ width: 390, height: 750 });
    const compactBox = (await switcher.boundingBox())!;
    const settingsBox = (await page.getByRole('button', { name: '案件设置' }).boundingBox())!;
    expect(compactBox.width).toBeLessThan(switcherBox.width);
    expect(compactBox.x + compactBox.width).toBeLessThan(settingsBox.x);
    await rename.click();
    expect(await input.boundingBox()).toEqual(compactBox);
  });

  test('[F2][F4][M2] renames an entity in its edit dialog and restores the original name', async ({ page }) => {
    const { jensenId } = await resolveNvidiaRefs(page);
    await mockLiveHealth(page);
    const endpoint = `/api/v1${casePath(NVIDIA)}`;
    const response = await page.request.get(`${endpoint}/snapshot`);
    const raw: Snapshot = await response.json();
    let snapshot = { ...raw, case: { ...raw.case, read_only: false, is_sample: false } };
    const original = snapshot.entities.find(({ id }) => id === jensenId)!.name;
    const newName = 'InvestigationEntityDisplayName'.repeat(10);
    const writes: PatchEntityOverlayRequest[] = [];
    await page.route(`**${endpoint}/snapshot`, (route) => route.fulfill({ json: snapshot }));
    await page.route(`**${endpoint}/entities/*/overlay`, async (route) => {
      expect(route.request().method()).toBe('PATCH');
      expect(apiPath(route.request())).toBe(`${endpoint}/entities/${jensenId}/overlay`);
      const body: PatchEntityOverlayRequest = route.request().postDataJSON();
      writes.push(body);
      expect(body.version).toBe(snapshot.version);
      snapshot = { ...snapshot, version: snapshot.version + 1, entities: snapshot.entities.map((entity) => (
        entity.id === jensenId ? { ...entity, display_name: body.display_name ?? null } : entity
      )) };
      await route.fulfill({ json: { version: snapshot.version } });
    });

    await openCase(page, NVIDIA);
    const jensenNode = page.getByTestId(`entity-node-${jensenId}`);
    const browser = page.getByRole('complementary', { name: '对象浏览器' });
    const inspector = page.getByRole('complementary', { name: '检查器面板' });
    const originalRow = inspector.getByText(`原名：${original}`, { exact: true });
    const dialog = page.getByRole('dialog', { name: '编辑实体' });
    const restore = dialog.getByRole('button', { name: '恢复原名', exact: true });
    const rename = inspector.getByRole('button', { name: '编辑实体', exact: true });
    const input = dialog.getByRole('textbox', { name: '显示名称' });
    const save = dialog.getByRole('button', { name: '保存', exact: true });

    await jensenNode.click();
    await expect(inspector.getByRole('tab')).toHaveCount(0);
    await expect(page.getByTestId('rail-analysis-toggle')).toBeVisible();
    await expect(originalRow).toHaveCount(0);
    await rename.click();
    await expect(input).toBeFocused();
    const originalField = dialog.getByRole('textbox', { name: '名称', exact: true });
    await expect(originalField).toBeDisabled();
    await expect(originalField).toHaveValue(original);
    await expect(input).toHaveAttribute('placeholder', '留空则使用原始名称');
    await input.fill('取消改名');
    await input.press('Escape');
    await expect(inspector.getByRole('heading', { name: original, exact: true })).toBeVisible();
    await expect(rename).toBeFocused();
    expect(writes).toEqual([]);

    await browser.getByRole('searchbox').fill('Nvidia');
    const organizations = browser.getByRole('button', { name: /^组织 \d+$/ });
    if (await organizations.getAttribute('aria-expanded') === 'false') await organizations.click();
    const nvidiaRow = browser.getByRole('button', { name: 'Nvidia', exact: true });
    await rename.click();
    await input.fill(newName);
    await save.click();
    await expect(dialog).toHaveCount(0);
    await nvidiaRow.click();
    await expect(inspector.getByRole('heading', { name: 'Nvidia', exact: true })).toBeVisible();
    await expect.poll(() => writes.length).toBe(1);
    await page.locator('.react-flow__node').filter({ has: jensenNode }).press('Enter');
    const longTitle = inspector.getByRole('heading', { name: newName, exact: true });
    await expect(longTitle).toBeVisible();
    expect(await longTitle.evaluate((el) => el.clientHeight > 2 * Number.parseFloat(getComputedStyle(el).lineHeight))).toBe(true);
    await expect(originalRow).toBeVisible();

    await page.getByRole('button', { name: '预览', exact: true }).click();
    await expect(inspector).toHaveCount(0);
    await expect(browser).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect(writes).toHaveLength(1);
    await page.getByRole('button', { name: '退出预览' }).click();
    await expect(longTitle).toBeVisible();
    await expect(originalRow).toBeVisible();
    await rename.click();
    await restore.click();
    await expect(input).toHaveValue('');
    await save.click();
    await expect(inspector.getByRole('heading', { name: original, exact: true })).toBeVisible();
    await expect(originalRow).toHaveCount(0);
    expect(writes).toEqual([{ display_name: newName, version: raw.version }, { display_name: null, version: raw.version + 1 }]);
  });

  test('anchors range calendars to the viewport and applies their dates [F3][09]', async ({ page }) => {
    await openCase(page, NVIDIA);
    const slider = page.getByTestId('timeline-slider');
    const caseEnd = Number(await slider.getAttribute('max'));
    const trigger = page.getByTestId('timeline-range-trigger');
    await trigger.click();
    const range = page.getByRole('dialog', { name: '起止范围' });
    await expect(range).toHaveCSS('position', 'fixed');
    await expect(range).toHaveCSS('transform', 'none');
    await expect(range).toHaveCSS('filter', 'none');

    const end = range.getByRole('button', { name: '结束时间' });
    await end.click();
    const calendar = range.getByRole('dialog', { name: '结束时间' });
    await expect(calendar).toBeVisible();
    const box = (await calendar.boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.y).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 8);
    await page.keyboard.press('Escape');
    await expect(end).toBeFocused();

    await end.click();
    await calendar.getByRole('button', { name: '2026-11-08', exact: true }).click();
    await calendar.getByLabel('小时', { exact: true }).fill('10');
    await calendar.getByLabel('分钟', { exact: true }).fill('00');
    await calendar.getByRole('button', { name: '确定', exact: true }).click();
    await range.getByRole('button', { name: '应用范围' }).click();
    await expect(range).toHaveCount(0);
    expect(Number(await slider.getAttribute('max'))).toBeLessThan(caseEnd);
    await expect(timelineDate(page)).toHaveAccessibleDescription('≈ 2026-11-08 10:00');
  });

  test('[F5][A4] prefers the all-active T2 Nvidia path and shows computed time and evidence', async ({
    page,
  }) => {
    const { consoleErrors, pageErrors } = trackBrowserErrors(page);
    const { mercerId, uxlId } = await resolveNvidiaRefs(page);

    await openCase(page, NVIDIA);
    await timelineDate(page).click();
    const calendar = page.getByRole('dialog', { name: '当前时刻' });
    await calendar.getByRole('button', { name: '2026-11-08', exact: true }).click();
    await calendar.getByLabel('小时', { exact: true }).fill('10');
    await calendar.getByLabel('分钟', { exact: true }).fill('00');
    await calendar.getByRole('button', { name: '确定', exact: true }).click();
    await expect(timelineDate(page)).toHaveAccessibleDescription('≈ 2026-11-08 10:00');

    await page.getByRole('button', { name: '适配视图' }).click();
    const apiRequests: string[] = [];
    page.on('request', request => {
      if (apiPath(request).startsWith('/api/v1/')) apiRequests.push(apiPath(request));
    });

    const mercerNode = page.getByTestId(`entity-node-${mercerId}`);
    const uxlNode = page.getByTestId(`entity-node-${uxlId}`);
    await expect(mercerNode).toBeVisible();
    await expect(uxlNode).toBeVisible();

    await mercerNode.dispatchEvent('click');
    await page.keyboard.down('Shift');
    await uxlNode.dispatchEvent('click', { shiftKey: true });
    await page.keyboard.up('Shift');

    const toolbar = page.getByTestId('selection-toolbar');
    await expect(toolbar).toBeVisible();
    await expect(toolbar.getByText('已选 2', { exact: true })).toHaveAttribute('title', '已选 2 个实体');

    await page.getByTestId('canvas-controls').getByRole('button', { name: '路径', exact: true }).click();

    await expect(page.getByTestId('path-active-banner')).toContainText(
      '关联路径 · 3 跳',
    );

    const inspector = page.getByLabel('检查器面板');
    const path = inspector.getByRole('region', { name: '最短路径', exact: true });
    await expect(path).toContainText('共 3 跳');
    await expect(path).toContainText('截至 2026-11-08 10:00 · 按证据强度优选');
    await expect(path.getByRole('group', { name: '路径总览' })).toHaveText(
      'Mercer → 美国司法部反垄断局 → NVIDIA CUDA development platform → UXL Foundation',
    );
    await expect(path).not.toContainText(/\d+\.\d+ ms/);

    const hops = path.locator('ol > li');
    await expect(hops).toHaveCount(3);
    for (const hop of await hops.all()) {
      await expect(hop.getByText('当前有效', { exact: true })).toBeVisible();
      await expect(hop.getByText('T2', { exact: true })).toBeVisible();
      await expect(hop.getByText('推演', { exact: true })).toBeVisible();
      await expect(hop.locator('blockquote')).toBeVisible();
    }

    // Hop 1: Mercer -> 美国司法部反垄断局, with primary S3 evidence.
    const hop1 = hops.nth(0);
    await expect(hop1).toContainText('Mercer');
    await expect(hop1).toContainText('美国司法部反垄断局');
    await expect(hop1).toContainText('科技观察：开放算力与董事会分歧');

    // Hop 2 follows the S3 investigation relation in its stored direction.
    const hop2 = hops.nth(1);
    await expect(hop2).toContainText('美国司法部反垄断局');
    await expect(hop2.getByText('NVIDIA CUDA development platform', { exact: true })).toBeVisible();
    await expect(hop2).toContainText('科技观察：开放算力与董事会分歧');

    // Hop 3 ends on primary S3 evidence and reverses the stored UXL -> CUDA direction.
    const hop3 = hops.nth(2);
    await expect(hop3).toContainText('NVIDIA CUDA development platform');
    await expect(hop3).toContainText('UXL Foundation');
    await expect(hop3.getByText('反向遍历', { exact: true })).toBeVisible();
    await expect(hop3.getByRole('button')).toHaveAccessibleName(/UXL Foundation 挑战 NVIDIA CUDA development platform/);
    await expect(hop3).toContainText('科技观察：开放算力与董事会分歧');
    await expect(hop3.locator('blockquote')).toContainText('UXL Foundation');

    const destination = path.getByRole('combobox', { name: '终点实体' });
    await destination.fill('Google Cloud');
    await expect(path.getByRole('option', { name: 'Google Cloud', exact: true })).toBeVisible();
    await destination.press('Enter');
    await expect(destination).toHaveValue('Google Cloud');
    await expect(destination).toHaveAttribute('aria-expanded', 'false');

    expect(apiRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('[F3][F5][A4] displays date-only midnight on the founding path hop', async ({ page }) => {
    const { jensenId, nvidiaId } = await resolveNvidiaRefs(page);
    await openCase(page, NVIDIA);
    await page.getByTestId('timeline-slider').press('Home');
    await page.getByTestId(`entity-node-${jensenId}`).dispatchEvent('click');
    await page.keyboard.down('Shift');
    await page.getByTestId(`entity-node-${nvidiaId}`).dispatchEvent('click', { shiftKey: true });
    await page.keyboard.up('Shift');
    await page.getByTestId('canvas-controls').getByRole('button', { name: '路径', exact: true }).click();

    const hops = page.getByLabel('检查器面板').locator('ol > li');
    await expect(hops).toHaveCount(1);
    await expect(hops.first().getByText('1993-01-01 → 持续中', { exact: true })).toBeVisible();
  });

  test('[F3][F4][A5] inspects both v2 review kinds in the official sample', async ({ page }) => {
    const response = await page.request.get('/api/v1/cases/' + NVIDIA + '/snapshot');
    expect(response.ok()).toBe(true);
    const snapshot: Snapshot = await response.json();
    expect(snapshot.schema_version).toBe('2.1');
    expect([...new Set(snapshot.reviews.map(row => row.kind))].sort()).toEqual(['conflict', 'timeline_proposal']);
    const pendingReviews = snapshot.reviews.filter(row => row.status === 'open');
    await openCase(page, NVIDIA);
    const panel = page.getByRole('region', { name: '详情' });
    const reviews = panel.getByRole('region', { name: '复核', exact: true });
    await expect(reviews.getByText(`待复核 ${pendingReviews.length} 条`, { exact: true })).toBeVisible();
    for (const [kind, label] of [['conflict', '主张冲突'], ['timeline_proposal', '结束时间提议']] as const) {
      const planId = snapshot.relations.find(row => row.modality === 'planned'
        && row.evidences.some(evidence => evidence.source_id === 'S1'))!.id;
      const review = pendingReviews.find(row => row.kind === kind
        && (kind !== 'conflict' || row.conflict_relation_ids.includes(planId)))!;
      const previewId = kind === 'conflict' ? review.conflict_relation_ids[0] : review.target_relation_id;
      const relation = snapshot.relations.find(row => row.id === previewId)!;
      await reviews.getByRole('button', { name: '展开队列', exact: true }).click();
      await reviews.getByRole('button', { name: relation.statement ?? relation.predicate, exact: true })
        .and(reviews.locator(`button[aria-describedby*="${review.id}"]`)).click();
      await expect(panel.getByRole('heading', { name: label, exact: true })).toBeVisible();
      await expect(panel.getByText(review.reason, { exact: true })).toBeVisible();
      await expect(panel.getByLabel('处理说明')).toHaveCount(0);
      await inspectorBack(page).click();
    }
  });

  test('[F2][F4] object browser selections update the canvas and inspect hidden relations in place', async ({ page }) => {
    const { jensenId, ceoFactId, planFactId } = await resolveNvidiaRefs(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openCase(page, NVIDIA);
    const browser = page.getByRole('complementary', { name: '对象浏览器' });
    const inspector = page.getByLabel('检查器面板');

    const sourceTitle = 'Jensen Huang 官方简介';
    const search = browser.getByRole('searchbox', { name: '搜索信源、实体或关系', exact: true });
    await search.fill('Jensen Huang 官方简介');
    const source = browser.getByRole('button', { name: `${sourceTitle} T1`, exact: true });

    async function checkIdleRow(row: Locator) {
      await search.hover();
      await expect(row).toHaveAttribute('aria-pressed', 'false');
      await expect(row).toHaveCSS('border-top-width', '0px');
      await expect(row.locator('..')).toHaveCSS('border-top-width', '0px');
      await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(row.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await row.hover();
      await expect(row).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      return row.evaluate((element) => getComputedStyle(element).backgroundColor);
    }

    async function checkSelectedRow(row: Locator, idleHover: string) {
      await expect(row).toHaveAttribute('aria-pressed', 'true');
      await expect(row).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(row).not.toHaveCSS('background-color', idleHover);
      const selectedFill = await row.evaluate((element) => getComputedStyle(element).backgroundColor);
      await row.hover();
      await expect(row).toHaveCSS('background-color', selectedFill);
      await search.hover();
      await expect(row).toHaveCSS('background-color', selectedFill);
    }

    await expect(source.getByText(sourceTitle, { exact: true })).toBeVisible();
    await expect(source.getByText('T1', { exact: true })).toBeVisible();
    const sourceHover = await checkIdleRow(source);
    await inspector.getByRole('button', { name: '关闭详情' }).click();
    await expect(page.getByTestId('rail-detail-toggle')).toHaveAttribute('aria-pressed', 'false');
    await source.click();
    await checkSelectedRow(source, sourceHover);
    await expect(inspector.getByRole('heading', { name: sourceTitle })).toBeVisible();
    await expect(inspector.getByText('摄入状态', { exact: true })).toBeVisible();
    await expect(inspector.getByText('T1 权威', { exact: true })).toBeVisible();
    await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
    await expect(inspector.getByRole('blockquote').filter({ hasText: 'Jensen Huang' }).first()).toBeVisible();

    await search.fill('Jensen Huang');
    const jensen = browser.getByRole('group', { name: '实体类别' })
      .getByRole('button', { name: 'Jensen Huang', exact: true });
    await expect(jensen).toHaveText('Jensen Huang');
    await expect(jensen.locator('svg')).toHaveCount(0);
    const entityHover = await checkIdleRow(jensen);
    await search.press('Enter');
    await checkSelectedRow(jensen, entityHover);
    await expect(page.getByTestId(`entity-node-${jensenId}`)).toHaveAttribute('data-selected', 'true');
    await expect(inspector).toContainText('Jensen Huang');

    await search.clear();
    const relations = browser.getByRole('button', { name: /^关系 \d+$/ });
    await expect(relations).toHaveAttribute('aria-expanded', 'true');
    await relations.click();
    await expect(relations).toHaveAttribute('aria-expanded', 'false');
    await search.fill('Jensen Huang 担任 NVIDIA 的首席执行官（CEO）。');
    await expect(relations).toHaveAttribute('aria-expanded', 'true');
    const categories = browser.getByRole('group', { name: '关系分类' });
    await expect(categories.getByRole('button', { name: '归属与任职 1', expanded: true })).toBeVisible();
    const ceo = categories.getByRole('button', { name: 'Jensen Huang 归属与任职 Nvidia · 已证实', exact: true });
    await expect(ceo).toHaveCount(1);
    const desktopRow = await ceo.evaluate((element) => {
      const [from, to] = element.querySelectorAll('.vt-outline-relation-endpoint');
      const arrow = element.querySelector('.vt-outline-relation-arrow')!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(from);
      const source = range.getBoundingClientRect();
      range.selectNodeContents(to);
      const target = range.getBoundingClientRect();
      return { before: arrow.left - source.right, after: target.left - arrow.right, height: element.clientHeight };
    });
    expect(desktopRow.before).toBeCloseTo(6, 0);
    expect(desktopRow.after).toBeCloseTo(6, 0);
    expect(desktopRow.height).toBeLessThanOrEqual(30);
    await expect(ceo).not.toContainText('已证实');
    await expect(ceo).not.toContainText('Jensen Huang 担任 NVIDIA 的首席执行官（CEO）。');
    await expect(ceo.locator('[data-tier]')).toHaveCount(0);
    await expect(ceo).not.toContainText(/\bT[123]\b/);
    await expect(ceo).not.toHaveAttribute('title', /\bT[123]\b/);
    const relationHover = await checkIdleRow(ceo);
    await ceo.click();
    await checkSelectedRow(ceo, relationHover);
    const ceoEdge = page.getByTestId(`relation-edge-${ceoFactId}`);
    await expect(ceoEdge.getByTestId('relation-edge-highlight-' + ceoFactId)).toBeAttached();
    await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
    await expect(inspector.getByText('Jensen Huang 担任 NVIDIA 的首席执行官（CEO）。')).toBeVisible();
    await expect(inspector.getByText('有效时间区间', { exact: true })).toBeVisible();
    await expect(inspector.getByText('已证实', { exact: true })).toBeVisible();
    await expect(inspector.getByRole('region', { name: '来源记录' }).getByRole('heading', { name: '信源摘录' })).toBeVisible();
    await expect(inspector.getByRole('button', { name: '检查冲突' })).toHaveCount(0);
    await expect(inspector).toContainText(sourceTitle);
    await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
    await expect(inspector).toContainText(sourceTitle);

    const filters = await openCanvasFilters(page);
    const tier3 = filters.getByRole('group', { name: '主要信源等级' }).getByRole('checkbox', { name: 'T3', exact: true });
    const planEdge = page.getByTestId(`relation-edge-${planFactId}`);
    await expect(planEdge).toHaveCount(1);
    await tier3.uncheck();
    await expect(planEdge).toHaveCount(0);
    await filterTrigger(page).click();
    await search.fill('据消息人士称，黄仁勋计划辞去英伟达CEO职务');
    const scope = browser.getByRole('group', { name: '关系范围' });
    const grouping = browser.getByRole('group', { name: '关系分组方式' });
    const byType = grouping.getByRole('button', { name: '类型', exact: true });
    const plan = categories.getByRole('button', { name: 'Jensen Huang 归属与任职 Nvidia · 待核实', exact: true });
    await expect(grouping.getByRole('button')).toHaveText(['类型', '口径', '核实', '冲突复核']);
    await expect(byType).toHaveAttribute('aria-pressed', 'true');
    await expect(scope.getByRole('button', { name: '当前可见 0' })).toHaveAttribute('aria-pressed', 'true');
    await expect(plan).toHaveCount(0);
    await expect(categories.getByRole('button', { expanded: true })).toHaveCount(0);
    const allScope = scope.getByRole('button', { name: '全部范围 1' });
    await allScope.click();
    await allScope.press('Tab');
    await expect(byType).toBeFocused();
    await expect(byType).toHaveCSS('outline-style', 'solid');
    for (const [mode, group] of [['口径', '计划 1'], ['核实', '待核实 1'], ['冲突复核', '主张冲突 1'], ['类型', '归属与任职 1']]) {
      const button = grouping.getByRole('button', { name: mode, exact: true });
      if (mode !== '类型') {
        await page.keyboard.press('Tab');
        await expect(button).toBeFocused();
      }
      await button.press(mode === '类型' ? 'Enter' : 'Space');
      await expect(grouping.getByRole('button', { pressed: true })).toHaveText(mode);
      await expect(scope.getByRole('button', { name: '全部范围 1', pressed: true })).toBeVisible();
      await expect(categories.getByRole('button', { name: group, expanded: true })).toBeVisible();
      await expect(plan).toBeVisible();
    }
    await expect(plan).toHaveAccessibleDescription(/画布隐藏.*主张冲突/);
    await expect(plan).not.toContainText(/待核实|主张冲突|匿名举报/);

    const asOf = timelineDate(page);
    const time = await asOf.innerText();
    const viewport = page.getByTestId('graph-canvas').locator('.react-flow__viewport');
    const camera = await viewport.evaluate((element) => getComputedStyle(element).transform);
    await plan.click();
    await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
    await expect(inspector.getByText(/据消息人士称，黄仁勋计划辞去英伟达CEO/)).toBeVisible();
    await expect(inspector.getByText('待核实', { exact: true })).toBeVisible();
    await expect(ceoEdge.getByTestId('relation-edge-highlight-' + ceoFactId)).toBeAttached();
    await expect(planEdge).toHaveCount(0);
    await expect(asOf).toHaveText(time);
    await expect(viewport).toHaveCSS('transform', camera);
    await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
    await expect(inspector.getByRole('blockquote').filter({ hasText: '黄仁勋计划辞去英伟达 CEO' })).toBeVisible();
    await expect(inspector.getByText(sourceTitle, { exact: true })).toHaveCount(0);
    await openCanvasFilters(page);
    await expect(tier3).not.toBeChecked();
    await filterTrigger(page).click();

    const jensenNode = page.getByTestId(`entity-node-${jensenId}`);
    await page.locator('.react-flow__node').filter({ has: jensenNode }).press('Enter');
    await expect(jensenNode).toHaveAttribute('data-selected', 'true');
    await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
    await inspector.locator('summary', { hasText: '支撑证据摘录' }).click();
    const entityEvidence = inspector.getByRole('region', { name: '支撑证据摘录' });
    const originalExcerpt = entityEvidence.locator('blockquote').filter({ hasText: 'Jensen Huang founded NVIDIA in 1993' }).first();
    await expect(originalExcerpt).toBeAttached();
    const sourceGroup = originalExcerpt.locator('xpath=ancestor::details[1]');
    if (await sourceGroup.getAttribute('open') === null) await sourceGroup.locator('summary').click();
    await expect(originalExcerpt).toBeVisible();
    await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
    await expect(inspector.getByRole('heading', { name: 'Jensen Huang', exact: true })).toBeVisible();
    await search.clear();
    await expect(relations).toHaveAttribute('aria-expanded', 'false');
  });

  test('[F2][F3][F4][M2] relation detail wraps long names and interval metadata at minimum width', async ({ page }) => {
    const snapshotPath = `/api/v1/cases/${NVIDIA}/snapshot`;
    const response = await page.request.get(snapshotPath);
    expect(response.ok()).toBe(true);
    const snapshot: Snapshot = await response.json();
    const source = snapshot.entities.find((entity) => entity.name === '美国司法部反垄断局')!;
    const target = snapshot.entities.find((entity) => entity.aliases.includes('Nvidia'))!;
    const fact = snapshot.relations.find((item) =>
      item.from_entity === source.id && item.to_entity === target.id && item.relation_type === 'INVESTIGATES',
    )!;
    const sourceName = 'United States Department of Justice Antitrust Division';
    await page.route(`**${snapshotPath}`, (route) => route.fulfill({
      json: {
        ...snapshot,
        entities: snapshot.entities.map((entity) =>
          entity.id === source.id ? { ...entity, display_name: sourceName } : entity),
        relations: [...snapshot.relations, {
          ...fact, id: 'duplicate-investigation', display_valid_at_ts: fact.display_valid_at_ts + 60_000,
        }],
      },
    }));

    await openCase(page, NVIDIA);
    const browser = page.getByRole('complementary', { name: '对象浏览器' });
    await browser.getByRole('searchbox').fill(fact.relation_type);
    const row = browser.locator('button[data-relation-id="' + fact.id + '"]');
    await expect(row).toHaveAccessibleName(sourceName + ' 调查 Nvidia · 待核实');
    await expect(row).toHaveAccessibleDescription(/^生效起点 .+$/);
    await row.click();

    const inspector = page.getByRole('complementary', { name: '检查器面板' });
    const panel = inspector.getByRole('region', { name: '详情' });
    const from = panel.getByRole('button', { name: sourceName, exact: true });
    const to = panel.getByRole('button', { name: 'Nvidia', exact: true });
    const interval = panel.locator('dt').filter({ hasText: /^有效时间区间$/ }).locator('xpath=following-sibling::dd[1]');
    const statement = panel.getByRole('heading', { name: fact.statement!, exact: true });

    await inspector.getByRole('separator', { name: '调整检查器宽度' }).press('Home');
    await expect(inspector).toHaveCSS('width', '220px');
    await expect(statement).toBeVisible();
    await expect(from).toBeVisible();
    await expect(to).toBeVisible();
    await expect(interval).toContainText('→');
    await expect.poll(() => panel.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);

    const asOf = timelineDate(page);
    const previousTime = await asOf.innerText();
    await interval.getByRole('button', { name: '跳到开始时间' }).press('Enter');
    await expect(asOf).not.toHaveText(previousTime);

    await to.press('Enter');
    await expect(panel.getByRole('heading', { name: 'Nvidia', exact: true })).toBeVisible();
  });

  test('[F2][F3][F4][M2] entity scope inspects a hidden fixture entity without moving the canvas', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openCase(page, NVIDIA);
    const response = await page.request.get(`/api/v1/cases/${NVIDIA}/snapshot`);
    expect(response.ok()).toBe(true);
    const snapshot: Snapshot = await response.json();
    const jensen = snapshot.entities.find((entity) => entity.name === 'Jensen Huang');
    const hongKong = snapshot.entities.find((entity) => entity.name === '英伟达官方 X 账号');
    if (!jensen || !hongKong) throw new Error('Expected Jensen Huang and the Nvidia X account in the fixture');

    const browser = page.getByRole('complementary', { name: '对象浏览器' });
    const scope = browser.getByRole('group', { name: '实体范围' });
    const types = browser.getByRole('group', { name: '实体类别' });
    const search = browser.getByRole('searchbox', { name: '搜索信源、实体或关系' });
    const inspector = page.getByRole('complementary', { name: '检查器面板' });
    const canvas = page.getByTestId('graph-canvas');
    const viewport = canvas.locator('.react-flow__viewport');
    const nodes = canvas.getByTestId(/^entity-node-/);
    const jensenNode = canvas.getByTestId(`entity-node-${jensen.id}`);
    const hongKongNode = canvas.getByTestId(`entity-node-${hongKong.id}`);
    const all = (count: number) => scope.getByRole('button', { name: `全部范围 ${count}`, exact: true });
    const current = (count: number) => scope.getByRole('button', { name: `当前可见 ${count}`, exact: true });

    const allCount = snapshot.entities.length;
    await expect(current(allCount)).toHaveAttribute('aria-pressed', 'true');
    await expect(all(allCount)).toHaveAttribute('aria-pressed', 'false');
    await expect(nodes).toHaveCount(allCount);
    await expect(hongKongNode).toBeVisible();

    const filters = await openCanvasFilters(page);
    const locationFilter = filters.getByRole('group', { name: '实体类型' }).getByRole('checkbox', { name: '物品', exact: true });
    await locationFilter.uncheck();
    const withoutLocations = snapshot.entities.filter((entity) => entity.type !== 'Object');
    await expect(current(withoutLocations.length)).toHaveAttribute('aria-pressed', 'true');
    await expect(nodes).toHaveCount(withoutLocations.length);
    await filterTrigger(page).click();

    const timeline = page.getByTestId('timeline-slider');
    const start = Number(await timeline.getAttribute('min'));
    const earliestCount = withoutLocations.filter((entity) => entity.first_seen_ts <= start).length;
    expect(earliestCount).toBeLessThan(withoutLocations.length);
    await timeline.press('Home');
    await expect(nodes).toHaveCount(earliestCount);
    await expect(current(earliestCount)).toHaveAttribute('aria-pressed', 'true');
    await expect(all(allCount)).toBeVisible();

    const beforeFocus = await viewport.evaluate((element) => getComputedStyle(element).transform);
    await search.fill('Jensen Huang');
    await expect(current(1)).toHaveAttribute('aria-pressed', 'true');
    await search.press('Enter');
    await expect(jensenNode).toHaveAttribute('data-selected', 'true');
    await expect(viewport).not.toHaveCSS('transform', beforeFocus);
    await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
    await expect(inspector.getByRole('heading', { name: 'Jensen Huang', exact: true })).toBeVisible();

    await search.fill('英伟达官方 X 账号');
    await expect(current(0)).toHaveAttribute('aria-pressed', 'true');
    const hongKongRow = types.getByRole('button', { name: '英伟达官方 X 账号', exact: true });
    await expect(hongKongRow).toHaveCount(0);
    await all(1).click();
    await expect(types.getByRole('button', { name: '物品 1' })).toHaveAttribute('aria-expanded', 'true');
    await expect(hongKongRow).toHaveText('英伟达官方 X 账号');
    await expect(hongKongRow).toHaveAccessibleDescription('画布隐藏');

    const asOf = timelineDate(page);
    const time = await asOf.innerText();
    const camera = await viewport.evaluate((element) => getComputedStyle(element).transform);
    await hongKongRow.click();
    await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
    await expect(inspector.getByRole('heading', { name: '英伟达官方 X 账号', exact: true })).toBeVisible();
    await inspector.locator('summary', { hasText: '支撑证据摘录' }).click();
    const evidence = inspector.getByRole('region', { name: '支撑证据摘录' });
    const accountExcerpt = evidence.locator('blockquote').filter({ hasText: '英伟达官方 X 账号发布声明，回应近日流传的管理层变动消息。' });
    await expect(accountExcerpt).toBeAttached();
    const sourceGroup = accountExcerpt.locator('xpath=ancestor::details[1]');
    if (await sourceGroup.getAttribute('open') === null) await sourceGroup.locator('summary').click();
    await expect(accountExcerpt).toBeVisible();
    await expect(evidence.getByRole('blockquote').filter({ hasText: 'Jensen Huang founded NVIDIA in 1993' })).toHaveCount(0);

    await expect(jensenNode).toHaveAttribute('data-selected', 'true');
    await expect(hongKongNode).toHaveCount(0);
    await expect(nodes).toHaveCount(earliestCount);
    await expect(canvas.getByTestId('hidden-entity-reveal-prompt')).toHaveCount(0);
    await expect(asOf).toHaveText(time);
    await expect(viewport).toHaveCSS('transform', camera);
    await openCanvasFilters(page);
    await expect(locationFilter).not.toBeChecked();
  });

  for (const reopenInspector of [false, true]) {
    test(`[M2][F2] relation focus fits the resulting node sizes ${reopenInspector ? 'with resized inspector reopening' : 'with inspector open'}`, async ({ page }) => {
      await page.setViewportSize({ width: 1315, height: 754 });
      if (!reopenInspector) await page.emulateMedia({ reducedMotion: 'reduce' });
      await openCase(page, NVIDIA);
      const canvas = page.getByTestId('graph-canvas');
      const inspector = page.getByRole('complementary', { name: '检查器面板', exact: true });
      const response = await page.request.get(`/api/v1/cases/${NVIDIA}/snapshot`);
      expect(response.ok()).toBe(true);
      const snapshot: Snapshot = await response.json();
      const fact = snapshot.relations.find(candidate => candidate.statement?.includes('调查 NVIDIA CUDA development platform'));
      if (!fact) throw new Error('Expected the CUDA investigation relation in the fixture');
      const { id, from_entity, to_entity } = fact;
      const factText = fact.statement!;
      const source = canvas.getByTestId(`entity-node-${from_entity}`);
      const target = canvas.getByTestId(`entity-node-${to_entity}`);
      await expect(target).toHaveAttribute('data-lod', 'overview');
      await page.getByTestId('canvas-first-view').getByRole('button', { name: '适配全部' }).click();
      await expect(target).not.toHaveAttribute('data-lod', 'overview');
      const zoomOut = canvas.getByRole('button', { name: '缩小', exact: true });
      for (let step = 0; step < 4 && (await target.getAttribute('data-lod')) !== 'dot'; step++) await zoomOut.click();
      await expect(target).toHaveAttribute('data-lod', 'dot');

      if (reopenInspector) {
        await dragSidebar(page, inspector.getByRole('separator', { name: '调整检查器宽度' }), -112);
        await expect(inspector).toHaveCSS('width', '454px');
        await inspector.getByRole('button', { name: '关闭详情' }).click();
        await expect(inspector).toHaveCount(0);
        await page.getByTestId('timeline-drawer-toggle').click();
      }

      const endpoints = [source, target];
      const anchorPositions = () => Promise.all(endpoints.map((node) =>
        node.evaluate((element) => element.parentElement!.style.transform)));
      const originalPositions = await anchorPositions();
      const browser = page.getByRole('complementary', { name: '对象浏览器', exact: true });
      await browser.getByRole('searchbox').fill(factText);
      await browser.locator('[data-relation-id="' + id + '"]').click();
      await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
      await expect(inspector.getByText(factText, { exact: true })).toBeVisible();
      await expect(canvas.getByTestId(`relation-edge-highlight-${id}`)).toBeAttached();
      if (reopenInspector) await expect(inspector).toHaveCSS('width', '454px');
      await expect(target).not.toHaveAttribute('data-lod', 'dot');
      let fittedBounds: { x: number; y: number; right: number; bottom: number } | undefined;
      await expect.poll(async () => {
        const [frame, start, end] = await Promise.all([
          canvas.locator('.vt-canvas-stage').boundingBox(), ...endpoints.map((node) => node.boundingBox()),
        ]);
        if (!frame || !start || !end) throw new Error('Expected the canvas and both endpoints');
        fittedBounds = {
          x: Math.min(start.x, end.x),
          y: Math.min(start.y, end.y),
          right: Math.max(start.x + start.width, end.x + end.width),
          bottom: Math.max(start.y + start.height, end.y + end.height),
        };
        const { x, y, right, bottom } = fittedBounds;
        return Math.max(frame.x - x, frame.y - y, right - frame.x - frame.width, bottom - frame.y - frame.height);
      }).toBeLessThanOrEqual(-4);
      const { x, y, right, bottom } = fittedBounds!;
      for (const selector of ['.vt-canvas-tools', '.vt-timeline-spine']) {
        const control = await page.locator(selector).boundingBox();
        if (!control) throw new Error(`Expected canvas control ${selector}`);
        expect(right <= control.x || x >= control.x + control.width ||
          bottom <= control.y || y >= control.y + control.height).toBe(true);
      }
      expect(await anchorPositions()).toEqual(originalPositions);
    });
  }

  test('[F2][F3][M2] object browser relation colors match canvas strokes and arrows in both themes', async ({ page }) => {
    const snapshotPath = `/api/v1/cases/${NVIDIA}/snapshot`;
    const response = await page.request.get(snapshotPath);
    expect(response.ok()).toBe(true);
    const snapshot: Snapshot = await response.json();
    const seed = snapshot.relations.find(row => row.from_entity !== row.to_entity && row.invalid_at_ts === null)!;
    const categories = Object.entries(objectBrowser.relationTypes);
    const unknownTypes = ['LEGACY_LINK', 'OTHER_LEGACY_LINK'];
    const relations = [...categories.map(([type]) => type), ...unknownTypes].map(relation_type => ({
      ...seed, id: 'palette-' + relation_type, relation_type,
      verification_state: relation_type === 'CAUSED' ? 'verified' as const : 'unverified' as const,
      is_unsourced_hypothesis: relation_type === 'LEGACY_LINK',
      has_open_conflict: relation_type === 'CAUSED',
      invalid_at_ts: relation_type === 'CAUSED' ? seed.display_valid_at_ts + 60_000 : null,
      evidence_count: 0, evidences: [],
    }));
    await page.route('**' + snapshotPath, route => route.fulfill({ json: { ...snapshot, relations } }));

    await page.setViewportSize({ width: 640, height: 900 });
    await openCase(page, NVIDIA);
    const browser = page.getByRole('complementary', { name: '对象浏览器' });
    const separator = browser.getByRole('separator');
    const expandBrowser = page.getByRole('button', { name: '展开对象浏览器' });
    await expandBrowser.click();
    await separator.press('Home');
    await expect(browser).toHaveCSS('width', '128px');
    const relationGroups = browser.getByRole('group', { name: '关系分类' });
    const canvas = page.getByTestId('graph-canvas');
    const root = page.getByTestId('workbench-root');
    const factEdge = (type: string) => canvas.getByTestId(`relation-edge-palette-${type}`);
    const hypothesisEdge = factEdge('LEGACY_LINK');
    const hypothesisPath = hypothesisEdge.locator('path[id]');

    const palette = [];
    for (const [appearance, label] of [['light', '浅色'], ['dark', '深色']]) {
      await page.getByRole('button', { name: '案件设置' }).click();
      await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name: label }).click();
      await page.keyboard.press('Escape');
      await expect(root).toHaveAttribute('data-workbench-theme', appearance);
      await expandBrowser.click();
      const colors = new Set<string>();
      const neutralColor = await factEdge('RELATED_TO').locator('path[id]').evaluate((el) => getComputedStyle(el).stroke);
      const backgrounds = await Promise.all([canvas, browser].map((surface) =>
        surface.evaluate((el) => getComputedStyle(el).backgroundColor)));

      for (const [name, types] of [
        ...categories.map(([type, title]) => [`${title} 1`, [type]] as const),
        ['其他类型 2', unknownTypes] as const,
      ]) {
        const group = relationGroups.getByRole('button', { name, exact: true });
        const dot = group.locator('.vt-outline-relation-key');
        await expect(dot).toHaveAttribute('aria-hidden', 'true');
        await expect(dot).toHaveCSS('border-radius', '50%');
        const color = await dot.evaluate((el) => getComputedStyle(el).backgroundColor);
        colors.add(color);
        if (name === '其他类型 2') expect(color).toBe(neutralColor);
        for (const background of backgrounds) expect(contrastRatio(color, background)).toBeGreaterThanOrEqual(3);

        const geometry = await group.evaluate((el) => {
          const row = el.getBoundingClientRect();
          const key = el.querySelector('.vt-outline-relation-key')!.getBoundingClientRect();
          const count = el.querySelector('.vt-outline-count')!.getBoundingClientRect();
          return {
            size: [key.width, key.height],
            fits: key.left >= row.left && key.right < count.left && count.right <= row.right,
            rightInset: row.right - count.right,
          };
        });
        expect(geometry).toEqual({ size: [8, 8], fits: true, rightInset: 6 });

        for (const type of types) {
          const edge = factEdge(type);
          await expect(edge.locator('path[id]')).toHaveCSS('stroke', color);
          await expect(edge.locator('polygon')).toHaveCSS('fill', color);
          if (type === 'AFFILIATED_WITH' || type === 'LEGACY_LINK') {
            if (await group.getAttribute('aria-expanded') === 'false') await group.click();
            const row = relationGroups.locator(`[data-relation-id="palette-${type}"]`);
            const arrow = row.locator('.vt-outline-relation-arrow path');
            const neutral = await group.locator('.vt-outline-count').evaluate(el => getComputedStyle(el).color);
            await expect(row).toHaveAttribute('aria-pressed', 'false');
            await expect(arrow).toHaveCSS('stroke', neutral);
            await row.click();
            await expect(row).toHaveAttribute('aria-pressed', 'true');
            await expect(arrow).toHaveCSS('stroke', color);
          }
        }

      }
      expect(colors.size).toBe(categories.length);
      palette.push([...colors]);
    }
    expect(palette[0]).not.toEqual(palette[1]);

    await expect(hypothesisPath).toHaveAttribute('stroke-dasharray', '5 4');
    await expect(hypothesisPath).toHaveCSS('stroke-width', '1.25px');
    const hypothesisHit = hypothesisEdge.locator('.react-flow__edge-interaction');
    await expect(hypothesisHit).toHaveCSS('stroke-width', '18px');


    await page.getByRole('button', { name: '收起对象浏览器' }).click();
    const zoomOut = page.getByRole('button', { name: '缩小', exact: true });
    for (let step = 0; step < 10; step++) await zoomOut.click();
    await expect(canvas.locator('[data-lod="dot"]').first()).toBeAttached();
    const disputed = factEdge('CAUSED');
    await expect(disputed).toHaveCSS('animation-name', 'none');
    await expect(disputed.locator('.react-flow__edge-interaction')).toHaveCSS('stroke-width', '18px');
    await expect(disputed.locator('path[id]')).toHaveCSS('stroke-width', '2px');
    const outline = disputed.locator('.vt-relation-conflict');
    await expect(outline).toHaveCSS('animation-name', 'none');
    await expect(outline).toHaveCSS('stroke-width', '6px');
    await expect(outline).toHaveAttribute('vector-effect', 'non-scaling-stroke');
    await expect(disputed.locator('path[id]').locator('..')).toHaveAttribute('opacity', '0.35');
    await expandBrowser.click();
    const disputedDot = relationGroups.getByRole('button', { name: '因果 1', exact: true })
      .locator('.vt-outline-relation-key');
    await expect(disputed.locator('path[id]')).toHaveCSS('stroke',
      await disputedDot.evaluate((el) => getComputedStyle(el).backgroundColor));
  });

  test('[M2][F2] object browser disclosures form a vertical hierarchy at desktop and minimum widths', async ({ page }) => {
    await openCase(page, NVIDIA);
    const browser = page.getByRole('complementary', { name: '对象浏览器', exact: true });
    const search = browser.getByRole('searchbox', { name: '搜索信源、实体或关系', exact: true });
    const separator = browser.getByRole('separator');
    const disclosure = (name: RegExp) =>
      browser.getByRole('button', { name }).and(browser.locator('button[aria-expanded]'));
    const sources = disclosure(/^信源 \d+$/);
    const entities = disclosure(/^实体 \d+$/);
    const relations = disclosure(/^关系 \d+$/);
    const sourceKinds = [/^文档 \d+$/, /^图片 \d+$/, /^笔记 \d+$/].map(disclosure);
    const documents = sourceKinds[0];
    const entityTypes = [/^人物 \d+$/, /^组织 \d+$/, /^地点 \d+$/, /^物品 \d+$/, /^事件 \d+$/, /^概念 \d+$/].map(disclosure);
    const relationCategoriesGroup = browser.getByRole('group', { name: '关系分类' });
    const relationGroups = relationCategoriesGroup.locator('button[aria-expanded]');
    const entityScope = browser.getByRole('group', { name: '实体范围' });
    const scope = browser.getByRole('group', { name: '关系范围' });
    const grouping = browser.getByRole('group', { name: '关系分组方式' });
    await expect(sources).toHaveAttribute('aria-expanded', 'true');
    await expect(entities).toHaveAttribute('aria-expanded', 'true');
    await expect(entityScope.getByRole('button', { name: /^当前可见 \d+$/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(relations).toHaveAttribute('aria-expanded', 'true');
    await expect(scope).toBeVisible();
    for (const row of [entityScope, scope, grouping]) {
      await expect(row).toHaveCSS('border-width', '1px');
    }
    await expect(browser.getByRole('tablist')).toHaveCount(0);

    await sources.press('Space');
    await expect(sources).toBeFocused();
    await expect(sources).toHaveAttribute('aria-expanded', 'false');
    await expect(documents).toBeHidden();
    await expect(entities).toHaveAttribute('aria-expanded', 'true');
    await sources.press('Enter');
    await expect(sources).toHaveAttribute('aria-expanded', 'true');

    const annualReport = browser.getByRole('button', { name: /Jensen Huang 官方简介/ });
    await expect(annualReport).toBeHidden();
    await documents.press('Enter');
    await expect(documents).toHaveAttribute('aria-expanded', 'true');
    await expect(annualReport).toBeVisible();
    await documents.press('Space');
    await expect(annualReport).toBeHidden();

    await relations.press('Space');
    await expect(relations).toBeFocused();
    await expect(relations).toHaveAttribute('aria-expanded', 'false');
    await expect(scope).toBeHidden();
    await relations.press('Enter');
    await expect(relations).toHaveAttribute('aria-expanded', 'true');
    await expect(scope).toBeVisible();
    const affiliation = disclosure(/^归属与任职 \d+$/);
    await expect(affiliation).toBeVisible();
    const relationCategories = await relationGroups.all();
    const countFrom = (label: string) => Number(label.trim().split(/\s+/).at(-1));
    const groupCounts = (await relationGroups.allTextContents()).map(countFrom);
    expect(groupCounts.every((count) => count > 0)).toBe(true);
    expect(groupCounts.reduce((total, count) => total + count, 0)).toBe(
      countFrom(await scope.getByRole('button', { name: /^当前可见 \d+$/ }).innerText()),
    );
    await entities.press('Enter');
    await expect(entityScope).toBeHidden();
    await expect(entityTypes[0]).toBeHidden();
    await expect(relations).toHaveAttribute('aria-expanded', 'true');
    await entities.press('Enter');

    async function geometry(row: Locator) {
      await expect(row).toBeVisible();
      return row.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        const content = [...range.getClientRects()];
        return {
          top: bounds.top,
          bottom: bounds.bottom,
          left: bounds.left,
          right: bounds.right,
          fits: content.every((rect) => rect.left >= bounds.left && rect.right <= bounds.right &&
            rect.top >= bounds.top && rect.bottom <= bounds.bottom),
          textLines: new Set(content.map((rect) => rect.top)).size,
        };
      });
    }

    async function checkHierarchy(width: number) {
      await expect(browser).toHaveCSS('width', `${width}px`);
      const panel = (await browser.boundingBox())!;
      const rows = [sources, ...sourceKinds, entities, ...entityTypes, relations, ...relationCategories];
      const boxes = await Promise.all(rows.map(geometry));
      expect((await geometry(search)).bottom).toBeLessThanOrEqual(boxes[0].top);
      for (const [index, box] of boxes.entries()) {
        if (index > 0) {
          expect(box.top).toBeGreaterThan(boxes[index - 1].top);
          expect(box.top).toBeGreaterThanOrEqual(boxes[index - 1].bottom);
        }
        expect(box.left).toBeGreaterThanOrEqual(panel.x);
        expect(box.right).toBeLessThanOrEqual(panel.x + panel.width);
        expect(box.fits).toBe(true);
      }
      for (const [parent, children] of [[sources, sourceKinds], [entities, entityTypes], [relations, relationCategories]] as const) {
        const parentBox = boxes[rows.indexOf(parent)];
        for (const child of children) {
          expect(boxes[rows.indexOf(child)].left).toBeGreaterThan(parentBox.left);
          await expect(child).toHaveAttribute('aria-expanded', 'false');
        }
      }
      const scopeButtons = scope.getByRole('button', { name: /^(当前可见|全部范围) \d+$/ });
      const groupingButtons = grouping.getByRole('button');
      await expect(scopeButtons).toHaveCount(2);
      await expect(groupingButtons).toHaveText(['类型', '口径', '核实', '冲突复核']);
      const categoryBox = await geometry(relationCategoriesGroup);
      let previousBottom = boxes[rows.indexOf(relations)].bottom;
      const scopeBox = await geometry(scope);
      for (const [row, buttons] of [[scope, scopeButtons], [grouping, groupingButtons]]) {
        const rowBox = await geometry(row);
        expect(rowBox.top).toBeGreaterThanOrEqual(previousBottom);
        expect(rowBox.bottom).toBeLessThanOrEqual(categoryBox.top);
        expect(rowBox.left).toBe(scopeBox.left);
        expect(rowBox.right).toBe(scopeBox.right);
        expect(rowBox.left).toBeLessThanOrEqual(categoryBox.left);
        expect(rowBox.right).toBeGreaterThanOrEqual(categoryBox.right);
        expect(rowBox.left).toBeGreaterThanOrEqual(panel.x);
        expect(rowBox.right).toBeLessThanOrEqual(panel.x + panel.width);

        const buttonBoxes = await Promise.all((await buttons.all()).map(geometry));
        let previousRight = rowBox.left;
        for (const [index, box] of buttonBoxes.entries()) {
          expect(box.top).toBe(buttonBoxes[0].top);
          expect(box.bottom).toBe(buttonBoxes[0].bottom);
          expect(box.left).toBeGreaterThanOrEqual(previousRight);
          expect(box.right).toBeLessThanOrEqual(rowBox.right);
          expect(box.fits).toBe(true);
          expect(box.textLines).toBeLessThanOrEqual(width === 128 && (row === scope || index === 3) ? 2 : 1);
          previousRight = box.right;
        }
        previousBottom = rowBox.bottom;
      }
      expect(await browser.locator('.vt-sidebar-content').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

      const counts = await browser.locator('.vt-outline-row:visible > .vt-outline-count').evaluateAll((elements) => {
        const range = document.createRange();
        return elements.map((element) => {
          const text = element.firstChild!;
          const value = text.textContent!;
          const digits = Array.from(value, (_, index) => {
            range.setStart(text, index);
            range.setEnd(text, index + 1);
            const { right, width } = range.getBoundingClientRect();
            return { right, width };
          });
          return { label: element.parentElement!.textContent, digits };
        });
      });
      expect(counts).toHaveLength(rows.length);
      expect(counts.map(({ digits }) => digits.length)).toEqual(expect.arrayContaining([1, 2]));
      const anchor = counts[0].digits.at(-1)!.right;
      const digitWidth = counts[0].digits[0].width;
      expect(digitWidth).toBeGreaterThan(0);
      // Range measures the digits even when the count element reserves extra space.
      for (const { label, digits } of counts) {
        expect(digits.at(-1)!.right, `${width}px sidebar, ${label} text right edge`).toBeCloseTo(anchor, 1);
        for (const digit of digits) {
          expect(digit.width, `${width}px sidebar, ${label} digit width`).toBeCloseTo(digitWidth, 1);
        }
      }
    }

    await checkHierarchy(290);
    await separator.press('Home');
    await checkHierarchy(200);
    await page.setViewportSize({ width: 640, height: 900 });
    await page.getByRole('button', { name: '展开对象浏览器' }).click();
    await expect(separator).toHaveAttribute('aria-valuemin', '128');
    await separator.press('Home');
    await checkHierarchy(128);

    await documents.press('Enter');
    await sourceKinds[1].press('Enter');
    const title = annualReport.getByText('Jensen Huang 官方简介', { exact: true });
    await expect(title).toHaveCSS('text-overflow', 'ellipsis');
    expect(await title.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    const [sourceBounds, badgeBounds] = await Promise.all([
      annualReport.boundingBox(), annualReport.getByText('T1', { exact: true }).boundingBox(),
    ]);
    expect(sourceBounds!.x + sourceBounds!.width - badgeBounds!.x - badgeBounds!.width).toBeCloseTo(8, 0);
    expect(badgeBounds!.width).toBeGreaterThanOrEqual(24);

    const colors = {
      light: ['rgb(8, 114, 87)', 'rgb(133, 77, 14)', 'rgb(180, 35, 24)'],
      dark: ['rgb(110, 231, 183)', 'rgb(252, 211, 77)', 'rgb(252, 165, 165)'],
    };
    const sourceLegends = [
      { glyph: 'file-text', light: 'rgb(29, 78, 216)', dark: 'rgb(147, 197, 253)' },
      { glyph: 'image', light: 'rgb(109, 40, 217)', dark: 'rgb(196, 181, 253)' },
      { glyph: 'notebook-pen', light: 'rgb(154, 88, 8)', dark: 'rgb(251, 191, 36)' },
    ];
    const sourceIcons = sourceLegends.map(({ glyph }, index) =>
      sourceKinds[index].locator(`:scope > span.shrink-0 > svg.lucide-${glyph}`));
    const sourceCategories = browser.getByRole('group', { name: '信源类别' });
    for (const theme of ['light', 'dark'] as const) {
      if (theme === 'dark') {
        await page.getByRole('button', { name: '案件设置' }).click();
        await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name: '深色' }).click();
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: '展开对象浏览器' }).click();
      }
      for (const [index, icon] of sourceIcons.entries()) {
        await expect(icon).toBeVisible();
        await expect(icon).toHaveAttribute('aria-hidden', 'true');
        await expect(icon).toHaveCSS('width', '14px');
        await expect(icon).toHaveCSS('height', '14px');
        await expect(icon).toHaveCSS('stroke', sourceLegends[index][theme]);
        await expect(icon).toHaveCSS('transform', 'none');
      }
      for (const [index, foreground] of colors[theme].entries()) {
        const badge = sourceCategories.locator(`.vt-rating-badge[data-tier="${index + 1}"]`).first();
        const row = badge.locator('xpath=ancestor::button[1]');
        await expect(badge).toHaveCSS('color', foreground);
        await expect(badge).toHaveCSS('box-shadow', /inset/);
        const idleFill = await badge.evaluate((el) => getComputedStyle(el).backgroundColor);
        await row.click();
        await expect(row).toHaveAttribute('aria-pressed', 'true');
        await expect(badge).toHaveCSS('background-color', idleFill);
        const background = await badge.evaluate((el) => {
          const context = document.createElement('canvas').getContext('2d')!;
          context.fillStyle = getComputedStyle(el).backgroundColor;
          context.fillRect(0, 0, 1, 1);
          return Array.from(context.getImageData(0, 0, 1, 1).data);
        });
        const [r, g, b, alpha] = background;
        expect(alpha).toBe(255);
        expect(contrastRatio(foreground, `rgb(${r}, ${g}, ${b})`)).toBeGreaterThanOrEqual(4.5);
      }
    }

    await scope.getByRole('button', { name: /^全部范围 \d+$/ }).click();
    const count = countFrom(await affiliation.innerText());
    expect(count).toBeGreaterThan(0);
    await affiliation.press('Enter');
    await expect(affiliation).toHaveAttribute('aria-expanded', 'true');
    const resultsId = await affiliation.getAttribute('aria-controls');
    expect(resultsId).toBeTruthy();
    const seenRelations = new Set<string>();
    const scroller = browser.locator('[data-guide-target="browse"]');
    await scroller.evaluate((element) => { element.scrollTop = 0; });
    for (let step = 0; step < count + 2; step++) {
      for (const id of await browser.locator(`[id="${resultsId}"] [data-relation-id]`).evaluateAll(
        (items) => items.map((item) => item.getAttribute('data-relation-id')!),
      )) seenRelations.add(id);
      if (seenRelations.size === count) break;
      await scroller.evaluate((element) => { element.scrollTop += 100; });
      await page.waitForTimeout(50);
    }
    expect(seenRelations.size).toBe(count);

    await search.fill('Jensen Huang 担任 NVIDIA 的首席执行官（CEO）。');
    const relation = browser.getByRole('group', { name: '关系分类' })
      .getByRole('button', { name: 'Jensen Huang 归属与任职 Nvidia · 已证实', exact: true });
    await expect(browser).toHaveCSS('width', '128px');
    await expect(relation).toContainText('Jensen Huang');
    await expect(relation).toContainText('Nvidia');
    const icon = relation.locator('svg.vt-outline-relation-arrow');
    await expect(icon).toHaveAttribute('aria-hidden', 'true');
    await expect(icon.locator('path')).toHaveCSS('stroke-width', '1.25px');
    const [row, start, arrow, end] = await Promise.all([
      relation.boundingBox(),
      relation.getByText('Jensen Huang', { exact: true }).boundingBox(),
      icon.boundingBox(),
      relation.getByText('Nvidia', { exact: true }).boundingBox(),
    ]);
    if (!row || !start || !arrow || !end) {
      throw new Error('Expected both relation endpoints and the arrow in the compact row');
    }
    expect(arrow.width).toBe(16);
    expect(arrow.height).toBe(10);
    expect(start.x + start.width).toBeLessThanOrEqual(arrow.x + 1);
    expect(arrow.x + arrow.width).toBeLessThanOrEqual(end.x + 1);
    const rowCenter = row.y + row.height / 2;
    for (const box of [start, arrow, end]) {
      expect(Math.abs(box.y + box.height / 2 - rowCenter)).toBeLessThanOrEqual(1);
      expect(box.width).toBeGreaterThan(0);
    }
    expect(start.width).toBeGreaterThanOrEqual(16);
    expect(end.width).toBeGreaterThanOrEqual(16);
    expect(row.height).toBeLessThanOrEqual(30);
    expect(end.x + end.width).toBeLessThanOrEqual(row.x + row.width);
    expect(await relation.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await browser.locator('.vt-sidebar-content').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

    await expect(relation).toHaveAttribute('title', /Jensen Huang.*Nvidia.*已证实/);
    await affiliation.press('Tab');
    await expect(relation).toBeFocused();
    await expect(relation).toHaveCSS('outline-style', 'solid');
    for (const name of ['Jensen Huang', 'Nvidia']) {
      const endpoint = relation.getByText(name, { exact: true });
      await expect(endpoint).toHaveCSS('white-space', 'normal');
      expect(await endpoint.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        return [...range.getClientRects()].every((rect) =>
          rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 && rect.bottom <= bounds.bottom + 1,
        );
      })).toBe(true);
    }
    await relation.press('Enter');
    await expect(relation).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Shift+Tab');
    await expect(affiliation).toBeFocused();
    await expect(relation.getByText('Jensen Huang', { exact: true })).toHaveCSS('white-space', 'nowrap');

    await expect(sources).toHaveAccessibleName('信源 0');
    await sources.press('Enter');
    for (const icon of sourceIcons) await expect(icon).toBeVisible();
  });

  test('[F3] dragging the time scrubber updates time without moving the panel or calling the API', async ({
    page,
  }) => {
    const { consoleErrors, pageErrors } = trackBrowserErrors(page);

    await openCase(page, NVIDIA);

    const apiRequests: string[] = [];
    const onRequest = (req: Request) => {
      if (apiPath(req).startsWith('/api/v1/')) {
        apiRequests.push(`${req.method()} ${apiPath(req)}`);
      }
    };
    page.on('request', onRequest);

    const slider = page.getByTestId('timeline-slider');
    const minVal = Number(await slider.getAttribute('min'));
    const maxVal = Number(await slider.getAttribute('max'));
    expect(maxVal).toBeGreaterThan(minVal);

    const asOfInput = timelineDate(page);
    const initialAsOf = await asOfInput.innerText();

    const mini = page.getByTestId('timeline-mini-track');
    const initialTrack = await mini.boundingBox();
    expect(initialTrack).not.toBeNull();
    const box = await slider.boundingBox();
    if (!box) throw new Error('Expected a visible timeline slider');
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * 0.9, y);
    await page.mouse.down();
    try {
      for (const ratio of [0.75, 0.5, 0.25, 0.1, 0.6]) {
        await page.mouse.move(box.x + box.width * ratio, y, { steps: 3 });
      }
      await expect(asOfInput).not.toHaveText(initialAsOf);
      expect(await mini.boundingBox()).toEqual(initialTrack);
      await page.mouse.move(box.x + box.width * 0.95, y, { steps: 3 });
    } finally {
      await page.mouse.up();
    }

    // Also exercise Step Back & Step Forward buttons
    const timeline = page.getByTestId('timeline-console');
    const stepBack = timeline.getByRole('button', { name: '上一步' });
    const stepForward = timeline.getByRole('button', { name: '下一步' });
    await stepBack.click();
    await stepBack.click();
    await expect(asOfInput).not.toHaveText(initialAsOf);

    const steppedAsOf = await asOfInput.innerText();
    await stepForward.click();
    await expect(asOfInput).not.toHaveText(steppedAsOf);
    await page.getByRole('button', { name: '跳至末尾' }).click();
    await expect(asOfInput).toHaveText(initialAsOf);
    await expect(slider).toHaveAttribute('min', String(minVal));
    await expect(slider).toHaveValue(String(maxVal));

    page.off('request', onRequest);

    expect(apiRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('[F2][F3][09] immersive preview pans and plays without inspecting or changing the working view', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const snapshot = graphSnapshot();
    const middle = graphStart + 86_400_000;
    const end = middle + 86_400_000;
    snapshot.relations = [
      relation('early', 'a', 'b', '交班记录'),
      relation('middle', 'b', 'c', '港口复核', { valid_at_ts: middle, display_valid_at_ts: middle }),
      relation('late', 'c', 'a', '复核完成', { valid_at_ts: end, display_valid_at_ts: end }),
      relation('synthetic', 'a', 'c', '推演关系', {
        valid_at_ts: middle, display_valid_at_ts: middle, has_synthetic_evidence: true,
      }),
    ];
    await mockGraph(page, snapshot);
    await openCase(page, snapshot.case.id);
    const browser = page.getByRole('complementary', { name: '对象浏览器' });
    const inspector = page.getByRole('complementary', { name: '检查器面板' });
    const canvas = page.getByTestId('graph-canvas');
    const viewport = canvas.locator('.react-flow__viewport');
    const camera = () => viewport.evaluate((el) => getComputedStyle(el).transform);
    const zoom = () => viewport.evaluate((el) => new DOMMatrixReadOnly(getComputedStyle(el).transform).a);
    const slider = page.getByTestId('timeline-slider');
    const asOf = timelineDate(page);
    const timeline = page.locator('.vt-timeline-spine');
    const dock = canvas.getByTestId('canvas-controls');
    const addSource = dock.getByRole('button', { name: '添加', exact: true });
    const selectedNode = canvas.getByTestId('entity-node-a');
    const selectedDetail = inspector.getByRole('heading', { name: '南门', exact: true });
    const earlyEdge = canvas.getByTestId('relation-edge-early');
    const filteredEdge = canvas.getByTestId('relation-edge-synthetic');
    const selectMode = dock.getByRole('button', { name: '框选多选 V' });
    const stepBack = page.getByRole('button', { name: '上一步', exact: true });
    const stepForward = page.getByRole('button', { name: '下一步', exact: true });
    const play = timeline.getByRole('button', { name: '播放', exact: true });
    const header = page.getByRole('banner');
    const preview = header.getByRole('button', { name: '预览', exact: true });
    const exitPreview = header.getByRole('button', { name: '退出预览', exact: true });

    await expect(filteredEdge).toBeVisible();
    const filters = await openCanvasFilters(page);
    const hideSynthetic = filters.getByRole('checkbox', { name: '隐藏含推演材料的关系' });
    await hideSynthetic.check();
    await filterTrigger(page).click();
    await expect(filteredEdge).toHaveCount(0);
    await stepBack.click();
    await expect(slider).toHaveValue(String(middle));
    const editTime = await asOf.innerText();
    await expect(addSource).toBeEnabled();
    const browserSeparator = page.getByRole('separator', { name: '调整对象浏览器宽度' });
    await dragSidebar(page, browserSeparator, 48);
    await expect(browser).toHaveCSS('width', '338px');
    const inspectorWidth = await inspector.evaluate(el => getComputedStyle(el).width);
    const toggle = timeline.getByTestId('timeline-drawer-toggle');
    await selectedNode.click();
    await expect(selectedDetail).toBeVisible();
    for (let i = 0; i < 4; i++) await dock.getByRole('button', { name: '缩小', exact: true }).click();
    const workingFrame = (await canvas.boundingBox())!;
    await page.mouse.move(workingFrame.x + 35, workingFrame.y + 45);
    await page.mouse.down();
    await page.mouse.move(workingFrame.x + 155, workingFrame.y + 105, { steps: 5 });
    await page.mouse.up();
    await selectMode.click();
    await expect(selectMode).toHaveAttribute('aria-pressed', 'true');
    const workingCamera = await camera();
    const workingZoom = await zoom();
    const workingCanvas = await canvas.boundingBox();
    const workingTimeline = await timeline.boundingBox();
    const workingUrl = page.url();
    const { consoleErrors, pageErrors } = trackBrowserErrors(page);
    const requests: string[] = [];
    const caseApi = `/api/v1${casePath(snapshot.case.id)}`;
    const onRequest = (request: Request) => {
      const path = apiPath(request);
      const method = request.method();
      if (!path.startsWith('/api/v1/')) return;
      // Preview entry and event-stream reconnection refresh the layout.
      if (method === 'GET' && (path === `${caseApi}/events` || path === `${caseApi}/layout`)) return;
      requests.push(`${method} ${path}`);
    };
    page.on('request', onRequest);

    await expect(preview.locator('svg.lucide-presentation')).toHaveCount(1);
    await preview.click();
    await expectImmersiveCanvas(page);
    await expect.poll(zoom).toBeGreaterThan(workingZoom * 1.25);
    await expectPreviewTimelineDocked(page);
    const expectGraphFitted = async () => {
      const frame = (await canvas.boundingBox())!;
      const panel = (await timeline.boundingBox())!;
      await expect.poll(async () => {
        const cards = await canvas.locator('.react-flow__node').evaluateAll(nodes =>
          nodes.map(node => {
            const { left, right, top, bottom } = node.getBoundingClientRect();
            return { left, right, top, bottom };
          }));
        const left = Math.min(...cards.map(card => card.left));
        const right = Math.max(...cards.map(card => card.right));
        const top = Math.min(...cards.map(card => card.top));
        const bottom = Math.max(...cards.map(card => card.bottom));
        return Math.max(
          Math.abs((left + right) / 2 - (frame.x + frame.width / 2)),
          Math.abs((top + bottom) / 2 - (frame.y + panel.y) / 2),
          frame.x + 8 - left, right - (frame.x + frame.width - 8),
          frame.y + 8 - top, bottom + 8 - panel.y,
        );
      }).toBeLessThan(1);
    };
    await expectGraphFitted();
    await expect(preview).toHaveCount(0);
    await expect(exitPreview.locator('svg.lucide-shrink')).toHaveCount(1);
    await expect(page).toHaveURL(workingUrl);
    await expect(asOf).toHaveText(editTime);
    await expect(earlyEdge).toBeVisible();
    await expect(filteredEdge).toHaveCount(0);
    await expect(canvas.locator('.react-flow__node.draggable')).toHaveCount(0);
    for (const id of ['b', 'c']) {
      const node = canvas.getByTestId(`entity-node-${id}`);
      const point = (await node.boundingBox())!;
      await page.mouse.click(point.x + point.width / 2, point.y + point.height / 2);
      await expect(node).toHaveAttribute('data-selected', 'false');
    }
    const edgePoint = await earlyEdge.locator('path[id="early"]').evaluate((path: SVGPathElement) => {
      const point = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
      return { x: point.x, y: point.y };
    });
    await page.mouse.click(edgePoint.x, edgePoint.y);
    await expect(canvas.getByTestId('relation-edge-highlight-early')).toHaveCount(0);
    await page.keyboard.press('p');
    await page.keyboard.press('v');
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByTestId('path-active-banner')).toHaveCount(0);
    await expect(page.getByRole('searchbox')).toHaveCount(0);
    await expect(page.getByRole('region', { name: /^(详情|AI 分析)$/ })).toHaveCount(0);

    const box = (await canvas.boundingBox())!;
    const dragStart = { x: box.x + box.width - 140, y: box.y + 80 };
    const beforePan = await camera();
    const beforeZoom = await zoom();
    await page.mouse.move(dragStart.x, dragStart.y);
    await page.mouse.down();
    await page.mouse.move(dragStart.x + 60, dragStart.y + 35, { steps: 5 });
    await page.mouse.up();
    await expect.poll(camera).not.toBe(beforePan);
    expect(await zoom()).toBe(beforeZoom);
    await page.mouse.wheel(0, 120);
    await expect.poll(zoom).toBeLessThan(beforeZoom);
    const adjustedCamera = await camera();
    const initialPanel = (await timeline.boundingBox())!;
    expect(initialPanel.width).toBeGreaterThan(workingTimeline!.width);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const expandedPanel = (await timeline.boundingBox())!;
    expect(expandedPanel.width).toBe(initialPanel.width);
    expect(expandedPanel.y).toBeLessThan(initialPanel.y);
    await expectPreviewTimelineDocked(page);
    await expect.poll(camera).toBe(adjustedCamera);
    await timeline.getByTestId('timeline-range-trigger').click();
    const range = page.getByRole('dialog', { name: '起止范围' });
    await expect(range).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(range).toHaveCount(0);

    await stepBack.click();
    await expect(slider).toHaveValue(String(graphStart));
    const footerEvent = timeline.locator('.vt-timeline-footer').getByText('交班记录', { exact: true });
    await expect(footerEvent).toBeVisible();
    const eventBox = (await footerEvent.boundingBox())!;
    const beforeFooter = await camera();
    await page.mouse.click(eventBox.x + eventBox.width / 2, eventBox.y + eventBox.height / 2);
    await expect(inspector).toHaveCount(0);
    expect(await camera()).toBe(beforeFooter);
    await stepForward.click();
    await expect(slider).toHaveValue(String(middle));
    await stepForward.click();
    await expect(slider).toHaveValue(String(end));
    await slider.press('Home');
    await expect(slider).toHaveValue(String(graphStart));
    await slider.press('End');
    await expect(slider).toHaveValue(String(end));
    await page.getByRole('button', { name: '跳至开头', exact: true }).click();
    await play.click();
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(graphStart);
    await expect(timeline.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
    expect(await camera()).toBe(adjustedCamera);
    const settingsGear = header.getByRole('button', { name: '案件设置', exact: true });
    await settingsGear.press('Enter');
    const settings = page.getByRole('dialog', { name: '案件设置' });
    await expect(settings.getByRole('radiogroup')).toHaveCount(2);
    await expect(settings.getByText(/时区|AI 思考强度|LLM Model|Embedding Model/)).toHaveCount(0);
    await expect(settings.getByRole('radiogroup', { name: '界面主题', exact: true })).toBeVisible();
    await expect(settings.getByRole('radiogroup', { name: '画布底纹', exact: true })).toBeVisible();
    await settings.getByRole('radio', { name: '深色' }).click();
    await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', 'dark');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(settingsGear).toBeFocused();
    await expect(exitPreview).toBeVisible();
    expect(requests).toEqual([]);

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await exitPreview.click();
    await expect(preview.locator('svg.lucide-presentation')).toHaveCount(1);
    await expect(exitPreview).toHaveCount(0);
    await expect(page).toHaveURL(workingUrl);
    await expect(asOf).toHaveText(editTime);
    await expect(slider).toHaveValue(String(middle));
    await expect(play).toBeVisible();
    await expect.poll(camera).toBe(workingCamera);
    expect(await canvas.boundingBox()).toEqual(workingCanvas);
    expect(await timeline.boundingBox()).toEqual(workingTimeline);
    await expect(browser).toHaveCSS('width', '338px');
    await expect(inspector).toHaveCSS('width', inspectorWidth);
    await expect(selectedDetail).toBeVisible();
    await expect(selectedNode).toHaveAttribute('data-selected', 'true');
    await expect(selectMode).toHaveAttribute('aria-pressed', 'true');
    await expect(addSource).toBeEnabled();
    await expect(page.getByRole('button', { name: '案件设置', exact: true })).toBeEnabled();
    await preview.click();
    await expectImmersiveCanvas(page);
    await expectPreviewTimelineDocked(page);
    expect((await timeline.boundingBox())!.width).toBeCloseTo(initialPanel.width, 0);
    await expectGraphFitted();
    const trackBox = (await slider.boundingBox())!;
    const trackX = trackBox.x + trackBox.width / 2;
    const trackY = trackBox.y + trackBox.height / 2;
    await page.mouse.move(trackX, trackY);
    await page.mouse.down();
    try {
      await page.mouse.move(trackX + 30, trackY);
      await exitPreview.press('Enter');
      await page.mouse.move(trackX + 80, trackY);
    } finally {
      await page.mouse.up();
    }
    await expect.poll(camera).toBe(workingCamera);
    expect(await timeline.boundingBox()).toEqual(workingTimeline);
    await expect(asOf).toHaveText(editTime);
    await expect(consoleErrors).toEqual([]);
    await expect(pageErrors).toEqual([]);
    await openCanvasFilters(page);
    await expect(hideSynthetic).toBeChecked();
    page.off('request', onRequest);
    expect(requests.filter(request => !/^(GET|HEAD) /.test(request))).toEqual([]);
  });

  test('[F2][F3][09] previews an empty graph on a short narrow screen and restores collapsed sidebars', async ({ page }) => {
    await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({ leftPanelOpen: true, rightPanelOpen: true })), UI_STORAGE_KEY);
    await page.setViewportSize({ width: 390, height: 360 });
    const snapshot = graphSnapshot();
    snapshot.entities = [];
    snapshot.layout.positions = {};
    await mockGraph(page, snapshot);
    await page.goto(casePath(snapshot.case.id));
    const empty = page.getByTestId('graph-empty-state');
    const canvas = page.getByTestId('graph-canvas');
    const viewport = canvas.locator('.react-flow__viewport');
    const camera = () => viewport.evaluate(el => getComputedStyle(el).transform);
    const timelineToggle = page.getByRole('button', { name: '展开时间轴', exact: true });
    const browserRail = page.getByRole('complementary', { name: '已收起的对象浏览器' });
    const inspectorRail = page.getByTestId('right-tool-rail');
    await expect(empty).toBeVisible();
    await page.getByRole('button', { name: '收起对象浏览器' }).click();
    await page.getByRole('button', { name: '关闭详情' }).click();
    await expect(browserRail).toBeVisible();
    await expect(inspectorRail).toBeVisible();
    await expect(timelineToggle).toBeVisible();
    const workingCamera = await camera();

    await page.getByRole('button', { name: '预览', exact: true }).click();
    await expectImmersiveCanvas(page);
    await expectPreviewTimelineDocked(page);
    await expect(empty).toBeVisible();
    await expect(page.locator('.react-flow__node')).toHaveCount(0);
    await expect(timelineToggle).toBeVisible();
    expect(await camera()).toBe(workingCamera);
    await timelineToggle.click();
    await expect(page.getByTestId('timeline-slider')).toBeVisible();
    await expectPreviewTimelineDocked(page);
    await page.getByRole('button', { name: '收起时间轴', exact: true }).click();
    expect(await camera()).toBe(workingCamera);

    await page.getByRole('button', { name: '退出预览', exact: true }).click();
    await expect(empty).toBeVisible();
    await expect(browserRail).toBeVisible();
    await expect(inspectorRail).toBeVisible();
    await expect(timelineToggle).toBeVisible();
    expect(await camera()).toBe(workingCamera);
  });

  test('[F2] grouped layout applies and undoes with versioned writes', async ({ page }) => {
    const { jensenId } = await resolveNvidiaRefs(page);
    const { writes, undos, getLayout } = await mockLiveLayout(page, NVIDIA);
    await openCase(page, NVIDIA);
    const before = getLayout();
    expect(before).toBeDefined();
    const node = page.locator(`.react-flow__node[data-id="${jensenId}"]`);
    const nodePosition = () => node.evaluate((el) => (el as HTMLElement).style.transform);
    const original = await nodePosition();
    const dock = page.getByTestId('canvas-controls');
    await dock.getByRole('button', { name: '排版', exact: true }).click();
    await dock.getByRole('button', { name: '相连实体集中排列', exact: true }).click();
    await expect.poll(() => writes.length).toBe(1);
    await expect.poll(nodePosition).not.toBe(original);
    expect(writes[0]).toMatchObject({ layout_version: before.version, operation: 'relayout' });
    expect(getLayout().positions[jensenId]).toEqual(writes[0].positions[jensenId]);
    expect(getLayout().positions[jensenId]).not.toEqual(before.positions[jensenId]);

    const undo = page.getByRole('button', { name: '撤销排版' });
    await dock.getByRole('button', { name: '排版', exact: true }).click();
    await undo.click();
    await expect.poll(() => undos.length).toBe(1);
    await expect.poll(nodePosition).toBe(original);
    expect(writes).toHaveLength(1);
    expect(undos[0]).toEqual({ layout_version: before.version + 1, decision_id: `layout-${before.version + 1}` });
    expect(getLayout()).toEqual({ version: before.version + 2, positions: before.positions, undo_decision_id: null });
    await expect(undo).toHaveCount(0);
  });

  test('[F2] lays out full NVIDIA name cards on wide and narrow stages', async ({ page }, testInfo) => {
    const { writes } = await mockLiveLayout(page, NVIDIA);
    await openCase(page, NVIDIA);
    const canvas = page.getByTestId('graph-canvas');
    const dock = canvas.getByTestId('canvas-controls');
    const cards = canvas.locator('.react-flow__node .vt-entity-card[data-node-footprint]');
    const visibleNodes = canvas.locator('.react-flow__node');
    const gap = await canvas.evaluateHandle((el) => () => {
      const cards = [...el.querySelectorAll<HTMLElement>('.react-flow__node .vt-entity-card[data-node-footprint]')].map((card) => {
        const position = new DOMMatrixReadOnly(getComputedStyle(card.closest('.react-flow__node')!).transform);
        return { x: position.m41, y: position.m42, width: card.offsetWidth, height: card.offsetHeight };
      });
      return Math.min(...cards.flatMap((a, index) => cards.slice(index + 1).map((b) => Math.max(
        b.x - a.x - a.width, a.x - b.x - b.width, b.y - a.y - a.height, a.y - b.y - b.height,
      ))));
    });
    const nextFrames = () => page.evaluate(async () => {
      for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
    });
    for (const [index, [size, width]] of ([['wide', 1440], ['narrow', 768]] as const).entries()) {
      await page.setViewportSize({ width, height: 900 });
      await dock.getByRole('button', { name: '排版', exact: true }).click();
      await dock.getByRole('button', { name: index === 0 ? '相连实体集中排列' : '按实体类型排列', exact: true }).click();
      await expect.poll(() => writes.length).toBe(index + 1);
      await nextFrames();
      const count = await visibleNodes.count();
      expect(count).toBeGreaterThan(1);
      const zoom = dock.getByRole('button', { name: '放大', exact: true });
      for (let i = 0; i < 8 && (await cards.count()) < count; i++) await zoom.click();
      await nextFrames();
      await expect(cards).toHaveCount(count);
      const clearance = await gap.evaluate((read) => read());
      expect(clearance).toBeGreaterThanOrEqual(15);
      await canvas.screenshot({ path: testInfo.outputPath(`layout-${size}.png`) });
      console.log(`[F2] NVIDIA ${size}: ${count} full cards, minimum axis clearance ${clearance.toFixed(2)} px`);
    }
    await gap.dispose();
  });

  test('[F2][F3] keeps the expanded spine docked without menu reflow and dismisses the layout menu in a narrow canvas', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 800 });
    await mockLiveLayout(page, NVIDIA);
    await openCase(page, NVIDIA);

    const canvas = page.getByTestId('graph-canvas');
    const dock = canvas.getByTestId('canvas-controls');
    const timeline = page.locator('.vt-timeline-spine');
    const menu = canvas.getByRole('group', { name: '排版方式' });
    const relayout = dock.getByRole('button', { name: '排版', exact: true });
    await expect(dock.getByRole('button', { name: '添加', exact: true })).toHaveCount(1);
    await timeline.getByTestId('timeline-drawer-toggle').click();
    const frame = (await canvas.locator('..').boundingBox())!;
    const dockBox = (await dock.boundingBox())!;
    const timelineBox = (await timeline.boundingBox())!;
    expect(dockBox.y + dockBox.height).toBeCloseTo(timelineBox.y - 10, 0);
    expect(timelineBox.x).toBeCloseTo(frame.x, 0);
    expect(timelineBox.width).toBeCloseTo(frame.width, 0);
    expect(timelineBox.y + timelineBox.height).toBeCloseTo(frame.y + frame.height, 0);

    await relayout.click();
    await expect(menu).toBeVisible();
    const menuBox = (await menu.boundingBox())!;
    expect(menuBox.y + menuBox.height).toBeLessThan(dockBox.y);
    for (const box of [dockBox, timelineBox, menuBox]) {
      expect(box.x).toBeGreaterThanOrEqual(frame.x);
      expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
      expect(box.y).toBeGreaterThanOrEqual(frame.y);
      expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height);
    }
    expect(await timeline.boundingBox()).toEqual(timelineBox);
    expect(await dock.boundingBox()).toEqual(dockBox);
    const menuCenter = { x: menuBox.x + menuBox.width / 2, y: menuBox.y + menuBox.height / 2 };
    expect(await menu.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), menuCenter)).toBe(true);

    const rail = (await page.getByRole('complementary', { name: '已收起的对象浏览器' }).boundingBox())!;
    const outside = { x: Math.max(frame.x, rail.x + rail.width) + 4, y: frame.y + 4 };
    expect(await canvas.evaluate((el, { x, y }) => {
      const pane = document.elementFromPoint(x, y)?.closest('.react-flow__pane');
      return Boolean(pane && el.contains(pane));
    }, outside)).toBe(true);
    await page.mouse.click(outside.x, outside.y);
    await expect(menu).toHaveCount(0);

    await relayout.click();
    await expect(menu).toBeVisible();
    await menu.getByRole('button', { name: '按实体类型排列' }).focus();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(relayout).toBeFocused();

    const fit = dock.getByRole('button', { name: '适配视图' });
    await expect(fit).toBeEnabled();
    const beforeFit = await timeline.boundingBox();
    await fit.click();
    await expect(canvas.locator('.react-flow__node').first()).toBeVisible();
    expect(await timeline.boundingBox()).toEqual(beforeFit);
  });

  test('[M2][F2] panel rails reopen with keyboard focus and Cmd/Ctrl+K focuses search', async ({
    page,
  }) => {
    const { consoleErrors, pageErrors } = trackBrowserErrors(page);

    await openCase(page, NVIDIA);

    const header = page.getByRole('banner');
    await expect(header.getByRole('button', { name: /面板|对象浏览器|检查器/ })).toHaveCount(0);
    const dock = page.getByTestId('canvas-controls');
    await expect(dock.getByRole('button', { name: '适配视图' })).toBeEnabled();
    await expect(dock.getByRole('button', { name: /^(添加|排版|问 AI)$/ })).toHaveCount(0);

    // Open CaseSettingsModal and close via Esc
    const title = zhCN.actions.caseSettings;
    await page.getByRole('button', { name: title }).click();
    const settingsDialog = page.getByRole('dialog', { name: title });
    await expect(settingsDialog.getByTitle(zhCN.actions.close, { exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog').filter({ has: page.getByText(title, { exact: true }) })).toHaveCount(0);

    const collapseBrowser = page.getByRole('button', { name: '收起对象浏览器' });
    const browserRail = page.getByRole('complementary', { name: '已收起的对象浏览器' });
    const expandBrowser = browserRail.getByRole('button', { name: '展开对象浏览器' });
    await expect(collapseBrowser).toHaveAttribute('aria-expanded', 'true');
    await collapseBrowser.press('Enter');
    await expect(browserRail).toHaveCSS('width', '36px');
    await expect(browserRail.getByRole('button')).toHaveCount(1);
    await expect(expandBrowser).toHaveAttribute('aria-expanded', 'false');
    await expect(expandBrowser).toBeFocused();
    await expandBrowser.press('Space');
    await expect(collapseBrowser).toBeFocused();

    const rightRail = page.getByRole('toolbar', { name: '右侧工具栏' });
    const detailTool = rightRail.getByRole('button', { name: '详情' });
    const closeDetail = page.getByRole('button', { name: '关闭详情' });
    await expect(rightRail).toHaveCSS('width', '40px');
    await expect(rightRail.getByRole('button')).toHaveCount(1);
    await expect(detailTool).toHaveAttribute('aria-pressed', 'true');
    await closeDetail.press('Enter');
    await expect(detailTool).toHaveAttribute('aria-pressed', 'false');
    await expect(detailTool).toBeFocused();
    await detailTool.press('Space');
    await expect(detailTool).toHaveAttribute('aria-pressed', 'true');
    await expect(detailTool).toBeFocused();
    await expect(closeDetail).toBeVisible();

    // Ctrl+K opens the collapsed Object Browser and focuses its search.
    await page.getByRole('button', { name: '收起对象浏览器' }).click();
    await expect(page.getByRole('searchbox')).toHaveCount(0);
    await page.keyboard.press('Control+k');
    const searchInput = page.getByRole('complementary', { name: '对象浏览器' }).getByRole('searchbox');
    await expect(searchInput).toBeFocused();

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('[M2][F2] resizes both sidebars in hand mode within the case view and canvas bounds', async ({ page }) => {
    await openCase(page, NVIDIA);
    const canvas = page.getByTestId('graph-canvas');
    const dock = canvas.getByTestId('canvas-controls');
    const handMode = dock.getByRole('button', { name: '手型平移 H' });
    await handMode.click();
    await expect(handMode).toHaveAttribute('aria-pressed', 'true');
    await expect(dock).toHaveCount(1);

    const browser = page.getByRole('complementary', { name: '对象浏览器', exact: true });
    const inspector = page.getByRole('complementary', { name: '检查器面板', exact: true });
    const left = browser.getByRole('separator', { name: '调整对象浏览器宽度' });
    const right = inspector.getByRole('separator', { name: '调整检查器宽度' });
    const viewport = canvas.locator('.react-flow__viewport');
    const camera = await viewport.evaluate((el) => getComputedStyle(el).transform);
    const apiRequests: string[] = [];
    const onRequest = (request: Request) => {
      if (apiPath(request).startsWith('/api/v1/')) apiRequests.push(`${request.method()} ${apiPath(request)}`);
    };
    page.on('request', onRequest);
    const readStorage = () => page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
    const storageBefore = await readStorage();

    await expect(browser).toHaveCSS('width', '290px');
    await expect(inspector).toHaveCSS('width', '360px');
    for (const [separator, panel, opposite, direction, original, oppositeWidth] of [
      [left, browser, inspector, 1, 290, 360],
      [right, inspector, browser, -1, 360, 354],
    ] as const) {
      await expect(separator).toHaveAttribute('aria-orientation', 'vertical');
      await expect(separator).toHaveCSS('cursor', 'col-resize');
      const controls = await separator.getAttribute('aria-controls');
      expect(await panel.evaluate((el, id) => el.contains(document.getElementById(id!)), controls)).toBe(true);
      await dragSidebar(page, separator, direction * 112);
      await expect(panel).toHaveCSS('width', `${original + 112}px`);
      await expect(opposite).toHaveCSS('width', `${oppositeWidth}px`);
      await dragSidebar(page, separator, direction * -48);
      await expect(panel).toHaveCSS('width', `${original + 64}px`);
      await expect(separator).toHaveAttribute('aria-valuenow', String(original + 64));
      await expect(opposite).toHaveCSS('width', `${oppositeWidth}px`);
    }
    expect(await viewport.evaluate((el) => getComputedStyle(el).transform)).toBe(camera);
    const storageAfter = await readStorage();
    expect(storageAfter.session).toEqual(storageBefore.session);
    const priorPreferences = JSON.parse(storageBefore.local[UI_STORAGE_KEY] ?? '{}');
    expect(JSON.parse(storageAfter.local[UI_STORAGE_KEY])).toEqual({
      ...priorPreferences, sidebarWidths: { left: 354, right: 424 },
    });
    delete storageAfter.local[UI_STORAGE_KEY];
    delete storageBefore.local[UI_STORAGE_KEY];
    expect(storageAfter.local).toEqual(storageBefore.local);
    expect(apiRequests).toEqual([]);

    const leftRail = page.getByRole('complementary', { name: '已收起的对象浏览器' });
    const rightRail = page.getByTestId('right-tool-rail');
    for (const [panel, separator, rail, collapse, expand, railWidth, width] of [
      [browser, left, leftRail, '收起对象浏览器', leftRail.getByRole('button', { name: '展开对象浏览器' }), 36, 354],
      [inspector, right, rightRail, '关闭详情', page.getByTestId('rail-detail-toggle'), 40, 424],
    ] as const) {
      await panel.getByRole('button', { name: collapse }).click();
      await expect(separator).toHaveCount(0);
      await expect(rail).toHaveCSS('width', `${railWidth}px`);
      await expand.click();
      await expect(panel).toHaveCSS('width', `${width}px`);
      await expect(separator).toHaveAttribute('aria-valuenow', String(width));
    }

    const leftSeparatorBox = await left.boundingBox();
    if (!leftSeparatorBox) throw new Error('Expected the Object Browser separator');
    await dragSidebar(page, left, 1440 - leftSeparatorBox.x - leftSeparatorBox.width);
    await expect(canvas).toHaveCSS('width', '440px');
    await expect(inspector).toHaveCSS('width', '424px');
    await expect(left).toHaveAttribute('aria-valuenow', '536');

    await page.setViewportSize({ width: 390, height: 760 });
    await expect(browser).toBeVisible();
    await expect(page.locator('.vt-sidebar-frame')).toHaveAttribute('data-drawer', 'true');
    await expect(left).toHaveAttribute('aria-valuemin', '78');
    const workingWidth = await canvas.evaluate(el => el.clientWidth);
    const mobileInspectorWidth = await inspector.evaluate(el => getComputedStyle(el).width);
    await left.focus();
    await left.press('Home');
    await expect(left).toBeFocused();
    await expect(left).toHaveAttribute('aria-valuenow', '78');
    const mobileLeftMax = Number(await left.getAttribute('aria-valuemax'));
    await left.press('ArrowRight');
    await expect(left).toHaveAttribute('aria-valuenow', String(Math.min(94, mobileLeftMax)));
    await left.press('End');
    await expect(left).toHaveAttribute('aria-valuenow', String(mobileLeftMax));
    await expect(canvas).toHaveCSS('width', `${workingWidth}px`);
    await expect(inspector).toHaveCSS('width', mobileInspectorWidth);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(inspector).toHaveCSS('width', '424px');
    await right.press('ArrowRight');
    await expect(inspector).toHaveCSS('width', '408px');
    await right.press('ArrowLeft');
    await expect(inspector).toHaveCSS('width', '424px');
    await expect(browser).toHaveCSS('width', String(mobileLeftMax) + 'px');
    expect(apiRequests).toEqual([]);
    page.off('request', onRequest);

    await addSecondCase(page);
    await page.reload();
    await waitForCaseReady(page, NVIDIA);
    await expect(browser).toHaveCSS('width', String(mobileLeftMax) + 'px');
    await expect(inspector).toHaveCSS('width', '424px');
    await page.getByRole('button', { name: '切换案件' }).click();
    await page.getByRole('option', { name: '港口调查'.repeat(15) }).click();
    await waitForCaseReady(page, SECONDARY);
    await expect(browser).toHaveCSS('width', String(mobileLeftMax) + 'px');
    await expect(inspector).toHaveCSS('width', '424px');
    await page.goBack();
    await waitForCaseReady(page, NVIDIA);
    await expect(browser).toHaveCSS('width', String(mobileLeftMax) + 'px');
    await expect(inspector).toHaveCSS('width', '424px');
  });

  test('[M2][F2] an interrupted sidebar drag releases its capture and can start again', async ({ page }) => {
    await openCase(page, NVIDIA);
    const separator = page.getByRole('separator', { name: '调整对象浏览器宽度' });
    const box = await separator.boundingBox();
    if (!box) throw new Error('Expected the Object Browser separator');
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    try {
      await page.mouse.move(x + 64, y);
      await expect(separator).toHaveAttribute('aria-valuenow', '354');
      await page.keyboard.press('Escape');
      await page.mouse.move(x + 128, y);
      await expect(separator).toHaveAttribute('aria-valuenow', '354');
    } finally {
      await page.mouse.up();
    }
    await dragSidebar(page, separator, -32);
    await expect(separator).toHaveAttribute('aria-valuenow', '322');
  });

  test('[F2] preserves fixture graph data across styles, themes and desktop and narrow views', async ({
    page,
  }, testInfo) => {
    const { consoleErrors, pageErrors } = trackBrowserErrors(page);
    const { jensenId, ceoFactId } = await resolveNvidiaRefs(page);

    await page.setViewportSize({ width: 1440, height: 900 });
    await openCase(page, NVIDIA);

    const root = page.getByTestId('workbench-root');
    const canvas = page.getByTestId('graph-canvas');
    await page.getByTestId('timeline-drawer-toggle').click();
    const counts = page.getByTestId('timeline-counts');
    const nodeIds = () => canvas.locator('.react-flow__node').evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-id')).sort());
    const factIds = () => canvas.locator('[data-testid^="relation-edge-"][data-verification-state]').evaluateAll((edges) =>
      edges.map((edge) => edge.getAttribute('data-testid')).sort());
    const initialGraph = { nodes: await nodeIds(), relations: await factIds(), counts: await counts.innerText() };
    expect(initialGraph.nodes).toContain(jensenId);
    expect(initialGraph.relations).toContain(`relation-edge-${ceoFactId}`);

    const styles = [
      {
        id: 'temporal_graph',
        label: '网格点',
        background: { light: 'rgb(245, 246, 248)', dark: 'rgb(11, 15, 25)' },
        filename: 'style-1-temporal-graph.png',
      },
      {
        id: 'document_canvas',
        label: '纸面',
        background: { light: 'rgb(250, 249, 247)', dark: 'rgb(22, 25, 32)' },
        filename: 'style-2-document-canvas.png',
      },
      {
        id: 'investigation_board',
        label: '软木板',
        background: { light: 'rgb(243, 240, 235)', dark: 'rgb(14, 17, 23)' },
        filename: 'style-3-investigation-board.png',
      },
    ] as const;
    const themes = [
      { id: 'light', label: '浅色', shellBg: 'rgb(245, 246, 248)', shellText: 'rgb(17, 19, 24)' },
      { id: 'dark', label: '深色', shellBg: 'rgb(17, 19, 23)', shellText: 'rgb(241, 243, 246)' },
    ] as const;

    const appearanceTrigger = page.getByRole('button', { name: '案件设置' });
    const settings = page.getByRole('dialog', { name: '案件设置' });
    const graphStyle = settings.getByRole('radiogroup', { name: '画布底纹' });
    const theme = settings.getByRole('radiogroup', { name: '界面主题' });
    const nodes = canvas.locator('.react-flow__node');
    const edgePaths = canvas.locator('[data-testid^="relation-edge-"][data-verification-state] path[id]');
    const skinValues = { light: [], dark: [] } as Record<'light' | 'dark', {
      radius: string; shadow: string; background: string; grid: string;
    }[]>;
    const entityTypes: EntityType[] = ['Person', 'Organization', 'Location', 'Object', 'Event', 'Concept'];
    const entityTokens = entityTypes.map(getEntityTypeColor);
    const relationTokens = RELATION_CATEGORIES.map(relationColor);

    for (const style of styles) {
      for (const appearance of themes) {
        await appearanceTrigger.click();
        const skin = graphStyle.getByRole('radio', { name: style.label });
        if (appearance.id === 'light') await skin.click();
        await theme.getByRole('radio', { name: appearance.label }).click();
        await expect(skin).toBeChecked();
        await page.keyboard.press('Escape');
        await expect(settings).toHaveCount(0);

        await expect(root).toHaveAttribute('data-workbench-theme', appearance.id);
        await expect(root).toHaveCSS('background-color', appearance.shellBg);
        await expect(root).toHaveCSS('color', appearance.shellText);
        await expect(root).toHaveAttribute('data-workbench-style', style.id);
        await expect(canvas).toHaveAttribute('data-workbench-style', style.id);
        await expect(canvas, `${style.label} ${appearance.label}`).toHaveCSS('background-color', style.background[appearance.id]);
        await expect(page).toHaveURL((url) => url.pathname === casePath(NVIDIA));
        await expect(counts).toHaveText(initialGraph.counts);
        await expect.poll(nodeIds).toEqual(initialGraph.nodes);
        await expect.poll(factIds).toEqual(initialGraph.relations);

        const controls = await canvas.getByTestId('canvas-controls').evaluate((element) => {
          const { color, backgroundColor } = getComputedStyle(element);
          return { color, backgroundColor };
        });
        expect(contrastRatio(controls.color, controls.backgroundColor)).toBeGreaterThanOrEqual(4.5);
        const tokens = await canvas.evaluate((element, { entityTokens, relationTokens }) => {
          const probe = document.createElement('span');
          probe.hidden = true;
          element.append(probe);
          const resolve = (value: string) => {
            probe.style.color = value;
            return getComputedStyle(probe).color;
          };
          const css = getComputedStyle(element);
          const card = getComputedStyle(element.querySelector('[data-node-footprint]')!);
          const grid = css.getPropertyValue('--vt-canvas-grid').trim();
          const colors = {
            canvas: css.backgroundColor,
            card: card.backgroundColor,
            name: card.color,
            muted: resolve('var(--vt-fg-muted)'),
            captions: [resolve('var(--vt-fg-secondary)'), resolve('var(--vt-bg-raised)')] as const,
            conflict: resolve('color-mix(in srgb, var(--vt-danger-fg) 72%, var(--vt-canvas-bg))'),
            entities: entityTokens.map(token => ({
              foreground: resolve(token),
              background: resolve(`color-mix(in srgb, ${token} 14%, var(--vt-node-bg))`),
            })),
            relations: relationTokens.map(resolve),
            radius: card.borderRadius,
            shadow: card.boxShadow,
            grid,
            renderedGrid: grid === 'none'
              ? getComputedStyle(element.querySelector('.react-flow__background')!).backgroundImage !== 'none'
              : Boolean(element.querySelector(`.react-flow__background-pattern.${grid}`)),
            frameWidth: css.borderTopWidth,
          };
          probe.remove();
          return colors;
        }, { entityTokens, relationTokens });
        expect(contrastRatio(tokens.name, tokens.card)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(tokens.muted, tokens.card)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(...tokens.captions)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(tokens.conflict, tokens.canvas)).toBeGreaterThanOrEqual(3);
        for (const { foreground, background } of tokens.entities) {
          expect(contrastRatio(foreground, tokens.card)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(4.5);
        }
        for (const foreground of tokens.relations) {
          expect(contrastRatio(foreground, tokens.canvas)).toBeGreaterThanOrEqual(3);
        }
        expect(tokens.renderedGrid).toBe(true);
        expect(tokens.frameWidth).toBe(style.id === 'investigation_board' ? '4px' : '0px');
        skinValues[appearance.id].push({
          radius: tokens.radius, shadow: tokens.shadow, background: tokens.card, grid: tokens.grid,
        });

        await page.getByRole('button', { name: '适配视图' }).click();
        const boxes = await nodes.evaluateAll((items) => items.map((item) => {
          const { width, height } = item.getBoundingClientRect();
          return { width, height };
        }));
        expect(boxes).toHaveLength(initialGraph.nodes.length);
        for (const box of boxes) {
          expect(box.width).toBeGreaterThan(0);
          expect(box.height).toBeGreaterThan(0);
        }

        // A horizontal or vertical SVG path can have a zero-area geometric box.
        const strokes = await edgePaths.evaluateAll((paths) => paths.map((path) => ({
          length: (path as SVGPathElement).getTotalLength(),
          width: parseFloat(getComputedStyle(path).strokeWidth),
        })));
        expect(strokes).toHaveLength(initialGraph.relations.length);
        for (const stroke of strokes) {
          expect(stroke.length).toBeGreaterThan(0);
          expect(stroke.width).toBeGreaterThan(0);
        }

        await page.screenshot({ path: testInfo.outputPath(`desktop-${appearance.id}-${style.filename}`) });

        await page.setViewportSize({ width: 640, height: 900 });
        await page.getByRole('button', { name: '适配视图' }).click();
        await expect(counts).toHaveText(initialGraph.counts);
        await expect.poll(nodeIds).toEqual(initialGraph.nodes);
        await expect.poll(factIds).toEqual(initialGraph.relations);
        await page.screenshot({ path: testInfo.outputPath(`narrow-${appearance.id}-${style.filename}`) });
        await page.setViewportSize({ width: 1440, height: 900 });
      }
    }

    for (const values of Object.values(skinValues)) {
      expect(new Set(values.map(value => value.radius)).size).toBe(3);
      expect(new Set(values.map(value => value.shadow)).size).toBe(3);
      expect(new Set(values.map(value => value.background)).size).toBe(3);
      expect(values.map(value => value.grid)).toEqual(['dots', 'lines', 'none']);
    }
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('[F6][A7][09] opens citation evidence in Detail and preserves the analysis session', async ({ page }) => {
    const { consoleErrors, pageErrors } = trackBrowserErrors(page);
    const { jensenId, nvidiaId, ceoFactId, planFactId } = await resolveNvidiaRefs(page);
    const response = await page.request.get('/api/v1' + casePath(NVIDIA) + '/snapshot');
    expect(response.ok()).toBe(true);
    const snapshot: Snapshot = await response.json();
    const asOfTs = computeTimeSpan(snapshot).maxTs;
    expect(snapshot.relations.find(row => row.id === ceoFactId)?.evidences[0]).toBeDefined();
    expect(snapshot.relations.find(row => row.id === planFactId)?.evidences[0]).toBeDefined();
    await page.route('**/api/v1/health', route => route.fulfill({
      json: { status: 'ok', app_mode: 'live', auth_required: false },
    }));
    await page.route('**/api/v1/providers/llm', route => route.fulfill({
      json: { model: 'recorded-agent', thinking_levels: ['off', 'low'], recipient_hosts: [] },
    }));
    const question = '有哪些可核对的陈述？';
    const firstJudgment = '现有材料支持其曾共同创立公司。[R1]（置信度：高）';
    const secondJudgment = '匿名举报称负责人计划辞职。[R2] [R9]（置信度：低）';
    const { requests } = await mockAgent(page, '/api/v1' + casePath(NVIDIA), [recordedAnswer(
      '- ' + firstJudgment + '\n- ' + secondJudgment,
      {
        items: [
          { tag: 'R1', relation_id: ceoFactId, flags: [] },
          { tag: 'R2', relation_id: planFactId, flags: ['synthetic'] },
          { tag: 'R9', flags: ['invalid'] },
        ],
        judgments: [],
      }, question,
    )]);
    await openCase(page, NVIDIA);
    await page.getByTestId('entity-node-' + jensenId).click();
    await page.getByTestId('entity-node-' + nvidiaId).click({ modifiers: ['Shift'] });
    await expect(page.getByTestId('selection-toolbar')).toContainText('已选 2');
    await page.keyboard.press('q');
    const inspector = page.getByRole('complementary', { name: '检查器面板' });
    const analysis = page.getByRole('region', { name: 'AI 分析' });
    const detail = inspector.getByRole('region', { name: '详情' });
    const rail = page.getByTestId('right-tool-rail');
    const detailToggle = rail.getByTestId('rail-detail-toggle');
    const analysisToggle = rail.getByTestId('rail-analysis-toggle');
    const widthSeparator = inspector.getByRole('separator', { name: '调整检查器宽度' });
    const input = analysis.getByRole('textbox', { name: '提问' });
    const scope = analysis.getByRole('group', { name: '分析范围', exact: true });
    const fullCase = scope.getByRole('button', { name: '全案分析', exact: true });
    const timeSlice = scope.getByRole('button', { name: /^时间切面 · 截至 / });
    await expect(analysis).toBeVisible();
    await expect(input).toBeFocused();
    await expect(analysis.getByRole('button', { name: '权限模式 · 只读', exact: true })).toBeDisabled();
    await expect(fullCase).toHaveAttribute('aria-pressed', 'true');
    await expect(timeSlice).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('banner').getByRole('button', { name: 'AI 分析' })).toHaveCount(0);
    await expect(rail.getByRole('button')).toHaveCount(2);
    await expect(detailToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(analysisToggle).toHaveAttribute('aria-pressed', 'true');
    await expect(detail).toHaveCount(0);
    await expect(widthSeparator).toHaveAttribute('aria-valuenow', '420');
    await widthSeparator.press('ArrowLeft');
    await expect(widthSeparator).toHaveAttribute('aria-valuenow', '436');
    await input.fill(question);
    await analysis.getByRole('button', { name: '发送问题' }).click();
    await expect(analysis.getByRole('button', { name: '复制（含引用）' })).toBeEnabled();
    await expect(analysis.getByTestId('analysis-process')).not.toHaveAttribute('open');
    await expect(analysis.getByRole('listitem').filter({ hasText: firstJudgment.split('[R1]')[0] }))
      .not.toContainText('无效引用');
    await expect(analysis.getByText('无效引用 R9', { exact: true })).toHaveCount(0);
    await expect(analysis.getByText('缺乏依据', { exact: true })).toHaveCount(0);
    await analysis.getByRole('button', { name: '[R9]', exact: true }).hover();
    await expect(page.getByRole('group', { name: '引用 [R9]' }).getByText('无效引用')).toBeVisible();
    await analysis.getByRole('button', { name: '[R2]', exact: true }).hover();
    await expect(page.getByRole('group', { name: '引用 [R2]' }).getByText('含推演')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('group', { name: '引用 [R2]' })).toBeHidden();
    await analysis.getByRole('button', { name: '高亮此回合的引用' }).click();
    await expect(page.getByTestId('relation-edge-highlight-' + ceoFactId)).toBeAttached();
    const hints = analysis.getByRole('group', { name: '视图提示' });
    const readHintLabels = () => hints.getByRole('button', { name: /^移除提示：/ })
      .evaluateAll(items => items.map(item => item.getAttribute('aria-label')).sort());
    const hintLabels = await readHintLabels();
    expect(hintLabels).toEqual(['移除提示：Jensen Huang', '移除提示：Nvidia']);
    const citation = analysis.getByRole('button', { name: '[R1]', exact: true });
    await input.fill('复核摘录来源');
    await citation.hover();
    await expect(page.getByRole('group', { name: '引用 [R1]' })).toBeVisible();
    await expect(page.getByTestId('relation-edge-focus-' + ceoFactId)).toHaveCount(0);
    await citation.click();
    await expect(detail).toContainText('Jensen Huang 官方简介');
    await expect(detail).toBeFocused();
    await expect(page.getByTestId('analysis-panel')).toBeHidden();
    await expect(detailToggle).toHaveAttribute('aria-pressed', 'true');
    await expect(analysisToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(widthSeparator).toHaveAttribute('aria-valuenow', '360');
    await analysisToggle.click();
    await expect(detail).toBeHidden();
    await expect(citation).toBeVisible();
    await expect(widthSeparator).toHaveAttribute('aria-valuenow', '436');
    await expect.poll(readHintLabels).toEqual(hintLabels);
    await expect(fullCase).toHaveAttribute('aria-pressed', 'true');
    await expect(timeSlice).toHaveAttribute('aria-pressed', 'false');
    await expect(input).toHaveValue('复核摘录来源');
    await citation.click();
    await expect(detail).toBeVisible();
    await page.keyboard.press('q');
    await expect(citation).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('复核摘录来源');
    await expect(detail).toBeHidden();
    await analysisToggle.click();
    await expect(inspector).toBeHidden();
    await expect(rail).toHaveCSS('width', '40px');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ text: question, origin: 'typed', parent_id: null,
      time_scope: 'full_case', expected_mode: 'read_only' });
    expect(requests[0].view.as_of_ts).toBe(asOfTs);
    expect(requests[0].view.selected_ids.slice().sort()).toEqual([jensenId, nvidiaId].sort());
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  for (const { browserTimezone, defaultTimezone, selectedTimezone } of [
    { browserTimezone: 'Asia/Taipei', defaultTimezone: 'Asia/Shanghai', selectedTimezone: 'Asia/Shanghai' },
    { browserTimezone: 'Asia/Tokyo', defaultTimezone: 'Asia/Tokyo', selectedTimezone: 'Europe/London' },
  ]) {
    test.describe(`case creation timezone (${browserTimezone})`, () => {
      test.use({ timezoneId: browserTimezone });

      test('[M2][F1] creates from the empty live directory when template metadata is unavailable', async ({
        page,
      }) => {
        const { consoleErrors, pageErrors } = trackBrowserErrors(page);
        let postBody: CreateCaseRequest | null = null;
        let newCase: Snapshot['case'];

        await mockLiveHealth(page);
        await page.addInitScript(() => {
          window.localStorage.setItem('veritrace.ui.v1', JSON.stringify({
            workbenchStyle: 'document_canvas',
          }));
        });

        await page.route('**/api/v1/cases', async (route) => {
          if (route.request().method() === 'GET') {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify([]),
            });
            return;
          }
          if (route.request().method() === 'POST') {
            const body: CreateCaseRequest = route.request().postDataJSON();
            postBody = body;
            newCase = caseInfo({ id: 'case-created', name: body.name, timezone: body.timezone });
            await route.fulfill({ status: 201, json: newCase });
            return;
          }
          await route.continue();
        });

        await page.route('**/api/v1/cases/case-created/**', (route) => {
          const endpoint = apiPath(route.request()).split('/').at(-1);
          switch (endpoint) {
            case 'snapshot': {
              const snapshot: Snapshot = {
                schema_version: '2.1', case: newCase, version: 0, entities: [], relations: [], reviews: [], sources: [],
                layout: { version: 0, positions: {} },
              };
              return route.fulfill({ json: snapshot });
            }
            case 'brief':
              return route.fulfill({ json: { version: 0, text: '', updated_at_ts: 0 } });
            case 'layout':
              return route.fulfill({ json: { version: 0, positions: {}, undo_decision_id: null } });
            case 'events':
              return route.fulfill({ contentType: 'text/event-stream', body: 'id: test:1\nevent: hello\ndata: {"version":0}\n\n' });
            default:
              return route.fulfill({ json: [] });
          }
        });

        await page.route('**/api/v1/templates', async (route) => {
          await route.fulfill({
            status: 503,
            json: { code: 'invalid_state', message: 'template metadata unavailable' },
          });
        });

        await page.goto('/');
        await expect(page.getByTestId('empty-cases-banner')).toBeVisible();
        await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-style', 'document_canvas');

        // The directory dialog must remain clickable above the empty state.
        await page.getByRole('button', { name: '新建案件' }).click();
        const dialog = page.getByRole('dialog', { name: '新建案件' });
        const titleInput = dialog.getByRole('textbox', { name: '案件名称' });
        await expect(titleInput).toBeVisible();
        const timezone = dialog.getByRole('combobox', { name: '时区' });
        await expect(timezone).toBeVisible();
        await expect(timezone).toHaveValue(defaultTimezone);
        await expect(timezone.getByRole('option')).toHaveText([
          '上海（Asia/Shanghai）', '东京（Asia/Tokyo）', '伦敦（Europe/London）',
          '纽约（America/New_York）', '协调世界时（UTC）',
        ]);

        // Prove input is not occluded by empty-cases-banner via elementFromPoint
        const box = await titleInput.boundingBox();
        expect(box).not.toBeNull();
        const hitIsInput = await page.evaluate(
          ({ x, y }) => {
            const el = document.elementFromPoint(x, y);
            return el?.tagName === 'INPUT';
          },
          { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 },
        );
        expect(hitIsInput).toBe(true);

        await titleInput.click();
        await titleInput.fill('测试新建案件');
        if (selectedTimezone !== defaultTimezone) await timezone.selectOption(selectedTimezone);
        await dialog.getByRole('button', { name: '新建案件', exact: true }).click();
        await expect.poll(() => postBody).toEqual({
          name: '测试新建案件',
          timezone: selectedTimezone,
        });
        await expect(page).toHaveURL((url) => url.pathname === '/cases/case-created');
        await expect(page.getByTestId('graph-canvas')).toBeVisible();

        expect(consoleErrors).toEqual(['Failed to load resource: the server responded with a status of 503 (Service Unavailable)']);
        expect(pageErrors).toEqual([]);
      });
    });
  }
});
