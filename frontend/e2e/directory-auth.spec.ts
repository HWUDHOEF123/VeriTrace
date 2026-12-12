import { expect, test, type Locator } from '@playwright/test';
import { toCaseSummary } from '../src/api/__tests__/fixtures';
import type { CaseSummary } from '../src/api/types';
import { authText } from '../src/i18n/zh-CN/auth';
import { workspace } from '../src/i18n/zh-CN/workspace';
import { UI_STORAGE_KEY } from '../src/store/persistence/preferences';
import { caseInfo } from './liveGraph';

async function contrast(locator: Locator, foreground: 'color' | 'borderTopColor' = 'color') {
  return locator.evaluate((element, property) => {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d')!;
    const rgba = (css: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = css;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data;
    };
    const luminance = ([r, g, b]: Uint8ClampedArray) => {
      const linear = (channel: number) => {
        const srgb = channel / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    };
    const ink = luminance(rgba(getComputedStyle(element)[property]));
    let surface: Element | null = element;
    while (surface) {
      const background = rgba(getComputedStyle(surface).backgroundColor);
      if (background[3] === 255) {
        const light = luminance(background);
        return (Math.max(ink, light) + 0.05) / (Math.min(ink, light) + 0.05);
      }
      surface = surface.parentElement;
    }
    throw new Error('Expected an opaque background');
  }, foreground);
}

test('[08][09] directory renders activity and sorts independently of response order', async ({ page }) => {
  const now = Date.UTC(2026, 10, 27, 10);
  const older = { ...toCaseSummary(caseInfo({ id: 'older', name: '案件 1', timezone: 'UTC' })),
    source_count: 4, open_review_count: 2, updated_at_ts: now - 2 * 3_600_000 };
  const newer = { ...toCaseSummary(caseInfo({ id: 'newer', name: '案件 2' })),
    updated_at_ts: now - 600_000 };
  const unknown = toCaseSummary(caseInfo({ id: 'unknown', name: '案件 3' }));
  await page.clock.setFixedTime(now);
  await page.route('**/api/v1/cases', route => route.fulfill({ json: [older, unknown, newer] }));
  await page.goto('/');

  const list = page.getByRole('list', { name: workspace.directory });
  const links = list.getByRole('link');
  await expect(links).toHaveText([/案件 2/, /案件 1/, /案件 3/]);
  await expect(links.nth(1)).toContainText('4 个信源 · 2 待复核 · 更新于 2小时前');
  await expect(links.nth(1).locator('time')).toHaveAttribute('datetime', '2026-11-27T08:00:00.000Z');
  await expect(links.nth(1).locator('time')).toHaveAttribute('title', /2026年11月27日.*08:00:00/);
  await expect(links.nth(2)).toContainText('0 个信源 · 0 待复核');
  await expect(links.nth(2).locator('time')).toHaveCount(0);

  await page.getByRole('combobox', { name: workspace.directorySort }).selectOption('name');
  await expect(links).toHaveText([/案件 1/, /案件 2/, /案件 3/]);
});

test('[08] directory opens with a timezone accepted by the case API', async ({ page }) => {
  const entry = toCaseSummary(caseInfo({ name: '协调世界时调查', timezone: 'Z' }));
  await page.route('**/api/v1/cases', route => route.fulfill({
    json: [{ ...entry, updated_at_ts: Date.UTC(2026, 10, 27, 8) }],
  }));
  await page.goto('/cases');
  const row = page.getByRole('link', { name: /协调世界时调查/ });
  await expect(row).toBeVisible({ timeout: 3000 });
  await expect(row.locator('time')).toHaveAttribute('title', /2026.*08:00/);
});

for (const theme of ['light', 'dark'] as const) {
  test(`[08][09] fixture directory groups the official sample in ${theme}`, async ({ page }, testInfo) => {
    await page.addInitScript(({ key, theme }) => {
      localStorage.setItem(key, JSON.stringify({ themeMode: theme }));
    }, { key: UI_STORAGE_KEY, theme });
    await page.goto('/');
    const response = await page.request.get('/api/v1/cases');
    const cases: CaseSummary[] = await response.json();
    const samples = cases.filter(entry => entry.is_sample);
    const group = page.getByTestId('sample-cases-section');
    await expect(group.getByRole('heading', { name: workspace.officialSamples })).toBeVisible();
    await expect(group.getByRole('link')).toHaveCount(samples.length);
    for (const sample of samples) {
      const link = group.locator(`a[href="/cases/${encodeURIComponent(sample.id)}"]`);
      await expect(link).toContainText(workspace.directoryActivity(sample.source_count, sample.open_review_count));
    }
    await expect(page.locator('html')).toHaveAttribute('data-workbench-theme', theme);
    await page.screenshot({ path: testInfo.outputPath(`directory-${theme}.png`) });
  });

  test(`[09] authentication states meet AA contrast in ${theme}`, async ({ page }, testInfo) => {
    await page.addInitScript(({ key, theme }) => {
      localStorage.setItem(key, JSON.stringify({ themeMode: theme }));
    }, { key: UI_STORAGE_KEY, theme });
    let healthReady = false;
    let releaseChecking!: () => void;
    const checking = new Promise<void>(resolve => { releaseChecking = resolve; });
    await page.route('**/api/v1/health', async route => {
      await checking;
      return healthReady
        ? route.fulfill({ json: { app_mode: 'live', auth_required: true, status: 'ok' } })
        : route.fulfill({ status: 503, json: { code: 'invalid_state' } });
    });
    await page.route('**/api/v1/auth/session', route => route.fulfill({ json: { user: null } }));
    await page.route('**/api/v1/auth/login', route => route.fulfill({
      status: 401, json: { code: 'unauthorized' },
    }));
    await page.goto('/');
    const status = page.getByRole('status', { name: '' }).filter({ hasText: authText.checking });
    await expect(status).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-workbench-theme', theme);
    expect(await contrast(status)).toBeGreaterThanOrEqual(4.5);

    releaseChecking();
    const alert = page.getByRole('alert');
    await expect(alert).toHaveText(authText.sessionError);
    expect(await contrast(alert)).toBeGreaterThanOrEqual(4.5);
    const retry = page.getByRole('button', { name: authText.retry });
    expect(await contrast(retry)).toBeGreaterThanOrEqual(4.5);
    healthReady = true;
    await retry.click();

    const username = page.getByLabel(authText.username, { exact: true });
    const password = page.getByLabel(authText.password, { exact: true });
    const login = page.getByRole('button', { name: authText.login, exact: true });
    await expect(login).toBeVisible();
    expect(await contrast(page.getByRole('heading', { name: authText.loginHeading }))).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(page.getByText(authText.usernameHint))).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(username)).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(username, 'borderTopColor')).toBeGreaterThanOrEqual(3);
    expect(await contrast(login)).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: testInfo.outputPath(`login-${theme}.png`) });

    await username.fill('analyst');
    await password.fill('example-password');
    await login.click();
    await expect(alert).toHaveText(authText.invalidCredentials);
    expect(await contrast(alert)).toBeGreaterThanOrEqual(4.5);

    const signUp = page.getByRole('button', { name: authText.signUpInstead });
    expect(await contrast(signUp)).toBeGreaterThanOrEqual(4.5);
    await signUp.click();
    expect(await contrast(page.getByRole('heading', { name: authText.registerHeading }))).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(page.getByRole('button', { name: authText.register }))).toBeGreaterThanOrEqual(4.5);
  });
}
