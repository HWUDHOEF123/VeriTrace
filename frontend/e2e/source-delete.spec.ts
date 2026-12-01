import { expect, test, type Page } from '@playwright/test';
import type { Source, SourceDeletionPreview, SourceImport } from '../src/api/types';
import { asOf, caseInfo as makeCaseInfo, entity, importItem, relation } from './liveGraph';

const info = makeCaseInfo({ id: 'source-delete', name: '归档核查' });
const path = '/cases/' + info.id;
const when = Date.UTC(2025, 0, 6);
function source(id: string, title: string): Source {
  return { id, title, kind: 'document', source_type: 'document', reference_time_ts: when,
    status: 'committed', current_chunk: 1, chunk_count: 1, reliability_tier: 2, synthetic: false };
}
const original = source('original', '交班记录');
const sibling = source('sibling', '归档清单');
const detail = (page: Page) => page.getByRole('complementary', { name: '检查器面板' });

async function openSource(page: Page) {
  await page.goto(path);
  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  const search = browser.getByRole('searchbox');
  await search.fill(original.title);
  await browser.getByRole('button', { name: original.title + ' T2', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: original.title })).toBeVisible();
  await search.clear();
  const documents = browser.getByRole('button', { name: '文档 2', exact: true });
  if (await documents.getAttribute('aria-expanded') === 'false') await documents.click();
  await expect(browser.getByRole('button', { name: sibling.title + ' T2', exact: true })).toBeVisible();
}

async function openSourceEditor(page: Page) {
  await detail(page).getByRole('button', { name: '编辑信源', exact: true }).click();
  return page.getByRole('dialog', { name: '编辑信源', exact: true });
}

function server(mode: 'live' | 'fixture' = 'live', sample = false) {
  const caseInfo = { ...info, read_only: sample, is_sample: sample };
  let sources = [original, sibling];
  let version = 1;
  const deleteVersions: (string | null)[] = [];
  let staleNextDelete = false;
  let previews = 0;
  let preview: SourceDeletionPreview['blocked_reason'] | 'error' = null;
  let previewVersion: number | null | 'missing' | undefined;
  let status = 200;
  let reason = '';
  let release: (() => void) | undefined;
  const exclusive = relation('exclusive', 'a', 'b', '独占关系样本');
  const snapshot = () => ({
    schema_version: '2.1', case: caseInfo, version, sources,
    entities: [entity('a', '实体样本'), entity('b', '留存实体')],
    relations: sources.includes(original) ? [exclusive] : [],
    reviews: [], layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 220, y: 0 } } },
  });
  const batch = (): SourceImport => ({ id: 'batch', name: '交接档案', created_at_ts: when,
    items: sources.map(s => importItem({ id: 'row-' + s.id, kind: 'document', paths: [s.title + '.md'], title: s.title,
      reference_time_ts: when }, { source_id: s.id, status: 'committed' })) });
  async function attach(page: Page, remote = false) {
    let sendEvent: (() => void) | undefined;
    const reads = { imports: 0, drafts: 0 };
    await page.route('**/api/v1/**', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const endpoint = url.pathname.slice('/api/v1'.length);
      switch (endpoint) {
        case '/health': return route.fulfill({ json: { status: 'ok', app_mode: mode, auth_required: false } });
        case '/providers/llm': return route.fulfill({ json: { model: 'stub', thinking_levels: [] } });
        case '/cases': return route.fulfill({ json: [caseInfo] });
        case '/templates':
        case path + '/decisions': return route.fulfill({ json: [] });
        case path + '/brief': return route.fulfill({ json: { version: 0, text: '', updated_at_ts: 0 } });
        case path + '/snapshot': return route.fulfill({ json: snapshot() });
        case path + '/layout':
          expect(req.method()).toBe('GET');
          return route.fulfill({ json: { ...snapshot().layout, undo_decision_id: null } });
        case path + '/sources': return route.fulfill({ json: sources });
        case path + '/image-drafts': reads.drafts++; return route.fulfill({ json: [] });
        case path + '/source-imports': reads.imports++; return route.fulfill({ json: [batch()] });
        case path + '/source-imports/batch': return route.fulfill({ json: batch() });
        case path + '/events': {
          if (remote) await new Promise<void>(resolve => { sendEvent = resolve; });
          return route.fulfill({ contentType: 'text/event-stream',
            body: `id: fixture:${version}\nevent: ${remote ? 'graph.changed' : 'hello'}\ndata: {"version":${version}}\n\n` });
        }
        case path + '/sources/' + original.id + '/delete-preview': {
          expect(req.method()).toBe('POST');
          previews++;
          if (preview === 'error') return route.fulfill({ status: 503, json: { code: 'invalid_state' } });
          return route.fulfill({ json: {
            can_delete: preview === null, blocked_reason: preview,
            version: previewVersion === undefined ? version : previewVersion === 'missing' ? undefined : previewVersion,
            deleted_relation_ids: ['exclusive', 'exclusive-2'], retained_relation_ids: ['shared-1', 'shared-2', 'shared-3', 'shared-4'],
            retainable_relation_ids: [], deleted_entity_ids: ['a'],
            affected_review_ids: ['review-1', 'review-2'], affected_merge_ids: ['merge'],
          } satisfies Omit<SourceDeletionPreview, 'version'> & { version?: number | null } });
        }
        case path + '/sources/' + original.id: {
          expect(req.method()).toBe('DELETE');
          const expected = url.searchParams.get('expected_version');
          deleteVersions.push(expected);
          expect(req.postDataJSON()).toEqual({ retain_relation_ids: [] });
          if (staleNextDelete) {
            staleNextDelete = false;
            version++;
          }
          if (expected !== null && expected !== String(version)) return route.fulfill({ status: 409, json: {
            code: 'stale_version', details: { current_version: version },
          } });
          if (status !== 200) return route.fulfill({ status, json: { code: status === 404 ? 'not_found' : 'invalid_state',
            message: 'Source deletion rejected', details: { reason } } });
          await new Promise<void>(resolve => { release = resolve; });
          sources = [sibling];
          return route.fulfill({ json: { version: ++version } });
        }
        default: throw new Error('Unexpected API request ' + req.method() + ' ' + endpoint);
      }
    });
    return { reads, emit: () => { expect(sendEvent).toBeDefined(); sendEvent!(); } };
  }
  return { attach, deleteVersions, deleteCount: () => deleteVersions.length, previewCount: () => previews,
    staleNextDelete: () => { staleNextDelete = true; },
    setPreviewVersion: (value: typeof previewVersion) => { previewVersion = value; }, setPreview: (value: typeof preview) => { preview = value; }, fail: (code: number, why = '') => { status = code; reason = why; },
    finish: () => { expect(release).toBeDefined(); release!(); } };
}

test('[F1][F2][F4][M2] confirms a permanent deletion and reconciles an open receipt in another window', async ({ page, context }) => {
  const api = server();
  await api.attach(page);
  const remote = await context.newPage();
  const second = await api.attach(remote, true);
  await openSource(page);
  await openSource(remote);
  await detail(remote).getByRole('button', { name: '打开导入批次' }).click();
  const receipt = remote.getByRole('region', { name: '导入回执' });
  await expect(receipt).toContainText(original.title);
  const before = { ...second.reads };
  const timeField = asOf(page);
  const time = await timeField.innerText();
  const camera = page.locator('.react-flow__viewport');
  const transform = await camera.evaluate(el => getComputedStyle(el).transform);
  await expect(detail(page).getByRole('heading', { name: /^关联关系/ })).toBeVisible();
  await expect(detail(page).getByRole('heading', { name: /^涉及实体/ })).toBeVisible();
  await expect(detail(page).getByRole('button', { name: '永久删除信源', exact: true })).toHaveCount(0);
  const editor = await openSourceEditor(page);
  const remove = editor.getByRole('button', { name: '永久删除信源', exact: true });
  const confirmation = page.getByRole('dialog', { name: '删除信源「交班记录」？' });
  expect(api.previewCount()).toBe(0);
  await remove.click();
  await expect(confirmation).toHaveAccessibleDescription(/永久删除.*关系.*实体.*无法撤销/);
  await confirmation.getByRole('button', { name: '取消' }).press('Escape');
  await expect(confirmation).toBeHidden();
  await expect(remove).toBeFocused();
  expect(api.deleteCount()).toBe(0);
  await remove.click();
  await confirmation.getByRole('button', { name: '取消' }).click();
  await expect(remove).toBeFocused();
  await remove.click();
  const submit = confirmation.getByRole('button', { name: '确认永久删除' });
  for (const [code, reason, error] of [
    [409, 'source_busy', '案件中有任务正在处理'], [409, 'unsafe_source_deletion', '当前无法安全删除'],
    [404, '', '未找到请求的资源或案件'],
  ] as const) {
    api.fail(code, reason);
    await submit.click();
    await expect(confirmation.getByRole('alert')).toContainText(error);
    await expect(detail(page).getByRole('heading', { name: original.title, exact: true, includeHidden: true })).toHaveCount(1);
    await confirmation.getByRole('button', { name: '重新核对' }).click();
    await expect(submit).toBeEnabled();
  }
  api.fail(200);
  await submit.dblclick();
  await expect(submit).toBeDisabled();
  expect(api.deleteVersions).toEqual(['1', '1', '1', '1']);
  api.finish();
  await expect(confirmation).toBeHidden();
  await expect(editor).toBeHidden();
  await expect(detail(page).getByRole('heading', { name: original.title })).toHaveCount(0);
  await expect(camera).toHaveCSS('transform', transform);
  await expect(timeField).toHaveText(time);
  await expect(receipt).toContainText(original.title);
  second.emit();
  await expect(receipt).not.toContainText(original.title);
  await expect(receipt).toContainText(sibling.title);
  await expect.poll(() => second.reads).toEqual({ imports: before.imports + 1, drafts: before.drafts + 1 });
  await receipt.getByRole('button', { name: '关闭回执' }).click();
  await expect(detail(remote).getByRole('heading', { name: original.title })).toHaveCount(0);
  await expect(remote.getByRole('button', { name: original.title + ' T2' })).toHaveCount(0);
  await expect(remote.getByRole('button', { name: sibling.title + ' T2' })).toBeVisible();
});

test('[F1][M2] blocks deletion while an impact preview is unavailable and retries on demand', async ({ page }) => {
  const api = server();
  await api.attach(page);
  await openSource(page);
  const editor = await openSourceEditor(page);
  const remove = editor.getByRole('button', { name: '永久删除信源', exact: true });
  await remove.click();
  const confirmation = page.getByRole('dialog', { name: '删除信源「交班记录」？' });
  const submit = confirmation.getByRole('button', { name: '确认永久删除' });
  const retry = confirmation.getByRole('button', { name: '重新核对' });
  const results = confirmation.getByRole('region', { name: '预计影响' });
  await expect(results).toContainText('删除关系 2 条');
  await expect(results).toContainText('保留关系 4 条');
  await expect(results).toContainText('实体样本');
  await confirmation.getByRole('button', { name: '取消' }).click();

  api.setPreview('source_busy');
  await remove.click();
  const initialPreviews = api.previewCount();
  for (const [reason, message] of [
    ['source_busy', '案件中有任务正在处理'],
    ['unsafe_source_deletion', '当前无法安全删除'],
    ['error', '无法核对删除影响'],
  ] as const) {
    if (reason !== 'source_busy') {
      api.setPreview(reason);
      await retry.click();
    }
    await expect(confirmation.getByRole('alert')).toContainText(message);
    await expect(results).toHaveCount(0);
    await expect(submit).toBeDisabled();
    expect(api.deleteCount()).toBe(0);
  }
  api.setPreview(null);
  await retry.click();
  await expect(submit).toBeEnabled();
  await expect(results).toContainText('独占关系样本');
  expect(api.previewCount() - initialPreviews).toBeGreaterThanOrEqual(3);
});

test('[F1][M2] requires a matching preview version and fresh confirmation after a stale DELETE', async ({ page }) => {
  const api = server();
  await api.attach(page);
  await openSource(page);
  const editor = await openSourceEditor(page);
  await editor.getByRole('button', { name: '永久删除信源', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: '删除信源「交班记录」？' });
  const submit = confirmation.getByRole('button', { name: '确认永久删除' });
  await expect(submit).toBeEnabled();
  api.staleNextDelete();
  await submit.dblclick();
  await expect.poll(() => api.deleteVersions).toEqual(['1']);
  await expect(confirmation.getByText(/请核对最新影响后再次确认/)).toBeVisible();
  await confirmation.getByRole('button', { name: '重新核对' }).click();
  await expect(submit).toBeEnabled();
  expect(api.previewCount()).toBeGreaterThanOrEqual(2);
  expect(api.deleteVersions).toEqual(['1']);
  await submit.click();
  await expect(submit).toBeDisabled();
  await expect.poll(() => api.deleteVersions).toEqual(['1', '2']);
  api.finish();
  await expect(confirmation).toBeHidden();
});

test('[F1][M2] withholds confirmation without a matching published preview version', async ({ page }) => {
  const api = server();
  await api.attach(page);
  await openSource(page);
  api.setPreviewVersion(null);
  const editor = await openSourceEditor(page);
  await editor.getByRole('button', { name: '永久删除信源', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: '删除信源「交班记录」？' });
  const submit = confirmation.getByRole('button', { name: '确认永久删除' });
  const retry = confirmation.getByRole('button', { name: '重新核对' });
  for (const version of [null, 'missing', 2] as const) {
    if (version !== null) {
      api.setPreviewVersion(version);
      await retry.click();
    }
    await expect(retry).toBeVisible();
    await expect(submit).toBeDisabled();
    await expect(confirmation.getByRole('region', { name: '预计影响' })).toHaveCount(0);
  }
  expect(api.deleteVersions).toEqual([]);
  api.setPreviewVersion(undefined);
  await retry.click();
  await expect(submit).toBeEnabled();
});

for (const access of ['fixture', 'sample', 'preview'] as const) {
  test(`[F1][M2] hides permanent delete in ${access}`, async ({ page }) => {
    const api = server(access === 'fixture' ? 'fixture' : 'live', access === 'sample');
    await api.attach(page);
    await openSource(page);
    const heading = detail(page).getByRole('heading', { name: original.title });
    const edit = detail(page).getByRole('button', { name: '编辑信源', exact: true });
    if (access === 'preview') {
      const browser = page.getByRole('complementary', { name: '对象浏览器' });
      await page.getByRole('button', { name: '预览', exact: true }).click();
      await expect(browser).toHaveCount(0);
      await expect(detail(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: '永久删除信源' })).toHaveCount(0);
      await page.getByRole('button', { name: '退出预览', exact: true }).click();
      await expect(heading).toBeVisible();
      await browser.getByRole('searchbox').fill(sibling.title);
      await expect(browser.getByRole('button', { name: sibling.title + ' T2', exact: true })).toBeVisible();
      const editor = await openSourceEditor(page);
      await expect(editor.getByRole('button', { name: '永久删除信源', exact: true })).toBeVisible();
    } else {
      await expect(heading).toBeVisible();
      await expect(detail(page).getByRole('tab', { name: '修改', exact: true })).toHaveCount(0);
      await expect(edit).toHaveCount(0);
      await expect(detail(page).getByRole('button', { name: '永久删除信源' })).toHaveCount(0);
    }
    expect(api.deleteCount()).toBe(0);
    expect(api.previewCount()).toBe(0);
  });
}
