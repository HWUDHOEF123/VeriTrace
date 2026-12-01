import { mockAgent } from '../src/analysis/__tests__/mockAgent';
import { recordedAnswer } from '../src/analysis/__tests__/golden';
import { expect, test } from '@playwright/test';
import type {
  CheckRelationConflictsRequest, CreateRelationRequest, DecisionRecord, EvidenceDetail, PatchRelationRequest, PatchRelationTimesRequest,
  ReviewResolveRequest, Source, SourceDeletionPreview,
} from '../src/api/types';
import { button, detail, dock, endpoint, graphSnapshot, inspectRelation, mockGraph, path, relation, review, start } from './liveGraph';
import { UI_STORAGE_KEY } from '../src/store/persistence/preferences';

const source: Source = {
  id: 'log', kind: 'note', title: '交班记录', source_type: 'note', reliability_tier: 2,
  reference_time_ts: start, synthetic: false, status: 'committed', current_chunk: 1, chunk_count: 1,
};
const caseApi = '**' + endpoint;
const edgeId = (id: string) => 'relation-edge-' + id;
const statement = '调度室可经备用通道抵达南门。';

test.use({ reducedMotion: 'reduce' });

for (const state of ['unverified', 'verified', 'refuted'] as const) {
  test('[F2][F3][B1] creates a ' + state + ' relation with directed endpoints and lineage', async ({ page }) => {
    const snapshot = graphSnapshot();
    snapshot.case.timezone = 'Asia/Shanghai';
    snapshot.sources = [source];
    await mockGraph(page, snapshot);
    const writes: CreateRelationRequest[] = [];
    await page.route(caseApi + '/relations', route => {
      expect(route.request().method()).toBe('POST');
      const body: CreateRelationRequest = route.request().postDataJSON();
      writes.push(body);
      const created = relation('new-route', body.from_entity, body.to_entity, body.statement, {
        ...body, version: 1, origin: 'manual', verification_origin: state === 'unverified' ? 'auto' : 'manual',
        is_unsourced_hypothesis: state === 'unverified',
        analyst_record: { id: 'analyst-route', record_kind: 'analyst_record', statement: body.statement,
          modality: body.modality!, note: body.note ?? null, created_at_ts: start },
        display_valid_at_ts: body.valid_at_ts, invalid_at_ts: body.invalid_at_ts ?? null,
      });
      snapshot.relations.push(created);
      return route.fulfill({ status: 201, json: { id: created.id, version: ++snapshot.version } });
    });

    await page.goto(path);
    await page.getByTestId('entity-node-a').click();
    await page.getByTestId('entity-node-c').click({ modifiers: ['Shift'] });
    await button(dock(page), '添加').click();
    await button(dock(page), '关系').click();
    const dialog = page.getByRole('dialog', { name: '添加关系' });
    const from = dialog.getByLabel('起点实体');
    const to = dialog.getByLabel('终点实体');
    await expect(from).toHaveAttribute('data-entity-id', 'a');
    await expect(to).toHaveAttribute('data-entity-id', 'c');
    await button(dialog, '交换方向').click();
    await expect(from).toHaveAttribute('data-entity-id', 'c');
    await expect(to).toHaveAttribute('data-entity-id', 'a');
    await button(dialog.getByRole('group', { name: '属性填写' }), '人工').click();
    await dialog.getByLabel('关系类型').selectOption('LOCATED_AT');
    await dialog.getByLabel('关系谓词').fill('通往');
    await dialog.getByLabel('关系陈述').fill(statement);
    await dialog.getByLabel('备注').fill('值班员口述，需现场复核。');
    await expect(dialog.getByLabel('主张口径')).toHaveValue('stated');
    await dialog.getByLabel('主张口径').selectOption('suspected');
    await dialog.getByLabel('陈述方', { exact: true }).fill('值班员');
    await expect(dialog.getByLabel('核实状态')).toHaveValue('unverified');
    await dialog.getByLabel('核实状态').selectOption(state);
    await expect(dialog.getByLabel(/置信度|证据强度/)).toHaveCount(0);
    await dialog.getByLabel('开始时间（Asia/Shanghai）').fill('2025-01-01T16:00');
    const ongoing = dialog.getByRole('checkbox', { name: '仍持续', exact: true });
    const end = dialog.getByLabel('结束时间（Asia/Shanghai）');
    await expect(ongoing).toBeChecked();
    await expect(end).toBeDisabled();
    await ongoing.uncheck();
    await end.fill('2025-01-01T15:59');
    await button(dialog, '保存').click();
    await expect(dialog.getByRole('alert')).toContainText('结束时间必须晚于生效时间');
    expect(writes).toEqual([]);
    await end.fill('2025-01-01T17:00');
    await dialog.getByLabel('新标签').fill('交班');
    await button(dialog, '添加标签').click();
    await dialog.getByRole('searchbox', { name: '搜索关系或信源' }).fill(source.title);
    await button(dialog, source.title).click();
    await button(dialog, '保存').click();
    await expect(dialog).toBeHidden();
    expect(writes).toEqual([{
      version: 1, from_entity: 'c', to_entity: 'a', predicate: '通往', relation_type: 'LOCATED_AT',
      statement, modality: 'suspected', asserted_by: '值班员', note: '值班员口述，需现场复核。',
      verification_state: state,
      valid_at_ts: start, invalid_at_ts: start + 3_600_000, tags: ['交班'],
      derived_from: [{ kind: 'source', id: source.id }],
    }]);

    await inspectRelation(page, 'new-route', statement);
    const panel = detail(page);
    await expect(panel.getByText({ unverified: '待核实', verified: '已证实', refuted: '已证伪' }[state], { exact: true })).toBeVisible();
    await expect(panel.getByRole('combobox')).toHaveCount(0);
    const records = panel.getByRole('region', { name: '来源记录' });
    await expect(records.getByText('证据强度')).toBeVisible();
    await expect(records.getByText('—', { exact: true })).toBeVisible();
    await expect(records.getByText('暂无书面信源')).toBeVisible();
    await expect(records.getByRole('heading', { name: '调查员记录' })).toBeVisible();
    await expect(records.getByText(statement, { exact: true })).toBeVisible();
    await expect(records.getByText('主张口径 · 疑似')).toBeVisible();
    await expect(records.getByText('值班员口述，需现场复核。')).toBeVisible();
    await expect(panel.getByText('人工猜想', { exact: true })).toHaveCount(state === 'unverified' ? 1 : 0);
    await expect(panel.getByText('人工核实 · 无信源摘录')).toHaveCount(state === 'verified' ? 1 : 0);
    await expect(panel.getByText(/2025-01-01 16:00.*2025-01-01 17:00/)).toBeVisible();
    await panel.getByRole('heading', { name: '关系标签' }).click();
    await expect(panel.getByText('交班', { exact: true })).toBeVisible();
    await panel.getByRole('heading', { name: '衍生依据' }).click();
    await expect(button(panel, source.title)).toBeVisible();
    const edge = page.getByTestId(edgeId('new-route'));
    await expect(edge).toHaveAttribute('data-verification-state', state);
    await button(panel, '跳到开始时间').click();
    await expect(edge).toHaveAttribute('data-temporal-status', 'active');
    await button(page, '跳至末尾').click();
    await expect(edge).toHaveAttribute('data-temporal-status', 'expired');
    await button(panel, '编辑关系').click();
    const edit = page.getByRole('dialog', { name: '编辑关系' });
    await expect(edit.getByLabel(/置信度|证据强度/)).toHaveCount(0);
    await expect(edit.getByLabel('备注')).toBeDisabled();
    await expect(edit.getByLabel('备注')).toHaveValue('值班员口述，需现场复核。');
    await expect(edit.getByLabel('推演依据')).toBeDisabled();
    await expect(edit.getByLabel('推演依据')).toHaveValue(source.title);
  });
}

test('[F2][F3][F4] patches verification, tags and time at the relation revision without writing evidence strength', async ({ page }) => {
  const snapshot = graphSnapshot();
  snapshot.version = 20;
  const target = relation('route', 'a', 'b', statement, {
    version: 3, verification_state: 'verified', confidence: 'high', confidence_origin: 'manual',
  });
  snapshot.relations = [target];
  const decisions: DecisionRecord[] = [];
  await mockGraph(page, snapshot, { decisions });
  const record = (id: string, action: string) => {
    for (const decision of decisions) decision.undo = { eligible: false, reason: 'target_changed' };
    decisions.push({ id, action, case_id: snapshot.case.id, object_type: 'relation', object_id: target.id,
      actor: 'analyst', inputs: {}, before: null, after: null, created_at_ts: snapshot.version,
      note: null, caused_by_decision_id: null, undone: false, undone_by_decision_id: null,
      undo: { eligible: true, reason: null } });
  };
  const writes: PatchRelationRequest[] = [];
  await page.route(caseApi + '/relations/route', route => {
    expect(route.request().method()).toBe('PATCH');
    const body: PatchRelationRequest = route.request().postDataJSON();
    writes.push(body);
    expect(body.version).toBe(target.version);
    if (body.verification_state !== undefined) {
      target.verification_state = body.verification_state ?? 'verified';
      target.verification_origin = body.verification_state === null ? 'auto' : 'manual';
    }
    if (body.tags) target.tags = body.tags;
    target.version++;
    const decision_id = `patch-${target.version}`;
    record(decision_id, 'patch_relation');
    return route.fulfill({ json: { version: ++snapshot.version, decision_id } });
  });
  const timeWrites: PatchRelationTimesRequest[] = [];
  await page.route(caseApi + '/relations/route/times', route => {
    expect(route.request().method()).toBe('PATCH');
    const body: PatchRelationTimesRequest = route.request().postDataJSON();
    timeWrites.push(body);
    expect(body.version).toBe(target.version);
    target.invalid_at_ts = body.invalid_at_ts ?? null;
    target.version++;
    record('time-change', 'patch_relation_times');
    return route.fulfill({ json: { version: ++snapshot.version, decision_id: 'time-change' } });
  });
  await page.goto(path);
  await inspectRelation(page, target.id, statement);
  const panel = detail(page);
  const edit = button(panel, '编辑关系');
  const dialog = page.getByRole('dialog', { name: '编辑关系' });
  const save = button(dialog, '保存');
  const closeAfterUndoAppears = async () => {
    await expect(dialog.getByRole('button', { name: '撤销', exact: true })).toBeVisible();
    await button(dialog, '关闭').click();
  };
  const verification = dialog.getByRole('combobox', { name: '核实状态', exact: true });
  const verificationGroup = dialog.getByRole('group', { name: '核实状态判定方式' });
  const verificationAuto = verificationGroup.getByRole('button', { name: '恢复自动核实' });
  const verificationManual = verificationGroup.getByRole('button', { name: '固定当前状态' });
  const records = panel.getByRole('region', { name: '来源记录' });
  await expect(panel.getByRole('combobox')).toHaveCount(0);
  await expect(records.getByText('证据强度')).toBeVisible();
  await edit.click();
  await expect(dialog.getByLabel(/置信度|证据强度/)).toHaveCount(0);
  await expect(verification).toHaveValue('verified');
  await expect(verificationAuto).toHaveAttribute('aria-pressed', 'true');
  await expect(verificationManual).toHaveAttribute('aria-pressed', 'false');
  await expect(verification).toBeDisabled();
  await verificationManual.click();
  await expect(verificationManual).toHaveAttribute('aria-pressed', 'true');
  await expect(verificationAuto).toHaveAttribute('aria-pressed', 'false');
  await expect(verification).toBeEnabled();
  await save.click();
  await closeAfterUndoAppears();
  await expect(dialog).toBeHidden();
  await edit.click();
  await verification.selectOption('refuted');
  await save.click();
  await closeAfterUndoAppears();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId(edgeId(target.id))).toHaveAttribute('data-verification-state', 'refuted');
  await edit.click();
  await expect(verification).toHaveValue('refuted');
  await dialog.getByLabel('新标签').fill('补证');
  await save.click();
  await closeAfterUndoAppears();
  await expect(dialog).toBeHidden();
  await panel.getByRole('heading', { name: '关系标签' }).click();
  await expect(panel.getByRole('group', { name: '关系标签' }).getByText('补证', { exact: true })).toBeVisible();
  await edit.click();
  const ongoing = dialog.getByRole('checkbox', { name: '仍持续', exact: true });
  const endTime = dialog.getByLabel('结束时间（UTC）', { exact: true });
  await expect(endTime).toHaveAccessibleName('结束时间（UTC）');
  await expect(endTime).toBeDisabled();
  const [endLabelBox, ongoingLabelBox, endTimeBox] = await Promise.all([
    dialog.getByText('结束时间（UTC）', { exact: true }).boundingBox(),
    dialog.getByText('仍持续', { exact: true }).boundingBox(),
    endTime.boundingBox(),
  ]);
  expect(ongoingLabelBox!.x).toBeGreaterThanOrEqual(endLabelBox!.x + endLabelBox!.width);
  expect(ongoingLabelBox!.y).toBeLessThan(endLabelBox!.y + endLabelBox!.height);
  expect(ongoingLabelBox!.y + ongoingLabelBox!.height).toBeLessThanOrEqual(endTimeBox!.y);
  await ongoing.uncheck();
  await expect(endTime).toBeEnabled();
  await endTime.fill('2025-01-01T09:00');
  await save.click();
  await expect(dialog).toBeHidden();
  await edit.click();
  await expect(button(dialog, '撤销本次时间修改')).toBeVisible();
  await button(dialog, '关闭').click();
  await expect(dialog).toBeHidden();
  await expect(detail(page).getByText('2025-01-01 08:00 → 2025-01-01 09:00')).toBeVisible();
  await edit.click();
  await expect(verificationAuto).toHaveAttribute('aria-pressed', 'false');
  await expect(verificationManual).toHaveAttribute('aria-pressed', 'true');
  await verificationAuto.click();
  await expect(verificationManual).toHaveAttribute('aria-pressed', 'false');
  await expect(verificationAuto).toHaveAttribute('aria-pressed', 'true');
  await expect(verification).toBeDisabled();
  await save.click();
  await closeAfterUndoAppears();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId(edgeId(target.id))).toHaveAttribute('data-verification-state', 'verified');
  await expect(records.getByText('高', { exact: true })).toBeVisible();
  await expect(records.getByText('历史人工设定')).toBeVisible();
  await edit.click();
  await expect(verification).toBeDisabled();
  await expect(verification).toHaveValue('verified');
  expect(writes).toEqual([
    { version: 3, verification_state: 'verified' },
    { version: 4, verification_state: 'refuted' }, { version: 5, tags: ['补证'] },
    { version: 7, verification_state: null },
  ]);
  expect(timeWrites).toEqual([{ version: 6, invalid_at_ts: start + 3_600_000 }]);
});

test('[F4] checks conflicts on demand, retries errors, and refreshes after publishing [F2]', async ({ page }) => {
  const snapshot = graphSnapshot();
  const target = relation('route', 'a', 'b', statement, { version: 4 });
  const other = relation('other-route', 'a', 'b', '备用通道无法通行。', { modality: 'denied' });
  snapshot.version = 20;
  snapshot.relations = [target, other];
  await mockGraph(page, snapshot);

  const requests: CheckRelationConflictsRequest[] = [];
  const conflict = review('route-conflict', '两份记录的通行说法相反', { conflict_relation_ids: [target.id, other.id] });
  await page.route(caseApi + '/relations/route/check-conflicts', route => {
    expect(route.request().method()).toBe('POST');
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) return route.fulfill({ status: 503, json: { code: 'provider_error' } });
    if (requests.length === 2) {
      snapshot.version++;
      return route.fulfill({ status: 409, json: { code: 'stale_version', details: { current_version: snapshot.version } } });
    }
    if (requests.length === 4) {
      snapshot.version++;
      snapshot.reviews = [conflict];
      target.has_open_conflict = true;
      target.open_review_ids = [conflict.id];
    }
    return route.fulfill({ json: {
      relation_id: target.id, version: snapshot.version,
      created_review_ids: requests.length === 4 ? [conflict.id] : [],
      existing_review_ids: requests.length === 5 ? [conflict.id] : [],
    } });
  });

  await page.goto(path);
  await page.locator('.react-flow__edge').filter({ has: page.getByTestId(edgeId(target.id)) }).press('Enter');
  const panel = detail(page);
  const linkedReviews = panel.getByRole('region', { name: '关联复核' });
  const check = button(dock(page), '冲突');
  const status = dock(page).locator('..').locator('.vt-layout-status[role="status"]');
  await expect(panel.getByRole('heading', { name: statement })).toBeVisible();
  await expect(linkedReviews).toHaveCount(0);
  expect(requests).toEqual([]);
  await check.click();
  await expect(status).toHaveText('冲突检查失败，请重试。');
  await check.click();
  await expect(status).toHaveText('图谱已更新，请重新点击检查冲突');
  await expect(linkedReviews).toHaveCount(0);
  await check.click();
  await expect(status).toHaveText('未发现主张冲突。');
  await check.click();
  await expect(status).toHaveText('新增 1 项主张冲突。');
  await expect(button(linkedReviews, '主张冲突 · ' + conflict.reason)).toBeVisible();
  await expect(button(linkedReviews, '检查冲突')).toHaveCount(0);
  await check.click();
  await expect(status).toHaveText('已有 1 项待复核的主张冲突。');
  expect(requests).toEqual([{ version: 20 }, { version: 20 }, { version: 21 }, { version: 21 }, { version: 22 }]);
});

for (const kind of ['conflict', 'timeline_proposal'] as const) {
  test('[F4][B2] resolves a ' + kind + ' and undoes the audited edit once', async ({ page }) => {
    const snapshot = graphSnapshot();
    snapshot.version = 10;
    const left = relation('left', 'a', 'b', '交班后南门仍开放');
    const right = relation('right', 'a', 'b', '交班后南门关闭', { modality: 'denied' });
    const end = start + 3_600_000;
    const item = review('review', '两份交接记录需要核对。'.repeat(30), kind === 'conflict' ? {
      conflict_relation_ids: [left.id, right.id], suggested_winner_id: left.id, version: 4,
    } : {
      kind, target_relation_id: left.id, trigger_relation_id: right.id, proposed_invalid_at_ts: end, version: 4,
    });
    snapshot.relations = [left, right];
    snapshot.reviews = [item];
    const decisions: DecisionRecord[] = [];
    await mockGraph(page, snapshot, { decisions });
    const resolutions: ReviewResolveRequest[] = [];
    const undos: number[] = [];
    const note = '以签字交班表为准';
    await page.route(caseApi + '/reviews/review/resolve', route => {
      expect(route.request().method()).toBe('POST');
      const body: ReviewResolveRequest = route.request().postDataJSON();
      resolutions.push(body);
      expect(body.version).toBe(item.version);
      if (body.action === 'adjudicate') {
        left.verification_state = body.verification_states.left;
        right.verification_state = body.verification_states.right;
        right.version++;
      } else if (body.action === 'approve') {
        left.invalid_at_ts = body.approved_invalid_at_ts ?? end;
      }
      left.version++;
      item.version++;
      item.status = 'resolved';
      item.resolution_note = body.note ?? null;
      decisions.push({
        id: 'resolution', case_id: snapshot.case.id, object_type: 'review', object_id: item.id, action: body.action,
        actor: 'analyst', note: body.note ?? null, created_at_ts: start + 1, undone: false, undone_by_decision_id: null,
        undo: { eligible: true, reason: null },
        before: { status: 'open' }, after: { status: 'resolved' }, caused_by_decision_id: null,
        inputs: { target_revisions: [{ label: 'VT_ReviewItem', id: item.id, version: item.version },
          { label: 'VT_Relation', id: left.id, version: left.version }] },
      });
      return route.fulfill({ json: { version: ++snapshot.version, decision_id: decisions[0].id } });
    });
    await page.route(caseApi + '/decisions/resolution/undo', route => {
      expect(route.request().method()).toBe('POST');
      const { version } = route.request().postDataJSON();
      undos.push(version);
      expect(version).toBe(snapshot.version);
      expect(decisions[0].undone).toBe(false);
      decisions[0].undone = true;
      decisions[0].undo = { eligible: false, reason: 'already_undone' };
      item.status = 'open';
      item.resolution_note = null;
      item.version++;
      left.invalid_at_ts = null;
      left.verification_state = right.verification_state = 'unverified';
      left.version++;
      right.version++;
      return route.fulfill({ json: { version: ++snapshot.version } });
    });

    await page.setViewportSize({ width: 1440, height: 600 });
    await page.goto(path);
    const panel = detail(page);
    await button(page, '待复核 1').click();
    const title = kind === 'conflict' ? '主张冲突' : '结束时间提议';
    await expect(panel.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(button(panel, left.statement!)).toBeVisible();
    await expect(button(panel, right.statement!)).toBeVisible();
    const confirm = button(panel, kind === 'conflict' ? '确认裁决' : '批准结束');
    const noteInput = panel.getByLabel('处理说明（选填）', { exact: true });
    expect(await panel.evaluate(element => element.scrollHeight > element.clientHeight && element.scrollTop === 0)).toBe(true);
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await expect(noteInput).toBeInViewport({ ratio: 1 });
    if (kind === 'conflict') {
      await expect(confirm).toBeDisabled();
      await noteInput.fill(note);
      await expect(panel.getByText('建议保留')).toBeVisible();
      const leftStances = panel.getByRole('radiogroup', { name: `对「${left.statement}」的表态` });
      await leftStances.getByRole('radio', { name: '采纳' }).click();
      await expect(panel.getByRole('radiogroup', { name: `对「${right.statement}」的表态` })
        .getByRole('radio', { name: '证伪' })).toHaveAttribute('aria-checked', 'true');
      await leftStances.getByRole('radio', { checked: true }).focus();
      const rightStatement = button(panel, right.statement!);
      await rightStatement.evaluate(element => {
        const scrollPanel = element.closest('.vt-insp-panel')!;
        const bar = scrollPanel.querySelector('.vt-review-sticky-bar')!;
        scrollPanel.scrollTop += element.getBoundingClientRect().top - bar.getBoundingClientRect().top - 2;
      });
      await page.keyboard.press('Tab');
      await expect(rightStatement).toBeFocused();
      const [statementBounds, barBounds] = await Promise.all([
        rightStatement.boundingBox(), panel.locator('.vt-review-sticky-bar').boundingBox(),
      ]);
      expect(statementBounds!.y + statementBounds!.height).toBeLessThan(barBounds!.y);
    } else {
      await expect(noteInput).toHaveValue('');
      await expect(panel.getByText('提议结束时间 · 2025-01-01 09:00')).toBeVisible();
    }
    await expect(confirm).toBeEnabled();
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await confirm.click();
    expect(resolutions).toEqual([kind === 'conflict'
      ? {
        version: 4, action: 'adjudicate', note, expected_target_versions: { left: 1, right: 1 },
        verification_states: { left: 'verified', right: 'refuted' },
      }
      : { version: 4, action: 'approve', expected_target_versions: { left: 1, right: 1 } }]);
    const undo = button(panel, '撤销本次裁决');
    await expect(undo).toBeEnabled();
    await expect(panel.getByText('已处理', { exact: true })).toBeVisible();
    if (kind === 'conflict') {
      await expect(panel.getByText(`处理说明 · ${note}`, { exact: true })).toBeVisible();
      await expect(panel.getByText(note, { exact: true })).toBeVisible();
    } else {
      await expect(panel.getByText('处理说明', { exact: false })).toHaveCount(0);
    }
    if (kind === 'conflict') {
      const toast = page.getByTestId('toast-success').filter({ hasText: '已保存复核结果' });
      await expect(toast).toHaveCount(1);
      await button(toast, '撤销').click();
    } else {
      await undo.click();
    }
    await expect(undo).toHaveCount(0);
    await expect(panel.getByText('已撤销', { exact: true })).toBeVisible();
    expect(undos).toEqual([11]);
  });
}

test('[F4] opens the searchable counterpart picker inside a short inspector', async ({ page }) => {
  const snapshot = graphSnapshot();
  snapshot.relations = [
    relation('target', 'a', 'b', '南门已开放'),
    relation('other', 'c', 'c', '码头例行维护'),
    relation('counterpart', 'c', 'b', '调度室记录码头关闭'),
  ];
  snapshot.reviews = [review('review', '原证据提议结束。', {
    kind: 'timeline_proposal', target_relation_id: 'target', trigger_evidence_id: 'evidence', proposed_invalid_at_ts: start + 3_600_000,
  })];
  await mockGraph(page, snapshot);
  await page.setViewportSize({ width: 1100, height: 600 });
  await page.goto(path);
  await button(page, '待复核 1').click();
  const panel = detail(page);
  await button(panel, '更多').click();
  const picker = panel.getByRole('combobox', { name: '选择冲突关系' });
  await picker.focus();
  const options = panel.getByRole('option');
  await expect(options.first()).toContainText('调度室记录码头关闭');
  await expect(options.first()).toBeInViewport({ ratio: 1 });
  await picker.fill('关闭');
  await expect(options).toHaveCount(1);
  await options.first().click();
  await expect(button(panel, '转为冲突')).toBeEnabled();
});

test('[F4] stacks and aligns conflict differences across inspector widths and appearances', async ({ page }, info) => {
  const snapshot = graphSnapshot();
  snapshot.relations = [
    relation('left', 'a', 'b', '交班后拟关闭南门', { modality: 'planned', best_source_tier: 3, confidence: 'low' }),
    relation('right', 'a', 'b', '值班表否认关闭南门', { modality: 'denied', best_source_tier: 2, confidence: 'medium' }),
  ];
  snapshot.reviews = [review('review', '交班记录的口径不同。', {
    conflict_relation_ids: ['left', 'right'], suggested_winner_id: 'right',
  })];
  await mockGraph(page, snapshot);
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(path);
  await button(page, '待复核 1').click();
  const compare = detail(page).locator('.vt-review-comparison');
  const cards = compare.locator(':scope > article');
  await expect(cards).toHaveCount(2);
  const first = (await cards.first().boundingBox())!;
  const second = (await cards.last().boundingBox())!;
  expect(first.x).toBe(second.x);
  expect(second.y).toBeGreaterThanOrEqual(first.y + first.height);
  await compare.screenshot({ path: info.outputPath('stacked-1100.png') });

  const equal = button(detail(page), '其余字段一致');
  await expect(compare.locator('[data-field="interval"]')).toHaveCount(0);
  await equal.click();
  await expect(compare.locator('[data-field="interval"]')).toHaveCount(2);
  await equal.click();

  await page.setViewportSize({ width: 1600, height: 900 });
  for (const themeMode of ['light', 'dark']) {
    for (const workbenchStyle of ['temporal_graph', 'document_canvas', 'investigation_board']) {
      await page.evaluate(({ key, themeMode, workbenchStyle }) =>
        localStorage.setItem(key, JSON.stringify({ themeMode, workbenchStyle })), { key: UI_STORAGE_KEY, themeMode, workbenchStyle });
      await page.reload();
      await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', themeMode);
      await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-style', workbenchStyle);
      await button(page, '待复核 1').click();
      await page.getByRole('separator', { name: '调整检查器宽度' }).press('End');
      const differingModalities = compare.locator('[data-field="modality"][data-different]');
      await expect(differingModalities).toHaveCount(2);
      const [left, right] = await Promise.all([differingModalities.first().boundingBox(), differingModalities.last().boundingBox()]);
      expect(right!.x).toBeGreaterThan(left!.x + left!.width);
      expect(right!.y).toBeCloseTo(left!.y, 0);
      const { text, border } = await differingModalities.first().evaluate(cell => {
        function luminance(color: string) {
          const channels = color.match(/\d+/g)!.slice(0, 3).map(Number).map(value => {
            const normalized = value / 255;
            return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
          });
          return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
        }
        const style = getComputedStyle(cell);
        const background = luminance(style.backgroundColor);
        const contrast = (color: string) => {
          const foreground = luminance(color);
          return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
        };
        return { text: contrast(getComputedStyle(cell.firstElementChild!).color), border: contrast(style.borderLeftColor) };
      });
      expect(text).toBeGreaterThanOrEqual(4.5);
      expect(border).toBeGreaterThanOrEqual(3);
      await compare.screenshot({ path: info.outputPath(`${themeMode}-${workbenchStyle}-1600.png`) });
    }
  }
});

for (const retain of [false, true]) {
  test('[F1][F4][B3] ' + (retain ? 'keeps a verified relation when opted in' : 'cascades by default'), async ({ page }) => {
    const snapshot = graphSnapshot();
    const evidence: EvidenceDetail = {
      id: 'log-evidence', source_id: source.id, origin_key: 'log-origin', episode_id: 'log-episode', chunk_index: 0,
      reliability_tier: 2, reference_time_ts: start, title: source.title, excerpt: '南门与码头相通', located: 'auto',
      synthetic: false, raw_from_entity: 'a', raw_to_entity: 'b', statement, modality: 'stated', asserted_by: null,
      auto_tags: ['日志'], valid_at_ts: start, invalid_at_ts: null, chunk: { index: 0, start: 0, end: 7 },
    };
    const target = relation('route', 'a', 'b', statement, {
      verification_state: 'verified', verification_origin: 'manual', confidence: 'medium',
      tags: ['日志'], evidence_count: 1, independent_origin_count: 1, evidences: [evidence], best_source_tier: 2,
    });
    snapshot.relations = [target, relation('manual', 'a', 'c', '手动记录', { origin: 'manual' })];
    snapshot.sources = [source];
    await mockGraph(page, snapshot, { evidence: { route: [evidence] } });
    const sourcePath = caseApi + '/sources/' + source.id;
    const preview: SourceDeletionPreview = {
      version: 1, can_delete: true, blocked_reason: null, deleted_relation_ids: [target.id],
      retained_relation_ids: [], retainable_relation_ids: [target.id], deleted_entity_ids: [],
      affected_review_ids: [], affected_merge_ids: [],
    };
    await page.route(sourcePath + '/delete-preview', route => {
      expect(route.request().method()).toBe('POST');
      return route.fulfill({ json: preview });
    });
    const deletions: unknown[] = [];
    await page.route(sourcePath + '?*', route => {
      expect(route.request().method()).toBe('DELETE');
      expect(new URL(route.request().url()).searchParams.get('expected_version')).toBe('1');
      deletions.push(route.request().postDataJSON());
      snapshot.sources = [];
      if (retain) Object.assign(target, {
        origin: 'manual', statement: null, evidence_deleted: true, confidence: null, version: 2,
        tags: [], evidences: [], evidence_count: 0, independent_origin_count: 0, best_source_tier: null,
      });
      else snapshot.relations = snapshot.relations.filter(item => item.id !== target.id);
      return route.fulfill({ json: { version: ++snapshot.version } });
    });
    await page.goto(path);
    const search = page.getByRole('searchbox');
    await search.fill(source.title);
    await button(page, source.title + ' T2').click();
    await expect(detail(page).getByText(evidence.excerpt, { exact: true })).toBeVisible();
    await button(detail(page), '编辑信源').click();
    const editor = page.getByRole('dialog', { name: '编辑信源' });
    await button(editor, '永久删除信源').click();
    const dialog = page.getByRole('dialog', { name: '删除信源「' + source.title + '」？' });
    const option = dialog.getByRole('checkbox', { name: statement });
    await expect(option).not.toBeChecked();
    if (retain) await option.check();
    await button(dialog, '确认永久删除').click();
    await expect(dialog).toBeHidden();
    expect(deletions).toEqual([{ retain_relation_ids: retain ? [target.id] : [] }]);
    await expect(page.getByTestId(edgeId('manual'))).toBeAttached();
    if (retain) {
      await inspectRelation(page, target.id, target.predicate);
      await expect(detail(page).getByText('原信源已删 · 需补证')).toBeVisible();
      await expect(detail(page).getByText('人工核实 · 无信源摘录')).toBeVisible();
      await expect(detail(page).getByText(evidence.excerpt, { exact: true })).toHaveCount(0);
      await expect(detail(page).getByText('日志', { exact: true })).toHaveCount(0);
    } else {
      await expect(page.getByTestId(edgeId(target.id))).toHaveCount(0);
    }
  });
}

test('[F6][A7] marks a cited manual hypothesis as unsourced and opens the relation', async ({ page }) => {
  const snapshot = graphSnapshot();
  const target = relation('guess', 'a', 'b', statement, { is_unsourced_hypothesis: true });
  snapshot.relations = [target];
  await mockGraph(page, snapshot);
  const question = '请包含人工猜想，备用通道可能存在吗？';
  const { requests } = await mockAgent(page, endpoint, [recordedAnswer('备用通道可能存在 [R1]', {
    items: [{ tag: 'R1', relation_id: target.id, flags: ['hypothesis', 'unsourced'] }], judgments: [],
  }, question)]);
  await page.goto(path);
  await page.getByTestId('entity-node-a').click();
  await page.keyboard.press('q');
  const analysis = page.getByRole('region', { name: 'AI 分析' });
  await expect(analysis.getByRole('textbox', { name: '提问' })).toBeFocused();
  await analysis.getByRole('textbox', { name: '提问' }).fill(question);
  await button(analysis, '发送问题').click();
  const citation = button(analysis, '[R1]');
  await citation.hover();
  const citationInfo = page.getByRole('group', { name: '引用 [R1]' });
  await expect(citationInfo.getByText('含人工猜想', { exact: true })).toBeVisible();
  await expect(citationInfo.getByText('无信源摘录', { exact: true })).toBeVisible();
  await citation.click();
  await expect(detail(page).getByRole('heading', { name: statement, exact: true })).toBeVisible();
  await expect(detail(page).getByText('暂无证据摘录', { exact: true })).toBeVisible();
  expect(requests).toEqual([expect.objectContaining({ text: question, view: expect.objectContaining({ selected_ids: ['a'] }) })]);
});
