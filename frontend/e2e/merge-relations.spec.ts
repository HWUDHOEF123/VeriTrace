import { expect, test } from '@playwright/test';
import type { DecisionRecord, Entity } from '../src/api/types';
import { asOf, button, detail, endpoint, entity, graphSnapshot, mockGraph, path, relation, relationRow, start } from './liveGraph';

const members: Entity['merged_members'] = [
  { id: 'a-old', name: '旧南门', type: 'Location', merge_id: 'merge-old' },
  { id: 'a-side', name: '南侧门', type: 'Location', merge_id: 'merge-side' },
];

function mergedSnapshot() {
  const snapshot = graphSnapshot();
  snapshot.entities[0].merged_members = members;
  snapshot.entities[0].merged_ids = members.map(member => member.id);
  snapshot.relations = [relation('internal', 'a', 'a', '两处入口相连', {
    raw_from_entity: members[0].id, raw_to_entity: members[1].id,
  })];
  return snapshot;
}

test.use({ reducedMotion: 'reduce' });

test('[F2][F3] inspects internal records by raw name without changing the canvas', async ({ page }) => {
  const snapshot = mergedSnapshot();
  const internal = snapshot.relations[0];
  snapshot.relations.push(
    { ...internal, id: 'duplicate', display_valid_at_ts: start + 86_400_000, hidden: true },
    relation('loop', 'a', 'a', '南门原有自环'),
    relation('out', 'a', 'b', '南门通往码头'),
    relation('in', 'b', 'a', '码头通往南门'),
  );
  await mockGraph(page, snapshot);
  await page.goto(path);
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  const scope = browser.getByRole('group', { name: '关系范围' });
  const search = browser.getByRole('searchbox');
  const edge = (id: string) => page.getByTestId(`relation-edge-${id}`);
  await page.getByTestId('timeline-drawer-toggle').click();
  await expect(page.getByTestId('timeline-counts')).toContainText('关系 3/5');
  await expect(page.getByTestId('histogram-bucket-0')).toHaveAccessibleName(/关系 4$/);
  for (const id of ['loop', 'out', 'in']) await expect(edge(id)).toBeAttached();
  const filter = page.getByRole('button', { name: '画布筛选' });
  await filter.click();
  const filters = page.getByRole('dialog', { name: '画布筛选' });
  await filters.locator('summary').click();
  await expect(filters.getByRole('combobox', { name: '已隐藏对象' })).toHaveValue('fade');
  await expect(filters.getByRole('status')).toContainText('关系 3/5');
  await filter.click();
  await expect(edge('internal')).toHaveCount(0);
  await expect(edge('duplicate')).toHaveCount(0);
  await search.fill('南门通往码头');
  await relationRow(page, 'out').click();
  await expect(edge('out').getByTestId('relation-edge-highlight-out')).toBeAttached();
  await search.fill(members[0].name);
  await expect(button(scope, '当前可见 0')).toHaveAttribute('aria-pressed', 'true');
  await expect(relationRow(page, 'internal')).toHaveCount(0);
  await button(scope, '全部范围 2').click();

  const row = relationRow(page, 'internal');
  await expect(row).toHaveAccessibleName('旧南门 位于 南侧门 · 待核实 · 组内');
  await expect(row).toHaveAttribute('title', /旧南门.*南侧门.*组内.*生效起点 2025-01-01/);
  await expect(row).toHaveAccessibleDescription(/生效起点 2025-01-01 \d{2}:\d{2}/);
  await expect(row.getByText('组内', { exact: true })).toBeVisible();
  await expect(row.getByText('2025-01-01', { exact: true })).toBeVisible();
  await expect(row).not.toContainText(/待核实|T[123]/);
  const duplicate = relationRow(page, 'duplicate');
  await expect(duplicate).toHaveAccessibleDescription(/生效起点 2025-01-02 \d{2}:\d{2}/);
  await expect(duplicate.getByText('2025-01-02', { exact: true })).toBeVisible();
  await expect(duplicate.locator('svg.lucide-eye-off')).toBeVisible();
  const viewport = page.getByTestId('graph-canvas').locator('.react-flow__viewport');
  const camera = await viewport.evaluate(element => getComputedStyle(element).transform);
  const time = await asOf(page).innerText();
  await row.click();
  await expect(detail(page).getByRole('heading', { name: internal.statement! })).toBeVisible();
  await expect(detail(page)).toContainText('（旧南门）');
  await expect(detail(page)).toContainText('（南侧门）');
  await expect(viewport).toHaveCSS('transform', camera);
  await expect(asOf(page)).toHaveText(time);
  await expect(edge('out').getByTestId('relation-edge-highlight-out')).toBeAttached();
  await expect(edge('internal')).toHaveCount(0);

  await page.setViewportSize({ width: 640, height: 900 });
  await page.getByRole('button', { name: '展开对象浏览器' }).click();
  const separator = browser.getByRole('separator');
  await expect(separator).toHaveAttribute('aria-valuemin', '128');
  await separator.press('Home');
  await expect(browser).toHaveCSS('width', '128px');
  await expect(duplicate.getByText('组内', { exact: true })).toBeVisible();
  await expect(duplicate.getByText('2025-01-02', { exact: true })).toBeHidden();
  await expect(duplicate.locator('svg.lucide-eye-off')).toBeHidden();
  await expect(duplicate).toHaveAccessibleDescription(/已隐藏.*生效起点 2025-01-02 \d{2}:\d{2}/);
  for (const { name } of members) {
    const bounds = await duplicate.getByText(name, { exact: true }).boundingBox();
    expect(bounds!.width).toBeGreaterThanOrEqual(12);
  }
});

test('[F2][F3] a fresh batch undoes once and restores the original relation endpoints', async ({ page }) => {
  const snapshot = mergedSnapshot();
  const root = snapshot.entities[0];
  const internal = snapshot.relations[0];
  snapshot.version = 4;
  members.forEach((member, index) => { snapshot.layout.positions[member.id] = { x: index * 220, y: 320 }; });
  const decision: DecisionRecord = {
    id: 'batch', case_id: snapshot.case.id, object_type: 'entity', object_id: root.id,
    action: 'merge_entities', actor: 'analyst', created_at_ts: start,
    inputs: { canonical_id: root.id, alias_ids: root.merged_ids, merge_ids: members.map(member => member.merge_id), target_revisions: [] },
    before: null, after: null, note: null, caused_by_decision_id: null, undone: false, undone_by_decision_id: null,
    undo: { eligible: true, reason: null },
  };
  await mockGraph(page, snapshot, { decisions: [decision] });
  let allowUndo!: () => void;
  const pending = new Promise<void>(resolve => { allowUndo = resolve; });
  let undoCalls = 0;
  await page.route(`**${endpoint}/decisions/${decision.id}/undo`, async route => {
    undoCalls++;
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ version: 4 });
    await pending;
    root.merged_ids = [];
    root.merged_members = [];
    snapshot.entities.push(...members.map(member => entity(member.id, member.name)));
    internal.from_entity = internal.raw_from_entity;
    internal.to_entity = internal.raw_to_entity;
    decision.undone = true;
    decision.undo = { eligible: false, reason: 'already_undone' };
    return route.fulfill({ json: { version: ++snapshot.version } });
  });
  await page.goto(path);
  const audit = detail(page).getByRole('region', { name: '近期操作' });
  await button(audit, '南门 ⇐ 旧南门、南侧门').click();
  await detail(page).getByRole('heading', { name: '已合并实体' }).click();
  const undo = button(detail(page), '撤销本次合并');
  await expect(undo).toBeEnabled();
  await undo.click();
  try {
    await expect(undo).toBeDisabled();
    const splits = detail(page).getByRole('button', { name: '拆分复原' });
    await expect(splits).toHaveCount(2);
    for (const split of await splits.all()) await expect(split).toBeDisabled();
  } finally {
    allowUndo();
  }
  await expect(undo).toHaveCount(0);
  for (const member of members) await expect(page.getByTestId(`entity-node-${member.id}`)).toBeAttached();
  await expect(page.getByTestId(`relation-edge-${internal.id}`)).toBeAttached();
  expect(undoCalls).toBe(1);
});
