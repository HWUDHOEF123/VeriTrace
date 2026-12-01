import { expect, test, type Page } from '@playwright/test';
import type { DecisionRecord, ObjectDeletionPreview, ObjectDeletionRequest, ObjectDeleteTargets } from '../src/api/types';
import { button, detail, dock, endpoint, relation, graphSnapshot, mockGraph, path, review, start } from './liveGraph';

const linkedRelation = relation('route', 'a', 'b', '南门可直达码头。');
const survivingRelation = relation('dispatch', 'a', 'c', '南门与调度室连通。');
const hypothesis = relation('night-route', 'b', 'c', '夜间可能走备用通道。', { is_unsourced_hypothesis: true });
const entityTargets = { entity_ids: ['b'], relation_ids: [] };
const noEffects: ObjectDeletionPreview = {
  version: 1, can_delete: true, blocked_reason: null,
  deleted_entity_ids: [], deleted_relation_ids: [], affected_review_ids: [], affected_merge_ids: [],
  target_versions: {},
};

function deletionSnapshot() {
  const snapshot = graphSnapshot();
  const entity = snapshot.entities.find(({ id }) => id === 'b')!;
  entity.display_name = '码头';
  entity.merged_ids = ['annex'];
  entity.merged_members = [{ id: 'annex', name: '旧码头', type: entity.type, merge_id: 'merge-1' }];
  const conflictId = 'route-conflict';
  snapshot.relations = [...[linkedRelation, survivingRelation].map(row => ({
    ...row, has_open_conflict: true, open_review_ids: [conflictId],
  })), hypothesis];
  snapshot.reviews = [review(conflictId, '路线记载不一致', {
    conflict_relation_ids: [linkedRelation.id, survivingRelation.id],
  })];
  return snapshot;
}

function canvasObjects(page: Page) {
  return {
    entity: page.getByTestId('entity-node-b'), relation: page.getByTestId(`relation-edge-${linkedRelation.id}`),
    hypothesis: page.getByTestId(`relation-edge-${hypothesis.id}`),
  };
}

test.use({ reducedMotion: 'reduce' });

test('[F2][F4][P3] retries a processing chunk and changed target before deleting a merged entity and its relations', async ({ page }) => {
  const snapshot = deletionSnapshot();
  const prior: DecisionRecord = {
    id: 'prior-rename', case_id: snapshot.case.id, object_type: 'entity', object_id: 'b',
    action: 'rename_entity', actor: 'analyst', inputs: { entity_id: 'b' }, before: { display_name: '旧码头' },
    after: { display_name: '码头' }, undone: false, created_at_ts: start,
    note: null, caused_by_decision_id: null, undone_by_decision_id: null,
    undo: { eligible: false, reason: 'irreversible' },
  };
  const decisions = [prior];
  await mockGraph(page, snapshot, { decisions });
  const previewVersions: (number | null)[] = [];
  const confirmations: ObjectDeletionRequest[] = [];
  let chunkProcessing = true;
  const impact = { ...noEffects, deleted_entity_ids: ['b', 'annex'],
    deleted_relation_ids: [linkedRelation.id, hypothesis.id], affected_review_ids: ['route-conflict'], affected_merge_ids: ['merge-1'],
    target_versions: { b: 1, annex: 1, [linkedRelation.id]: 1, [hypothesis.id]: 1 } };
  await page.route(`**${endpoint}/objects/delete-preview`, async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual(entityTargets);
    previewVersions.push(chunkProcessing ? null : snapshot.version);
    return route.fulfill({ json: chunkProcessing
      ? { ...noEffects, version: null, can_delete: false, blocked_reason: 'source_busy' }
      : { ...impact, version: snapshot.version } });
  });
  await page.route(`**${endpoint}/objects/delete`, async route => {
    expect(route.request().method()).toBe('POST');
    const body: ObjectDeletionRequest = route.request().postDataJSON();
    expect(body).toEqual({ ...entityTargets, expected_target_versions: impact.target_versions });
    confirmations.push(body);
    if (confirmations.length === 1) {
      impact.target_versions.b++;
      snapshot.version++;
      return route.fulfill({ status: 409, json: {
        code: 'stale_version', message: '删除目标已变更', details: { reason: 'target_revision_changed' },
      } });
    }
    snapshot.entities = snapshot.entities.filter(entity => entity.id !== 'b');
    snapshot.relations = [survivingRelation];
    snapshot.reviews = [];
    delete snapshot.layout.positions.b;
    decisions.push(
      { ...prior, id: 'delete-reconcile', object_id: snapshot.case.id, object_type: 'case',
        action: 'object_deletion_reconcile', actor: 'policy', inputs: { blocked_decision_ids: [prior.id] },
        before: null, after: null, created_at_ts: start + 1 },
      { ...prior, id: 'delete-objects', object_id: snapshot.case.id, object_type: 'case',
        action: 'delete_objects', inputs: entityTargets, before: null, created_at_ts: start + 2,
        after: { entities: [{ id: 'b', name: '码头' }, { id: 'annex', name: '旧码头' }],
          relations: [{ id: linkedRelation.id, statement: linkedRelation.statement }, { id: hypothesis.id, statement: hypothesis.statement }] } },
    );
    return route.fulfill({ json: { version: ++snapshot.version } });
  });

  await page.goto(path);
  const remove = button(dock(page), '删除');
  await expect(remove).toBeDisabled();
  const hint = '请先选中画布上的实体或关系以永久删除';
  const tooltip = dock(page).getByRole('tooltip').filter({ hasText: hint });
  await expect(remove).toHaveAccessibleDescription(hint);
  await remove.hover();
  await expect(tooltip).toBeVisible();
  const next = button(dock(page), '画布筛选');
  await next.hover();
  await expect(tooltip).toBeHidden();
  await next.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(remove).toBeFocused();
  await expect(tooltip).toBeVisible();
  const audit = detail(page).getByRole('region', { name: '近期操作' });
  const originalDecision = audit.getByRole('listitem').filter({ hasText: '修改实体名称' });
  await expect(button(originalDecision, '旧码头 → 码头')).toBeVisible();
  await expect(button(audit, '撤销')).toHaveCount(0);
  const { entity, relation: edge, hypothesis: hypothesisEdge } = canvasObjects(page);
  await expect(edge).toBeVisible();
  await expect(hypothesisEdge).toBeVisible();
  await entity.click();
  await expect(page.getByTestId('selection-toolbar')).toContainText('已选 1');
  await expect(remove).toBeEnabled();
  await remove.click();
  const dialog = page.getByRole('dialog', { name: '永久删除图谱对象' });
  const confirm = button(dialog, '永久删除');
  await expect(dialog).toHaveAccessibleDescription(/永久删除不可撤销.*原始信源文档不会被删除/);
  await expect(dialog.getByRole('alert')).toContainText('有信源切块正在处理中');
  await expect(confirm).toBeDisabled();
  expect(previewVersions).toContain(null);
  expect(confirmations).toEqual([]);
  chunkProcessing = false;
  await button(dialog, '重新预览').click();
  const effects = dialog.getByRole('region', { name: '删除影响' });
  for (const line of ['直接选中的实体：1', '码头', '包含 1 个已合并成员实体', '删除关系：2',
    linkedRelation.statement!, hypothesis.statement!, '受影响的复核事项：1', '受影响的合并记录：1']) {
    await expect(effects).toContainText(line);
  }
  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText('请重新预览');
  await expect(confirm).toBeDisabled();
  await expect(entity).toBeVisible();
  await expect(edge).toBeVisible();
  const firstVersions = { ...impact.target_versions, b: 1 };
  expect(confirmations).toEqual([{ ...entityTargets, expected_target_versions: firstVersions }]);
  await button(dialog, '重新预览').click();
  await expect(confirm).toBeEnabled();
  expect([...new Set(previewVersions)]).toEqual([null, 1, 2]);
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(confirmations).toEqual([{ ...entityTargets, expected_target_versions: firstVersions },
    { ...entityTargets, expected_target_versions: impact.target_versions }]);
  for (const deleted of [entity, edge, hypothesisEdge]) await expect(deleted).toHaveCount(0);
  await expect(page.getByTestId(`relation-edge-${survivingRelation.id}`)).toBeVisible();
  await expect(page.getByTestId('selection-toolbar')).toHaveCount(0);
  await expect(remove).toBeDisabled();

  const deletion = audit.getByRole('listitem').filter({ hasText: '永久删除对象' });
  await expect(deletion).toHaveCount(1);
  await expect(deletion).toContainText('2 个实体 · 2 条关系');
  await expect(originalDecision).toContainText('旧码头 → 码头');
  await expect(button(originalDecision, '旧码头 → 码头')).toHaveCount(0);
  await expect(audit.getByText('核对对象删除影响', { exact: true })).toHaveCount(0);
  await expect(audit.locator('details')).toHaveCount(1);
  await expect(audit.locator('details')).toHaveAttribute('open', '');
  await expect(button(audit, '撤销')).toHaveCount(0);
});

for (const kind of ['relation', 'hypothesis'] as const) {
  test(`[F2][F4][09] previews a directly selected ${kind} and cancels without deletion`, async ({ page }) => {
    const snapshot = deletionSnapshot();
    await mockGraph(page, snapshot);
    const requests: ObjectDeleteTargets[] = [];
    await page.route(`**${endpoint}/objects/delete-preview`, async route => {
      expect(route.request().method()).toBe('POST');
      requests.push(route.request().postDataJSON());
      const selectedRelation = kind === 'relation' ? linkedRelation : hypothesis;
      const preview = { ...noEffects, deleted_relation_ids: [selectedRelation.id], target_versions: { [selectedRelation.id]: selectedRelation.version } };
      return route.fulfill({ json: preview });
    });
    await page.goto(path);
    const selected = canvasObjects(page)[kind];
    await expect(selected).toBeVisible();
    await page.locator('.react-flow__edge').filter({ has: selected }).press('Enter');
    await button(dock(page), '删除').click();
    const dialog = page.getByRole('dialog', { name: '永久删除图谱对象' });
    const effects = dialog.getByRole('region', { name: '删除影响' });
    await expect(effects).toContainText('删除关系：1');
    await expect(effects).toContainText((kind === 'relation' ? linkedRelation : hypothesis).statement!);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expect(request).toEqual({
      entity_ids: [], relation_ids: [kind === 'relation' ? linkedRelation.id : hypothesis.id],
    });
    await button(dialog, '取消').click();
    await expect(dialog).toBeHidden();
    await expect(selected).toBeVisible();
    await expect(page.getByTestId('selection-toolbar')).toContainText('已选 1');
  });
}
