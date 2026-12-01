import { inspectorBack } from './inspectorNav';
import { expect, test } from '@playwright/test';
import type {
  CaseBrief, DecisionRecord, PatchCaseRequest, PatchSourceTitleRequest, Source,
} from '../src/api/types';
import { button, detail, endpoint, graphSnapshot, mockGraph, path, start } from './liveGraph';

test.use({ reducedMotion: 'reduce' });

test('[F2][F4][09] lays out case metadata at both widths and matches the empty state styles', async ({ page }) => {
  const snapshot = { ...graphSnapshot(), entities: [], layout: { version: 1, positions: {} } };
  await mockGraph(page, snapshot);
  await page.goto(path);
  const inspector = detail(page);
  const metadata = inspector.locator('dl');
  const labels = metadata.locator('dt');
  await expect(labels.filter({ hasNotText: '当前时间' })).toHaveText(['模板', '时区', '对象统计']);
  await expect(metadata.locator('dt').filter({ hasText: '对象统计' }).locator('+ dd')).toHaveText('0 信源 · 0 实体 · 0 关系');
  await expect(inspector.getByRole('region', { name: '案件指引' }).getByText('未设置')).toBeVisible();
  const aliases = inspector.getByRole('region', { name: '名称归并' });
  await aliases.getByRole('heading', { name: '名称归并' }).click();
  await expect(aliases.getByText('无', { exact: true })).toBeVisible();

  const checkColumns = async (stacked: boolean) => {
    const positions = await labels.evaluateAll(elements => elements.map(label => {
      const left = label.getBoundingClientRect();
      const right = label.nextElementSibling!.getBoundingClientRect();
      return { labelX: left.x, labelRight: left.right, labelBottom: left.bottom, valueX: right.x, valueY: right.y };
    }));
    for (const { labelX, labelRight, labelBottom, valueX, valueY } of positions) {
      expect(labelX).toBe(positions[0].labelX);
      expect(valueX).toBe(positions[0].valueX);
      if (stacked) {
        expect(valueX).toBe(labelX);
        expect(valueY).toBeGreaterThanOrEqual(labelBottom);
      } else {
        expect(valueX).toBeGreaterThan(labelRight);
      }
    }
  };

  await checkColumns(false);
  const separator = page.getByRole('separator', { name: '调整检查器宽度' });
  await separator.press('Home');
  await expect(separator).toHaveAttribute('aria-valuenow', '220');
  await checkColumns(true);

  const messages = inspector.locator('p').filter({ hasText: /^(无待复核|暂无已隐藏对象|暂无已合并实体)$/ });
  await expect(messages).toHaveText(['无待复核', '暂无已隐藏对象', '暂无已合并实体']);
  for (const message of await messages.all()) await expect(message).toBeVisible();
  const [review, hidden, merged] = await messages.evaluateAll(elements => elements.map(element => {
    const { color, display, fontSize, fontWeight, lineHeight } = getComputedStyle(element);
    return { color, display, fontSize, fontWeight, lineHeight };
  }));
  expect.soft(review, 'review empty text matches hidden objects').toEqual(hidden);
  expect.soft(merged, 'merged entities empty text matches hidden objects').toEqual(hidden);
  const emptyCards = inspector.getByRole('region', { name: /^(复核|已隐藏对象|已合并实体)$/ });
  await expect(emptyCards).toHaveCount(3);
  expect(await emptyCards.locator('.vt-insp-card-body').locator('svg, img, [role="img"]').count(), 'empty card bodies have no icons').toBe(0);
});

test('[F1][F2][09] edits the case brief in the case dialog and retains the draft across a stale save', async ({ page }) => {
  const snapshot = graphSnapshot();
  await mockGraph(page, snapshot);
  let brief: CaseBrief = { version: 1, text: '优先核对码头交接时间。', updated_at_ts: start };
  const updates: PatchCaseRequest[] = [];
  await page.route(`**${endpoint}/brief`, route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: brief });
  });
  await page.route(`**${endpoint}`, route => {
    if (route.request().method() === 'GET') return route.fallback();
    expect(route.request().method()).toBe('PATCH');
    const body: PatchCaseRequest = route.request().postDataJSON();
    updates.push(body);
    if (body.brief?.expected_version !== brief.version) {
      return route.fulfill({ status: 409, json: {
        code: 'stale_version', details: { version: snapshot.version, brief_version: brief.version },
      } });
    }
    brief = { ...brief, version: brief.version + 1, text: body.brief.text };
    return route.fulfill({ json: { version: snapshot.version, brief } });
  });
  await page.goto(path);
  const inspector = detail(page);
  const summary = inspector.getByRole('region', { name: '案件指引' }).locator('p');
  const edit = button(inspector, '编辑案件');
  const dialog = page.getByRole('dialog', { name: '编辑案件' });
  const textbox = dialog.getByRole('textbox', { name: '案件指引' });
  const save = button(dialog, '保存');
  await expect(summary).toHaveText(brief.text);
  await expect(inspector.getByRole('textbox', { name: '案件指引' })).toHaveCount(0);
  await edit.click();
  await expect(textbox).toHaveValue(brief.text);
  await expect(save).toBeDisabled();
  for (const dismiss of [
    () => button(dialog.locator('footer'), '取消').click(),
    () => button(dialog, '关闭').click(),
    () => textbox.press('Escape'),
  ]) {
    await textbox.fill('取消此次编辑');
    await dismiss();
    await expect(dialog).toBeHidden();
    await expect(edit).toBeFocused();
    await expect(summary).toHaveText(brief.text);
    await edit.click();
    await expect(textbox).toHaveValue(brief.text);
  }
  expect(updates).toEqual([]);

  const updated = '交叉核对两份交班记录。';
  await textbox.fill(updated);
  brief = { ...brief, version: 2, text: '先核对原始日志。' };
  await save.click();
  await button(dialog, '刷新最新案件').click();
  await expect(dialog.getByRole('status')).toContainText(brief.text);
  await expect(textbox).toHaveValue(updated);
  await expect(save).toBeDisabled();
  await button(dialog, '使用最新版本，保留当前编辑').click();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(updates).toEqual([
    { version: 1, brief: { expected_version: 1, text: updated } },
    { version: 1, brief: { expected_version: 2, text: updated } },
  ]);
  await expect(edit).toBeFocused();
  await expect(summary).toHaveText(updated);
  await button(page, '预览').click();
  await expect(inspector).toHaveCount(0);
  await expect(edit).toHaveCount(0);
  await button(page, '退出预览').click();
  await expect(summary).toHaveText(updated);
  await expect(edit).toBeVisible();
  expect(updates).toHaveLength(2);
});

test('[F1][09] resumes a standalone failed source from source details', async ({ page }) => {
  const source: Source = {
    id: 'report', title: '交接笔记', kind: 'note', source_type: 'note', reliability_tier: 2, reference_time_ts: start,
    synthetic: false, status: 'failed', chunk_count: 2, current_chunk: 1,
  };
  const snapshot = graphSnapshot();
  snapshot.sources = [source];
  await mockGraph(page, snapshot);
  let resumes = 0;
  await page.route('**/api/v1/sources/report/resume', route => {
    expect(route.request().method()).toBe('POST');
    resumes++;
    source.status = 'queued';
    return route.fulfill({ json: { source_id: source.id, status: 'queued', current_chunk: 1, chunk_count: 2 } });
  });
  await page.goto(path);
  await page.getByRole('searchbox').fill(source.title);
  await button(page, '交接笔记 T2').click();
  const inspector = detail(page);
  await expect(inspector.getByRole('heading', { name: source.title })).toBeVisible();
  const resume = button(inspector.getByRole('region', { name: '摄入错误' }), '继续摄入');
  await resume.click();
  await expect(resume).toHaveCount(0);
  await expect(inspector.locator('dt').filter({ hasText: /^摄入状态$/ }).locator('xpath=following-sibling::dd[1]'))
    .toContainText('排队中');
  expect(resumes).toBe(1);
});

test('[F1][F2][09] edits only the source display title after accepting a newer case revision', async ({ page }) => {
  const source: Source = {
    id: 'handoff', title: '交接笔记', kind: 'note', source_type: 'interview', reference_time_ts: start,
    reference_time_origin: 'automatic', reference_time_reason: '正文首行写明交接日期',
    reliability_tier: 2, tier_origin: 'automatic', tier_reason: '尚需交叉核对',
    speaker: '轮班主管', url: 'https://example.test/handoff', notes: '导入时的说明',
    synthetic: true, status: 'committed', chunk_count: 2, current_chunk: 2,
  };
  const snapshot = graphSnapshot();
  snapshot.case.timezone = 'Asia/Taipei';
  snapshot.sources = [source];
  const decisions: DecisionRecord[] = [];
  await mockGraph(page, snapshot, { decisions });
  const updates: PatchSourceTitleRequest[] = [];
  const concurrentTitle = '码头交接笔记';
  const updatedTitle = '交班记录 📝';
  await page.route(`**${endpoint}/sources/${source.id}/title`, route => {
    const request = route.request();
    expect(request.method()).toBe('PATCH');
    const body: PatchSourceTitleRequest = request.postDataJSON();
    updates.push(body);
    const before = source.title;
    snapshot.version++;
    if (updates.length === 1) {
      source.title = concurrentTitle;
      return route.fulfill({ status: 409, json: {
        code: 'stale_version', message: '版本冲突', details: { version: snapshot.version },
      } });
    }
    source.title = body.title;
    decisions.push({
      id: 'rename-handoff', case_id: snapshot.case.id, object_type: 'source', object_id: source.id,
      actor: 'analyst', action: 'rename_source', inputs: {}, before: { title: before }, after: { title: body.title },
      note: null, caused_by_decision_id: null, undone: false, undone_by_decision_id: null, created_at_ts: start,
      undo: { eligible: false, reason: 'irreversible' },
    });
    return route.fulfill({ json: { version: snapshot.version } });
  });

  await page.goto(path);
  await page.getByRole('searchbox').fill('笔记');
  await button(page, '交接笔记 T2').click();
  const inspector = detail(page);
  const header = inspector.locator('header').filter({ has: page.getByRole('button', { name: '编辑信源', exact: true }) });
  await expect(header).toContainText('笔记');
  const kindIcon = header.locator('svg.lucide-notebook-pen');
  await expect(kindIcon).toHaveAttribute('aria-hidden', 'true');
  await expect(kindIcon).toHaveAttribute('width', '14');
  await expect(header.getByRole('heading', { name: '交接笔记' })).toBeVisible();
  await expect(inspector.locator('dt').filter({ hasText: /^种类$/ })).toHaveCount(0);
  const material = inspector.locator('dt').filter({ hasText: /^材料性质$/ }).locator('+ dd');
  await expect(material).toHaveText('为示例情节制作的模拟材料');
  const referenceTime = inspector.locator('dt').filter({ hasText: /^参考时间$/ }).locator('+ dd');
  await expect(referenceTime).toContainText('自动推断');
  await expect(referenceTime).toContainText('正文首行写明交接日期');

  const edit = button(inspector, '编辑信源');
  await edit.click();
  const dialog = page.getByRole('dialog', { name: '编辑信源' });
  const title = dialog.getByLabel('显示标题', { exact: true });
  const save = button(dialog, '保存');
  await expect(title).toBeFocused();
  await expect(title).toHaveValue('交接笔记');
  await expect(save).toBeDisabled();
  for (const [label, value] of [
    ['种类', '笔记'], ['参考时间（Asia/Taipei）', '2025-01-01 16:00'],
    ['参考时间依据', '正文首行写明交接日期'],
    ['信源等级', 'T2 具名'], ['判定方式', '自动判定'], ['判定依据', '尚需交叉核对'],
    ['发言人', '轮班主管'], ['原始链接', 'https://example.test/handoff'], ['说明', '导入时的说明'],
    ['推演', '是'], ['摄入状态', '已完成'],
  ]) {
    const field = dialog.getByLabel(label, { exact: true });
    await expect(field).toBeDisabled();
    await expect(field).toHaveValue(value);
  }
  await expect(dialog.getByLabel('来源类型', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('参考时间（Asia/Taipei）', { exact: true })).toHaveAccessibleDescription('自动推断');
  expect(await dialog.locator('input:enabled, textarea:enabled, select:enabled').count()).toBe(1);
  await title.fill('   ');
  await expect(save).toBeDisabled();
  await title.fill('📝'.repeat(256));
  await expect(save).toBeDisabled();
  await title.fill('📝'.repeat(255));
  await expect(save).toBeEnabled();
  await title.fill(`  ${updatedTitle}  `);

  // The versioned snapshot must supply the new title even when the source list is temporarily unavailable.
  await page.route(`**${endpoint}/sources`, route => updates.length === 1
    ? route.fulfill({ status: 503, json: { code: 'invalid_state', message: '暂不可用' } })
    : route.fallback());
  await save.click();
  const stale = dialog.getByRole('status');
  await expect(stale).toContainText(concurrentTitle);
  await expect(title).toHaveValue(`  ${updatedTitle}  `);
  await expect(save).toBeDisabled();
  expect(updates).toEqual([{ version: 1, title: updatedTitle }]);

  await button(stale, '按当前版本继续编辑').click();
  await expect(title).toBeFocused();
  await expect(title).toHaveValue(`  ${updatedTitle}  `);
  await expect(save).toBeEnabled();
  expect(updates).toHaveLength(1);
  await save.click();

  await expect(dialog).toHaveCount(0);
  await expect(edit).toBeFocused();
  await expect(inspector.getByRole('heading', { name: updatedTitle })).toBeVisible();
  await expect(button(page, `${updatedTitle} T2`)).toBeVisible();
  await expect(button(page, '交接笔记 T2')).toHaveCount(0);
  expect(updates).toEqual([{ version: 1, title: updatedTitle }, { version: 2, title: updatedTitle }]);

  await inspectorBack(page).click();
  const audit = inspector.getByRole('region', { name: '近期操作' });
  await expect(button(audit, '修改信源标题')).toBeVisible();
  await button(page, '预览').click();
  await expect(inspector).toHaveCount(0);
  await expect(button(page, `${updatedTitle} T2`)).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  await button(page, '退出预览').click();
  await expect(button(audit, '修改信源标题')).toBeVisible();
  await page.getByRole('searchbox').fill(updatedTitle);
  await button(page, `${updatedTitle} T2`).click();
  await expect(inspector.getByRole('heading', { name: updatedTitle })).toBeVisible();
  await expect(edit).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(updates).toHaveLength(2);
});
