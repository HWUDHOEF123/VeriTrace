import { expect, test, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CreateSourceImportRequest, CreateSourceRequest, ImageDraft, Source, SourceDeletionPreview, SourceImport } from '../src/api/types';
import { authText, quotaExhaustion } from '../src/i18n/zh-CN/auth';
import { workspace } from '../src/i18n/zh-CN/workspace';
import { workspaceStorageKey } from '../src/store/persistence/preferences';
import { caseInfo as makeCaseInfo, importItem } from './liveGraph';

const caseInfo = makeCaseInfo({ id: 'import-case', name: '资料核查', timezone: 'America/New_York' });
const when = Date.UTC(2025, 0, 1);
const batchId = 'batch-folder';
const casePath = '/cases/' + caseInfo.id;

function source(id: string, title: string, status: Source['status'] = 'committed'): Source {
  return {
    id, title, status, kind: 'document', source_type: 'document', reference_time_ts: when,
    synthetic: false, reliability_tier: 2, current_chunk: 1, chunk_count: 1,
  };
}

async function stubCase(page: Page, sources: Source[], drafts: ImageDraft[] = []) {
  const layout = { version: 0, positions: {} };
  await page.route('**/api/v1/**', async (route) => {
    const endpoint = new URL(route.request().url()).pathname.slice('/api/v1'.length);
    switch (endpoint) {
      case '/health': return route.fulfill({ json: { status: 'ok', app_mode: 'live', auth_required: false } });
      case '/providers/llm': return route.fulfill({ json: {
        model: 'fixture-text-id', embedding_model: 'fixture-vector-id',
        thinking_levels: [], recipient_hosts: ['provider.example.test'],
      } });
      case '/cases': return route.fulfill({ json: [caseInfo] });
      case '/templates':
      case casePath + '/decisions': return route.fulfill({ json: [] });
      case casePath + '/snapshot':
        return route.fulfill({ json: { schema_version: '2.1', case: caseInfo, version: 1, entities: [], relations: [], reviews: [],
          sources, layout } });
      case casePath + '/layout':
        expect(route.request().method()).toBe('GET');
        return route.fulfill({ json: { ...layout, undo_decision_id: null } });
      case casePath + '/sources': return route.fulfill({ json: sources });
      case casePath + '/image-drafts': return route.fulfill({ json: drafts });
      case casePath + '/brief': return route.fulfill({ json: { version: 0, text: '', updated_at_ts: 0 } });
      case casePath + '/events': return route.fulfill({ contentType: 'text/event-stream',
        body: 'id: test:1\nevent: hello\ndata: {"version":1}\n\n' });
      default: throw new Error('Unexpected API request ' + endpoint);
    }
  });
}

test('[08][09][10][F1] signs up with a limited allowance, redeems after exhaustion and resumes the same source', async ({ page }) => {
  const user = { id: 'limited-account', username: '分析员' };
  const sourceId = 'quota-notice';
  const title = '待摄入公告';
  const reason = 'embedding_quota_exhausted';
  const sources: Source[] = [];
  let registered = false;
  let unlimited = false;
  let documentRequests = 0;
  let quotaReads = 0;
  let submissions = 0;
  let resumes = 0;
  const quota = () => unlimited ? { unlimited, deepseek_remaining: null, embedding_remaining: null }
    : { unlimited, deepseek_remaining: 999_000, embedding_remaining: sources[0]?.error ? 0 : 2_000_000 };

  page.on('request', request => {
    if (request.resourceType() === 'document') documentRequests++;
  });
  await stubCase(page, sources);
  await page.route('**/api/v1/health', route =>
    route.fulfill({ json: { status: 'ok', app_mode: 'live', auth_required: true } }));
  await page.route('**/api/v1/auth/session', route => route.fulfill({ json: { user: registered ? user : null } }));
  await page.route('**/api/v1/auth/register', route => {
    expect(route.request().postDataJSON()).toEqual({ username: user.username, password: 'test password' });
    registered = true;
    return route.fulfill({ status: 201, json: { user } });
  });
  await page.route('**/api/v1/auth/quota', route => {
    expect(registered).toBe(true);
    quotaReads++;
    return route.fulfill({ json: quota() });
  });
  await page.route('**/api/v1/auth/quota/redeem', route => {
    if (route.request().postDataJSON().invite_code !== 'example-upgrade') {
      return route.fulfill({ status: 403, json: { code: 'invalid_state', details: { reason: 'invalid_upgrade_code' } } });
    }
    unlimited = true;
    return route.fulfill({ json: quota() });
  });
  await page.route('**/source-imports', route => route.fulfill({ json: [] }));
  await page.route(`**/api/v1${casePath}/sources`, route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: sources });
    submissions++;
    expect(route.request().postDataJSON()).toMatchObject({ kind: 'note', title, text: '当日公告的完整内容。' });
    sources.push({ ...source(sourceId, title, 'queued'), kind: 'note', current_chunk: 0 });
    return route.fulfill({ status: 202, json: { source_id: sourceId } });
  });
  await page.route(`**/api/v1/sources/${sourceId}/resume`, route => {
    expect(unlimited).toBe(true);
    expect(route.request().method()).toBe('POST');
    resumes++;
    sources[0] = { ...sources[0], status: 'committed', error: null, current_chunk: 1 };
    return route.fulfill({ status: 202, json: { source_id: sourceId } });
  });
  await page.route(url => url.pathname === `/api/v1${casePath}/events`, route => {
    const current = sources[0];
    const progress = current && current.status !== 'queued' ? {
      source_id: sourceId, status: current.status, current_chunk: current.current_chunk,
      chunk_count: 1, stage: null, error: current.error,
    } : undefined;
    const cursor = current?.status === 'committed' ? 3 : 2;
    return route.fulfill({ contentType: 'text/event-stream', body: 'id: quota:1\nevent: hello\ndata: {"version":1}\n\n'
      + (progress && route.request().headers()['last-event-id'] !== `quota:${cursor}`
        ? `id: quota:${cursor}\nevent: source.progress\ndata: ${JSON.stringify(progress)}\n\n` : '') });
  });

  await page.goto(casePath);
  await page.getByRole('button', { name: authText.signUpInstead }).click();
  await page.getByLabel(authText.username, { exact: true }).fill(user.username);
  await page.getByLabel(authText.password, { exact: true }).fill('test password');
  await page.getByRole('button', { name: authText.register, exact: true }).click();
  const account = page.getByLabel(workspace.account, { exact: true });
  const details = page.locator('.vt-account');
  const menu = page.locator('.vt-account-options');
  const code = menu.getByLabel(authText.upgradeCode);
  await account.press('Enter');
  await expect(menu.getByText('2,000,000', { exact: true })).toBeVisible();
  const balance = menu.getByText('999,000', { exact: true });
  await expect(balance).toBeVisible();
  await code.click();
  await expect(code).toBeFocused();
  await code.fill('invalid-test-code');
  const accountState = async () => {
    const open = await details.evaluate(el => (el as HTMLDetailsElement).open);
    return { documentRequests, quotaReads, open };
  };
  expect(await accountState()).toEqual({ documentRequests: 1, quotaReads: 1, open: true });
  await balance.click();
  expect(await accountState()).toEqual({ documentRequests: 1, quotaReads: 1, open: true });
  await expect(code).toHaveValue('invalid-test-code');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(account).toBeFocused();
  expect(quotaReads).toBe(1);

  const dock = page.getByTestId('canvas-controls');
  await dock.getByRole('button', { name: '添加', exact: true }).click();
  await dock.getByRole('button', { name: '信源', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '添加信源' });
  await dialog.getByRole('button', { name: '粘贴文本' }).click();
  await dialog.getByRole('textbox', { name: '标题', exact: true }).fill(title);
  await dialog.getByRole('textbox', { name: '正文', exact: true }).fill('当日公告的完整内容。');
  await dialog.getByRole('button', { name: '提交', exact: true }).click();
  await expect(dialog).toBeHidden();

  await account.press('Enter');
  await expect(menu.getByText('2,000,000', { exact: true })).toBeVisible();
  await expect.poll(() => quotaReads).toBe(2);
  await expect(code).toHaveValue('invalid-test-code');
  sources[0] = { ...sources[0], status: 'failed', error: reason };
  await expect(menu.getByText('0', { exact: true })).toBeVisible();
  expect(quotaReads).toBe(3);
  await code.fill('invalid-test-code');
  await menu.getByRole('button', { name: authText.redeemQuota }).click();
  await expect(menu.getByRole('alert')).toHaveText(authText.invalidUpgradeCode);
  await expect(code).toHaveValue('invalid-test-code');
  await code.fill('example-upgrade');
  await menu.getByRole('button', { name: authText.redeemQuota }).click();
  await expect(menu.getByText(authText.unlimitedQuota)).toBeVisible();
  await expect(code).toHaveCount(0);
  await expect.poll(() => quotaReads).toBe(3);
  await account.press('Escape');

  const inspector = page.getByRole('complementary', { name: '检查器面板' });
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  await browser.getByRole('button', { name: '笔记 1', exact: true }).click();
  await browser.getByRole('button', { name: /待摄入公告/ }).click();
  await expect(inspector.getByText(quotaExhaustion[reason])).toBeVisible();
  const resume = inspector.getByRole('button', { name: '继续摄入' });
  await resume.click();
  await expect(resume).toBeHidden();
  expect(submissions).toBe(1);
  expect(resumes).toBe(1);

  const settings = page.getByRole('button', { name: '案件设置', exact: true });
  const unlimitedBalance = menu.getByText(authText.unlimitedQuota);
  await account.click();
  await expect(unlimitedBalance).toBeVisible();
  await expect.poll(() => quotaReads).toBe(4);
  await unlimitedBalance.click();
  await expect(menu).toBeVisible();
  await settings.click();
  await expect(menu).toBeHidden();
  const settingsDialog = page.getByRole('dialog', { name: '案件设置' });
  await expect(settingsDialog).toBeVisible();
  await expect(settingsDialog.getByRole('heading', { name: 'AI 思考强度' })).toHaveCount(0);
  await expect(settingsDialog.getByRole('radiogroup')).toHaveCount(2);
  await expect(settingsDialog.getByRole('radiogroup', { name: '界面主题', exact: true })).toBeVisible();
  await expect(settingsDialog.getByRole('radiogroup', { name: '画布底纹', exact: true })).toBeVisible();
  const llmModel = settingsDialog.getByText('LLM Model', { exact: true }).locator('xpath=following-sibling::dd[1]');
  const embeddingModel = settingsDialog.getByText('Embedding Model', { exact: true }).locator('xpath=following-sibling::dd[1]');
  await expect(llmModel).toBeHidden();
  await expect(embeddingModel).toBeHidden();
  await settingsDialog.getByText('时区与模型', { exact: true }).click();
  await expect(llmModel).toBeVisible();
  await expect(llmModel).toHaveText('fixture-text-id');
  await expect(embeddingModel).toBeVisible();
  await expect(embeddingModel).toHaveText('fixture-vector-id');
  await expect(settingsDialog.getByText('provider.example.test')).toHaveCount(0);
  await settingsDialog.getByRole('radio', { name: '深色' }).click();
  await settingsDialog.getByRole('radio', { name: '纸面' }).click();
  const readPreferences = (key: string) => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '{}'), key);
  const appearance = { themeMode: 'dark', workbenchStyle: 'document_canvas' };
  expect(await readPreferences(workspaceStorageKey(user.id))).toMatchObject(appearance);
  expect(await readPreferences(workspaceStorageKey())).not.toHaveProperty('themeMode');
  expect(await readPreferences(workspaceStorageKey())).not.toHaveProperty('workbenchStyle');
  await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click();

  await account.press('Enter');
  await expect.poll(() => quotaReads).toBe(5);
  await page.keyboard.press('Shift+Tab');
  await expect(menu).toBeHidden();
  await expect(settings).toBeFocused();

  await account.press('Enter');
  await expect.poll(() => quotaReads).toBe(6);
  await menu.getByRole('button', { name: workspace.signOut }).press('Tab');
  await expect(menu).toBeHidden();
  await expect(account).not.toBeFocused();

  await account.click();
  await expect.poll(() => quotaReads).toBe(7);
  await account.click();
  await expect(menu).toBeHidden();
  expect(quotaReads).toBe(7);
  expect(documentRequests).toBe(1);
});

test('[F1][R3] reimports corrected metadata and offers Rule 2A preview once the replacement commits', async ({ page }) => {
  const original = { ...source('original', '原始材料'), reference_time_ts: when + 47_123, notes: '原备注' };
  const replacement: Source = { ...source('replacement', '修正材料', 'queued'),
    current_chunk: 0, replaces_source_id: original.id };
  const sources: Source[] = [original];
  const sourcePath = '**/api/v1' + casePath + '/sources/' + original.id;
  let submissions = 0;
  const previewSelections: string[][] = [];
  let deletes = 0;
  await stubCase(page, sources);
  await page.route('**/source-imports', route => route.fulfill({ json: [] }));
  await page.route(sourcePath + '/reimport', route => {
    submissions++;
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['idempotency-key']).toBeTruthy();
    expect(route.request().postDataJSON()).toEqual({ title: replacement.title, reliability_tier: 1 });
    sources.push(replacement);
    return route.fulfill({ status: 202, json: { source_id: replacement.id, replaces_source_id: original.id } });
  });
  await page.route(sourcePath + '/delete-preview', route => {
    expect(sources[1]?.status).toBe('committed');
    expect(route.request().method()).toBe('POST');
    const retained = route.request().postDataJSON()?.retain_relation_ids ?? [];
    previewSelections.push(retained);
    const preview: SourceDeletionPreview = {
      version: 1, can_delete: true, blocked_reason: null,
      deleted_relation_ids: retained.length ? [] : ['manual-relation'],
      retained_relation_ids: retained, retainable_relation_ids: ['manual-relation'],
      deleted_entity_ids: [], affected_review_ids: [], affected_merge_ids: [],
    };
    return route.fulfill({ json: preview });
  });
  await page.route(sourcePath, route => {
    expect(route.request().method()).toBe('DELETE');
    deletes++;
    return route.fulfill({ json: { version: 2 } });
  });
  await page.goto(casePath);
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  const inspector = page.getByRole('complementary', { name: '检查器面板' });
  await browser.getByRole('button', { name: '文档 1', exact: true }).click();
  await browser.getByRole('button', { name: '原始材料 T2', exact: true }).click();
  await inspector.getByRole('button', { name: '以修正后的元数据重新导入' }).click();
  const editor = page.getByRole('dialog', { name: '以修正后的元数据重新导入' });
  await expect(editor.getByRole('textbox', { name: '标题' })).toHaveValue(original.title);
  await expect(editor.getByLabel('备注')).toHaveValue(original.notes);
  await editor.getByRole('textbox', { name: '标题' }).fill(replacement.title);
  await editor.getByRole('combobox', { name: '信源等级' }).selectOption('1');
  await editor.getByRole('button', { name: '确认重新导入' }).click();
  await expect(editor).toBeHidden();
  await expect(inspector.getByRole('heading', { name: replacement.title })).toBeVisible();
  await expect(inspector.getByText('替代自', { exact: true })).toBeVisible();
  await expect(inspector.getByRole('button', { name: '预览删除原信源' })).toHaveCount(0);
  expect(previewSelections).toEqual([]);
  await inspector.getByRole('button', { name: '《原始材料》' }).click();
  await expect(inspector.getByRole('heading', { name: original.title })).toBeVisible();

  // Reopening the workbench after ingestion still offers the original's preview.
  sources[1] = { ...replacement, status: 'committed', current_chunk: 1, reliability_tier: 1 };
  await page.reload();
  const documents = browser.getByRole('button', { name: '文档 2', exact: true });
  if (await documents.getAttribute('aria-expanded') === 'false') await documents.click();
  await browser.getByRole('button', { name: '修正材料 T1', exact: true }).click();
  await inspector.getByRole('button', { name: '预览删除原信源' }).click();
  const preview = page.getByRole('dialog', { name: '删除信源「原始材料」？' });
  const retain = preview.getByRole('checkbox', { name: 'manual-relation' });
  await expect(retain).not.toBeChecked();
  await expect(preview.getByText('删除关系 1 条')).toBeVisible();
  await retain.check();
  await expect(preview.getByText('保留关系 1 条')).toBeVisible();
  await preview.getByRole('button', { name: '取消', exact: true }).click();
  await expect(preview).toBeHidden();
  expect(submissions).toBe(1);
  expect(previewSelections[0]).toEqual([]);
  expect(previewSelections.at(-1)).toEqual(['manual-relation']);
  expect(deletes).toBe(0);
  await expect(inspector.getByRole('button', { name: '《原始材料》' })).toBeVisible();
});

test.describe('source time help', () => {
  test.use({ hasTouch: true });

  test('[F1][M2] floats without shifting the form and dismisses independently of the intake dialog', async ({ page }) => {
    await stubCase(page, []);
    await page.route('**/source-imports', route => route.fulfill({ json: [] }));
    await page.goto(casePath);
    const dock = page.getByTestId('canvas-controls');
    await dock.getByRole('button', { name: '添加', exact: true }).click();
    await dock.getByRole('button', { name: '信源', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '添加信源' }).and(page.locator('dialog[open]'));
    await dialog.getByRole('button', { name: '粘贴文本' }).click();
    await dialog.getByRole('group', { name: '参考时间', exact: true }).getByRole('button', { name: '人工', exact: true }).click();
    const help = dialog.getByRole('button', { name: '如何填写信源时间' });
    const date = dialog.getByRole('button', { name: '时间（America/New_York）', exact: true });
    const title = dialog.getByRole('textbox', { name: '标题', exact: true });
    const explanation = dialog.locator(':scope > .case-date-explanation');
    const expectAlignedHelp = async () => {
      await expect(help).toHaveCSS('border-width', '0px');
      const trigger = (await help.boundingBox())!;
      const field = (await date.boundingBox())!;
      expect(trigger.x + trigger.width).toBeCloseTo(field.x + field.width, 0);
    };
    const layout = () => dialog.evaluate(element => {
      const body = element.querySelector('.si-body')!;
      return {
        bounds: element.getBoundingClientRect().toJSON(),
        scrollHeight: body.scrollHeight,
        scrollTop: body.scrollTop,
        form: Array.from(body.querySelectorAll('.case-date, input, select, textarea, button'),
          control => control.getBoundingClientRect().toJSON()),
      };
    });

    await expectAlignedHelp();
    await help.hover();
    await help.focus();
    await expect(explanation).toBeHidden();
    const desktop = await layout();
    await help.click();
    await expect(explanation).toBeVisible();
    await expect(help).toHaveAccessibleDescription(/照片拍摄时间.*批量导入.*单个文件另设日期/);
    const desktopExplanation = (await explanation.boundingBox())!;
    const desktopAnchor = (await help.boundingBox())!;
    expect(desktopExplanation.x + desktopExplanation.width).toBeCloseTo(desktopAnchor.x + desktopAnchor.width, 0);
    expect(await layout()).toEqual(desktop);
    await help.click();
    await expect(explanation).toBeHidden();

    await help.press('Enter');
    await expect(explanation).toBeVisible();
    await help.evaluate(button => button.blur());
    await expect(explanation).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(explanation).toBeHidden();
    await expect(help).toBeFocused();
    await expect(dialog).toBeVisible();
    await help.press('Space');
    await expect(explanation).toBeVisible();
    await help.press('Tab');
    await expect(date).toBeFocused();
    await expect(explanation).toBeHidden();

    await help.click();
    await title.click({ position: { x: 12, y: 12 } });
    await expect(title).toBeFocused();
    await expect(explanation).toBeHidden();

    await page.setViewportSize({ width: 360, height: 520 });
    await help.scrollIntoViewIfNeeded();
    await expectAlignedHelp();
    const narrow = await layout();
    await help.tap();
    await expect(explanation).toBeVisible();
    const bounds = (await explanation.boundingBox())!;
    const anchor = (await help.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(8);
    expect(bounds.y).toBeGreaterThanOrEqual(8);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(352);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(512);
    expect(bounds.y >= anchor.y + anchor.height || bounds.y + bounds.height <= anchor.y).toBe(true);
    expect(await explanation.evaluate(panel => {
      const { right, bottom } = panel.getBoundingClientRect();
      return document.elementFromPoint(right - 6, bottom - 6) === panel;
    })).toBe(true);
    expect(await layout()).toEqual(narrow);
    await page.touchscreen.tap(8, 8);
    await expect(explanation).toBeHidden();
    await expect(dialog).toBeVisible();
  });
});

test('[F1][F3][M2] pasted text confirms case-local time and retains its draft across input modes', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2025-02-09T16:10:57.456Z'));
  const sources: Source[] = [];
  const submitted: CreateSourceRequest[] = [];
  let batchesCreated = 0;
  await stubCase(page, sources);
  await page.route('**/source-imports', (route) => {
    if (route.request().method() === 'POST') batchesCreated++;
    return route.fulfill({ json: [] });
  });
  await page.route(`**/api/v1${casePath}/sources`, (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: sources });
    expect(request.method()).toBe('POST');
    expect(request.headers()['idempotency-key']).toBeTruthy();
    const body: CreateSourceRequest = request.postDataJSON();
    submitted.push(body);
    sources.push({ ...source('manual-1', body.title ?? '自动标题'), kind: 'note', source_type: 'note' });
    return route.fulfill({ status: 202, json: { source_id: 'manual-1' } });
  });

  await page.goto(casePath);
  const dock = page.getByTestId('canvas-controls');
  await dock.getByRole('button', { name: '添加', exact: true }).click();
  await dock.getByRole('button', { name: '信源', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '添加信源' });
  const manual = dialog.getByRole('region', { name: '粘贴文本' });
  await expect(dialog.getByRole('button', { name: '选择文件', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '选择文件夹', exact: true })).toBeVisible();
  await expect(manual).toBeHidden();
  await dialog.getByRole('button', { name: '粘贴文本' }).click();
  await expect(dialog.getByRole('button', { name: '选择文件', exact: true })).toBeHidden();
  await expect(manual.getByLabel('备注')).toBeHidden();
  await expect(dialog.getByRole('checkbox', { name: /推测|推演/ })).toHaveCount(0);
  const title = manual.getByRole('textbox', { name: '标题', exact: true });
  const body = manual.getByRole('textbox', { name: '正文', exact: true });
  await expect(title).not.toHaveAttribute('required', '');
  await expect(title).toHaveAttribute('placeholder', '留空将自动生成标题');
  for (const field of [body]) {
    await expect(field).toHaveAttribute('required', '');
    const marker = field.locator('..').locator('.si-required-mark');
    await expect(marker).toHaveText('*');
    await expect(marker).toBeVisible();
    await expect(marker).toHaveAttribute('aria-hidden', 'true');
  }
  const timeLabel = '时间（America/New_York）';
  const time = manual.getByRole('button', { name: timeLabel, exact: true });
  const more = manual.getByText('更多选项', { exact: true });
  const tier = manual.getByLabel('信源等级', { exact: true });
  await expect(tier).toBeHidden();
  await expect(manual.getByRole('group', { name: '参考时间', exact: true }).getByRole('button', { name: '自动', exact: true, pressed: true })).toBeVisible();
  await expect(time).toHaveCount(0);
  await manual.getByRole('group', { name: '参考时间', exact: true }).getByRole('button', { name: '人工', exact: true }).click();
  await time.press('Tab');
  await expect(more).toBeFocused();
  await time.click();
  const picker = dialog.getByRole('dialog', { name: timeLabel, exact: true });
  const calendar = picker.getByRole('group', { name: '日期', exact: true });
  const hour = picker.getByLabel('小时', { exact: true });
  const minute = picker.getByLabel('分钟', { exact: true });
  const confirm = picker.getByRole('button', { name: '确定', exact: true });
  await expect(calendar).toBeVisible();
  await expect(hour).toHaveValue('11');
  await expect(minute).toHaveValue('10');
  await expect(confirm).toBeVisible();
  await expect(calendar.getByRole('button', { name: '2025-02-09' })).toBeFocused();
  await expect(dialog.locator('input[type=datetime-local], dialog')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(2);

  await picker.getByRole('button', { name: '下个月' }).click();
  const marchDate = calendar.getByRole('button', { name: '2025-03-09' });
  await marchDate.click();
  await expect(marchDate).toHaveAttribute('aria-pressed', 'true');
  await hour.fill('2');
  await minute.fill('30');
  await expect(confirm).toBeDisabled();
  await expect(picker.getByRole('alert')).toBeVisible();
  await hour.fill('3');
  await confirm.click();
  await expect(picker).toBeHidden();
  await expect(time).toBeFocused();
  await expect(time).toHaveAccessibleDescription('2025-03-09 03:30');
  await expect(title).toHaveValue('');
  await expect(body).toHaveValue('');
  expect(submitted).toEqual([]);

  await time.press('Enter');
  await picker.getByLabel('年份').fill('1998');
  await picker.getByLabel('月份').selectOption('12');
  const discardedDate = calendar.getByRole('button', { name: '1998-12-31' });
  await discardedDate.click();
  await expect(discardedDate).toHaveAttribute('aria-pressed', 'true');
  await discardedDate.press('Escape');
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(time).toBeFocused();
  await expect(time).toHaveAccessibleDescription('2025-03-09 03:30');

  await time.click();
  await minute.fill('42');
  const titleWidth = (await title.boundingBox())!.width;
  await title.click({ position: { x: titleWidth - 20, y: 12 } });
  await expect(picker).toBeHidden();
  await expect(title).toBeFocused();
  await expect(time).toHaveAccessibleDescription('2025-03-09 03:30');
  await title.fill('会谈纪要');
  await body.fill('手动录入的会谈摘要');

  await time.click();
  await minute.fill('42');
  await page.mouse.click(12, 12);
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(time).toBeFocused();
  await expect(time).toHaveAccessibleDescription('2025-03-09 03:30');

  await page.setViewportSize({ width: 640, height: 490 });
  await time.click();
  const bounds = (await picker.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(8);
  expect(bounds.y).toBeGreaterThanOrEqual(8);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(632);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(482);
  await expect(confirm).toBeInViewport();
  await expect(minute).toHaveValue('30');
  await minute.fill('３１');
  await minute.press('Enter');
  await expect(picker).toBeHidden();
  await expect(time).toBeFocused();
  await expect(time).toHaveAccessibleDescription('2025-03-09 03:31');
  expect(submitted).toEqual([]);
  await more.press('Enter');
  await expect(tier).toHaveValue('');
  await manual.getByLabel('备注').fill('原始记录');

  await dialog.getByRole('button', { name: '导入文件' }).click();
  await dialog.locator('input[type=file]:not([webkitdirectory])').setInputFiles({
    name: '备份.txt', mimeType: 'text/plain', buffer: Buffer.from('备份'),
  });
  await expect(dialog.getByRole('heading', { name: '导入预览' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '提交', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '移除 备份.txt' }).press('Enter');
  await expect(dialog.getByRole('button', { name: '选择文件', exact: true })).toBeFocused();
  await expect(dialog.getByRole('button', { name: '开始导入' })).toHaveCount(0);
  await dialog.getByRole('button', { name: '粘贴文本' }).click();
  await expect(body).toHaveValue('手动录入的会谈摘要');
  await expect(manual.getByLabel('备注')).toHaveValue('原始记录');
  await manual.getByRole('button', { name: '提交', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(submitted).toEqual([{
    kind: 'note', title: '会谈纪要', text: '手动录入的会谈摘要', reference_time_ts: Date.UTC(2025, 2, 9, 7, 31),
    speaker: null, url: null, notes: '原始记录',
  }]);
  expect(batchesCreated).toBe(0);
});

test('[F1][M2] retains edits across stale save and stale confirm in two browser sessions', async ({ page, browser }) => {
  const draftId = 'photo-draft';
  const draftPath = `**/api/v1/image-drafts/${draftId}`;
  const sources: Source[] = [];
  const drafts: ImageDraft[] = [{ id: draftId, status: 'awaiting_review', images: [],
    expires_at_ts: when, reviewed_text: '起始文本', review_version: 'review-1' }];
  const stale = { status: 409, json: { code: 'invalid_state', message: 'Image draft changed since it was reviewed',
    details: { reason: 'image_draft_changed' } } };
  const local = '甲页未提交的修改';
  const confirmations: string[] = [];
  let revision = 1;
  let interleave = true;
  let ingested: string | null = null;

  function saveDraft(text: string) {
    drafts[0] = { ...drafts[0], reviewed_text: text, review_version: `review-${++revision}` };
    return drafts[0];
  }

  async function openDraft(tab: Page) {
    await stubCase(tab, sources, drafts);
    await tab.route('**/source-imports', route => route.fulfill({ json: [] }));
    await tab.route(draftPath, route => {
      expect(route.request().method()).toBe('PUT');
      const body = route.request().postDataJSON();
      if (body.expected_review_version !== drafts[0].review_version) return route.fulfill(stale);
      return route.fulfill({ json: saveDraft(body.reviewed_text) });
    });
    await tab.goto(casePath);
    const panel = tab.getByRole('complementary', { name: '对象浏览器' });
    await panel.getByRole('button', { name: '图片 1', exact: true }).click();
    await panel.getByRole('button', { name: '图片草稿 #photo-dr', exact: true }).click();
    const dialog = tab.getByRole('dialog', { name: '添加信源' });
    await expect(dialog.getByLabel('复核文本（摄入正文）')).toHaveValue('起始文本');
    return dialog;
  }

  const secondContext = await browser.newContext();
  try {
    const first = await openDraft(page);
    const second = await openDraft(await secondContext.newPage());
    await page.route(`${draftPath}/confirm`, route => {
      const body = route.request().postDataJSON();
      confirmations.push(body.expected_review_version);
      if (interleave) {
        interleave = false;
        expect(drafts[0].review_version).toBe('review-3');
        expect(drafts[0].reviewed_text).toBe(local);
        saveDraft('保存后又被另一页修改');
      }
      if (body.expected_review_version !== drafts[0].review_version) return route.fulfill(stale);
      ingested = drafts[0].reviewed_text ?? null;
      drafts[0] = { ...drafts[0], confirmed_source_id: 'reviewed-image' };
      sources.push({ ...source('reviewed-image', body.title), kind: 'image' });
      return route.fulfill({ status: 202, json: { source_id: 'reviewed-image' } });
    });

    const review = first.getByLabel('复核文本（摄入正文）');
    const confirm = first.getByRole('button', { name: '确认并摄入' });
    const refresh = first.getByRole('button', { name: '刷新并重新核对' });
    const saved = first.getByLabel('最新已保存的复核文本');
    const conflict = first.getByRole('alert', { name: '' }).filter({ hasText: '图片草稿已更新' });
    await review.fill(local);
    await second.getByLabel('复核文本（摄入正文）').fill('乙页先保存的正文');
    await second.getByRole('button', { name: '保存复核文本' }).click();
    await expect.poll(() => drafts[0].reviewed_text).toBe('乙页先保存的正文');

    await confirm.click();
    await expect(conflict).toBeVisible();
    await expect(confirm).toBeDisabled();
    await expect(review).toHaveValue(local);
    expect(confirmations).toEqual([]);
    expect(sources).toEqual([]);

    await refresh.click();
    await expect(saved).toHaveValue('乙页先保存的正文');
    await expect(review).toHaveValue(local);
    await confirm.click();
    await expect(conflict).toBeVisible();
    await expect(review).toHaveValue(local);
    expect(confirmations).toEqual(['review-3']);
    expect(sources).toEqual([]);

    await refresh.click();
    await expect(saved).toHaveValue('保存后又被另一页修改');
    await expect(review).toHaveValue(local);
    await confirm.click();
    await expect(first).toBeHidden();
    expect(confirmations).toEqual(['review-3', 'review-5']);
    expect(sources).toHaveLength(1);
    expect(ingested).toBe(local);
  } finally {
    await secondContext.close();
  }
});

test('[F1][08] retries a standalone draft after failed settlement and keeps unsaved text', async ({ page }) => {
  const draft: ImageDraft = {
    id: 'draft-retry-e2e', status: 'awaiting_review', expires_at_ts: 1_900_000_000_000,
    review_version: 'before-retry', reviewed_text: '分析师已保存的文本', machine_text: '首张原文',
    images: [
      { image_id: 'good', original_text: '首张原文', description_zh: '', detected_dates: [] },
      { image_id: 'partial', original_text: '', description_zh: '', detected_dates: [], error: 'vision_image_omitted' },
    ],
  };
  const drafts: ImageDraft[] = [{ ...draft, status: 'transcribing' }];
  const updated: ImageDraft = {
    ...draft, review_version: 'after-retry', machine_text: '首张原文\n补充识别',
    images: [draft.images[0], { ...draft.images[1], original_text: '补充识别', error: undefined }],
  };
  let calls = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await stubCase(page, [], drafts);
  await page.route('**/source-imports', route => route.fulfill({ json: [] }));
  await page.route('**/images/*', route => route.fulfill({ status: 404 }));
  await page.route('**/api/v1' + casePath + '/image-drafts/' + draft.id + '/retry', async route => {
    expect(route.request().method()).toBe('POST');
    calls++;
    await pending;
    drafts[0] = updated;
    await route.fulfill({ json: updated });
  });
  try {
    await page.goto(casePath);
    const browser = page.getByRole('complementary', { name: '对象浏览器' });
    await browser.getByRole('button', { name: '图片 1', exact: true }).click();
    await browser.getByRole('button', { name: '图片草稿 #draft-re' }).click();
    const dialog = page.getByRole('dialog', { name: '添加信源' });
    const text = dialog.getByLabel('复核文本（摄入正文）');
    await text.fill('还未保存的本地编辑');
    const retry = dialog.getByRole('button', { name: '重试识别', exact: true });
    await expect(dialog.getByTestId('draft-status-badge')).toHaveText('识别中');
    await expect(retry).toBeDisabled();
    drafts[0] = { ...draft, status: 'failed' };
    await dialog.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(dialog.getByTestId('draft-status-badge')).toHaveText('失败');
    await retry.click({ timeout: 5_000 });
    await expect(retry).toBeDisabled();
    await expect(dialog.getByTestId('draft-status-badge')).toHaveText('识别中');
    release();
    await expect(dialog.getByRole('alert')).toContainText('你的编辑已保留');
    await expect(text).toHaveValue('还未保存的本地编辑');
    await expect(dialog.getByRole('button', { name: '确认并摄入' })).toBeDisabled();
    await dialog.getByRole('radio', { name: '机器识别' }).click();
    await expect(dialog.getByText('补充识别', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: '刷新并重新核对' }).click();
    await dialog.getByRole('radio', { name: '人工校对' }).click();
    await expect(text).toHaveValue('还未保存的本地编辑');
    await expect(dialog.getByRole('button', { name: '确认并摄入' })).toBeEnabled();
    expect(calls).toBe(1);
  } finally {
    release();
  }
});

test('[F1][08] retries failed image draft settlement from the folder receipt', async ({ page }) => {
  const item = importItem({ id: 'scans', kind: 'image', title: '案卷照片', paths: ['案卷/照片.png'],
    reference_time_ts: when }, { draft_id: 'folder-draft', status: 'transcribing' });
  const batch: SourceImport = { id: batchId, name: '案卷', created_at_ts: when, items: [item] };
  const sources: Source[] = [];
  let retries = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await stubCase(page, sources);
  await page.route('**/source-imports', route => route.fulfill({ json: [batch] }));
  await page.route('**/source-imports/' + batchId, route => route.fulfill({ json: batch }));
  await page.route(`**/source-imports/${batchId}/items/${item.id}/retry`, async route => {
    expect(route.request().method()).toBe('POST');
    retries++;
    await pending;
    sources.push({ ...source('image-source', item.title), kind: 'image' });
    Object.assign(item, { status: 'committed', source_id: 'image-source', error: null });
    await route.fulfill({ json: item });
  });
  await page.route(url => url.pathname === `/api/v1${casePath}/events`, route => {
    const failure = item.status === 'failed' && route.request().headers()['last-event-id'] !== 'draft:2'
      ? `id: draft:2\nevent: draft.progress\ndata: ${JSON.stringify({ draft_id: item.draft_id, status: 'failed' })}\n\n` : '';
    return route.fulfill({ contentType: 'text/event-stream',
      body: 'id: draft:1\nevent: hello\ndata: {"version":1}\n\n' + failure });
  });

  try {
    await page.goto(casePath);
    await page.getByRole('button', { name: /^导入托盘/ }).click();
    await page.getByTestId('intake-tray').getByRole('button', { name: '查看回执', exact: true }).click();
    const receipt = page.getByRole('region', { name: '导入回执' });
    const retry = receipt.getByRole('button', { name: '重试', exact: true });
    await expect(receipt.getByRole('status')).toHaveText('已入图 0 · 处理中 1 · 需处理 0');
    await expect(retry).toHaveCount(0);
    Object.assign(item, { status: 'failed', error: 'transcription_failed' });
    await expect(receipt.getByRole('status')).toHaveText('已入图 0 · 处理中 0 · 需处理 1');
    await retry.click();
    await expect(retry).toBeDisabled();
    release();
    await expect(receipt.getByRole('status')).toHaveText('已入图 1 · 处理中 0 · 需处理 0');
    expect(retries).toBe(1);
  } finally {
    release();
  }
});

test('[F1][F2] import paths survive search and duplicate entries keep the original source in place', async ({ page }) => {
  const sources = [source('original', '已有档案'), { ...source('imported', '会议记录'), notes: '补充说明' }];
  const drafts: ImageDraft[] = [{ id: 'photo-draft', status: 'awaiting_review', images: [], expires_at_ts: when }];
  const batch: SourceImport = {
    id: batchId, name: '归档资料', created_at_ts: when, items: [
      importItem({ id: 'new', title: '会议记录', kind: 'document', paths: ['卷宗/会议/记录.md'],
        reference_time_ts: when }, { status: 'committed', source_id: 'imported' }),
      importItem({ id: 'copy', title: '备份', kind: 'document', paths: ['卷宗/备份.txt'],
        reference_time_ts: when }, { status: 'duplicate', source_id: 'original' }),
      importItem({ id: 'photo', title: '照片', kind: 'image', paths: ['卷宗/附件/照片.png'],
        reference_time_ts: when }, { status: 'awaiting_review', draft_id: 'photo-draft', review: true }),
    ],
  };
  await stubCase(page, sources, drafts);
  await page.route('**/source-imports', (route) => route.fulfill({ json: [batch] }));
  await page.route('**/source-imports/' + batch.id, (route) => route.fulfill({ json: batch }));
  await page.goto(casePath);
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  const inspector = page.getByRole('complementary', { name: '检查器面板' });
  const search = browser.getByRole('searchbox', { name: '搜索信源、实体或关系', exact: true });
  const documents = browser.getByRole('button', { name: '文档 2', exact: true });
  const images = browser.getByRole('button', { name: '图片 1', exact: true });
  const original = browser.getByRole('button', { name: '已有档案 T2', exact: true });
  const imported = browser.getByRole('button', { name: '会议记录 T2', exact: true });
  const photo = browser.getByRole('button', { name: '照片', exact: true });
  const dialog = page.getByRole('dialog');
  await expect(documents).toHaveAttribute('aria-expanded', 'false');
  await expect(images).toHaveAttribute('aria-expanded', 'false');
  await documents.click();
  await expect(browser.getByRole('listitem')).toHaveText(['已有档案T2', '会议记录T2']);
  await expect(photo).toHaveCount(0);
  await images.click();
  await expect(browser.getByRole('listitem')).toHaveText(['已有档案T2', '会议记录T2', '照片']);
  await expect(photo.locator('.vt-rating-badge')).toHaveCount(0);
  await expect(browser.getByText(batch.name)).toHaveCount(0);
  await expect(browser.getByRole('button', { name: /查看导入/ })).toHaveCount(0);

  await search.fill('卷宗/备份.txt');
  await expect(browser.getByRole('listitem')).toHaveText(['已有档案T2']);
  await search.press('Enter');
  await expect(original).toHaveAttribute('aria-pressed', 'true');
  await expect(inspector.getByRole('heading', { name: '已有档案' })).toBeVisible();
  await expect(inspector.locator('dt', { hasText: '相对路径' })).toHaveCount(0);
  await inspector.getByRole('button', { name: '打开导入批次', exact: true }).click();
  await expect(dialog.getByRole('region', { name: '导入回执' }).getByRole('status'))
    .toHaveText('已入图 1 · 处理中 0 · 需处理 1');
  await expect(dialog.getByText('内容重复')).toBeVisible();
  await dialog.getByRole('button', { name: '查看已有信源' }).click();
  await expect(dialog).toBeHidden();
  await expect(original).toHaveAttribute('aria-pressed', 'true');

  await search.fill('会议/记录.md');
  await imported.click();
  await expect(imported).toHaveAttribute('aria-pressed', 'true');
  await expect(inspector.getByRole('button', { name: '打开导入批次', exact: true })).toBeVisible();
  await expect(inspector.getByRole('region', { name: '详情' })).toBeVisible();
  await search.fill('其他');
  await expect(imported).toHaveCount(0);
  await expect(inspector.locator('dd', { hasText: '卷宗/会议/记录.md' })).toBeVisible();
  await expect(inspector.getByText('补充说明', { exact: true })).toBeVisible();
  const ingestionStatus = inspector.getByText('摄入状态', { exact: true }).locator('+ dd');
  await expect(ingestionStatus).toHaveText('已完成');
  await expect(inspector.getByText('1/1 块')).toHaveCount(0);
  await search.clear();
  await expect(imported).toHaveAttribute('aria-pressed', 'true');
  await expect(inspector.getByText('T2 具名', { exact: true })).toBeVisible();
  await expect(inspector.getByRole('combobox', { name: '信源等级' })).toHaveCount(0);
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(inspector).toHaveCount(0);
  await expect(browser).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: '退出预览', exact: true }).click();
  await expect(inspector.getByText('T2 具名', { exact: true })).toBeVisible();
  await expect(inspector.locator('dd', { hasText: '卷宗/会议/记录.md' })).toBeVisible();
  await expect(inspector.getByRole('button', { name: '打开导入批次', exact: true })).toBeVisible();
  for (const group of [documents, images]) {
    if (await group.getAttribute('aria-expanded') === 'false') await group.click();
  }
  await expect(photo).toBeVisible();
  await expect(original).toBeVisible();
  await expect(imported).toHaveAttribute('aria-pressed', 'true');
});

test('[F1][M2] restores a nested import receipt after switching cases and reloading', async ({ page }, testInfo) => {
  await page.clock.setFixedTime(new Date(when + 86_400_000));
  const folder = testInfo.outputPath('案卷');
  await mkdir(path.join(folder, '访谈'), { recursive: true });
  await writeFile(path.join(folder, '访谈', '记录.markdown'), '会议内容');
  await writeFile(path.join(folder, '索引.txt'), '目录');
  await writeFile(path.join(folder, '访谈', '附件.txt'), '附件内容');

  const sources: Source[] = [];
  let batch: SourceImport | undefined;
  const uploaded: string[] = [];
  const retried: string[] = [];
  let failAttachmentOnce = true;
  await stubCase(page, sources);
  const otherCase = makeCaseInfo({ id: 'empty-intake-case', name: '空案件' });
  await page.route('**/api/v1/cases', route => route.fulfill({ json: [caseInfo, otherCase] }));
  await page.route('**/api/v1/cases/' + otherCase.id + '/**', route => {
    const endpoint = new URL(route.request().url()).pathname.split('/').at(-1);
    const layout = { version: 0, positions: {} };
    if (endpoint === 'snapshot') return route.fulfill({ json: {
      schema_version: '2.1', case: otherCase, version: 0, entities: [], relations: [], reviews: [], sources: [], layout,
    } });
    if (endpoint === 'layout') return route.fulfill({ json: { ...layout, undo_decision_id: null } });
    if (endpoint === 'brief') return route.fulfill({ json: { version: 0, text: '', updated_at_ts: 0 } });
    if (endpoint === 'events') return route.fulfill({ contentType: 'text/event-stream',
      body: 'id: empty:1\nevent: hello\ndata: {"version":0}\n\n' });
    if (['sources', 'source-imports', 'image-drafts', 'decisions'].includes(endpoint ?? '')) return route.fulfill({ json: [] });
    throw new Error('Unexpected empty-case API request ' + endpoint);
  });
  await page.route('**/api/v1' + casePath + '/source-imports', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: batch ? [batch] : [] });
    expect(request.method()).toBe('POST');
    expect(request.headers()['idempotency-key']).toBeTruthy();
    const body: CreateSourceImportRequest = request.postDataJSON();
    expect(body.items.flatMap((item) => item.paths).sort()).toEqual(['案卷/索引.txt', '案卷/访谈/记录.markdown', '案卷/访谈/附件.txt']);
    expect(body.items.map(item => item.reference_time_ts)).toEqual([when, when, when]);
    batch = { id: batchId, name: body.name, created_at_ts: when,
      items: body.items.map(item => importItem(item)) };
    return route.fulfill({ status: 201, json: batch });
  });
  await page.route('**/source-imports/' + batchId, (route) => route.fulfill({ json: batch }));
  await page.route('**/source-imports/' + batchId + '/items/*/*', async (route) => {
    const [, id, action] = new URL(route.request().url()).pathname.split('/').slice(-3);
    const item = batch!.items.find((entry) => entry.id === id)!;
    if (action === 'files') {
      expect(route.request().method()).toBe('PUT');
      expect(route.request().postDataBuffer()?.toString()).toContain('name="files"');
      uploaded.push(id);
      if (item.paths[0].endsWith('/附件.txt') && failAttachmentOnce) {
        failAttachmentOnce = false;
        return route.abort('failed');
      }
      item.source_id = 'source-' + id;
      item.status = item.paths[0].endsWith('.markdown') ? 'partial' : 'committed';
      sources.push(source(item.source_id, item.title, item.status));
    } else {
      expect(action).toBe('retry');
      expect(route.request().method()).toBe('POST');
      expect(item.status).toBe('partial');
      retried.push(id);
      item.status = 'committed';
      sources.find((entry) => entry.id === item.source_id)!.status = 'committed';
    }
    return route.fulfill({ json: item });
  });

  await page.goto(casePath);
  const dock = page.getByTestId('canvas-controls');
  await dock.getByRole('button', { name: '添加', exact: true }).click();
  await dock.getByRole('button', { name: '信源', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '添加信源' });
  await dialog.locator('input[webkitdirectory]').setInputFiles(folder);
  await expect(dialog.getByRole('table', { name: '导入预览' }).getByTitle('案卷/访谈/记录.markdown', { exact: true })).toBeVisible();
  const timeLabel = '时间（America/New_York）';
  await dialog.getByRole('group', { name: '参考时间', exact: true }).getByRole('button', { name: '人工', exact: true }).click();
  await dialog.getByRole('button', { name: timeLabel, exact: true }).click();
  const picker = page.getByRole('dialog', { name: timeLabel, exact: true });
  await picker.getByRole('button', { name: '上个月' }).click();
  await picker.getByRole('button', { name: '2024-12-31' }).click();
  await picker.getByRole('button', { name: '确定' }).click();
  await dialog.getByRole('button', { name: '开始导入' }).click();
  await expect.poll(() => uploaded.length).toBe(3);
  await expect(dialog.getByRole('status')).toHaveText('已入图 1 · 处理中 0 · 需处理 2');
  await dialog.getByRole('button', { name: '关闭回执' }).click();
  const switchCase = page.getByRole('button', { name: '切换案件' });
  await switchCase.click();
  await page.getByRole('option', { name: otherCase.name }).click();
  await expect(page).toHaveURL('/cases/' + otherCase.id);
  await expect(switchCase).toHaveText(otherCase.name);
  await expect(page.getByRole('button', { name: /^导入托盘/ })).toHaveCount(0);
  await switchCase.click();
  await page.getByRole('option', { name: caseInfo.name }).click();
  await expect(page).toHaveURL(casePath);
  await expect(page.getByRole('button', { name: /^导入托盘/ })).toHaveAccessibleName(/需处理 2/);
  page.once('dialog', dialog => dialog.accept());
  await page.reload();
  await page.getByRole('button', { name: '文档 3', exact: true }).click();
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  const inspector = page.getByRole('complementary', { name: '检查器面板' });
  const attachmentTitle = batch!.items.find((item) => item.paths[0].endsWith('/附件.txt'))!.title;
  await browser.getByRole('button', { name: attachmentTitle, exact: true }).click();
  await expect(dialog.getByRole('region', { name: '导入回执' }).getByRole('status'))
    .toHaveText('已入图 1 · 处理中 0 · 需处理 2');
  await expect(dialog.getByText('请重新选择以下原路径文件')).toBeVisible();
  await dialog.getByRole('button', { name: '关闭回执' }).click();
  await expect(dialog).toBeHidden();
  const recordTitle = batch!.items.find((item) => item.paths[0].endsWith('.markdown'))!.title;
  await browser.getByRole('button', { name: `${recordTitle} T2`, exact: true }).click();
  const ingestionStatus = inspector.getByText('摄入状态', { exact: true }).locator('xpath=following-sibling::dd[1]');
  await expect(ingestionStatus).toBeVisible();
  await expect(ingestionStatus).toContainText('部分完成');
  const resume = inspector.getByRole('region', { name: '摄入错误' }).getByRole('button', { name: '继续摄入' });
  await resume.click();
  await expect.poll(() => retried).toEqual([batch!.items.find((item) => item.paths[0].endsWith('.markdown'))!.id]);
  await expect(resume).toHaveCount(0);
  await inspector.getByRole('button', { name: '打开导入批次', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await expect(dialog.getByText('请重新选择以下原路径文件')).toBeVisible();
  await dialog.locator('input[webkitdirectory]').setInputFiles(folder);
  await dialog.getByRole('button', { name: '继续上传' }).click();
  await expect(dialog.getByText('请重新选择以下原路径文件')).toHaveCount(0);
  const attachment = batch!.items.find((item) => item.paths[0].endsWith('/附件.txt'))!;
  await expect.poll(() => attachment.status).toBe('committed');
  await expect(dialog.getByRole('button', { name: '继续上传' })).toHaveCount(0);
  expect(uploaded).toHaveLength(4);
  expect(uploaded.filter((id) => id === attachment.id)).toHaveLength(2);
  expect(new Set(uploaded).size).toBe(3);
});

test('[F1][09] uploads remaining files after closing the dialog and shows tray progress in both themes', async ({ page }, testInfo) => {
  const sources: Source[] = [];
  let batch: SourceImport | undefined;
  let releaseFirst!: () => void;
  let releaseLast!: () => void;
  let releaseHealth!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const last = new Promise<void>(resolve => { releaseLast = resolve; });
  const health = new Promise<void>(resolve => { releaseHealth = resolve; });
  const active: string[] = [];
  const finished: string[] = [];
  await stubCase(page, sources);
  await page.route('**/source-imports', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: batch ? [batch] : [] });
    const body: CreateSourceImportRequest = route.request().postDataJSON();
    batch = { id: batchId, name: body.name, created_at_ts: when, items: body.items.map(item => importItem(item)) };
    return route.fulfill({ status: 201, json: batch });
  });
  await page.route('**/source-imports/' + batchId, route => route.fulfill({ json: batch }));
  await page.route('**/source-imports/' + batchId + '/items/*/files', async route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    const item = batch!.items.find(entry => entry.id === id)!;
    active.push(item.title);
    await (item.title === '补充索引' ? last : first);
    const status = item.title === '线索笔记' ? 'queued' : item.title === '异常报告' ? 'partial' : 'committed';
    item.status = status;
    item.source_id = 'from-' + item.id;
    item.error = status === 'partial' ? 'provider_timeout' : null;
    sources.push({ ...source(item.source_id, item.title, status), current_chunk: status === 'queued' ? 0 : 1,
      chunk_count: status === 'queued' ? 5 : 1, error: item.error ?? undefined });
    finished.push(item.title);
    await route.fulfill({ json: item });
  });

  try {
    await page.goto(casePath);
    const dock = page.getByTestId('canvas-controls');
    await dock.getByRole('button', { name: '添加', exact: true }).click();
    await dock.getByRole('button', { name: '信源', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '添加信源' });
    await dialog.locator('input[type=file]:not([webkitdirectory])').setInputFiles(
      ['会议纪要', '线索笔记', '异常报告', '补充索引'].map(title => ({
        name: title + '.txt', mimeType: 'text/plain', buffer: Buffer.from(title),
      })),
    );
    await dialog.getByRole('button', { name: '开始导入' }).click();
    await expect.poll(() => active.length).toBe(3);
    await dialog.getByRole('button', { name: '关闭回执' }).click();
    await expect(dialog).toBeHidden();

    const trigger = page.getByRole('button', { name: /^导入托盘/ });
    await expect(trigger).toHaveAccessibleName(/上传中 4/);
    await trigger.click();
    const tray = page.getByTestId('intake-tray');
    await expect(tray.getByRole('progressbar', { name: '上传', exact: true })).toHaveAttribute('aria-valuenow', '0');
    const originalTrigger = await trigger.elementHandle();
    await page.route('**/api/v1/health', async route => {
      await health;
      return route.fulfill({ status: 503 });
    }, { times: 1 });
    const recheck = page.waitForRequest('**/api/v1/health');
    const healthFailed = page.waitForResponse(response => response.url().endsWith('/api/v1/health') && response.status() === 503);
    await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await recheck;
    await expect(tray).toBeVisible();
    expect(await originalTrigger.evaluate(element => element.isConnected)).toBe(true);
    releaseHealth();
    await healthFailed;
    releaseFirst();
    await expect.poll(() => active).toContain('补充索引');
    await expect(trigger).toHaveAccessibleName(/上传中 1.*处理中 1.*已入图 1.*需处理 1/);
    await expect(tray.getByText('模型服务响应超时，请重试。')).toBeVisible();
    await expect(tray.getByRole('progressbar', { name: '上传', exact: true })).toHaveAttribute('aria-valuenow', '3');
    await expect(tray.getByRole('progressbar', { name: '入图', exact: true })).toHaveAttribute('aria-valuemax', '7');

    for (const [theme, label] of [['light', '浅色'], ['dark', '深色']] as const) {
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '案件设置' }).click();
      await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name: label, exact: true }).click();
      await page.keyboard.press('Escape');
      await trigger.click();
      await expect(tray).toBeVisible();
      const screenshot = testInfo.outputPath('intake-tray-' + theme + '.png');
      await page.screenshot({ path: screenshot, animations: 'disabled' });
      await testInfo.attach('intake-tray-' + theme, { path: screenshot, contentType: 'image/png' });
    }

    releaseLast();
    await expect.poll(() => finished.length).toBe(4);
    await expect(tray.getByRole('progressbar', { name: '上传', exact: true })).toHaveAttribute('aria-valuenow', '4');
    await tray.getByRole('listitem').filter({ hasText: '异常报告' }).getByRole('button', { name: '查看回执', exact: true }).click();
    await expect(dialog.getByRole('region', { name: '导入回执' })).toBeVisible();
  } finally {
    releaseHealth();
    releaseFirst();
    releaseLast();
  }
});

test('[F1][09] retries an ambiguous manifest and reopens a rejection for correction without resubmitting', async ({ page }) => {
  await stubCase(page, []);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const submissions: { body: CreateSourceImportRequest; key: string | undefined }[] = [];
  await page.route('**/source-imports', async route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: [] });
    submissions.push({ body: request.postDataJSON(), key: request.headers()['idempotency-key'] });
    if (submissions.length === 1) {
      await pending;
      return route.fulfill({ status: 502, json: { code: 'internal_error', message: 'internal manifest detail' } });
    }
    return route.fulfill({ status: 413, json: {
      code: 'invalid_state', message: 'internal manifest detail', details: { reason: 'request_too_large' },
    } });
  });

  try {
    await page.goto(casePath);
    const dock = page.getByTestId('canvas-controls');
    await dock.getByRole('button', { name: '添加', exact: true }).click();
    await dock.getByRole('button', { name: '信源', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '添加信源' });
    await dialog.locator('input[type=file]:not([webkitdirectory])').setInputFiles({
      name: '选中的笔录.txt', mimeType: 'text/plain', buffer: Buffer.from('笔录'),
    });
    await dialog.getByRole('button', { name: '开始导入' }).click();
    await expect.poll(() => submissions.length).toBe(1);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(dialog).toBeHidden();
    release();

    const trigger = page.getByRole('button', { name: /^导入托盘/ });
    await expect(trigger).toHaveAccessibleName(/需处理 1/);
    await trigger.click();
    const tray = page.getByTestId('intake-tray');
    await expect(tray.getByText('服务暂时无法处理请求，请稍后重试')).toBeVisible();
    await tray.getByRole('button', { name: '重试', exact: true }).click();
    await expect(tray.getByText('本次请求超过上传上限，请减少文件数量或压缩文件。')).toBeVisible();
    expect(submissions).toHaveLength(2);
    expect(submissions[0].key).toBeTruthy();
    expect(submissions[1]).toEqual(submissions[0]);
    await expect(tray.getByText('internal manifest detail')).toHaveCount(0);
    await expect(tray.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
    await tray.getByRole('button', { name: '返回导入' }).click();
    await expect(dialog.getByRole('button', { name: '移除 选中的笔录.txt' })).toBeVisible();
    await expect(dialog.getByText('本次请求超过上传上限，请减少文件数量或压缩文件。')).toBeVisible();
    await expect(trigger).toHaveCount(0);
    expect(submissions).toHaveLength(2);
    await dialog.getByRole('button', { name: '移除 选中的笔录.txt' }).click();
    await expect(dialog.getByRole('button', { name: '移除 选中的笔录.txt' })).toHaveCount(0);
  } finally {
    release();
  }
});

test('[F1][09] sends no raw image after local sanitization failure and opens file reselection', async ({ page }) => {
  await stubCase(page, []);
  let batch: SourceImport | undefined;
  let uploadRequests = 0;
  await page.route('**/source-imports', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: batch ? [batch] : [] });
    const body: CreateSourceImportRequest = route.request().postDataJSON();
    batch = { id: batchId, name: body.name, created_at_ts: when, items: body.items.map(item => importItem(item)) };
    return route.fulfill({ status: 201, json: batch });
  });
  await page.route('**/source-imports/' + batchId, route => route.fulfill({ json: batch }));
  await page.route('**/source-imports/' + batchId + '/items/*/files', route => {
    uploadRequests++;
    const item = batch!.items[0];
    item.status = 'queued';
    item.source_id = 'corrected-photo';
    return route.fulfill({ json: item });
  });

  await page.goto(casePath);
  const dock = page.getByTestId('canvas-controls');
  await dock.getByRole('button', { name: '添加', exact: true }).click();
  await dock.getByRole('button', { name: '信源', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '添加信源' });
  await dialog.locator('input[type=file]:not([webkitdirectory])').setInputFiles({
    name: '照片.png', mimeType: 'image/png', buffer: Buffer.from('invalid image bytes'),
  });
  await dialog.getByRole('button', { name: '开始导入' }).click();
  await dialog.getByRole('button', { name: '关闭回执' }).click();
  const trigger = page.getByRole('button', { name: /^导入托盘/ });
  await expect(trigger).toHaveAccessibleName(/需处理 1/);
  await trigger.click();
  const tray = page.getByTestId('intake-tray');
  const message = '图片安全清洗失败，已阻止上传原始文件以防泄露元数据';
  await expect(tray.getByText(message)).toBeVisible();
  await expect(tray.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await tray.getByRole('button', { name: '重新选择' }).click();
  await expect(dialog.getByRole('region', { name: '导入回执' })).toBeVisible();
  await expect(dialog.getByText(message)).toBeVisible();
  await expect(dialog.getByText('照片.png · 需重新选择')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '继续上传' })).toHaveCount(0);
  expect(uploadRequests).toBe(0);

  const png = await page.evaluate(() => document.createElement('canvas').toDataURL('image/png').split(',')[1]);
  await dialog.locator('input[type=file]:not([webkitdirectory])').setInputFiles({
    name: '照片.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64'),
  });
  await dialog.getByRole('button', { name: '继续上传' }).click();
  await expect(dialog.getByText('照片.png · 已接收')).toBeVisible();
  expect(uploadRequests).toBe(1);
});

test('[F1][09] previews a file dropped on the workbench and can dismiss the file overlay with Escape', async ({ page }) => {
  await stubCase(page, []);
  await page.route('**/source-imports', route => route.fulfill({ json: [] }));
  await page.goto(casePath);
  await expect(page.getByTestId('canvas-controls').getByRole('button', { name: '添加', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: '导入', exact: true })).toHaveCount(0);
  const dispatch = (type: string, files: boolean) => page.evaluate(({ type, files }) => {
    const dataTransfer = new DataTransfer();
    if (files) dataTransfer.items.add(new File(['正文'], '调查笔记.txt', { type: 'text/plain' }));
    else dataTransfer.setData('text/plain', '移动工作台内容');
    document.body.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
  }, { type, files });
  const overlay = page.getByRole('status').filter({ hasText: '松开以预览导入文件' });
  const dialog = page.getByRole('dialog', { name: '添加信源' });
  await dispatch('dragenter', false);
  await expect(overlay).toHaveCount(0);
  await dispatch('dragenter', true);
  await expect(overlay).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);
  await dispatch('drop', true);
  await expect(dialog).toHaveCount(0);
  await dispatch('dragenter', true);
  await dispatch('drop', true);
  await expect(dialog.getByRole('table', { name: '导入预览' }).getByText('调查笔记.txt', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '开始导入' })).toBeEnabled();
  await dialog.getByRole('button', { name: '关闭', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: '导入文件', exact: true })).toBeFocused();
});
