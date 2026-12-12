import { expect, test, type Page, type Route } from '@playwright/test';
import { authText } from '../src/i18n/zh-CN/auth';
import { introText } from '../src/i18n/zh-CN/intro';
import { workspace } from '../src/i18n/zh-CN/workspace';
import { UI_STORAGE_KEY } from '../src/store/persistence/preferences';

async function guest(page: Page) {
  await page.route('**/api/v1/health', route => route.fulfill({
    json: { app_mode: 'live', auth_required: true, status: 'ok' },
  }));
  await page.route('**/api/v1/auth/session', route => route.fulfill({ json: { user: null } }));
  await page.route('**/media/*.webp', route => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"/>',
  }));
  await page.goto('/');
  return page.getByRole('button', { name: /观看产品演示/ });
}

async function holdMediaRequests(page: Page) {
  const requests: Route[] = [];
  await page.route('**/*.mp4', route => { requests.push(route); });
  return requests;
}

test('[09] guest loads video on demand, retries failure and preserves credentials across dismissal', async ({ page }) => {
  const requests = await holdMediaRequests(page);
  const watch = await guest(page);
  await expect(page.getByText(introText.headline)).toBeVisible();
  await expect(page.getByText(introText.description)).toBeVisible();
  await expect(watch.locator('img')).toHaveJSProperty('currentSrc', new URL('/media/veritrace-lk99-v1.webp', page.url()).href);
  await expect(watch).toContainText('02:11');
  await expect(watch).toContainText(introText.caseTitle);
  const username = page.getByLabel(authText.username, { exact: true });
  const password = page.getByLabel(authText.password, { exact: true });
  await username.fill('analyst');
  await password.fill('example-password');
  await expect(page.locator('video')).toHaveCount(0);
  expect(requests).toHaveLength(0);

  await watch.press('Enter');
  const dialog = page.getByRole('dialog', { name: introText.playerTitle });
  const close = dialog.getByRole('button', { name: introText.close });
  await expect(close).toBeFocused();
  await expect.poll(() => requests.length).toBe(1);
  expect(new URL(requests[0].request().url()).pathname).toBe('/media/veritrace-lk99-v1.mp4');
  await requests[0].fulfill({ status: 503 });
  await expect(dialog.getByRole('alert')).toHaveText(introText.failed);
  await dialog.getByRole('button', { name: introText.retry }).click();
  await expect.poll(() => requests.length).toBe(2);
  const video = dialog.locator('video');
  await expect(video).toHaveJSProperty('controls', true);
  await expect(video).toHaveJSProperty('playsInline', true);
  await expect(video).toHaveJSProperty('paused', false);
  const playing = await video.elementHandle();
  await dialog.click({ position: { x: 8, y: 8 } });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(watch).toBeFocused();
  await expect(page.locator('video')).toHaveCount(0);
  expect(await playing!.evaluate(element => [element.getAttribute('src'), (element as HTMLVideoElement).paused]))
    .toEqual([null, true]);
  await watch.click();
  await expect.poll(() => requests.length).toBe(3);
  await close.click();
  await expect(watch).toBeFocused();
  await expect(username).toHaveValue('analyst');
  await expect(password).toHaveValue('example-password');
});

for (const [width, height] of [[360, 800], [390, 844]]) {
  test(`[09] compact ${width}px entry keeps sign-in visible and preserves registration across rotation`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({ themeMode: 'system' })), UI_STORAGE_KEY);
    const requests = await holdMediaRequests(page);
    const watch = await guest(page);
    await expect(watch).toBeInViewport({ ratio: 1 });
    await expect(page.locator('html')).toHaveAttribute('data-workbench-theme', 'dark');
    await expect(page.getByText(introText.headline)).toBeHidden();
    await expect(page.getByText(introText.description)).toBeHidden();
    await expect(watch.locator('img')).toHaveJSProperty('currentSrc', new URL('/media/veritrace-lk99-v1-small.webp', page.url()).href);
    await expect(page.getByRole('button', { name: authText.login, exact: true })).toBeInViewport({ ratio: 1 });
    const register = page.getByRole('button', { name: authText.signUpInstead });
    await expect(register).toBeInViewport({ ratio: 1 });
    await register.click();
    const invite = page.getByLabel(authText.inviteCode);
    await invite.fill('optional-code');
    expect(requests).toHaveLength(0);
    await watch.click();
    const dialog = page.getByRole('dialog', { name: introText.playerTitle });
    await expect(dialog.locator('video')).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: height, height: width });
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole('button', { name: introText.close })).toBeInViewport({ ratio: 1 });
    await page.mouse.click(4, 4);
    await expect(watch).toBeFocused();
    await expect(invite).toHaveValue('optional-code');
    await page.getByRole('button', { name: authText.signInInstead }).click();
    await expect(page.getByRole('heading', { name: authText.loginHeading })).toBeVisible();
  });
}

for (const mode of ['live', 'fixture']) {
  test(`[09] ${mode} official sample action preserves the filtered directory and case link`, async ({ page }) => {
    if (mode === 'live') {
      await page.route('**/api/v1/health', route => route.fulfill({
        json: { app_mode: 'live', auth_required: false, status: 'ok' },
      }));
    }
    const requests = await holdMediaRequests(page);
    await page.goto('/cases');
    const search = page.getByRole('searchbox', { name: workspace.directorySearch });
    await search.fill('scenario-b-lk99');
    const samples = page.getByRole('region', { name: workspace.officialSamples });
    const watch = samples.getByRole('button', { name: '观看产品演示 · 02:11' });
    await expect(samples.getByRole('link')).toHaveAttribute('href', '/cases/scenario-b-lk99');
    await expect(watch).toBeVisible();
    expect(requests).toHaveLength(0);
    await watch.click();
    await expect(page.getByRole('dialog', { name: introText.playerTitle }).locator('video')).toBeVisible();
    await expect.poll(() => requests.length).toBe(1);
    await page.keyboard.press('Escape');
    await expect(watch).toBeFocused();
    await expect(search).toHaveValue('scenario-b-lk99');
    await expect(page).toHaveURL(/\/cases$/);
    await expect(samples.getByRole('link')).toHaveAttribute('href', '/cases/scenario-b-lk99');
  });
}
