import { inspectorBack } from './inspectorNav';
import { expect, test, type Page } from '@playwright/test';
import type { DecisionRecord, Snapshot, UpdateVisibilityRequest } from '../src/api/types';
import { asOf, caseInfo, entity as makeEntity, relation, review } from './liveGraph';

const caseId = 'visibility-case';
const path = '/cases/' + caseId;
const start = Date.UTC(2025, 1, 1);

function entity(id: string, name: string) {
  return makeEntity(id, name, { first_seen_ts: start });
}

function link(id: string, text: string, from: string, to: string) {
  return relation(id, from, to, text, { valid_at_ts: start, display_valid_at_ts: start, best_source_tier: 2 });
}

async function stub(page: Page, sample = false, initiallyHidden = sample) {
  const snapshot: Snapshot = {
    schema_version: '2.1', case: caseInfo({ id: caseId, name: '设施核查', read_only: sample, is_sample: sample }),
    version: 1, entities: [entity('a', '西区入口'), { ...entity('b', '二号调度点'), display_name: '调度中心', hidden: initiallyHidden }, entity('c', '临时仓库')],
    relations: [
      { ...link('ab', '入口通向调度中心', 'a', 'b'), hidden: initiallyHidden, has_open_timeline_proposal: true, open_review_ids: ['review-ab'] },
      link('bc', '调度中心连通仓库', 'b', 'c'),
      { ...link('ac', '入口另有仓储线索', 'a', 'c'), verification_state: 'refuted' },
      { ...link('hypothesis', '可能设有旧道', 'b', 'c'), origin: 'manual', is_unsourced_hypothesis: true },
    ],
    sources: [], reviews: [review('review-ab', '核对调度中心开放时间', {
      kind: 'timeline_proposal', target_relation_id: 'ab', trigger_relation_id: 'bc',
      proposed_invalid_at_ts: start + 3_600_000,
    })], layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 220, y: 160 }, c: { x: 440, y: 0 } } },
  };
  const mutations: UpdateVisibilityRequest[] = [];
  const decisions: DecisionRecord[] = [];
  const undos: string[] = [];
  const asMap = (rows: { id: string; hidden: boolean }[] = []) =>
    Object.fromEntries(rows.map(row => [row.id, row.hidden]));
  await page.route('**/api/v1/**', async route => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname.slice('/api/v1'.length);
    switch (endpoint) {
      case '/health': return route.fulfill({ json: { status: 'ok', app_mode: 'live', auth_required: false } });
      case '/providers/llm': return route.fulfill({ json: { model: 'stub', thinking_levels: [] } });
      case '/cases': return route.fulfill({ json: [snapshot.case] });
      case '/templates': case path + '/sources': case path + '/source-imports': case path + '/image-drafts':
      return route.fulfill({ json: [] });
      case path + '/brief': return route.fulfill({ json: { version: 0, text: '', updated_at_ts: 0 } });
      case path + '/snapshot': return route.fulfill({ json: snapshot });
      case path + '/decisions': return route.fulfill({ json: decisions });
      case path + '/layout': return route.fulfill({ json: { ...snapshot.layout, undo_decision_id: null } });
      case path + '/events': return route.fulfill({ contentType: 'text/event-stream',
        body: `id: visibility:${snapshot.version}\nevent: hello\ndata: {"version":${snapshot.version}}\n\n` });
      case path + '/visibility': {
        expect(request.method()).toBe('PATCH');
        expect(request.headers()['content-type']).toMatch(/^application\/json/);
        const body: UpdateVisibilityRequest = request.postDataJSON();
        expect(body.version).toBe(snapshot.version);
        mutations.push(body);
        const entities = asMap(body.entities);
        const relations = asMap(body.relations);
        const before = {
          entities: Object.fromEntries(snapshot.entities.filter(row => row.id in entities).map(row => [row.id, Boolean(row.hidden)])),
          relations: Object.fromEntries(snapshot.relations.filter(row => row.id in relations).map(row => [row.id, Boolean(row.hidden)])),
        };
        snapshot.entities = snapshot.entities.map(row => row.id in entities ? { ...row, hidden: entities[row.id] } : row);
        snapshot.relations = snapshot.relations.map(row => row.id in relations ? { ...row, hidden: relations[row.id] } : row);
        const id = 'visibility-' + ++snapshot.version;
        decisions.push({ id, case_id: caseId, object_type: 'case_visibility', object_id: id, actor: 'analyst',
          action: 'batch_set_visibility', inputs: { version: body.version }, before, after: { entities, relations }, undone: false, created_at_ts: start + snapshot.version,
          note: null, caused_by_decision_id: null, undone_by_decision_id: null, undo: { eligible: false, reason: 'irreversible' } });
        return route.fulfill({ json: { version: snapshot.version } });
      }
    }
    if (endpoint.startsWith(path + '/decisions/') && endpoint.endsWith('/undo')) {
      expect(request.method()).toBe('POST');
      const id = endpoint.split('/').at(-2)!;
      undos.push(id);
      const decision = decisions.find(row => row.id === id)!;
      const before = decision.before as { entities: Record<string, boolean>; relations: Record<string, boolean> };
      snapshot.entities = snapshot.entities.map(row => row.id in before.entities ? { ...row, hidden: before.entities[row.id] } : row);
      snapshot.relations = snapshot.relations.map(row => row.id in before.relations ? { ...row, hidden: before.relations[row.id] } : row);
      decision.undone = true;
      return route.fulfill({ json: { version: ++snapshot.version } });
    }
    throw new Error(`Unexpected API request ${request.method()} ${endpoint}`);
  });
  return { snapshot, mutations, undos };
}

const inspector = (page: Page) => page.getByRole('complementary', { name: '检查器面板' });
const node = (page: Page, id: string) => page.getByTestId('entity-node-' + id);
const edge = (page: Page, id: string) => page.getByTestId('relation-edge-' + id);

test('[F2][F3][F4][F5][M2] persists a mixed hide, unlocks a scoped path and logs restoration from case details', async ({ page }) => {
  const api = await stub(page);
  await page.goto(path);
  await expect(node(page, 'b')).toBeVisible();
  await node(page, 'b').dispatchEvent('click');
  await page.locator('.react-flow__edge[data-id="ab"]').press('Shift+Enter');
  const panel = inspector(page);
  await page.getByRole('group', { name: '画布工具' }).getByRole('button', { name: '隐藏', exact: true }).click();
  await expect(node(page, 'b')).toHaveAttribute('data-faded', 'true');
  await expect(edge(page, 'ab')).toHaveAttribute('data-faded', 'true');
  await expect(edge(page, 'bc')).toHaveAttribute('data-faded', 'true');
  await expect(page.getByTestId('relation-edge-hypothesis')).toHaveAttribute('data-faded', 'true');
  expect(api.mutations).toEqual([{ version: 1, entities: [{ id: 'b', hidden: true }], relations: [{ id: 'ab', hidden: true }] }]);

  await page.reload();
  await expect(edge(page, 'ac')).toHaveCount(1);
  await expect(node(page, 'b')).toHaveAttribute('data-faded', 'true');
  await expect(page.getByRole('banner').getByRole('button', { name: '待复核 1' })).toBeVisible();
  await expect(panel.getByRole('region', { name: '详情' })).toBeVisible();
  const time = asOf(page);
  const before = await time.innerText();
  const hiddenObjects = panel.getByRole('region', { name: '已隐藏对象', exact: true });
  await expect(hiddenObjects.getByText('2 条', { exact: true })).toBeVisible();
  await expect(hiddenObjects.getByRole('listitem')).toHaveText(['调度中心恢复显示', '入口通向调度中心恢复显示']);
  await expect(hiddenObjects.getByRole('button', { name: '恢复显示 调度中心', exact: true })).toBeEnabled();
  await expect(hiddenObjects.getByRole('button', { name: '恢复显示 入口通向调度中心', exact: true })).toBeEnabled();

  const back = inspectorBack(page);
  await hiddenObjects.getByRole('button', { name: '入口通向调度中心', exact: true }).click();
  await expect(panel.getByText('该关系已隐藏。', { exact: true })).toBeVisible();
  await expect(panel.getByRole('region', { name: '详情' })).toBeVisible();
  await expect(node(page, 'b')).toHaveAttribute('data-faded', 'true');
  await expect(edge(page, 'ab')).toHaveAttribute('data-faded', 'true');
  await expect(time).toHaveText(before);
  expect(api.mutations).toHaveLength(1);
  await back.click();
  await expect(hiddenObjects).toBeVisible();

  await page.getByTestId('timeline-drawer-toggle').click();
  await expect(page.getByTestId('histogram-bucket-0')).toHaveAccessibleName(/关系 1$/);
  const filter = page.getByRole('button', { name: '画布筛选' });
  const filters = page.getByRole('dialog', { name: '画布筛选' });
  const hideFilter = filters.getByRole('combobox', { name: '已隐藏对象' });
  await filter.click();
  await filters.locator('summary').click();
  await expect(hideFilter).toHaveValue('fade');
  await hideFilter.selectOption('omit');
  await expect(node(page, 'b')).toHaveCount(0);
  await expect(edge(page, 'bc')).toHaveCount(0);
  await expect(page.getByTestId('histogram-bucket-0')).toHaveAccessibleName(/关系 1$/);
  await hideFilter.selectOption('fade');
  await expect(node(page, 'b')).toHaveAttribute('data-analyst-hidden', 'true');
  await expect(edge(page, 'ac')).not.toHaveAttribute('data-analyst-hidden', 'true');
  await expect(page.getByTestId('relation-edge-hypothesis')).toHaveAttribute('data-analyst-hidden', 'true');
  await expect(page.getByTestId('histogram-bucket-0')).toHaveAccessibleName(/关系 1$/);

  const viewport = page.getByTestId('graph-canvas').locator('.react-flow__viewport');
  const camera = await viewport.evaluate(element => getComputedStyle(element).transform);
  await hiddenObjects.getByRole('button', { name: '调度中心', exact: true }).click();
  await expect(panel.getByRole('heading', { name: '调度中心' })).toBeVisible();
  await expect(panel.getByText(/该实体已隐藏/)).toBeVisible();
  await expect(node(page, 'b')).toHaveAttribute('data-selected', 'false');
  await expect(viewport).toHaveCSS('transform', camera);
  await expect(filter).toHaveAccessibleDescription('已启用 0 项筛选条件');
  await expect(time).toHaveText(before);
  await back.click();
  await expect(hiddenObjects).toBeVisible();

  await node(page, 'a').dispatchEvent('click');
  await page.keyboard.down('Shift');
  await node(page, 'c').dispatchEvent('click', { shiftKey: true });
  await page.keyboard.up('Shift');
  await filter.click();
  await filters.getByRole('combobox', { name: '核实' }).selectOption('verified');
  await filters.locator('summary').click();
  await filters.getByRole('checkbox', { name: '只显示有可见连线的实体' }).check();
  await filter.click();
  await expect(node(page, 'a')).toHaveCount(0);
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  const scope = browser.getByRole('group', { name: '实体范围' });
  await expect(scope.getByRole('button', { name: '当前可见 0', pressed: true })).toBeVisible();
  await expect(scope.getByRole('button', { name: '全部范围 3' })).toBeVisible();
  await page.getByTestId('canvas-controls').getByRole('button', { name: '路径', exact: true }).click();
  await expect(panel.getByRole('button', { name: /开启「已证伪」.*1 跳/ })).toBeVisible();
  await panel.getByRole('button', { name: '包含已隐藏', exact: true }).click();
  await expect(page.getByTestId('path-active-banner')).toContainText('2 跳');
  await expect(edge(page, 'ab')).toHaveAttribute('data-analyst-hidden', 'true');
  await expect(edge(page, 'bc')).toHaveAttribute('data-analyst-hidden', 'true');
  await expect(scope.getByRole('button', { name: '当前可见 3', pressed: true })).toBeVisible();
  await expect(filter).toHaveAccessibleDescription('已启用 2 项筛选条件');
  await expect(page.getByTestId('relation-edge-hypothesis')).toHaveCount(0);
  await page.getByTestId('path-active-banner').getByRole('button').click();
  await expect(node(page, 'b')).toHaveCount(0);
  await filter.click();
  await filters.getByRole('button', { name: '清除筛选' }).click();
  await filter.click();

  await page.locator('.react-flow__pane').dispatchEvent('click');
  const details = panel.getByRole('region', { name: '详情' });
  await expect(details.getByRole('region', { name: '复核', exact: true })).toBeVisible();
  await expect(details.getByText('近期变更', { exact: true })).toHaveCount(0);
  await expect(details.getByText('管理与撤销', { exact: true })).toHaveCount(0);
  await expect(panel.getByRole('tab')).toHaveCount(0);
  const rail = page.getByTestId('right-tool-rail');
  await expect(rail.getByRole('button')).toHaveCount(2);
  await expect(rail.getByRole('button', { name: '详情', pressed: true })).toBeVisible();
  await expect(rail.getByRole('button', { name: 'AI 分析', pressed: false })).toBeVisible();
  await expect(panel.getByRole('region', { name: '快捷新建' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '添加实体', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('region', { name: '已隐藏对象回收站' })).toHaveCount(0);
  await expect(hiddenObjects).toContainText('调度中心');
  await expect(hiddenObjects).toContainText('入口通向调度中心');
  await hiddenObjects.getByRole('button', { name: '全部恢复' }).click();
  await expect(node(page, 'b')).not.toHaveAttribute('data-analyst-hidden', 'true');
  await expect(hiddenObjects.getByText('暂无已隐藏对象', { exact: true })).toBeVisible();
  await expect(hiddenObjects.getByRole('listitem')).toHaveCount(0);
  const audit = details.getByRole('region', { name: '近期操作' });
  await expect(audit.locator('summary')).toContainText('2 条');
  const records = audit.getByRole('listitem');
  await expect(records).toHaveCount(2);
  await expect(records.nth(0)).toContainText('批量恢复');
  await expect(records.nth(0)).toContainText('1 个实体 · 1 条关系');
  await expect(records.nth(1)).toContainText('批量隐藏');
  await expect(audit.getByRole('button', { name: '撤销', exact: true })).toHaveCount(0);
  await expect(audit.locator('details')).toHaveCount(1);
  await expect(audit.locator('details')).toHaveAttribute('open', '');
  expect(api.mutations).toHaveLength(2);
  expect(api.undos).toEqual([]);
});

test('[F2][F4][M2] inspects hidden relationships and the full review queue in a read-only case', async ({ page }) => {
  const api = await stub(page, true);
  api.snapshot.reviews.push(...Array.from({ length: 16 }, (_, index) => review(`historical-${index}`, '已经核对', {
    kind: 'timeline_proposal', target_relation_id: 'ab', trigger_relation_id: 'bc', status: 'dismissed',
  })));
  await page.setViewportSize({ width: 1080, height: 600 });
  await page.goto(path);
  await page.getByTestId('rail-detail-toggle').click();
  const panel = inspector(page);
  const separator = panel.getByRole('separator', { name: '调整检查器宽度' });
  await separator.press('Home');
  await expect(separator).toHaveAttribute('aria-valuenow', (await separator.getAttribute('aria-valuemin'))!);
  await expect(panel.getByRole('tab', { name: '修改', exact: true })).toHaveCount(0);
  const hiddenObjects = panel.getByRole('region', { name: '已隐藏对象', exact: true });
  await expect(hiddenObjects.getByRole('button')).toHaveText(['调度中心', '入口通向调度中心']);
  await expect(panel.getByRole('region', { name: '已隐藏对象回收站' })).toHaveCount(0);
  const overview = panel.getByRole('region', { name: '复核', exact: true });
  const expand = overview.getByRole('button', { name: '展开队列', exact: true });
  const target = api.snapshot.relations.find(row => row.id === api.snapshot.reviews[0].target_relation_id)!;
  const hiddenReview = { name: `${target.statement ?? target.predicate} 已隐藏`, exact: true };
  await expect(overview.getByText('待复核 1 条', { exact: true })).toBeVisible();
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(overview.getByRole('button', hiddenReview)).toHaveCount(0);
  await expand.click();
  await expect(overview.getByRole('button', hiddenReview)).toBeVisible();
  await page.getByRole('banner').getByRole('button', { name: '待复核 1' }).click();
  const queue = panel.getByRole('region', { name: '待复核队列' });
  const detailHeading = panel.getByRole('heading', { name: '结束时间提议', exact: true });
  const detailY = (await detailHeading.boundingBox())!.y;
  const trigger = queue.getByRole('button', { name: '队列', exact: true });
  const popup = queue.getByRole('group', { name: '队列', exact: true });
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.press('Enter');
  await expect(popup).toBeVisible();
  await expect(popup).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(popup).toHaveCSS('border-top-width', '1px');
  await expect(popup).not.toHaveCSS('box-shadow', 'none');
  const bounds = (await popup.boundingBox())!;
  const anchor = (await trigger.boundingBox())!;
  const sidebar = (await panel.boundingBox())!;
  expect(sidebar.width).toBeLessThanOrEqual(220);
  expect(bounds.y - (anchor.y + anchor.height)).toBeGreaterThanOrEqual(0);
  expect(bounds.y - (anchor.y + anchor.height)).toBeLessThan(10);
  expect(bounds.x).toBeGreaterThan(sidebar.x);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(sidebar.x + sidebar.width);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(600);
  expect((await detailHeading.boundingBox())!.y).toBe(detailY);

  const row = popup.getByRole('button', { ...hiddenReview, pressed: true });
  await page.keyboard.press('Tab');
  await expect(row).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect((await detailHeading.boundingBox())!.y).toBe(detailY);

  await trigger.click();
  await popup.getByText('复核历史', { exact: true }).click();
  expect(await popup.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  const historyPreview = popup.getByRole('button', { name: /已驳回/ }).first()
    .getByText(target.statement ?? target.predicate, { exact: true });
  expect((await historyPreview.boundingBox())!.width).toBeGreaterThanOrEqual(36);
  const expanded = (await popup.boundingBox())!;
  expect(expanded.y + expanded.height).toBeLessThanOrEqual(600);
  await popup.hover();
  await page.mouse.wheel(0, 240);
  await expect.poll(() => popup.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  expect((await detailHeading.boundingBox())!.y).toBe(detailY);
  const analysisToggle = page.getByTestId('rail-analysis-toggle');
  await analysisToggle.focus();
  await expect(analysisToggle).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');

  await page.getByRole('button', { name: '案件设置' }).click();
  await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name: '深色' }).click();
  await page.keyboard.press('Escape');
  await trigger.click();
  await expect(popup).toHaveCSS('background-color', 'rgb(32, 43, 47)');
  await row.click();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect((await detailHeading.boundingBox())!.y).toBe(detailY);
  await panel.getByRole('button', { name: '入口通向调度中心 · 已隐藏', exact: true }).click();
  await expect(panel.getByText('该关系已隐藏。', { exact: true })).toBeVisible();
  await expect(panel.getByText(/该关系随已隐藏的端点实体隐藏/)).toBeVisible();
  await expect(panel.getByRole('button', { name: /去修改|恢复显示/ })).toHaveCount(0);
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  await browser.getByRole('group', { name: '实体范围' }).getByRole('button', { name: '全部范围 3' }).click();
  await browser.getByRole('button', { name: '地点 3' }).click();
  const hidden = browser.getByRole('button', { name: '调度中心', exact: true });
  await expect(hidden).toHaveAccessibleDescription('已隐藏');
  await hidden.click();
  await expect(panel.getByText(/该实体已隐藏/)).toBeVisible();
  await expect(node(page, 'b')).toHaveAttribute('data-faded', 'true');
  expect(api.mutations).toHaveLength(0);
});

test('[F2][F4][09] restores an endpoint and its independently hidden relation from details', async ({ page }) => {
  const api = await stub(page, false, true);
  await page.goto(path);
  const panel = inspector(page);
  const details = panel.getByRole('region', { name: '详情' });
  const hidden = details.getByRole('region', { name: '已隐藏对象', exact: true });
  await hidden.getByRole('button', { name: '入口通向调度中心', exact: true }).click();
  await details.getByRole('button', { name: '恢复显示 调度中心', exact: true }).click();
  await expect(details.getByRole('heading', { name: '调度中心' })).toBeVisible();
  expect(api.mutations).toEqual([]);
  await details.getByRole('button', { name: '恢复显示', exact: true }).click();
  await expect(node(page, 'b')).toBeVisible();
  await expect(edge(page, 'ab')).toHaveAttribute('data-faded', 'true');
  const back = inspectorBack(page);
  await back.click();
  await expect(details.getByText('该关系已隐藏。', { exact: true })).toBeVisible();
  await expect(details.getByRole('button', { name: '恢复显示 调度中心', exact: true })).toHaveCount(0);
  await details.getByRole('button', { name: '恢复显示', exact: true }).click();
  await expect(edge(page, 'ab')).toBeVisible();
  expect(api.mutations).toEqual([
    { version: 1, entities: [{ id: 'b', hidden: false }], relations: [] },
    { version: 2, entities: [], relations: [{ id: 'ab', hidden: false }] },
  ]);
  await page.locator('.react-flow__pane').dispatchEvent('click');
  const audit = details.getByRole('region', { name: '近期操作' });
  await expect(audit.getByRole('button', { name: '调度中心', exact: true })).toBeVisible();
  await audit.getByRole('button', { name: '入口通向调度中心', exact: true }).click();
  await expect(details.getByText('有效时间区间', { exact: true })).toBeVisible();
  expect(api.undos).toEqual([]);
});

test('[F2] faded objects retain their footprints, inspect singly and stay out of camera fit and box selection', async ({ page }, info) => {
  const api = await stub(page, false, true);
  api.snapshot.relations.find(({ id }) => id === 'ac')!.invalid_at_ts = start + 1;
  await page.goto(path);
  const faded = node(page, 'b');
  const viewport = page.locator('.react-flow__viewport');
  await expect(faded).toHaveAttribute('data-faded', 'true');
  await expect(faded.locator('.vt-entity-name')).toBeHidden();
  await expect(faded.locator('[data-node-footprint]')).toHaveCSS('opacity', '0.15');
  await expect(edge(page, 'bc')).toHaveCSS('opacity', '0.15');

  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  await expect(browser.getByRole('button', { name: '当前可见 3', exact: true })).toBeVisible();
  await browser.getByRole('button', { name: '地点 3' }).click();
  await expect(browser.getByRole('button', { name: '调度中心', exact: true })).toHaveAccessibleDescription('已隐藏');
  await node(page, 'a').click();
  await faded.click({ modifiers: ['Shift'] });
  await expect(inspector(page).getByRole('heading', { name: '调度中心' })).toBeVisible();
  await expect(node(page, 'a')).toHaveAttribute('data-selected', 'false');
  await expect(faded).toHaveAttribute('data-selected', 'true');
  await expect(page.getByRole('button', { name: '聚焦选择' })).toBeDisabled();
  await edge(page, 'ab').dispatchEvent('click', { ctrlKey: true });
  await expect(inspector(page).getByText('该关系已隐藏。', { exact: true })).toBeVisible();
  await expect(faded).toHaveAttribute('data-selected', 'false');
  await expect(page.locator('.vt-relation-pill')).toHaveCount(0);
  await page.locator('.react-flow__pane').dispatchEvent('click');

  const fit = page.getByRole('button', { name: '适配视图' });
  const filter = page.getByRole('button', { name: '画布筛选' });
  const filters = page.getByRole('dialog', { name: '画布筛选' });
  async function hiddenMode(value: string) {
    await filter.click();
    await filters.locator('summary').click();
    await filters.getByRole('combobox', { name: '已隐藏对象' }).selectOption(value);
    await filter.click();
  }
  await hiddenMode('omit');
  await fit.click();
  const expected = await viewport.evaluate(el => getComputedStyle(el).transform);
  await hiddenMode('fade');
  await fit.click();
  await expect(viewport).toHaveCSS('transform', expected);
  await page.getByRole('button', { name: '框选多选 V' }).click();
  const box = (await faded.boundingBox())!;
  await page.mouse.move(box.x - 6, box.y - 6);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width + 6, box.y + box.height + 6, { steps: 8 });
  await page.mouse.up();
  await expect(faded).toHaveAttribute('data-selected', 'false');
  expect(api.mutations).toEqual([]);

  for (const [skin, label] of Object.entries({ temporal_graph: '网格点', document_canvas: '纸面', investigation_board: '软木板' })) {
    for (const [theme, name] of Object.entries({ light: '浅色', dark: '深色' })) {
      await page.getByRole('button', { name: '案件设置' }).click();
      await page.getByRole('radiogroup', { name: '画布底纹' }).getByRole('radio', { name: label }).click();
      await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name }).click();
      await page.keyboard.press('Escape');
      const canvas = page.getByTestId('graph-canvas');
      await expect(canvas).toHaveAttribute('data-workbench-style', skin);
      await expect(edge(page, 'ab')).toHaveCSS('opacity', '0.15');
      await expect(edge(page, 'ac').locator('path[id="ac"]').locator('..')).toHaveCSS('opacity', '0.35');
      await canvas.screenshot({ path: info.outputPath(skin + '-' + theme + '.png'), animations: 'disabled' });
    }
  }
});
