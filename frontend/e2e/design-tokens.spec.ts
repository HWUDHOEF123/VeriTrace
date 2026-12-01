import { expect, test, type Locator } from '@playwright/test';
import { mockAgent } from '../src/analysis/__tests__/mockAgent';
import { UI_STORAGE_KEY } from '../src/store/workbenchStore';
import { button, detail, dock, endpoint, graphSnapshot, mockGraph, path, relation, start } from './liveGraph';

const caseUrl = '/cases/scenario-a-nvidia';

for (const [theme, selected, link, hover, surface] of [
  ['light', 'rgb(236, 238, 242)', 'rgb(29, 78, 216)', 'rgb(238, 240, 243)', 'rgb(250, 250, 251)'],
  ['dark', 'rgb(38, 44, 55)', 'rgb(96, 165, 250)', 'rgb(42, 48, 60)', 'rgb(23, 26, 32)'],
]) {
  test(`[F2][F3][F4][F6][09] keeps exclusive choice cues in ${theme}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(({ key, themeMode }) => localStorage.setItem(key, JSON.stringify({ workbenchTheme: themeMode })),
      { key: UI_STORAGE_KEY, themeMode: theme });
    const snapshot = graphSnapshot();
    const later = start + 86_400_000;
    snapshot.relations = [
      relation('route', 'a', 'c', '可经南门通行', { invalid_at_ts: later }),
      relation('future-route', 'a', 'b', '将开放新路线', { valid_at_ts: later, display_valid_at_ts: later }),
    ];
    await mockGraph(page, snapshot);
    await mockAgent(page, endpoint, []);
    await page.goto(path);
    await expect(page.locator('html')).toHaveAttribute('data-workbench-theme', theme);

    const keyline = /0px 0px 0px 1px inset/;
    async function checkChoices(active: Locator, other: Locator) {
      await active.hover();
      await expect.soft(active).toHaveCSS('background-color', selected, { timeout: 600 });
      await expect.soft(active).toHaveCSS('color', link, { timeout: 600 });
      await expect.soft(active).toHaveCSS('font-weight', '600', { timeout: 600 });
      await expect.soft(active).toHaveCSS('box-shadow', keyline, { timeout: 600 });
      await other.hover();
      await expect.soft(other).toHaveCSS('background-color', hover, { timeout: 600 });
      await expect.soft(other).toHaveCSS('font-weight', '500', { timeout: 600 });
      await expect.soft(other).not.toHaveCSS('box-shadow', keyline, { timeout: 600 });
      await expect.soft(active).toHaveCSS('background-color', selected, { timeout: 600 });
    }

    await button(page, '案件设置').click();
    const appearance = page.getByRole('radiogroup', { name: '界面主题' });
    const activeTheme = appearance.getByRole('radio', { checked: true });
    await checkChoices(activeTheme, appearance.getByRole('radio', { name: '跟随系统' }));
    await activeTheme.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(activeTheme).toBeFocused();
    await expect(activeTheme).toHaveCSS('outline-color', link);
    await expect(activeTheme).toHaveCSS('outline-width', '2px');
    await expect(activeTheme).toHaveCSS('background-color', selected);
    await page.keyboard.press('Escape');

    const scope = page.getByRole('group', { name: '关系范围' });
    await checkChoices(scope.getByRole('button', { pressed: true }), scope.getByRole('button', { pressed: false }));
    const grouping = page.getByRole('group', { name: '关系分组方式' });
    await checkChoices(button(grouping, '类型'), button(grouping, '核实'));

    await page.keyboard.press('q');
    await page.getByRole('separator', { name: '调整检查器宽度' }).press('Home');
    await page.getByTestId('timeline-slider').press('Home');
    const analysis = page.getByRole('group', { name: '分析范围' });
    const cutoff = analysis.getByRole('button', { name: /时间切面 · 截至/ });
    const fullCase = button(analysis, '全案分析');
    await expect(cutoff).toHaveAttribute('aria-pressed', 'true');
    await expect.soft(analysis).toHaveCSS('background-color', surface, { timeout: 600 });
    await checkChoices(cutoff, fullCase);
    const width = (await analysis.boundingBox())!.width;
    await cutoff.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(fullCase).toBeFocused();
    await expect(fullCase).toHaveCSS('outline-width', '2px');
    await expect(cutoff).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Space');
    await expect(fullCase).toHaveAttribute('aria-pressed', 'true');
    await expect(fullCase).toHaveCSS('box-shadow', /0px 0px 0px 3px/);
    await expect(fullCase).toHaveCSS('outline-offset', '2px');
    await checkChoices(fullCase, cutoff);
    expect((await analysis.boundingBox())!.width).toBeCloseTo(width, 0);

    await button(dock(page), '添加').click();
    await button(dock(page), '信源').click();
    const intake = page.getByRole('dialog', { name: '添加信源' });
    const inputMode = intake.getByRole('group', { name: '添加方式' });
    await checkChoices(button(inputMode, '导入文件'), button(inputMode, '粘贴文本'));
    await button(inputMode, '粘贴文本').click();
    const referenceTime = intake.getByRole('group', { name: '参考时间', exact: true });
    await checkChoices(referenceTime.getByRole('button', { name: '自动', exact: true, pressed: true }), button(referenceTime, '人工'));
    await page.keyboard.press('Escape');

    await button(dock(page), '添加').click();
    await button(dock(page), '关系').click();
    const relationMode = page.getByRole('dialog', { name: '添加关系' }).getByRole('group', { name: '属性填写' });
    await checkChoices(button(relationMode, '自动'), button(relationMode, '人工'));
    await page.keyboard.press('Escape');

    await page.getByTestId('entity-node-a').click();
    const incident = detail(page).getByRole('radiogroup', { name: '关联关系' });
    await checkChoices(incident.getByRole('radio', { checked: true }),
      incident.getByRole('radio', { checked: false, disabled: false }));
  });
}

test('[09] applies the stored theme before the workbench module mounts', async ({ page }) => {
  await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({ workbenchTheme: 'dark' })), UI_STORAGE_KEY);
  let entryBlocked = false;
  // Vite can append an HMR timestamp to the module URL.
  await page.route(url => url.pathname === '/src/main.tsx', route => {
    entryBlocked = true;
    return route.abort();
  });
  await page.goto(caseUrl);
  expect(entryBlocked).toBe(true);
  await expect(page.locator('html')).toHaveAttribute('data-workbench-theme', 'dark');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(page.getByTestId('workbench-root')).toHaveCount(0);
});

test('[09] keeps the document, workbench and body-mounted popover in the current theme', async ({ page }) => {
  await page.goto(caseUrl);
  const html = page.locator('html');
  const body = page.locator('body');
  const root = page.getByTestId('workbench-root');
  const trigger = page.getByTestId('timeline-range-trigger');
  const popover = body.locator(':scope > [data-testid="timeline-range-popover"]');
  await expect(html).toHaveAttribute('data-workbench-style', 'temporal_graph');

  for (const [theme, background, panel] of [
    ['light', 'rgb(245, 246, 248)', 'rgb(255, 255, 255)'],
    ['dark', 'rgb(11, 15, 25)', 'rgb(31, 36, 45)'],
  ]) {
    if (theme === 'dark') {
      await page.getByRole('button', { name: '案件设置' }).click();
      await page.getByRole('radiogroup', { name: '界面主题' }).getByRole('radio', { name: '深色' }).click();
      await page.getByRole('radio', { name: '纸面' }).click();
      await page.keyboard.press('Escape');
      await expect(html).toHaveAttribute('data-workbench-style', 'document_canvas');
      await expect(root).toHaveAttribute('data-workbench-style', 'document_canvas');
    }

    await expect(html).toHaveAttribute('data-workbench-theme', theme);
    await expect(html).toHaveCSS('color-scheme', theme);
    await expect(root).toHaveAttribute('data-workbench-theme', theme);
    await expect(html).toHaveCSS('background-color', background);
    await expect(body).toHaveCSS('background-color', background);

    await trigger.click();
    await expect(popover).toBeVisible();
    await expect(popover).toHaveCSS('background-color', panel);
    // The existing portal declares its own theme. Exercise document inheritance too.
    await popover.evaluate(element => element.removeAttribute('data-workbench-theme'));
    await expect(popover).toHaveCSS('background-color', panel);
    await expect(popover).toHaveCSS('color-scheme', theme);
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
  }
});

test('[09] provides token utilities alongside the unchanged Tailwind defaults', async ({ page }) => {
  await page.goto(caseUrl);
  const root = page.getByTestId('workbench-root');
  await root.evaluate(element => {
    const defaults = document.createElement('span');
    defaults.id = 'default-utilities';
    defaults.className = 'text-sm rounded-md';
    const tokens = document.createElement('span');
    tokens.id = 'token-utilities';
    tokens.className = 'text-vt-sm rounded-vt-md bg-panel text-fg-muted';
    element.append(defaults, tokens);
  });
  const defaults = page.locator('#default-utilities');
  await expect(defaults).toHaveCSS('font-size', '14px');
  await expect(defaults).toHaveCSS('line-height', '20px');
  await expect(defaults).toHaveCSS('border-radius', '6px');
  const tokens = page.locator('#token-utilities');
  await expect(tokens).toHaveCSS('font-size', '12px');
  await expect(tokens).toHaveCSS('line-height', '18px');
  await expect(tokens).toHaveCSS('border-radius', '8px');
  await expect(tokens).toHaveCSS('background-color', 'rgb(250, 250, 251)');
  await expect(tokens).toHaveCSS('color', 'rgb(95, 105, 120)');
});

test('[F3][09] keeps timeline ticks at WCAG AA in both themes and all canvas skins', async ({ page }) => {
  await page.goto(caseUrl);
  await page.getByTestId('timeline-drawer-toggle').click();
  const ticks = page.getByTestId('timeline-ticks');
  const appearance = page.getByRole('button', { name: '案件设置', exact: true });

  for (const theme of ['浅色', '深色']) {
    for (const skin of ['网格点', '纸面', '软木板']) {
      await appearance.click();
      await page.getByRole('radio', { name: theme, exact: true }).click();
      await page.getByRole('radio', { name: skin, exact: true }).click();
      await page.keyboard.press('Escape');
      const result = await ticks.evaluate(element => {
        const track = element.closest('.vt-timeline-track')!;
        const spine = track.closest('.vt-timeline-spine')!;
        function luminance(rgb: string) {
          const [r, g, b] = rgb.match(/\d+/g)!.map(value => {
            const channel = Number(value) / 255;
            return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
          });
          return .2126 * r + .7152 * g + .0722 * b;
        }
        const text = luminance(getComputedStyle(element).color);
        const background = getComputedStyle(track).backgroundColor;
        const surface = luminance(background);
        return {
          background,
          spineBackground: getComputedStyle(spine).backgroundColor,
          contrast: (Math.max(text, surface) + .05) / (Math.min(text, surface) + .05),
        };
      });
      expect(result.background).toBe(result.spineBackground);
      expect(result.contrast, `${theme} · ${skin}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});
