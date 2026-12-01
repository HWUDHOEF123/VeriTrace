import { expect, test } from '@playwright/test';
import { toCaseSummary } from '../src/api/__tests__/fixtures';
import type { CaseBrief, CreateCaseRequest, Snapshot } from '../src/api/types';
import { caseInfo } from './liveGraph';

test('[08][F1] retries a lost create response as the same case with its initial brief', async ({ page }) => {
  const entry = caseInfo({ id: 'case-brief-retry', name: '北港调查' });
  const path = '/cases/' + entry.id;
  const text = '核对港口调度时间';
  const alice = { id: 'alice', username: '分析员甲' };
  const bob = { id: 'bob', username: '分析员乙' };
  let user: typeof alice | null = null;
  let created = false;
  let foreignReads = 0;
  let brief: CaseBrief = { text: '', version: 0, updated_at_ts: 0 };
  const creates: { body: CreateCaseRequest; key: string | null }[] = [];
  const duplicateCreates: CreateCaseRequest[] = [];
  const secondaryWrites: string[] = [];
  const snapshot: Snapshot = {
    schema_version: '2.1', case: entry, version: 0, entities: [], relations: [], reviews: [], sources: [],
    layout: { version: 0, positions: {} },
  };

  await page.route('**/api/v1/**', async route => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname.slice('/api/v1'.length);
    const method = request.method();
    if (endpoint === '/auth/login') {
      user = request.postDataJSON().username === alice.username ? alice : bob;
      return route.fulfill({ json: { user } });
    }
    if (endpoint === '/auth/logout') {
      user = null;
      return route.fulfill({ status: 204 });
    }
    if (endpoint.startsWith(path + '/') && user !== alice) {
      foreignReads += 1;
      return route.fulfill({ status: 404, json: { code: 'not_found' } });
    }
    if (endpoint === '/cases' && method === 'POST') {
      expect(user).toEqual(alice);
      const body: CreateCaseRequest = request.postDataJSON();
      const key = request.headers()['idempotency-key'] ?? null;
      creates.push({ body, key });
      if (!created) {
        created = true;
        if (body.brief) brief = { text: body.brief, version: 1, updated_at_ts: 1 };
        return route.abort('connectionreset');
      }
      if (!key || key !== creates[0].key) duplicateCreates.push(body);
      return route.fulfill({ status: 201, json: entry });
    }
    if (method !== 'GET') {
      secondaryWrites.push(`${method} ${endpoint}`);
      return route.fulfill({ status: 409, json: { code: 'invalid_state' } });
    }
    switch (endpoint) {
      case '/health':
        return route.fulfill({ json: { status: 'ok', app_mode: 'live', auth_required: true } });
      case '/auth/session':
        return route.fulfill({ json: { user } });
      case '/cases':
        return route.fulfill({ json: created && user === alice ? [toCaseSummary(entry)] : [] });
      case '/providers/llm':
        return route.fulfill({ json: { model: 'stub', thinking_levels: [], recipient_hosts: [] } });
      case path + '/snapshot':
        return route.fulfill({ json: snapshot });
      case path + '/brief':
        return route.fulfill({ json: brief });
      case path + '/layout':
        return route.fulfill({ json: { ...snapshot.layout, undo_decision_id: null } });
      case path + '/events':
        return route.fulfill({
          contentType: 'text/event-stream', body: 'id: test:1\nevent: hello\ndata: {"version":0}\n\n',
        });
      default:
        return route.fulfill({ json: [] });
    }
  });

  async function login(username: string) {
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill('fixture-only-password');
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  await page.goto('/cases');
  await login(alice.username);
  await expect(page.getByTestId('empty-cases-banner')).toBeVisible();
  await page.getByRole('button', { name: '新建案件' }).click();
  const dialog = page.getByRole('dialog', { name: '新建案件' });
  await dialog.getByLabel('案件名称').fill(entry.name);
  await dialog.getByRole('combobox', { name: '时区' }).selectOption(entry.timezone);
  await dialog.getByLabel('案件指引（可选）').fill(text);
  await dialog.getByRole('button', { name: '新建案件' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('创建案件失败，请重试。');
  await expect(page).toHaveURL('/cases');
  expect(creates).toHaveLength(1);

  await dialog.getByRole('button', { name: '新建案件' }).click();
  await expect(page).toHaveURL(path, { timeout: 3000 });
  await expect(page.getByTestId('graph-canvas')).toBeVisible();
  const savedBrief = page.getByRole('region', { name: '案件指引', exact: true });
  await expect(savedBrief).toContainText(text);
  await page.reload();
  await expect(page.getByTestId('graph-canvas')).toBeVisible();
  await expect(savedBrief).toContainText(text);

  await page.getByLabel('当前账号').click();
  await page.getByRole('button', { name: '退出登录' }).click();
  await login(bob.username);
  await expect(page.getByRole('heading', { name: '找不到该案件' })).toBeVisible();
  await expect(page.getByTestId('graph-canvas')).toHaveCount(0);
  await page.getByRole('link', { name: '我的案件' }).click();
  await expect(page.getByTestId('empty-cases-banner')).toBeVisible();
  expect(foreignReads).toBe(0);

  expect(creates).toHaveLength(2);
  expect(creates[0]).toEqual({
    body: { name: entry.name, timezone: entry.timezone, brief: text },
    key: expect.any(String),
  });
  expect(creates[0].key).not.toBe('');
  expect(creates[1]).toEqual(creates[0]);
  expect(duplicateCreates).toEqual([]);
  expect(secondaryWrites).toEqual([]);
  expect(brief).toEqual({ text, version: 1, updated_at_ts: 1 });
});
