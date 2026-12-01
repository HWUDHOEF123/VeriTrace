import { expect, test } from '@playwright/test';
import type { DecisionRecord, PatchEntityOverlayRequest, PatchRelationTimesRequest } from '../src/api/types';
import { asOf, button, detail, endpoint, graphSnapshot, inspectRelation, mockGraph, path, relation } from './liveGraph';

const start = Date.UTC(2025, 0, 1, 2, 0, 32, 456);
const end = start + 86_400_000;
const edited = Date.UTC(2025, 0, 3, 2);

test.use({ reducedMotion: 'reduce' });

test('[F2][F3][F4] edits one event boundary in case time and undoes it without moving the playhead', async ({ page }) => {
  const snapshot = graphSnapshot();
  snapshot.case.timezone = 'Asia/Shanghai';
  snapshot.version = 10;
  snapshot.entities = snapshot.entities.map(entity => ({ ...entity, first_seen_ts: start }));
  const row = relation('supply', 'a', 'b', '海湾运送了物资', {
    valid_at_ts: start, display_valid_at_ts: start, invalid_at_ts: end, version: 3,
  });
  snapshot.relations = [row];
  const decisions: DecisionRecord[] = [];
  await mockGraph(page, snapshot, { decisions });
  const writes: PatchRelationTimesRequest[] = [];
  const undos: number[] = [];
  await page.route('**' + endpoint + '/relations/supply/times', route => {
    expect(route.request().method()).toBe('PATCH');
    const body: PatchRelationTimesRequest = route.request().postDataJSON();
    writes.push(body);
    expect(body).toEqual({ version: 3, invalid_at_ts: edited });
    row.invalid_at_ts = edited;
    row.version++;
    decisions.push({
      id: 'edit-id', case_id: snapshot.case.id, object_type: 'relation', object_id: row.id, action: 'patch_relation_times',
      actor: 'analyst', inputs: { target_revisions: [{ label: 'VT_Relation', id: row.id, version: row.version }] },
      before: null, after: null, note: '', caused_by_decision_id: null, undone: false, undone_by_decision_id: null, created_at_ts: edited,
      undo: { eligible: true, reason: null },
    });
    return route.fulfill({ json: { version: ++snapshot.version, decision_id: 'edit-id' } });
  });
  await page.route('**' + endpoint + '/decisions/edit-id/undo', route => {
    expect(route.request().method()).toBe('POST');
    const { version } = route.request().postDataJSON();
    undos.push(version);
    expect(version).toBe(snapshot.version);
    row.invalid_at_ts = end;
    row.version++;
    decisions[0].undone = true;
    decisions[0].undo = { eligible: false, reason: 'already_undone' };
    return route.fulfill({ json: { version: ++snapshot.version } });
  });
  await page.goto(path);
  await inspectRelation(page, row.id, row.statement!);
  await button(detail(page), '跳到开始时间').click();
  await expect(asOf(page)).toHaveAccessibleDescription('2025-01-01 10:00');
  const edit = button(detail(page), '编辑关系');
  await edit.click();
  const dialog = page.getByRole('dialog', { name: '编辑关系' });
  await dialog.getByLabel('结束时间（Asia/Shanghai）').fill('2025-01-03T10:00');
  await button(dialog, '保存').click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toHaveLength(1);
  expect(row.valid_at_ts).toBe(start);
  await expect(detail(page).getByText('2025-01-01 10:00 → 2025-01-03 10:00')).toBeVisible();
  await expect(asOf(page)).toHaveAccessibleDescription('2025-01-01 10:00');
  await edit.click();
  const undo = button(dialog, '撤销本次时间修改');
  await undo.click();
  await expect(dialog).toHaveCount(0);
  await edit.click();
  await expect(undo).toHaveCount(0);
  await button(dialog, '关闭').click();
  expect(undos).toEqual([11]);
  await expect(detail(page).getByText('2025-01-01 10:00 → 2025-01-02 10:00')).toBeVisible();
});

test('[F2][F3][F4] retains a stale entity time draft and clears the committed override', async ({ page }) => {
  const snapshot = graphSnapshot();
  snapshot.case.timezone = 'Asia/Shanghai';
  const target = snapshot.entities[0];
  target.first_seen_ts = start;
  await mockGraph(page, snapshot);
  const writes: PatchEntityOverlayRequest[] = [];
  await page.route('**' + endpoint + '/entities/a/overlay', route => {
    expect(route.request().method()).toBe('PATCH');
    const body: PatchEntityOverlayRequest = route.request().postDataJSON();
    writes.push(body);
    expect(body.version).toBe(snapshot.version);
    if (writes.length === 1) {
      return route.fulfill({ status: 409, json: { code: 'stale_version', message: '', details: { version: ++snapshot.version } } });
    }
    target.first_seen_override_ts = body.first_seen_override_ts ?? null;
    target.first_seen_ts = target.first_seen_override_ts ?? start;
    return route.fulfill({ json: { version: ++snapshot.version } });
  });
  await page.goto(path);
  await page.getByTestId('entity-node-a').click();
  const panel = detail(page);
  const edit = button(panel, '编辑实体');
  const form = page.getByRole('dialog', { name: '编辑实体' });
  const date = form.getByLabel('首次出现时间（Asia/Shanghai）');
  const submit = button(form, '保存');
  await edit.click();
  await date.fill('2025-01-03T10:00');
  await submit.click();
  await expect(form.getByRole('status')).toContainText('案件已有新版本');
  await expect(date).toHaveValue('2025-01-03T10:00');
  await expect(submit).toBeDisabled();
  await button(form, '使用最新版本，保留草稿').click();
  await submit.click();
  await expect(form).toHaveCount(0);
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  await browser.getByRole('searchbox').fill(target.name);
  await button(browser, '全部范围 1').click();
  await button(browser, target.name).click();
  await expect(panel.getByText('2025-01-03 10:00', { exact: true })).toBeVisible();
  await edit.click();
  await form.getByRole('checkbox', { name: '恢复自动计算' }).check();
  await submit.click();
  await expect(form).toHaveCount(0);
  await expect(panel.getByText('2025-01-01 10:00', { exact: true })).toBeVisible();
  expect(writes).toEqual([
    { version: 1, first_seen_override_ts: edited }, { version: 2, first_seen_override_ts: edited },
    { version: 3, first_seen_override_ts: null },
  ]);
});
