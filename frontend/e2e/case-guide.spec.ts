import { expect, test, type Page } from '@playwright/test';
import { authText } from '../src/i18n/zh-CN/auth';
import { workspaceStorageKey } from '../src/store/persistence/preferences';
import { button, dock, endpoint, graphSnapshot, mockGraph, path } from './liveGraph';

const fixturePath = '/cases/scenario-a-nvidia';
const guide = (page: Page) => page.getByRole('complementary', { name: '新手指引' });
const guideSwitch = (page: Page) => page.getByRole('switch', { name: '新手指引' });
const next = (page: Page) => button(guide(page), '下一步');

function storedPreferences(page: Page, accountId?: string) {
  return page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '{}'), workspaceStorageKey(accountId));
}

async function enterCase(page: Page, casePath: string) {
  await page.locator(`a[href="${casePath}"]`).click();
  await expect(dock(page)).toBeVisible();
}

async function verifyStep(page: Page, title: string, progress: string, anchor: string) {
  const tip = guide(page);
  await expect(tip.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(tip.getByText(progress, { exact: true })).toBeVisible();
  const targets = page.locator(`[data-guide-target="${anchor}"][data-guide-active]`);
  await expect(targets.first()).toBeVisible();
  await expect.poll(async () => {
    const box = await tip.boundingBox();
    const viewport = page.viewportSize();
    if (!box || !viewport || box.x < 0 || box.y < 0 ||
        box.x + box.width > viewport.width || box.y + box.height > viewport.height) return false;
    for (const target of await targets.all()) {
      const rect = await target.boundingBox();
      if (!rect || !await target.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
      })) return false;
      if (box.x < rect.x + rect.width && box.x + box.width > rect.x &&
          box.y < rect.y + rect.height && box.y + box.height > rect.y) return false;
    }
    return true;
  }).toBe(true);
}

test('[09][F1][F2][F3][F6] walks all six writable steps by default and stays dismissed after graph refresh', async ({ page }) => {
  const empty = graphSnapshot();
  empty.entities = [];
  empty.layout.positions = {};
  await mockGraph(page, empty);
  let releaseUpdate!: () => void;
  const update = new Promise<void>(resolve => { releaseUpdate = resolve; });
  await page.route(`**${endpoint}/events`, async route => {
    await update;
    await route.fulfill({ contentType: 'text/event-stream',
      body: 'id: mock:2\nevent: graph.changed\ndata: {"version":2}\n\n' });
  });

  await page.goto('/cases');
  await expect(guideSwitch(page)).toBeChecked();
  await enterCase(page, path);
  for (const [index, [title, anchor]] of [
    ['添加信源', 'add'], ['浏览对象', 'browse'], ['操作画布', 'canvas'], ['筛选与排版', 'filter'],
    ['事件时间轴', 'timeline'], ['详情与提问', 'detail'],
  ].entries()) {
    await verifyStep(page, title, `${index + 1}/6`, anchor);
    if (index < 5) await next(page).click();
  }
  await expect(guide(page)).toContainText('AI 分析');
  await button(guide(page), '完成').click();
  await expect(guide(page)).toHaveCount(0);
  await expect(page.getByTestId('rail-detail-toggle')).toBeFocused();
  expect(await storedPreferences(page)).not.toHaveProperty('caseGuideEnabled');

  empty.version = 2;
  empty.case.name = '已更新的码头调查';
  releaseUpdate();
  await expect(button(page, '切换案件')).toHaveText('已更新的码头调查');
  await expect(guide(page)).toHaveCount(0);

  await page.getByRole('link', { name: '全部案件' }).click();
  await expect(guideSwitch(page)).toBeChecked();
  await enterCase(page, path);
  await verifyStep(page, '添加信源', '1/6', 'add');
});

test('[09][F1] the guide clears for the real add menu and opens intake without submitting', async ({ page }) => {
  await mockGraph(page, graphSnapshot());
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto(path);
  await verifyStep(page, '添加信源', '1/6', 'add');
  const add = button(dock(page), '添加');
  await add.click();
  await expect(guide(page)).toHaveCount(0);
  await expect(add).toHaveAttribute('aria-expanded', 'true');
  await button(dock(page).getByRole('group', { name: '添加', exact: true }), '信源').click();
  const intake = page.getByRole('dialog', { name: '添加信源' });
  await expect(intake).toBeVisible();
  await expect(intake.getByText('粘贴文本', { exact: true })).toBeVisible();
  await expect(intake.getByText('网页链接', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(intake).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(guide(page)).toHaveCount(0);
});

test('[09][F2][F3] positions five fixture tips at 360 px and resets only on a fresh visit', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const writes: string[] = [];
  page.on('request', request => {
    if (request.url().includes('/api/v1/') && request.method() !== 'GET') writes.push(request.url());
  });
  await page.goto(fixturePath);
  const browserToggle = page.locator('[data-guide-target="browse"] button');
  await expect(browserToggle).toHaveAttribute('aria-expanded', 'false');
  for (const [index, [title, anchor]] of [
    ['浏览对象', 'browse'], ['操作画布', 'canvas'], ['筛选与排版', 'filter'], ['事件时间轴', 'timeline'], ['详情', 'detail'],
  ].entries()) {
    await verifyStep(page, title, `${index + 1}/5`, anchor);
    if (anchor === 'canvas') {
      const copy = guide(page).getByText('手型模式下，拖动空白处可平移画布，点击实体或关系线可查看详情。用箭头可框选多个实体。');
      await expect(copy).toBeVisible();
      expect(await copy.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    }
    if (index < 4) await next(page).click();
  }
  await expect(guide(page)).not.toContainText('AI 分析');
  await expect(page.getByTestId('rail-analysis-toggle')).toHaveCount(0);
  await button(guide(page), '完成').press('Escape');
  await expect(guide(page)).toHaveCount(0);
  await expect(page.getByTestId('rail-detail-toggle')).toBeFocused();

  const directory = page.getByRole('link', { name: '全部案件' });
  await directory.click();
  await expect(guideSwitch(page)).toBeChecked();
  await enterCase(page, fixturePath);
  await verifyStep(page, '浏览对象', '1/5', 'browse');
  await button(guide(page), '关闭新手指引').click();
  await expect(guide(page)).toHaveCount(0);
  await expect(browserToggle).toBeFocused();
  await page.reload();
  await verifyStep(page, '浏览对象', '1/5', 'browse');
  await button(page, '案件设置').click();
  const settings = page.getByRole('dialog', { name: '案件设置' });
  await expect(settings).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await verifyStep(page, '浏览对象', '1/5', 'browse');
  await next(page).click();
  await verifyStep(page, '操作画布', '2/5', 'canvas');
  await button(page, '预览').click();
  await expect(guide(page)).toHaveCount(0);
  await button(page, '退出预览').click();
  await expect(dock(page)).toBeVisible();
  await expect(guide(page)).toHaveCount(0);
  expect(await storedPreferences(page)).not.toHaveProperty('caseGuideEnabled');
  expect(writes).toEqual([]);
});

test('[09][F6] read-only live samples skip intake and point to the available analysis tool', async ({ page }) => {
  const sample = graphSnapshot();
  sample.case = { ...sample.case, is_sample: true, read_only: true };
  await mockGraph(page, sample);
  await page.goto(path);
  await verifyStep(page, '浏览对象', '1/5', 'browse');
  for (let i = 0; i < 4; i++) await next(page).click();
  await verifyStep(page, '详情与提问', '5/5', 'detail');
  await expect(guide(page)).toContainText('AI 分析');
  await expect(page.getByTestId('rail-analysis-toggle')).toBeVisible();
  await expect(button(dock(page), '添加')).toHaveCount(0);
});

test('[09] persists opt-out across navigation, reload and login until the same account re-enables it', async ({ page }) => {
  await mockGraph(page, graphSnapshot());
  let user: { id: string; username: string } | null = null;
  await page.route('**/api/v1/health', route => route.fulfill({
    json: { status: 'ok', app_mode: 'live', auth_required: true },
  }));
  await page.route('**/api/v1/auth/session', route => route.fulfill({ json: { user } }));
  await page.route('**/api/v1/auth/login', route => {
    const { username } = route.request().postDataJSON();
    user = { id: username, username };
    return route.fulfill({ json: { user } });
  });
  await page.route('**/api/v1/auth/logout', route => {
    user = null;
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/v1/auth/quota', route => route.fulfill({ json: { unlimited: true } }));

  async function login(username: string) {
    await page.getByLabel(authText.username, { exact: true }).fill(username);
    await page.getByLabel(authText.password, { exact: true }).fill('fixture-password');
    await button(page, authText.login).click();
    await expect(guideSwitch(page)).toBeVisible();
  }

  async function logout() {
    await page.getByLabel('当前账号').click();
    await button(page, '退出登录').click();
  }

  await page.goto('/cases');
  await login('alice');
  await expect(guideSwitch(page)).toBeChecked();
  await guideSwitch(page).uncheck();
  expect(await storedPreferences(page, 'alice')).toMatchObject({ caseGuideEnabled: false });
  await enterCase(page, path);
  await expect(guide(page)).toHaveCount(0);
  await page.reload();
  await expect(dock(page)).toBeVisible();
  await expect(guide(page)).toHaveCount(0);
  const directory = page.getByRole('link', { name: '我的案件' });
  await directory.click();
  await expect(guideSwitch(page)).not.toBeChecked();
  await logout();

  await login('bob');
  await expect(guideSwitch(page)).toBeChecked();
  await enterCase(page, path);
  await verifyStep(page, '添加信源', '1/6', 'add');
  await button(guide(page), '关闭新手指引').click();
  expect(await storedPreferences(page, 'bob')).not.toHaveProperty('caseGuideEnabled');
  await directory.click();
  await logout();

  await login('alice');
  await expect(guideSwitch(page)).not.toBeChecked();
  expect(await storedPreferences(page, 'alice')).toMatchObject({ caseGuideEnabled: false });
  await guideSwitch(page).check();
  await enterCase(page, path);
  await verifyStep(page, '添加信源', '1/6', 'add');
  await button(guide(page), '关闭新手指引').press('Escape');
  await expect(guide(page)).toHaveCount(0);
  expect(await storedPreferences(page, 'alice')).toMatchObject({ caseGuideEnabled: true });
});
