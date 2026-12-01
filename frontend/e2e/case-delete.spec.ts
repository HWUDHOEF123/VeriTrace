import { expect, test } from '@playwright/test';
import { toCaseSummary } from '../src/api/__tests__/fixtures';
import { caseInfo } from './liveGraph';

const target = { id: 'delete-test-case', name: '北港 · 私有案件' };
const sibling = { id: 'sibling', name: '北港 · 保留案件' };
const sample = { id: 'sample', name: '官方示例案件', is_sample: true, read_only: true };
const readOnly = { id: 'read-only', name: '只读案件', read_only: true };
const cases = [target, sibling, sample, readOnly].map(fields => toCaseSummary(caseInfo(fields)));

test('[M2][F2][08] directory deletion confirms, retains the row on failure, and removes it after 204', async ({ page }) => {
  let deleteRequests = 0;
  let listRequests = 0;
  let releaseBusy!: () => void;
  const busy = new Promise<void>(resolve => { releaseBusy = resolve; });
  const unexpectedRequests: string[] = [];

  await page.route('**/api/v1/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (method === 'GET') {
      switch (path) {
        case '/api/v1/health':
          return route.fulfill({ json: { status: 'ok', app_mode: 'live', auth_required: true } });
        case '/api/v1/auth/session':
          return route.fulfill({ json: { user: { id: 'test-owner', username: 'test-owner' } } });
        case '/api/v1/providers/llm':
          return route.fulfill({ json: { model: 'stub', thinking_levels: [], recipient_hosts: [] } });
        case '/api/v1/templates':
          return route.fulfill({ json: [] });
        case '/api/v1/cases':
          listRequests += 1;
          return route.fulfill({ json: cases });
      }
    }
    if (path === `/api/v1/cases/${target.id}` && method === 'DELETE') {
      expect(request.postData()).toBeNull();
      deleteRequests += 1;
      if (deleteRequests === 1) {
        await busy;
        return route.fulfill({ status: 409, json: { code: 'invalid_state', details: { reason: 'case_busy' } } });
      }
      if (deleteRequests === 2) {
        return route.fulfill({ status: 500, json: { code: 'invalid_state' } });
      }
      return route.fulfill({ status: 204 });
    }
    unexpectedRequests.push(`${method} ${path}`);
    return route.abort();
  });

  await page.goto('/cases');
  await expect(page.getByRole('heading', { name: '我的案件' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: '4 个案件' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^删除案件/ })).toHaveCount(2);
  for (const entry of [sample, readOnly]) {
    const link = page.getByRole('link', { name: new RegExp(entry.name) });
    await expect(link).toHaveAttribute('href', `/cases/${entry.id}`);
    await expect(page.getByRole('button', { name: `删除案件「${entry.name}」` })).toHaveCount(0);
  }

  const search = page.getByRole('searchbox', { name: '搜索案件' });
  await search.fill('北港');
  await expect(page.getByRole('status').filter({ hasText: '2 个案件' })).toBeVisible();
  const row = page.locator(`a[href="/cases/${target.id}"]`);
  const trigger = page.getByRole('button', { name: `删除案件「${target.name}」` });
  const dialog = page.getByRole('dialog', { name: '删除案件' });
  const cancel = dialog.getByRole('button', { name: '取消' });
  const confirm = dialog.getByRole('button', { name: '永久删除' });

  await test.step('[F2][09] the row stays highlighted across the link and delete button', async () => {
    const item = page.getByRole('listitem').filter({ has: row });
    await search.hover();
    const idleColor = await item.evaluate(element => getComputedStyle(element).backgroundColor);
    await row.hover();
    await expect(item).not.toHaveCSS('background-color', idleColor);
    const hoverColor = await item.evaluate(element => getComputedStyle(element).backgroundColor);
    await trigger.hover();
    await expect(item).toHaveCSS('background-color', hoverColor);
  });

  await trigger.click();
  await expect(page).toHaveURL('/cases');
  await expect(dialog.getByText(target.name, { exact: true })).toBeVisible();
  await expect(dialog).toHaveAccessibleDescription(/无法撤销/);
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(deleteRequests).toBe(0);

  await trigger.press('Enter');
  await cancel.click();
  await expect(trigger).toBeFocused();
  expect(deleteRequests).toBe(0);

  await trigger.click();
  await confirm.press('Enter');
  await expect.poll(() => deleteRequests).toBe(1);
  await expect(row).toBeVisible();
  const pending = dialog.getByRole('button', { name: '删除中…' });
  await expect(pending).toBeDisabled();
  await expect(cancel).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '关闭' })).toBeDisabled();
  await pending.press('Enter');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  expect(deleteRequests).toBe(1);

  releaseBusy();
  await expect(dialog.getByRole('alert')).toHaveText('案件正在处理信源或转录图片，请等待处理完成后重试。');
  await expect(confirm).toBeFocused();
  await confirm.click();
  await expect(dialog.getByRole('alert')).toHaveText('删除案件失败，请重试。');
  await expect(row).toBeVisible();
  await expect(cancel).toBeEnabled();
  await confirm.click();

  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('北港');
  await expect(page.getByRole('status').filter({ hasText: '1 个案件' })).toBeVisible();
  await expect(page.getByText('已删除案件', { exact: true })).toBeVisible();
  await search.clear();
  await expect(page.getByRole('status').filter({ hasText: '3 个案件' })).toBeVisible();
  for (const entry of [sibling, sample, readOnly]) {
    await expect(page.getByRole('link', { name: new RegExp(entry.name) })).toBeVisible();
  }
  await expect(page).toHaveURL('/cases');
  expect(listRequests).toBe(1);
  expect(deleteRequests).toBe(3);
  expect(unexpectedRequests).toEqual([]);
});

test('[M2][F2] fixture directory omits deletion even for rows without read-only flags', async ({ page }) => {
  await page.route('**/api/v1/cases', route => route.fulfill({ json: cases }));
  await page.goto('/cases');
  await expect(page.getByText('离线演示 · 只读', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: new RegExp(target.name) })).toBeVisible();
  await expect(page.getByRole('button', { name: /^删除案件/ })).toHaveCount(0);
});

test('[M2][F2][08] a refreshed pending row can retry deletion without opening the case', async ({ page }) => {
  const endpoint = `/api/v1/cases/${target.id}`;
  let deleteRequests = 0;
  const caseReads: string[] = [];
  await page.route('**/api/v1/health', route =>
    route.fulfill({ json: { status: 'ok', app_mode: 'live', auth_required: false } }));
  await page.route('**/api/v1/cases', route => route.fulfill({
    json: cases.map(entry => entry.id === target.id && deleteRequests > 0 ? { ...entry, deletion_pending: true } : entry),
  }));
  await page.route(url => url.pathname.startsWith(endpoint), route => {
    if (route.request().method() !== 'DELETE') {
      caseReads.push(new URL(route.request().url()).pathname);
      return route.fulfill({ status: 404, json: { code: 'not_found' } });
    }
    expect(new URL(route.request().url()).pathname).toBe(endpoint);
    expect(route.request().postData()).toBeNull();
    deleteRequests += 1;
    return deleteRequests === 1
      ? route.fulfill({ status: 500, json: { code: 'invalid_state' } })
      : route.fulfill({ status: 204 });
  });

  await page.goto('/cases');
  const row = page.getByRole('listitem').filter({ hasText: target.name });
  const trigger = row.getByRole('button', { name: `删除案件「${target.name}」` });
  const dialog = page.getByRole('dialog', { name: '删除案件' });
  const confirm = dialog.getByRole('button', { name: '永久删除' });
  await expect(row.getByRole('link')).toHaveAttribute('href', `/cases/${target.id}`);
  await trigger.click();
  await confirm.click();
  await expect(dialog.getByRole('alert')).toHaveText('删除案件失败，请重试。');

  await page.reload();
  await expect(row.getByText('待完成删除', { exact: true })).toBeVisible();
  await expect(row.getByRole('link')).toHaveCount(0);
  await expect(row.getByRole('button')).toHaveCount(1);
  await row.getByText(target.name, { exact: true }).click();
  await expect(page).toHaveURL('/cases');
  await expect(page.getByRole('link', { name: new RegExp(sibling.name) })).toBeVisible();
  await expect(page.getByRole('link', { name: new RegExp(sample.name) })).toBeVisible();

  await trigger.press('Enter');
  await expect(dialog.getByText(target.name, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  expect(deleteRequests).toBe(1);
  await confirm.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: '3 个案件' })).toBeVisible();
  expect(deleteRequests).toBe(2);
  expect(caseReads).toEqual([]);
});

test('[M2][F2][08] a terminal case event clears the open workbench and closes the stream', async ({ page }) => {
  const openCase = '/cases/scenario-a-nvidia';
  let releaseEvent!: () => void;
  const terminalEvent = new Promise<void>(resolve => { releaseEvent = resolve; });
  let streamRequests = 0;
  await page.route(url => url.pathname === `/api/v1${openCase}/events`, async route => {
    streamRequests += 1;
    await terminalEvent;
    await route.fulfill({ contentType: 'text/event-stream', body: 'id: test:1\nevent: case.deleted\ndata: {}\n\n' });
  });

  await page.goto(openCase);
  await expect(page.getByTestId('graph-canvas')).toBeVisible();
  await expect.poll(() => streamRequests).toBe(1);
  await page.clock.install();
  releaseEvent();
  await expect(page.getByText('找不到该案件', { exact: true })).toBeVisible();
  await expect(page.getByTestId('graph-canvas')).toHaveCount(0);
  await expect(page).toHaveURL(openCase);
  await page.clock.runFor(1000);
  expect(streamRequests).toBe(1);

  await page.getByRole('link', { name: '全部案件' }).click();
  await expect(page.getByRole('heading', { name: '全部案件' })).toBeVisible();
  await expect(page.locator(`a[href="${openCase}"]`)).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: '0 个案件' })).toBeVisible();
});

for (const delivery of ['event', 'reconnect'] as const) {
  test(`[08][10] pending deletion reconciles both views through ${delivery}`, async ({ page, context }) => {
    const id = target.id;
    const detail = `/cases/${id}`;
    const endpoint = `/api/v1${detail}`;
    const entry = cases[0];
    let status: 'active' | 'pending' | 'deleted' = 'active';
    let writes = 0;
    let streams = 0;
    let snapshots = 0;
    let releaseFailure!: () => void;
    const failed = new Promise<void>(resolve => { releaseFailure = resolve; });

    await context.route('**/api/v1/**', async route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === endpoint && route.request().method() === 'DELETE') {
        writes++;
        if (writes === 1) {
          status = 'pending';
          releaseFailure();
          if (delivery === 'reconnect') return route.abort('connectionreset');
          return route.fulfill({ status: 500, json: {
            code: 'invalid_state', details: { reason: 'case_deletion_pending' },
          } });
        }
        status = 'deleted';
        return route.fulfill({ status: 204 });
      }
      switch (pathname) {
        case '/api/v1/health':
          return route.fulfill({ json: { status: 'ok', app_mode: 'live', auth_required: true } });
        case '/api/v1/auth/session':
          return route.fulfill({ json: { user: { id: 'test-owner', username: 'test-owner' } } });
        case '/api/v1/providers/llm':
          return route.fulfill({ json: { model: 'stub', thinking_levels: [], recipient_hosts: [] } });
        case '/api/v1/cases':
          return route.fulfill({ json: status === 'deleted' ? [cases[1]]
            : [{ ...entry, deletion_pending: status === 'pending' }, cases[1]] });
        case endpoint + '/events': {
          streams++;
          if (status !== 'active') return route.fulfill({ status: 404, json: { code: 'not_found' } });
          await failed;
          return route.fulfill({ contentType: 'text/event-stream',
            body: 'id: test:0\nevent: hello\ndata: {"version":0,"cursor":"test:0"}\n\n' +
              (delivery === 'event' ? 'id: test:1\nevent: case.deletion_pending\ndata: {}\n\n' : ''),
          });
        }
        case endpoint + '/snapshot':
          snapshots++;
          if (status !== 'active') return route.fulfill({ status: 404, json: { code: 'not_found' } });
          return route.fulfill({ json: { schema_version: '2.1', case: entry, version: 0,
            entities: [], relations: [], reviews: [], sources: [], layout: { version: 0, positions: {} } } });
        case endpoint + '/brief':
          return route.fulfill({ json: { text: '', version: 0, updated_at_ts: 0 } });
        case endpoint + '/layout':
          return route.fulfill({ json: { version: 0, positions: {}, undo_decision_id: null } });
        default:
          return route.fulfill({ json: [] });
      }
    });

    const observer = await context.newPage();
    await observer.goto(detail);
    await expect(observer.getByTestId('graph-canvas')).toBeVisible();
    await expect.poll(() => streams).toBe(1);
    await page.goto('/cases');
    const button = page.getByRole('button', { name: `删除案件「${target.name}」` });
    const dialog = page.getByRole('dialog', { name: '删除案件' });
    await button.click();
    await dialog.getByRole('button', { name: '永久删除' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(page.getByText('已删除案件', { exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: '取消' }).click();
    const row = page.getByRole('listitem').filter({ hasText: target.name });
    await expect(row.getByText('待完成删除', { exact: true })).toBeVisible({ timeout: 4000 });
    await expect(row.getByRole('link')).toHaveCount(0);
    expect(writes).toBe(1);

    await expect(observer.getByRole('heading', { name: '待完成删除' })).toBeVisible();
    await expect(observer.getByTestId('graph-canvas')).toHaveCount(0);
    await observer.reload();
    await expect(observer.getByRole('heading', { name: '待完成删除' })).toBeVisible();
    expect(snapshots).toBe(1);
    expect(streams).toBe(delivery === 'event' ? 1 : 2);

    await button.click();
    await dialog.getByRole('button', { name: '永久删除' }).click();
    await expect(row).toHaveCount(0);
    await expect(page.getByText('已删除案件', { exact: true })).toBeVisible();
    await observer.reload();
    await expect(observer.getByRole('heading', { name: '找不到该案件' })).toBeVisible();
    expect(writes).toBe(2);
  });
}
