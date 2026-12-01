import { expect, test, type Page } from '@playwright/test';
import { graphSnapshot, mockGraph, path as writablePath } from './liveGraph';

const path = '/cases/scenario-a-nvidia';

async function openCase(page: Page) {
  await page.goto(path);
  await expect(page.getByTestId('graph-canvas')).toBeVisible();
}

test('[09] starts with responsive defaults, keeps the drawer off the canvas, and persists manual choices', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await openCase(page);
  const detail = page.getByTestId('rail-detail-toggle');
  const objectBrowser = page.getByRole('complementary', { name: '对象浏览器', exact: true });
  await expect(detail).toHaveAttribute('aria-pressed', 'false');
  await expect(objectBrowser).toBeVisible();
  await expect(page.getByRole('status', { name: '离线演示 · 只读' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(/\bFixture\b/);

  await page.setViewportSize({ width: 900, height: 900 });
  const expand = page.getByRole('button', { name: '展开对象浏览器' });
  const search = objectBrowser.getByRole('searchbox');
  const canvas = page.getByTestId('graph-canvas');
  await expect(expand).toBeVisible();
  const frame = await canvas.boundingBox();
  expect(frame?.x).toBe(0);
  await expand.click();
  await expect(search).toBeFocused();
  expect(await canvas.boundingBox()).toEqual(frame);
  await page.keyboard.press('Escape');
  await expect(expand).toBeFocused();

  await expand.click();
  await page.reload();
  await expect(search).toBeVisible();
  expect(await canvas.boundingBox()).toEqual(frame);
  await page.mouse.click(740, 350);
  await expect(expand).toBeFocused();
  await detail.click();
  await page.reload();
  await expect(detail).toHaveAttribute('aria-pressed', 'true');
  await expect(expand).toBeVisible();
});

test('[09][F4] uses the top bar to open and focus the first pending review', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await openCase(page);
  await expect(page.getByTestId('rail-detail-toggle')).toHaveAttribute('aria-pressed', 'false');
  const pending = page.getByRole('banner').getByRole('button', { name: /^待复核 \d+$/ });
  const count = (await pending.textContent())?.match(/\d+/)?.[0];
  expect(count).toBeTruthy();
  await pending.click();
  const detail = page.getByRole('region', { name: '详情', exact: true });
  await expect(detail).toBeFocused();
  await expect(detail.getByRole('region', { name: '待复核队列' })).toContainText(`第 1 / ${count} 条`);
  await expect(page.getByRole('button', { name: /^\d+ 待复核$/ })).toHaveCount(0);
});

test('[09] opens help with ? and restores focus, then changes appearance in preview', async ({ page }, testInfo) => {
  await openCase(page);
  const preview = page.getByRole('button', { name: '预览', exact: true });
  const help = page.getByRole('dialog', { name: '键盘快捷键' });
  await preview.focus();
  await page.keyboard.press('?');
  await expect(help).toBeVisible();
  await expect(help.getByText('Cmd/Ctrl+K')).toBeVisible();
  await expect(help.getByText('Q', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(help).toBeHidden();
  await expect(preview).toBeFocused();

  await expect(page.getByRole('banner').getByRole('button', { name: '外观' })).toHaveCount(0);
  await page.setViewportSize({ width: 360, height: 700 });
  await preview.click();
  const header = page.getByRole('banner');
  const mode = header.getByRole('status', { name: '预览中' });
  await expect(mode).toBeVisible();
  await expect(header.getByRole('button')).toHaveCount(2);
  const gear = header.getByRole('button', { name: '案件设置' });
  await gear.press('Enter');
  const settings = page.getByRole('dialog', { name: '案件设置' });
  await expect(settings.locator('input, select, textarea, [type="submit"]')).toHaveCount(0);
  await expect(settings.getByRole('radiogroup')).toHaveCount(2);
  await expect(settings.getByRole('heading', { name: '外观' })).toBeVisible();
  expect(await settings.evaluate(dialog => dialog.scrollWidth - dialog.clientWidth)).toBe(0);
  await expect(settings.getByTitle('关闭', { exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  const light = settings.getByRole('radio', { name: '浅色' });
  const dark = settings.getByRole('radio', { name: '深色' });
  await expect(light).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(dark).toBeChecked();
  await expect(dark).toBeFocused();
  await settings.getByRole('radio', { name: '软木板' }).click();
  const root = page.getByTestId('workbench-root');
  await expect(root).toHaveAttribute('data-workbench-theme', 'dark');
  await expect(root).toHaveAttribute('data-workbench-style', 'investigation_board');
  await settings.screenshot({ path: testInfo.outputPath('settings-preview-360-dark.png') });
  const system = settings.getByRole('radio', { name: '跟随系统' });
  await dark.press('ArrowRight');
  await expect(system).toBeFocused();
  await expect(system).toBeChecked();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveAttribute('data-workbench-theme', 'light');
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await expect(gear).toBeFocused();
  await expect(mode).toBeVisible();
  await header.getByRole('button', { name: '退出预览' }).click();
  await page.reload();
  await expect(root).toHaveAttribute('data-workbench-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveAttribute('data-workbench-theme', 'dark');
  await expect(root).toHaveAttribute('data-workbench-style', 'investigation_board');
});

test('[09][F1][F2] lays out writable settings and opens the reference with the keyboard', async ({ page }, testInfo) => {
  const snapshot = graphSnapshot();
  snapshot.case.settings.thinking.classification = 'high';
  const model = 'fixture-text-model-' + 'longidentifier'.repeat(4);
  const embeddingModel = 'fixture-embedding-model-' + 'longidentifier'.repeat(4);
  await mockGraph(page, snapshot);
  await page.route('**/api/v1/providers/llm', route => route.fulfill({ json: {
    model, embedding_model: embeddingModel, thinking_levels: ['off', 'medium'], recipient_hosts: [],
  } }));
  let settingsWrites = 0;
  await page.route('**/api/v1/cases/*/settings', route => {
    settingsWrites++;
    return route.abort();
  });
  await page.goto(writablePath);

  const gear = page.getByRole('button', { name: '案件设置', exact: true });
  await gear.click();
  const settings = page.getByRole('dialog', { name: '案件设置' });
  const extraction = settings.getByRole('radiogroup', { name: '信息抽取', exact: true });
  const classification = settings.getByRole('radiogroup', { name: '矛盾分类', exact: true });
  const qa = settings.getByRole('radiogroup', { name: '问答默认思考等级', exact: true });
  const extractionOff = extraction.getByRole('radio', { name: '关闭', exact: true });
  const extractionMedium = extraction.getByRole('radio', { name: '中', exact: true });
  const classificationOff = classification.getByRole('radio', { name: '关闭', exact: true });
  const classificationHigh = classification.getByRole('radio', { name: '高', exact: true });
  const qaOff = qa.getByRole('radio', { name: '关闭', exact: true });
  const save = settings.getByRole('button', { name: '保存', exact: true });
  const cancel = settings.getByRole('button', { name: '取消', exact: true });
  await expect(extractionOff).toBeChecked();
  await expect(classificationHigh).toBeChecked();
  await expect(qaOff).toBeChecked();
  await expect(extraction.getByRole('radio', { name: '低', exact: true })).toBeDisabled();
  await expect(classificationHigh).toBeDisabled();
  await expect(qa.getByRole('radio', { name: '中', exact: true })).toBeEnabled();
  await expect(save).toHaveCount(0);
  await expect(cancel).toHaveCount(0);
  const summary = settings.getByText('时区与模型', { exact: true });
  const timezone = settings.getByText(snapshot.case.timezone, { exact: true });
  const llm = settings.getByText(model, { exact: true });
  const embedding = settings.getByText(embeddingModel, { exact: true });
  for (const row of [timezone, llm, embedding]) await expect(row).toBeHidden();

  const theme = settings.getByRole('radiogroup', { name: '界面主题', exact: true });
  const skin = settings.getByRole('radiogroup', { name: '画布底纹', exact: true });
  for (const [width, height] of [[1440, 900], [360, 700]]) {
    await page.setViewportSize({ width, height });
    const appearanceBox = (await theme.boundingBox())!;
    const skinBox = (await skin.boundingBox())!;
    expect(appearanceBox.x).toBe(skinBox.x);
    expect(appearanceBox.width).toBe(skinBox.width);
    let previousY = skinBox.y;
    for (const [label, group] of [['信息抽取', extraction], ['矛盾分类', classification], ['问答默认', qa]] as const) {
      const groupBox = (await group.boundingBox())!;
      const labelBox = (await settings.getByText(label, { exact: true }).boundingBox())!;
      expect(groupBox.x).toBe(appearanceBox.x);
      expect(groupBox.width).toBe(appearanceBox.width);
      expect(groupBox.y).toBeGreaterThan(previousY);
      expect(labelBox.x + labelBox.width).toBeLessThan(groupBox.x);
      expect(labelBox.y).toBeCloseTo(groupBox.y + (groupBox.height - labelBox.height) / 2, 0);
      previousY = groupBox.y;
      await expect(group.getByRole('radio')).toHaveText(['关闭', '低', '中', '高']);
      const boxes = [];
      for (const name of ['关闭', '低', '中', '高']) {
        const radio = group.getByRole('radio', { name, exact: true });
        await expect(radio).toBeInViewport();
        boxes.push((await radio.boundingBox())!);
      }
      for (const box of boxes) {
        expect(box.y).toBe(boxes[0].y);
        expect(box.width).toBeCloseTo(boxes[0].width, 0);
      }
    }
    expect(await settings.evaluate(dialog => dialog.scrollWidth - dialog.clientWidth)).toBe(0);
    await settings.screenshot({ path: testInfo.outputPath(`settings-writable-${width}-light.png`) });
  }
  const dark = theme.getByRole('radio', { name: '深色', exact: true });
  await dark.click();
  await expect(dark).toBeChecked();
  await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', 'dark');
  await settings.screenshot({ path: testInfo.outputPath('settings-writable-360-dark.png') });
  await expect(save).toHaveCount(0);

  await qaOff.focus();
  await page.keyboard.press('Tab');
  await expect(summary).toBeFocused();
  await page.keyboard.press('Enter');
  for (const row of [timezone, llm, embedding]) await expect(row).toBeVisible();
  await expect(settings.getByText('图片转录思考', { exact: true })).toBeVisible();
  await expect(settings.getByText('固定关闭', { exact: true })).toBeVisible();
  expect(await settings.evaluate(dialog => dialog.scrollWidth - dialog.clientWidth)).toBe(0);
  for (const row of [llm, embedding]) {
    expect(await row.evaluate(cell => cell.clientHeight)).toBeGreaterThan(await row.evaluate(cell => parseFloat(getComputedStyle(cell).lineHeight)));
  }
  await settings.screenshot({ path: testInfo.outputPath('settings-writable-360-expanded.png') });
  await page.keyboard.press('Space');
  await expect(llm).toBeHidden();

  await settings.getByRole('radio', { name: '网格点', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(extractionOff).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(extractionMedium).toBeFocused();
  await expect(extractionMedium).toBeChecked();
  expect(await extractionMedium.evaluate(radio => radio.matches(':focus-visible'))).toBe(true);
  await expect(save).toBeEnabled();
  await extractionOff.click();
  await expect(extractionOff).toBeChecked();
  await expect(save).toHaveCount(0);
  await expect(cancel).toHaveCount(0);
  await extractionMedium.click();
  await expect(extractionMedium).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(classificationOff).toBeFocused();
  await expect(classificationHigh).toBeChecked();
  await classificationOff.press('ArrowRight');
  await expect(classification.getByRole('radio', { name: '中', exact: true })).toBeFocused();
  await expect(classification.getByRole('radio', { name: '中', exact: true })).toBeChecked();
  await expect(save).toBeEnabled();
  expect(settingsWrites).toBe(0);
  await cancel.click();
  await expect(settings).toBeHidden();
  await expect(gear).toBeFocused();
  await gear.press('Enter');
  await expect(extractionOff).toBeChecked();
  await expect(classificationHigh).toBeChecked();
  await expect(save).toHaveCount(0);
  await expect(cancel).toHaveCount(0);
  await expect(dark).toBeChecked();
  await expect(llm).toBeHidden();
  expect(settingsWrites).toBe(0);
});

test('[09] keeps an existing toast visibly above a native modal backdrop', async ({ page }) => {
  await openCase(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import(location.origin + '/src/store/workbenchStore.ts');
    useWorkbenchStore.getState().pushToast({ level: 'info', text: '通知层级检查' });
  });
  const toast = page.getByTestId('toast-info');
  await expect(toast).toBeVisible();
  const box = (await toast.boundingBox())!;
  const clip = { x: Math.floor(box.x + 7), y: Math.floor(box.y + box.height / 2), width: 1, height: 1 };
  const beforeModal = await page.screenshot({ clip });
  await page.getByRole('button', { name: '案件设置' }).click();
  await expect(page.locator('dialog:modal')).toBeVisible();
  await expect(toast).toBeVisible();
  expect(await page.screenshot({ clip })).toEqual(beforeModal);
});
