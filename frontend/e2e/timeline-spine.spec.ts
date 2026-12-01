import { expect, test, type Locator, type Page } from '@playwright/test';
import type { Snapshot } from '../src/api/types';
import { formatCaseTime } from '../src/engine/time/format';
import { UI_STORAGE_KEY } from '../src/store/workbenchStore';
import { asOf } from './liveGraph';

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error('Expected a visible canvas element');
  return rect;
}

const canvas = (page: Page) => page.getByTestId('graph-canvas');
const stage = (page: Page) => canvas(page).locator('.vt-canvas-stage');
const spine = (page: Page) => page.locator('.vt-timeline-spine');
const toggle = (page: Page) => spine(page).getByTestId('timeline-drawer-toggle');
const slider = (page: Page) => spine(page).getByTestId('timeline-slider');
const mini = (page: Page) => spine(page).getByTestId('timeline-mini-track');

async function openFixture(page: Page) {
  const events = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/events'));
  await page.goto('/cases/scenario-a-nvidia');
  await events;
  await expect(slider(page)).toBeEnabled();
  await expect(stage(page).locator('.react-flow__node').first()).toBeVisible();
}

async function expectDocked(page: Page) {
  const [graph, column, viewport, timeline] = await Promise.all([
    box(canvas(page)), box(canvas(page).locator('..')), box(stage(page)), box(spine(page)),
  ]);
  await expect(canvas(page).locator('.vt-timeline-spine')).toHaveCount(0);
  expect(timeline.x).toBeCloseTo(column.x, 1);
  expect(timeline.width).toBeCloseTo(column.width, 1);
  expect(timeline.y).toBeCloseTo(graph.y + graph.height, 1);
  expect(timeline.y - viewport.y - viewport.height).toBeCloseTo(viewport.x - graph.x, 1);
  expect(timeline.y + timeline.height).toBeCloseTo(column.y + column.height, 1);
}

test.use({ reducedMotion: 'reduce' });

test('[F3][09] docks a single-row spine and scrubs with clicks and captured drags', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await openFixture(page);

  await expectDocked(page);
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(spine(page)).toHaveCSS('height', '40px');
  await expect(mini(page)).toHaveCSS('height', '26px');
  await expect(mini(page).locator('.vt-timeline-mini-bar')).toHaveCount(40);
  await expect(spine(page).getByTestId('timeline-slider')).toHaveCount(1);
  await expect(page.getByTestId('timeline-counts')).toHaveCount(0);
  const tools = await box(page.getByTestId('canvas-controls'));
  const viewport = await box(stage(page));
  expect(viewport.y + viewport.height - tools.y - tools.height).toBeCloseTo(10, 1);
  expect(tools.x + tools.width / 2).toBeCloseTo(viewport.x + viewport.width / 2, 1);

  const requests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url());
  });
  const originalDate = await asOf(page).innerText();
  const end = await slider(page).inputValue();
  const rect = await box(slider(page));
  await slider(page).click({ position: { x: rect.width * .2, y: rect.height / 2 } });
  await expect(asOf(page)).not.toHaveText(originalDate);
  const start = Number(await slider(page).inputValue());
  const y = rect.y + rect.height / 2;
  await page.mouse.move(rect.x + rect.width * .2, y);
  await page.mouse.down();
  try {
    await page.mouse.move(rect.x + rect.width * .85, y - 30, { steps: 5 });
    await expect.poll(async () => Number(await slider(page).inputValue())).toBeGreaterThan(start);
  } finally {
    await page.mouse.up();
  }
  await spine(page).getByRole('button', { name: '跳至末尾', exact: true }).click();
  await expect(slider(page)).toHaveValue(end);
  await expect(asOf(page)).toHaveText(originalDate);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

test('[F3][09] opens the full timeline by button or T without changing the graph camera', async ({ page }) => {
  await openFixture(page);
  const viewport = stage(page).locator('.react-flow__viewport');
  const readCamera = () => viewport.evaluate(el => getComputedStyle(el).transform);
  const initialCamera = await readCamera();
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await expect.poll(readCamera).not.toBe(initialCamera);
  const camera = await readCamera();
  const time = await slider(page).inputValue();
  const scale = spine(page).getByTestId('timeline-scale-toggle');
  const range = spine(page).getByTestId('timeline-range-trigger');

  await expect(toggle(page)).toHaveAttribute('aria-keyshortcuts', 'T');
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle(page).locator('svg.lucide-chevron-down')).toHaveCount(1);
  await expect(mini(page)).toHaveCount(0);
  await expect(spine(page).getByTestId('timeline-slider')).toHaveCount(1);
  await expect(slider(page)).toHaveValue(time);
  await expect(page.getByTestId(/^histogram-bucket-\d+$/)).toHaveCount(40);
  await expect(page.getByTestId('timeline-ticks')).toBeVisible();
  await expect(page.getByTestId('timeline-counts')).toContainText('实体');
  await expectDocked(page);
  await expect(viewport).toHaveCSS('transform', camera);
  await page.getByTestId('histogram-bucket-10').hover();
  await expect(page.getByTestId('timeline-bucket-popover')).toBeInViewport({ ratio: 1 });

  await scale.click();
  await expect(scale).toHaveText('正常时间');
  await range.click();
  const [triggerBox, popupBox] = await Promise.all([box(range), box(page.getByTestId('timeline-range-popover'))]);
  expect(popupBox.y + popupBox.height).toBeLessThan(triggerBox.y);
  await page.keyboard.press('Escape');

  await page.keyboard.press('Control+t');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  const search = page.getByRole('searchbox');
  await search.press('t');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await search.fill('');
  await toggle(page).focus();
  await page.keyboard.press('t');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle(page).locator('svg.lucide-chevron-up')).toHaveCount(1);
  await expect(mini(page)).toBeVisible();
  await expect(scale).toHaveText('正常时间');
  await expect(slider(page)).toHaveValue(time);
  await expect(viewport).toHaveCSS('transform', camera);
});

test('[F3][09] auto-collapses across 400px height and gives narrow layouts keyboard scrubbing', async ({ page }) => {
  await openFixture(page);
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await page.setViewportSize({ width: 1440, height: 420 });
  expect((await box(stage(page))).height).toBeLessThan(400);
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await toggle(page).click();

  await page.setViewportSize({ width: 390, height: 710 });
  expect((await box(spine(page))).width).toBeLessThan(400);
  await expect(spine(page)).toHaveCSS('height', '40px');
  expect((await box(mini(page))).width).toBeGreaterThanOrEqual(120);
  await expect(spine(page).getByRole('button', { name: '上一步', exact: true })).toBeVisible();
  await expect(spine(page).getByRole('button', { name: '下一步', exact: true })).toBeVisible();
  await expect(spine(page).getByRole('button', { name: '跳至开头', exact: true })).toBeHidden();
  await expect(spine(page).getByRole('button', { name: '播放', exact: true })).toBeInViewport();
  await expect(asOf(page)).toBeInViewport();
  await expect(spine(page).getByTestId('timeline-scale-toggle')).toBeHidden();
  await expect(spine(page).getByTestId('timeline-range-trigger')).toBeHidden();
  const fullMin = (await slider(page).getAttribute('min'))!;
  const fullMax = (await slider(page).getAttribute('max'))!;
  const more = spine(page).getByRole('button', { name: '更多时间轴选项' });
  await more.click();
  await expect(spine(page).getByRole('radio', { name: '事件时间' })).toBeVisible();
  await expect(spine(page).getByRole('button', { name: '密集期', exact: true })).toHaveCount(0);
  const range = spine(page).getByRole('button', { name: '起止范围' });
  const reset = spine(page).getByRole('button', { name: '恢复全案' });
  await expect(range).toBeVisible();
  await expect(reset).toHaveCount(0);
  await range.press('Enter');
  const settings = page.getByTestId('timeline-range-popover');
  await expect(settings.getByRole('button', { name: '开始时间' })).toBeVisible();
  await expect(settings.getByRole('button', { name: '结束时间' })).toBeVisible();
  await settings.getByRole('button', { name: '+1天', exact: true }).click();
  await settings.getByRole('button', { name: '应用范围' }).click();
  await expect(slider(page)).toHaveAttribute('min', fullMin);
  await expect(slider(page)).toHaveAttribute('max', String(Number(fullMin) + 86_400_000));
  await expect(asOf(page)).toBeInViewport();
  await expect(more.locator('..')).toHaveAttribute('data-range-active', 'true');
  await more.click();
  await expect(reset).toBeVisible();
  const currentDate = await asOf(page).innerText();
  await reset.press('Space');
  await expect(more.locator('..')).toHaveAttribute('data-range-active', 'false');
  await expect(slider(page)).toHaveAttribute('min', fullMin);
  await expect(slider(page)).toHaveAttribute('max', fullMax);
  await expect(asOf(page)).toHaveText(currentDate);
  await slider(page).focus();
  await expect(mini(page)).toHaveCSS('height', '26px');
  await expect(slider(page)).toBeInViewport({ ratio: 1 });
  await slider(page).press('Home');
  await expect(slider(page)).toHaveValue((await slider(page).getAttribute('min'))!);
  await toggle(page).focus();
  expect((await box(mini(page))).width).toBeGreaterThanOrEqual(120);

  await page.setViewportSize({ width: 299, height: 710 });
  await expect(mini(page)).toBeHidden();
  await expect(asOf(page)).toBeVisible();
});

test('[F3][09] fits the preview graph above the same full-width spine', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1050 });
  await openFixture(page);
  const working = await box(spine(page));
  const range = spine(page).getByTestId('timeline-range-trigger');
  await range.click();
  const settings = page.getByTestId('timeline-range-popover');
  await settings.getByRole('button', { name: '+1年', exact: true }).click();
  await settings.getByRole('button', { name: '应用范围' }).click();
  const rangeMin = (await slider(page).getAttribute('min'))!;
  const rangeMax = (await slider(page).getAttribute('max'))!;
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(range).toHaveAttribute('data-active', 'true');
  await expect(slider(page)).toHaveAttribute('min', rangeMin);
  await expect(slider(page)).toHaveAttribute('max', rangeMax);
  await expect(page.getByTestId('canvas-controls')).toHaveCount(0);
  await expectDocked(page);
  expect((await box(spine(page))).width).toBeGreaterThan(working.width);
  await expect.poll(() => stage(page).evaluate(el => {
    const viewport = el.getBoundingClientRect();
    const nodes = Array.from(el.querySelectorAll('.react-flow__node'));
    return nodes.length > 0 && nodes.every(node => {
      const bounds = node.getBoundingClientRect();
      return bounds.left >= viewport.left && bounds.right <= viewport.right &&
        bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
    });
  })).toBe(true);
  await page.keyboard.press('T');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expectDocked(page);
  await expect(slider(page)).toBeVisible();
  await page.getByRole('button', { name: '退出预览', exact: true }).click();
  await expect(range).toHaveAttribute('data-active', 'true');
  await expect(slider(page)).toHaveAttribute('min', rangeMin);
  await expect(slider(page)).toHaveAttribute('max', rangeMax);
});


test('[F3][09] keeps a draggable 120px density track at 1100×800 with both sidebars open', async ({ page }) => {
  await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({
    leftPanelOpen: true, rightPanelOpen: true,
  })), UI_STORAGE_KEY);
  await page.setViewportSize({ width: 1100, height: 800 });
  await openFixture(page);
  await expect(page.getByRole('complementary', { name: '对象浏览器', exact: true })).toBeVisible();
  await expect(page.getByRole('complementary', { name: '检查器面板', exact: true })).toBeVisible();
  const rect = await box(mini(page));
  expect(rect.width).toBeGreaterThanOrEqual(120);
  await expect(mini(page)).toBeInViewport({ ratio: 1 });
  await expect(spine(page).getByRole('button', { name: '更多时间轴选项' })).toBeVisible();
  const y = rect.y + rect.height / 2;
  await page.mouse.move(rect.x + rect.width * .2, y);
  await page.mouse.down();
  try {
    const from = Number(await slider(page).inputValue());
    await page.mouse.move(rect.x + rect.width * .8, y, { steps: 5 });
    await expect.poll(async () => Number(await slider(page).inputValue())).toBeGreaterThan(from);
  } finally {
    await page.mouse.up();
  }
});

test('[F3][09] applies, edits and resets a manual range and jumps to milestones', async ({ page }) => {
  await openFixture(page);
  const response = await page.request.get('/api/v1/cases/scenario-a-nvidia/snapshot');
  expect(response.ok()).toBe(true);
  const snapshot: Snapshot = await response.json();
  const timeline = snapshot.timeline!;
  expect(Object.keys(timeline).sort()).toEqual(['max_ts', 'milestones', 'min_ts']);
  await expect(spine(page).getByRole('button', { name: '密集期', exact: true })).toHaveCount(0);
  const range = spine(page).getByTestId('timeline-range-trigger');
  const reset = spine(page).getByTestId('timeline-range-reset');
  const fullMin = (await slider(page).getAttribute('min'))!;
  const fullMax = (await slider(page).getAttribute('max'))!;
  await expect(asOf(page)).toBeVisible();
  await expect(range).toHaveText('');
  await expect(range).not.toHaveAttribute('data-active', 'true');
  await expect(reset).toHaveCount(0);

  await range.click();
  const settings = page.getByTestId('timeline-range-popover');
  await expect(settings.getByRole('button', { name: '开始时间' })).toBeVisible();
  await expect(settings.getByRole('button', { name: '结束时间' })).toBeVisible();
  await settings.getByRole('button', { name: '+1年', exact: true }).click();
  await settings.getByRole('button', { name: '应用范围' }).click();
  await expect(range).toBeFocused();
  await expect(range).toHaveAttribute('data-active', 'true');
  await expect(slider(page)).toHaveAttribute('min', fullMin);
  await expect(slider(page)).not.toHaveAttribute('max', fullMax);
  const previousEnd = Number(await slider(page).getAttribute('max'));

  await range.click();
  await settings.getByRole('button', { name: '+1天', exact: true }).click();
  await settings.getByRole('button', { name: '应用范围' }).click();
  await expect(slider(page)).toHaveAttribute('min', fullMin);
  await expect(slider(page)).toHaveAttribute('max', String(Number(fullMin) + 86_400_000));
  expect(Number(await slider(page).getAttribute('max'))).toBeLessThan(previousEnd);
  await expect(range).toHaveAttribute('data-active', 'true');
  await expect(reset).toBeVisible();
  const currentDate = await asOf(page).innerText();
  await reset.click();
  await expect(range).toBeFocused();
  await expect(range).not.toHaveAttribute('data-active', 'true');
  await expect(slider(page)).toHaveAttribute('min', fullMin);
  await expect(slider(page)).toHaveAttribute('max', fullMax);
  await expect(asOf(page)).toHaveText(currentDate);
  await slider(page).press('End');
  await toggle(page).click();
  const expected = timeline.milestones.find(mark => mark.ts < timeline.max_ts!)!;
  const selector = '[data-milestone="' + expected.kind + '-' + expected.ts + '"]';
  const marker = spine(page).getByTestId('timeline-signal-lane').locator(selector);
  await expect(marker).toBeVisible();
  await marker.focus();
  await expect(page.getByRole('tooltip')).toHaveText((await marker.getAttribute('aria-label'))!);
  await marker.click();
  await expect(asOf(page)).toHaveAccessibleDescription(
    new RegExp(formatCaseTime(expected.ts, snapshot.case.timezone)),
  );
});

test('[09] suppresses the spine height transition under reduced motion', async ({ page }) => {
  await openFixture(page);
  const drawer = spine(page).locator('.vt-timeline-drawer');
  await expect(drawer).toHaveCSS('transition-duration', '0s');
  await toggle(page).click();
  await expect(drawer).toHaveCSS('height', '108px');
  expect(await drawer.evaluate(element => element.getAnimations().length)).toBe(0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(drawer).toHaveCSS('transition-duration', '0.12s');
});
