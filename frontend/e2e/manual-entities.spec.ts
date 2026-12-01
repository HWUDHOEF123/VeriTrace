import { inspectorBack } from './inspectorNav';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { CreateMergeRequest, CreateRelationRequest, Entity, ManualEntityInput, PatchCaseRequest, PatchLayoutRequest, Snapshot, UpdateManualEntityRequest } from '../src/api/types';
import { asOf as timelineDate, caseInfo as makeCaseInfo, entity, relation } from './liveGraph';

const casePath = '/cases/manual-case';
const firstSeen = Date.UTC(2025, 0, 1, 8);
const latest = firstSeen + 3_600_000;
const manualName = '东港货场';
const remoteName = '东港转运货场';
const remoteAliases = ['东港转运点', '旧货站'];
const native = entity('native', '东港登记货场', { summary: '来自货运记录的实体摘要', first_seen_ts: firstSeen });
const depot = { ...native, id: 'depot', name: '铁路仓库', first_seen_ts: latest };

async function stubCase(page: Page, mode: 'edit' | 'sample' | 'fixture' = 'edit', entities = [native, depot], graph?: {
  relations: Snapshot['relations'];
  positions: Snapshot['layout']['positions'];
  staleRelation: Snapshot['relations'][number];
}) {
  const caseInfo = makeCaseInfo({ id: 'manual-case', name: '港口核查', read_only: mode === 'sample', is_sample: mode === 'sample' });
  const snapshot: Snapshot = {
    schema_version: '2.1', case: caseInfo, version: 1, entities,
    relations: graph?.relations ?? [], reviews: [], sources: [],
    layout: { version: 1, positions: { native: { x: 0, y: 0 }, depot: { x: 260, y: 0 }, ...graph?.positions } },
  };
  const creates: { id: string; body: ManualEntityInput }[] = [];
  const updates: UpdateManualEntityRequest[] = [];
  const casePatches: PatchCaseRequest[] = [];
  const merges: CreateMergeRequest[] = [];
  const splits: { version: number }[] = [];
  const relations: CreateRelationRequest[] = [];
  const layouts: PatchLayoutRequest[] = [];
  let sessionReads = 0;
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname.slice('/api/v1'.length);
    switch (pathname) {
      case '/health':
        return route.fulfill({ json: { status: 'ok', app_mode: mode === 'fixture' ? 'fixture' : 'live', auth_required: true } });
      case '/auth/session':
        sessionReads++;
        return route.fulfill({ json: { user: { id: 'analyst-id', username: 'analyst' } } });
      case '/providers/llm': return route.fulfill({ json: { model: 'stub', thinking_levels: [] } });
      case '/cases': return route.fulfill({ json: [caseInfo] });
      case casePath: {
        if (request.method() === 'GET') return route.fulfill({ json: caseInfo });
        expect(request.method()).toBe('PATCH');
        const body: PatchCaseRequest = request.postDataJSON();
        expect(body.version).toBe(snapshot.version);
        casePatches.push(body);
        caseInfo.settings = { ...caseInfo.settings, known_aliases: body.known_aliases ?? caseInfo.settings.known_aliases };
        return route.fulfill({ json: { version: ++snapshot.version } });
      }
      case '/templates':
      case casePath + '/decisions':
      case casePath + '/image-drafts':
      case casePath + '/source-imports':
      case casePath + '/sources': return route.fulfill({ json: [] });
      case casePath + '/brief': return route.fulfill({ json: { version: 0, text: '', updated_at_ts: 0 } });
      case casePath + '/snapshot': return route.fulfill({ json: snapshot });
      case casePath + '/events': return route.fulfill({ contentType: 'text/event-stream',
        body: 'id: test:1\nevent: hello\ndata: {"version":1}\n\n' });
      case casePath + '/layout': {
        if (request.method() === 'GET') {
          return route.fulfill({ json: { ...snapshot.layout, undo_decision_id: null } });
        }
        expect(request.method()).toBe('PATCH');
        const body: PatchLayoutRequest = request.postDataJSON();
        expect(body.layout_version).toBe(snapshot.layout.version);
        expect(body.snapshot_version).toBe(snapshot.version);
        expect(body.operation).toBe('anchor');
        for (const id of Object.keys(body.positions)) {
          expect(snapshot.layout.positions).not.toHaveProperty(id);
        }
        layouts.push(body);
        snapshot.layout = { version: snapshot.layout.version + 1, positions: { ...snapshot.layout.positions, ...body.positions } };
        return route.fulfill({ json: { ...snapshot.layout, undo_decision_id: null } });
      }
      case casePath + '/merges': {
        expect(request.method()).toBe('POST');
        const body: CreateMergeRequest = request.postDataJSON();
        expect(body.version).toBe(snapshot.version);
        expect(body).not.toHaveProperty('alias_id');
        merges.push(body);
        if (graph && merges.length === 1) {
          snapshot.relations = [...snapshot.relations, graph.staleRelation];
          return route.fulfill({ status: 409, json: { code: 'stale_version', details: { current_version: ++snapshot.version } } });
        }
        const aliased = new Set(body.alias_ids);
        const members = snapshot.entities.filter(entity => aliased.has(entity.id));
        const project = (id: string) => aliased.has(id) ? body.canonical_id : id;
        snapshot.relations = snapshot.relations.map(item => ({
          ...item, from_entity: project(item.from_entity), to_entity: project(item.to_entity),
        }));
        snapshot.entities = snapshot.entities.filter(entity => !aliased.has(entity.id)).map(entity =>
          entity.id === body.canonical_id ? {
            ...entity,
            ...(entity.origin === 'manual' && { origin: 'manual_linked', summary: native.summary, name: manualName + '（合并名）' }),
            display_name: body.canonical_name ?? entity.display_name,
            aliases: [...entity.aliases, ...members.map(member => member.name)],
            first_seen_ts: Math.min(entity.first_seen_ts, ...members.map(member => member.first_seen_ts)),
            merged_ids: [...aliased, ...members.flatMap(member => member.merged_ids)],
            merged_members: members.flatMap(({ id, name, type, merged_members }, index) => [
              { id, name, type, merge_id: index === 0 ? 'merge-dock' : `merge-${id}` }, ...merged_members,
            ]),
          } : entity);
        return route.fulfill({ json: { version: ++snapshot.version } });
      }
      case casePath + '/merges/merge-dock/split': {
        expect(request.method()).toBe('POST');
        const body = request.postDataJSON();
        expect(body).toEqual({ version: snapshot.version });
        splits.push(body);
        snapshot.entities = [...snapshot.entities.map(entity => entity.origin === 'manual_linked'
          ? { ...entity, origin: 'manual' as const, name: entity.manual_metadata!.name, summary: '',
            first_seen_ts: firstSeen, aliases: entity.manual_metadata!.aliases ?? [], merged_ids: [], merged_members: [] }
          : entity), native];
        return route.fulfill({ json: { version: ++snapshot.version } });
      }
    }
    const id = pathname.split('/').at(-1)!;
    if (pathname.startsWith(casePath + '/manual-entities/')) {
      if (request.method() === 'PATCH') {
        expect(request.headers()['content-type']).toMatch(/^application\/json/);
        const body: UpdateManualEntityRequest = request.postDataJSON();
        expect(body.version).toBe(snapshot.version);
        updates.push(body);
        if (updates.length === 1) {
          snapshot.entities = snapshot.entities.map(entity => entity.id === id && entity.manual_metadata
            ? { ...entity, manual_metadata: { ...entity.manual_metadata, name: remoteName, aliases: remoteAliases } } : entity);
          return route.fulfill({ status: 409, json: { code: 'stale_version', details: { current_version: ++snapshot.version } } });
        }
        const { version: _, ...metadata } = body;
        snapshot.entities = snapshot.entities.map(entity => entity.id === id
          ? { ...entity, manual_metadata: { ...metadata, aliases: body.aliases ?? [], notes: body.notes ?? null },
            manual_notes: body.notes ?? null } : entity);
        return route.fulfill({ json: { version: ++snapshot.version } });
      }
      expect(request.method()).toBe('PUT');
      const body: ManualEntityInput = request.postDataJSON();
      creates.push({ id, body });
      if (creates.length === 1) {
        return route.fulfill({ status: 503, json: { code: 'invalid_state', message: '暂时无法保存' } });
      }
      if (!snapshot.entities.some((entity) => entity.id === id)) {
        snapshot.entities.push(entity(id, body.name, { type: body.type, aliases: body.aliases ?? [],
          first_seen_ts: firstSeen, origin: 'manual',
          manual_metadata: { name: body.name, type: body.type, aliases: body.aliases ?? [], notes: body.notes ?? null },
          manual_notes: body.notes ?? null, manual_created_at_ts: latest + 86_400_000 }));
      }
      return route.fulfill({ json: { version: ++snapshot.version } });
    }
    if (pathname === casePath + '/relations') {
      expect(request.method()).toBe('POST');
      const body: CreateRelationRequest = request.postDataJSON();
      expect(body.version).toBe(snapshot.version);
      relations.push(body);
      snapshot.relations.push(relation('manual-link', body.from_entity, body.to_entity, body.statement, {
        predicate: body.predicate ?? '连通', verification_state: body.verification_state ?? 'unverified',
        verification_origin: 'auto', origin: 'manual',
        valid_at_ts: body.valid_at_ts ?? body.fallback_valid_at_ts ?? latest,
        display_valid_at_ts: body.valid_at_ts ?? body.fallback_valid_at_ts ?? latest,
      }));
      return route.fulfill({ status: 201, json: { id: 'manual-link', version: ++snapshot.version } });
    }
    throw new Error(`Unexpected API request ${request.method()} ${pathname}`);
  });
  return { creates, updates, casePatches, relations, layouts, merges, splits, sessionReads: () => sessionReads };
}

const button = (parent: Page | Locator, name: string) => parent.getByRole('button', { name, exact: true });
const tools = (page: Page) => page.getByTestId('canvas-controls');
const node = (page: Page, id: string) => page.getByTestId(`entity-node-${id}`);

async function openEntityForm(page: Page) {
  await button(tools(page), '添加').click();
  await button(tools(page), '实体').click();
  return page.getByRole('dialog', { name: '添加实体' });
}

test.use({ reducedMotion: 'reduce' });

test('[F2][F3][M2] floats the add popup above the expanded timeline without moving either surface', async ({ page }) => {
  const api = await stubCase(page);
  await page.goto(casePath);
  const dock = tools(page);
  const timeline = page.locator('.vt-timeline-spine');
  const add = button(dock, '添加');
  const menu = dock.getByRole('group', { name: '添加', exact: true });
  const source = button(menu, '信源');
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  await timeline.getByTestId('timeline-drawer-toggle').click();
  await expect(timeline.getByTestId('timeline-drawer-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(add.locator('svg.lucide-plus')).toHaveCount(1);
  await expect(add.locator('svg.lucide-chevron-down')).toHaveCount(1);
  const dockBefore = await dock.boundingBox();
  const timelineBefore = (await timeline.boundingBox())!;
  const trigger = (await add.boundingBox())!;
  await add.press('Enter');
  await expect(add).toHaveAttribute('aria-expanded', 'true');
  await expect(source).toBeFocused();
  await expect(source.locator('svg.lucide-folder')).toHaveCount(1);
  await expect(button(menu, '实体').locator('svg.lucide-network')).toHaveCount(1);
  await expect(menu.getByRole('button')).toHaveText(['信源', '实体', '关系']);
  await expect(browser.locator('button svg.lucide-folder')).toHaveCount(1);
  await expect(browser.locator('button svg.lucide-network')).toHaveCount(1);
  expect(await dock.boundingBox()).toEqual(dockBefore);
  expect(await timeline.boundingBox()).toEqual(timelineBefore);
  const popup = (await menu.boundingBox())!;
  const stage = (await page.getByTestId('graph-canvas').boundingBox())!;
  const groupLeft = await add.evaluate(el => {
    const group = el.parentElement!;
    return group.getBoundingClientRect().left + group.clientLeft;
  });
  const gap = dockBefore!.y - (popup.y + popup.height);
  expect(gap).toBeGreaterThanOrEqual(6);
  expect(gap).toBeLessThanOrEqual(7);
  expect(popup.x).toBeCloseTo(groupLeft, 0);
  expect(trigger.x - popup.x).toBeGreaterThanOrEqual(0);
  expect(trigger.x - popup.x).toBeLessThanOrEqual(4);
  expect(popup.x).toBeGreaterThanOrEqual(stage.x);
  expect(popup.y).toBeGreaterThanOrEqual(stage.y);
  expect(popup.x + popup.width).toBeLessThanOrEqual(stage.x + stage.width);
  expect(popup.y + popup.height).toBeLessThanOrEqual(stage.y + stage.height);
  const row = (await source.boundingBox())!;
  const point = { x: row.x + row.width / 2, y: row.y + row.height / 2 };
  expect(point.x).toBeGreaterThan(timelineBefore.x);
  expect(point.x).toBeLessThan(timelineBefore.x + timelineBefore.width);
  expect(popup.y + popup.height).toBeLessThan(timelineBefore.y);
  expect(await source.evaluate((element, { x, y }) => element.contains(document.elementFromPoint(x, y)), point)).toBe(true);

  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(add).toBeFocused();
  await add.click();
  const fit = button(dock, '适配视图');
  await fit.click();
  await expect(menu).toBeHidden();
  await expect(fit).toBeFocused();
  await add.click();
  await source.click();
  const dialog = page.getByRole('dialog', { name: '添加信源' });
  await expect(dialog).toBeVisible();
  await expect(button(dialog, '选择文件')).toBeVisible();
  await button(dialog, '关闭').click();
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();
  expect(api.creates).toEqual([]);
  expect(api.sessionReads()).toBeGreaterThan(0);

  const node = page.getByTestId('entity-node-native');
  await node.click();
  const inspector = page.getByRole('complementary', { name: '检查器面板' });
  const entityTitle = inspector.getByRole('heading', { name: native.name, exact: true });
  await expect(entityTitle).toBeVisible();
  await button(page, '预览').click();
  await expect(page.getByRole('group', { name: '画布工具', exact: true })).toHaveCount(0);
  await expect(browser).toHaveCount(0);
  await expect(inspector).toHaveCount(0);
  await expect(node).toBeVisible();
  await button(page, '退出预览').click();
  await expect(add).toBeVisible();
  await expect(browser).toBeVisible();
  await expect(entityTitle).toBeVisible();
  expect(api.creates).toEqual([]);
});

test('[F2][F3][F4][M2] validates, retries, and reuses a manual entity in a hypothesis and a confirmed merge', async ({ page }) => {
  const api = await stubCase(page);
  await page.goto(casePath);
  const asOf = timelineDate(page);
  const eventTime = await asOf.innerText();
  const lowerBound = await page.getByTestId('timeline-slider').getAttribute('min');
  const upperBound = await page.getByTestId('timeline-slider').getAttribute('max');
  const dialog = await openEntityForm(page);
  const name = dialog.getByLabel('名称', { exact: true });
  const type = dialog.getByRole('group', { name: '类型', exact: true });
  const aliases = dialog.getByRole('textbox', { name: '别名', exact: true });
  const notes = dialog.getByRole('textbox', { name: '人工备注', exact: true });
  const save = button(dialog, '保存');
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute('required', '');
  await expect(type.getByRole('button')).toHaveText(['人物', '机构', '地点', '物品', '事件', '概念']);
  await expect(button(type, '人物')).toHaveAttribute('aria-pressed', 'true');
  await expect(aliases).toBeHidden();
  await expect(save).toBeDisabled();
  await name.fill('名'.repeat(121));
  await expect(save).toBeDisabled();
  await name.fill(`  ${manualName}  `);
  await expect(save).toBeEnabled();
  await button(type, '地点').click();
  await expect(button(type, '地点')).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByText('更多选项（别名、人工备注）', { exact: true }).click();
  await aliases.fill('名'.repeat(121));
  await expect(save).toBeDisabled();
  await aliases.fill(Array.from({ length: 33 }, (_, i) => `别名${i}`).join('\n'));
  await expect(save).toBeDisabled();
  await aliases.fill('  东港码头  \n\n东侧货场');
  await notes.fill('记'.repeat(4001));
  await expect(save).toBeDisabled();
  await notes.fill('采购名单中的暂用名称');
  await save.click();
  await expect(dialog.getByRole('alert')).toHaveText('实体添加失败，请重试。');
  await expect(name).toHaveValue(`  ${manualName}  `);
  await save.click();
  await expect(dialog).toBeHidden();
  expect(api.creates).toHaveLength(2);
  const [{ id, body }] = api.creates;
  expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
  expect(api.creates[1]).toEqual({ id, body });
  expect(body).toEqual({ name: manualName, type: 'Location', aliases: ['东港码头', '东侧货场'], notes: '采购名单中的暂用名称' });
  await expect(asOf).toHaveText(eventTime);
  await expect(page.getByTestId('timeline-slider')).toHaveAttribute('min', lowerBound!);
  await expect(page.getByTestId('timeline-slider')).toHaveAttribute('max', upperBound!);
  await button(tools(page), '适配视图').click();
  await node(page, id).click();
  const inspector = page.getByRole('complementary', { name: '检查器面板' });
  await expect(inspector.getByText('手动实体', { exact: true })).toBeVisible();
  const notesHeading = inspector.getByRole('heading', { name: '人工备注', exact: true });
  const openNotes = async () => {
    const disclosure = inspector.getByRole('region', { name: '人工备注', exact: true }).locator('details');
    if (await disclosure.getAttribute('open') === null) await notesHeading.click();
  };
  await expect(notesHeading).toBeVisible();
  await openNotes();
  await expect(inspector.getByText(body.notes!, { exact: true })).toBeVisible();
  await expect(inspector.getByText('首次出现', { exact: true })).toBeVisible();
  await expect.poll(() => api.layouts.some(({ positions }) => Object.hasOwn(positions, id))).toBe(true);

  await node(page, depot.id).click({ modifiers: ['Shift'] });
  const dock = tools(page);
  await button(dock, '添加').click();
  await button(dock.getByRole('group', { name: '添加', exact: true }), '关系').click();
  const hypothesis = page.getByRole('dialog', { name: '添加关系' });
  await expect(hypothesis.getByRole('combobox', { name: '起点实体' })).toHaveAttribute('data-entity-id', id);
  await expect(button(hypothesis, '自动')).toHaveAttribute('aria-pressed', 'true');
  await expect(hypothesis.getByLabel('关系谓词')).toHaveCount(0);
  await hypothesis.getByLabel('关系陈述').fill('它可能与铁路仓库相通');
  await button(hypothesis, '保存').click();
  await expect(hypothesis).toBeHidden();
  expect(api.relations).toHaveLength(1);
  expect(api.relations[0]).toMatchObject({ auto_complete: true, statement: '它可能与铁路仓库相通',
    fallback_valid_at_ts: expect.any(Number) });
  expect(api.relations[0]).not.toHaveProperty('predicate');
  expect([api.relations[0].from_entity, api.relations[0].to_entity].sort()).toEqual([id, depot.id].sort());

  await node(page, native.id).click();
  await node(page, id).click({ modifiers: ['Shift'] });
  await button(dock, '合并').click();
  const merge = page.getByRole('dialog', { name: '合并实体' });
  const closeMerge = button(merge, '关闭');
  await expect(closeMerge).toBeFocused();
  await page.getByRole('button', { name: '案件设置', exact: true, includeHidden: true }).evaluate(button => button.focus());
  await expect(closeMerge).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(merge.getByRole('button', { name: new RegExp(manualName) })).toBeFocused();
  await expect(merge.getByRole('button', { name: new RegExp(native.name) })).toBeDisabled();
  await expect(merge.getByRole('button', { name: new RegExp(manualName) })).toHaveAttribute('aria-pressed', 'true');
  expect(api.merges).toEqual([]);
  await button(merge, '确认').click();
  await expect(merge).toBeHidden();
  expect(api.merges).toEqual([{ alias_ids: [native.id], canonical_id: id, version: 3 }]);
  await expect(node(page, native.id)).toHaveCount(0);
  await node(page, id).click();
  await expect(inspector.getByText('手动实体 · 已关联', { exact: true })).toBeVisible();
  await expect(inspector.getByText('首次出现', { exact: true })).toBeVisible();
  await expect(inspector.getByText(native.summary, { exact: true })).toBeVisible();
  await openNotes();
  await expect(inspector.getByText(body.notes!, { exact: true })).toBeVisible();
  await button(inspector, '编辑实体').click();
  const edit = page.getByRole('dialog', { name: '编辑实体' });
  await expect(edit.getByLabel('名称', { exact: true })).toHaveValue(body.name);
  await expect(edit.getByLabel('别名', { exact: true })).toHaveValue(body.aliases!.join('\n'));
  await expect(button(edit.getByRole('group', { name: '类型' }), '地点')).toBeDisabled();
  await edit.getByLabel('人工备注', { exact: true }).fill('补充手动备注');
  await button(edit, '保存').click();
  await expect(button(edit, '使用最新版本，保留草稿')).toBeVisible();
  await expect(edit.getByLabel('人工备注', { exact: true })).toHaveValue('补充手动备注');
  await expect(button(edit, '保存')).toBeDisabled();
  await button(edit, '使用最新版本，保留草稿').click();
  await expect(edit.getByLabel('名称', { exact: true })).toHaveValue(remoteName);
  await expect(edit.getByLabel('别名', { exact: true })).toHaveValue(remoteAliases.join('\n'));
  await expect(edit.getByLabel('人工备注', { exact: true })).toHaveValue('补充手动备注');
  await button(edit, '保存').click();
  await expect(edit).toBeHidden();
  expect(api.updates).toEqual([
    { ...body, notes: '补充手动备注', version: 4 },
    { ...body, name: remoteName, aliases: remoteAliases, notes: '补充手动备注', version: 5 },
  ]);
  await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
  await expect(inspector.getByRole('heading', { name: manualName + '（合并名）' })).toBeVisible();
  await openNotes();
  await expect(inspector.getByText('补充手动备注', { exact: true })).toBeVisible();
  const member = inspector.getByRole('listitem').filter({ hasText: native.name });
  const merged = inspector.getByRole('heading', { name: '已合并实体', exact: true });
  await expect(merged).toBeVisible();
  await merged.click();
  await button(member, '拆分复原').click();
  await expect(node(page, native.id)).toBeVisible();
  await expect(merged).toHaveCount(0);
  await expect(inspector.getByRole('heading', { name: remoteName })).toBeVisible();
  expect(api.splits).toEqual([{ version: 6 }]);
});

test('[F2][09] reviews a three-root merge again after stale CAS and preserves the primary display overlay', async ({ page }) => {
  const displayName = '东港调查名称';
  const third = entity('third', '东港别称', {
    merged_ids: ['old-third'],
    merged_members: [{ id: 'old-third', name: '旧东港别称', type: 'Location', merge_id: 'merge-third' }],
  });
  const outside = entity('outside', '沿河停车场', { first_seen_ts: latest });
  const api = await stubCase(page, 'edit', [{ ...native, display_name: displayName }, depot, third, outside], {
    relations: [
      relation('internal', native.id, depot.id, '仓库与货场相连'),
      relation('hidden-history', third.id, outside.id, '旧东港靠近停车场',
        { raw_from_entity: 'old-third', hidden: true, invalid_at_ts: latest }),
    ],
    positions: { third: { x: 0, y: 200 }, outside: { x: 260, y: 200 } },
    staleRelation: relation('added', third.id, depot.id, '别称出现在仓库台账'),
  });
  await page.goto(casePath);
  const dock = tools(page);
  const openMerge = button(dock, '合并');
  const selectRoots = async () => {
    await node(page, native.id).click();
    await node(page, depot.id).click({ modifiers: ['Shift'] });
    await node(page, third.id).click({ modifiers: ['Shift'] });
  };
  await selectRoots();
  const edge = page.locator('.react-flow__edge[data-id="internal"]');
  await edge.press('Shift+Enter');
  await expect(openMerge).toBeDisabled();
  await selectRoots();
  await expect(openMerge).toBeEnabled();
  const camera = page.locator('.react-flow__viewport');
  const cameraBefore = await camera.evaluate(element => element.style.transform);
  const timeBefore = await timelineDate(page).innerText();
  await openMerge.click();
  const merge = page.getByRole('dialog', { name: '合并实体' });
  const name = merge.getByLabel('合并后主实体名称');
  const confirm = button(merge, '确认');
  await expect(merge.getByRole('button', { name: new RegExp(displayName) })).toHaveAttribute('aria-pressed', 'true');
  await expect(name).toHaveValue(displayName);
  await expect(merge.getByText('新增组内关系 1 条，变更外部关系 1 条')).toBeVisible();
  await confirm.evaluate((element: HTMLButtonElement) => { element.click(); element.click(); });
  await expect(merge.getByRole('status')).toHaveText('案件已有新版本，请核对最新合并影响后再次确认。');
  await expect(merge.getByText('新增组内关系 2 条，变更外部关系 1 条')).toBeVisible();
  await expect(merge.getByText('新增组内关系的原始记录可在详情中查看。')).toBeVisible();
  await expect(name).toHaveValue(displayName);
  const payload = { alias_ids: [depot.id, third.id], canonical_id: native.id };
  expect(api.merges).toEqual([{ ...payload, version: 1 }]);
  await confirm.evaluate((element: HTMLButtonElement) => { element.click(); element.click(); });
  await expect(merge).toBeHidden();
  expect(api.merges).toEqual([{ ...payload, version: 1 }, { ...payload, version: 2 }]);
  await expect(page.getByRole('region', { name: '详情' }).getByRole('heading', { name: displayName })).toBeVisible();
  await expect(node(page, depot.id)).toHaveCount(0);
  await expect(node(page, third.id)).toHaveCount(0);
  await expect(timelineDate(page)).toHaveText(timeBefore);
  expect(await camera.evaluate(element => element.style.transform)).toBe(cameraBefore);
});

test('[F2][09] inspects and splits an active merge from case details', async ({ page }) => {
  const canonical: Entity = {
    ...depot, name: manualName, origin: 'manual_linked', aliases: [native.name], merged_ids: [native.id],
    merged_members: [{ id: native.id, name: native.name, type: native.type, merge_id: 'merge-dock' }],
    manual_metadata: { name: manualName, type: depot.type, notes: null, aliases: [] },
  };
  const api = await stubCase(page, 'edit', [canonical]);
  await page.goto(casePath);
  const inspector = page.getByRole('complementary', { name: '检查器面板' });
  const merged = inspector.getByRole('region', { name: '已合并实体', exact: true });
  await expect(merged).toContainText(native.name);
  await expect(node(page, native.id)).toHaveCount(0);
  await button(merged, canonical.name).click();
  await expect(inspector.getByRole('heading', { name: canonical.name })).toBeVisible();
  await expect(node(page, canonical.id)).toHaveAttribute('data-selected', 'false');
  await inspectorBack(page).click();
  await button(merged, `拆分复原 ${native.name}`).click();
  await expect(merged).toContainText('暂无已合并实体');
  await expect(node(page, native.id)).toBeVisible();
  await expect(node(page, canonical.id)).toBeVisible();
  expect(api.splits).toEqual([{ version: 1 }]);
});

test('[F1][M2] edits versioned alias rules in the case dialog and shows their summary in case details', async ({ page }) => {
  const api = await stubCase(page);
  await page.goto(casePath);
  const inspector = page.getByRole('complementary', { name: '检查器面板' });
  const details = inspector.getByRole('region', { name: '详情' });
  await expect(details.getByRole('heading', { name: '港口核查' })).toBeVisible();
  await button(page, '案件设置').click();
  const settings = page.getByRole('dialog', { name: '案件设置' });
  await expect(settings).toBeVisible();
  await expect(settings.getByText('已知别名')).toHaveCount(0);
  await expect(settings.getByText('名称归并')).toHaveCount(0);
  await expect(settings.getByRole('button', { name: '添加归并规则' })).toHaveCount(0);
  await settings.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(settings).toBeHidden();

  const rules = details.getByRole('region', { name: '名称归并', exact: true });
  const summary = rules.locator('.vt-insp-card-body');
  const dialog = page.getByRole('dialog', { name: '编辑案件' });
  const aliases = dialog.getByRole('region', { name: '名称归并规则' });
  const cancel = button(dialog.locator('footer'), '取消');
  const save = button(dialog.locator('footer'), '保存');
  await rules.getByRole('heading', { name: '名称归并' }).click();
  await expect(summary).toHaveText('无');
  await button(details, '编辑案件').click();
  await button(aliases, '添加归并规则').click();
  await aliases.getByLabel('主名称（归并目标）').fill('货场, 东港');
  await aliases.getByLabel('其他称呼').fill('东港货运站');
  await button(aliases, '添加').click();
  await button(aliases, '完成').click();
  await expect(aliases.getByText('货场, 东港')).toBeVisible();
  await expect(aliases.getByText('东港货运站')).toBeVisible();
  expect(api.casePatches).toEqual([]);
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(rules.getByText('1 条规则', { exact: true })).toBeVisible();
  await expect(summary).toContainText('货场, 东港（东港货运站）');

  await page.reload();
  await rules.getByRole('heading', { name: '名称归并' }).click();
  await expect(summary).toContainText('货场, 东港（东港货运站）');
  await button(details, '编辑案件').click();
  await expect(aliases.getByText('货场, 东港')).toBeVisible();
  await expect(aliases.getByText('东港货运站')).toBeVisible();
  await button(aliases, '编辑「货场, 东港」的归并规则').click();
  await button(aliases, '移除称呼 东港货运站').click();
  await aliases.getByLabel('其他称呼').fill('东港码头');
  await aliases.getByLabel('其他称呼').press('Enter');
  await expect(aliases.getByText('东港码头', { exact: true })).toBeVisible();
  expect(api.casePatches).toHaveLength(1);
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(summary).toContainText('货场, 东港（东港码头）');
  await button(details, '编辑案件').click();
  await aliases.getByRole('button', { name: '删除「货场, 东港」的归并规则' }).click();
  await expect(aliases.getByText('货场, 东港')).toHaveCount(0);
  await cancel.click();
  expect(api.casePatches).toHaveLength(2);
  await expect(summary).toContainText('货场, 东港（东港码头）');
  await button(details, '编辑案件').click();
  await button(aliases, '删除「货场, 东港」的归并规则').click();
  await save.click();
  await expect(summary).toHaveText('无');
  expect(api.casePatches).toEqual([
    { version: 1, known_aliases: [['货场, 东港', '东港货运站']] },
    { version: 2, known_aliases: [['货场, 东港', '东港码头']] },
    { version: 3, known_aliases: [] },
  ]);
});

for (const mode of ['sample', 'fixture'] as const) {
  test(`[F2][M2] hides add actions in ${mode}`, async ({ page }) => {
    const api = await stubCase(page, mode);
    await page.goto(casePath);
    const dock = tools(page);
    await expect(button(dock, '适配视图')).toBeEnabled();
    await expect(dock.getByRole('button', { name: /^(添加|隐藏|恢复显示|合并|删除)$/ })).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: '添加实体' })).toHaveCount(0);
    const panel = page.getByRole('region', { name: '详情' });
    await expect(panel.getByRole('heading', { name: '港口核查' })).toBeVisible();
    await expect(button(panel, '编辑案件')).toHaveCount(0);
    await button(dock, '适配视图').click();
    await node(page, native.id).click();
    await expect(panel.getByRole('heading', { name: native.name })).toBeVisible();
    await expect(button(panel, '编辑实体')).toHaveCount(0);
    expect(api.creates).toEqual([]);
    expect(api.sessionReads()).toBe(mode === 'fixture' ? 0 : 1);
  });
}
