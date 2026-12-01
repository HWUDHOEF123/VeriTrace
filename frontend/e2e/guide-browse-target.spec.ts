import { expect, test } from '@playwright/test';
import { button, graphSnapshot, mockGraph, path, start } from './liveGraph';

for (const width of [1440, 360]) {
  test(`[09][F2] browse tip follows the sidebar at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 360 ? 640 : 900 });
    const snapshot = graphSnapshot();
    snapshot.sources = Array.from({ length: 60 }, (_, index) => ({
      id: `source-${index}`, title: `测试材料 ${index}`, kind: 'document',
      source_type: 'document', reference_time_ts: start, status: 'committed',
      current_chunk: 1, chunk_count: 1, reliability_tier: 2, synthetic: false,
    }));
    await mockGraph(page, snapshot);
    await page.goto('/cases');
    await page.getByRole('switch', { name: '新手指引' }).check();
    await page.locator(`a[href="${path}"]`).click();
    const tip = page.getByRole('complementary', { name: '新手指引' });
    await button(tip, '下一步').click();

    const active = page.locator('[data-guide-target="browse"][data-guide-active]');
    const target = page.locator('[data-guide-target="browse"]');
    const expand = page.getByRole('button', { name: '展开对象浏览器' });
    const collapse = page.getByRole('button', { name: '收起对象浏览器' });
    const root = (label: string) => active.getByRole('button', { name: new RegExp(`^${label} \\d+$`) });

    async function verifyExpanded() {
      await expect(tip.getByRole('heading', { name: '浏览对象' })).toBeVisible();
      await expect(tip.getByText('2/6', { exact: true })).toBeVisible();
      await expect(active).toHaveCount(1);
      for (const label of ['信源', '实体', '关系']) await expect(root(label)).toBeVisible();
      await expect(active.getByRole('searchbox')).toHaveCount(0);
      await expect(target.filter({ has: collapse })).toHaveCount(0);
      await expect(async () => {
        const outline = (await active.boundingBox())!;
        const search = (await page.getByRole('searchbox').boundingBox())!;
        const card = (await tip.boundingBox())!;
        expect(outline.y).toBeGreaterThanOrEqual(search.y + search.height);
        if (width === 1440) {
          expect(card.x).toBeGreaterThan(outline.x + outline.width);
          expect(card.y).toBe(outline.y);
        } else {
          expect(card.y).toBeGreaterThan(search.y + search.height);
        }
      }).toPass({ timeout: 5_000 });
    }

    async function verifyCollapsed() {
      await expect(active).toHaveCount(1);
      await expect(active.locator('button')).toHaveAttribute('aria-expanded', 'false');
      await expect(tip.getByText('2/6', { exact: true })).toBeVisible();
      await expect(async () => {
        const rail = (await active.boundingBox())!;
        const card = (await tip.boundingBox())!;
        expect(card.x).toBeGreaterThan(rail.x + rail.width);
        expect(Math.abs(card.y - rail.y)).toBeLessThanOrEqual(8);
      }).toPass({ timeout: 5_000 });
    }

    if (width === 360) {
      await verifyCollapsed();
      await expand.click();
    }
    await verifyExpanded();
    const documents = active.getByRole('button', { name: /^文档 60$/ });
    await documents.click();
    await expect.poll(() => active.evaluate(element => element.scrollHeight > 2 * element.clientHeight)).toBe(true);
    await expect(root('关系')).toHaveCount(0);
    await active.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await root('关系').click();
    await expect(root('关系')).toHaveAttribute('aria-expanded', 'false');
    await active.evaluate(element => { element.scrollTop = 0; });
    await documents.click();

    await collapse.click();
    await verifyCollapsed();
    await expand.click();
    await verifyExpanded();

    await button(tip, '关闭新手指引').click();
    await expect(tip).toHaveCount(0);
    await expect(active).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^信源 60$/ })).toBeFocused();
  });
}
