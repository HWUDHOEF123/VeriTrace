import { expect, test } from '@playwright/test';
import { entity, graphSnapshot, mockGraph, path, relation } from './liveGraph';

test('[F2][09] windows an expanded 600-entity, 2,000-relation browser and scrolls to offscreen results', async ({ page }) => {
  const snapshot = graphSnapshot();
  snapshot.entities = Array.from({ length: 600 }, (_, i) => entity('node-' + i, 'Alpha 地点 ' + i));
  snapshot.relations = Array.from({ length: 2_000 }, (_, i) => relation(
    'edge-' + i, snapshot.entities[i % 600].id, snapshot.entities[(i + 1 + Math.floor(i / 600)) % 600].id, 'Alpha 线索 ' + i,
  ));
  snapshot.layout.positions = Object.fromEntries(snapshot.entities.map(({ id }, i) =>
    [id, { x: (i % 30) * 220, y: Math.floor(i / 30) * 96 }]));
  await mockGraph(page, snapshot, { fixture: true });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(path);

  const browser = page.getByRole('complementary', { name: '对象浏览器' });
  const viewport = browser.locator('.vt-object-outline').locator('..');
  const search = browser.getByTestId('object-browser-search');
  const lastRelation = browser.locator('button[data-relation-id="edge-1999"]');
  await browser.getByRole('button', { name: '位于 2000', expanded: false }).click();
  await browser.getByRole('button', { name: '地点 600', expanded: false }).click();
  await viewport.evaluate((el) => { el.scrollTop = 0; });
  await expect(browser.getByRole('button', { name: 'Alpha 地点 0' })).toBeInViewport();
  await expect(lastRelation).toHaveCount(0);

  const budget = () => viewport.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const rows = [...element.querySelectorAll('[data-index]')];
    const visible = rows.filter((row) => {
      const box = row.getBoundingClientRect();
      return box.top < bounds.bottom && box.bottom > bounds.top;
    }).length;
    return { visible, mounted: rows.length };
  });
  const atTop = await budget();
  expect(atTop.visible).toBeGreaterThan(10);
  expect(atTop.mounted).toBeLessThanOrEqual(atTop.visible + 8);

  const timings = await viewport.evaluate(async (element) => {
    const browser = element.closest('aside')!;
    const input = browser.querySelector<HTMLInputElement>('[data-testid="object-browser-search"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const paint = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const measure = (write: () => void, ready: () => boolean) => new Promise<number>((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (!ready()) return;
        observer.disconnect();
        clearTimeout(timeout);
        resolve(performance.now() - start);
      });
      const timeout = setTimeout(() => {
        observer.disconnect();
        reject(new Error('Object browser did not commit the updated window'));
      }, 2_000);
      observer.observe(browser, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['data-index'] });
      const start = performance.now();
      write();
    });

    const scrollMs: number[] = [];
    for (const ratio of [0.08, 0.14, 0.22, 0.32, 0.43, 0.51, 0.65, 0.76, 0.83, 0.92]) {
      const first = element.querySelector('[data-index]')?.getAttribute('data-index');
      scrollMs.push(await measure(() => {
        element.scrollTop = (element.scrollHeight - element.clientHeight) * ratio;
      }, () => element.querySelector('[data-index]')?.getAttribute('data-index') !== first));
      await paint();
    }

    const searchMs: number[] = [];
    let query = '';
    for (const key of 'Alpha') {
      query += key;
      searchMs.push(await measure(() => {
        setValue.call(input, query);
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: key }));
      }, () => element.querySelector('mark')?.textContent === query));
      await paint();
    }
    return { scrollMs, searchMs };
  });
  const summarize = (ms: number[]) => {
    const sorted = [...ms].sort((a, b) => a - b);
    return { p50: sorted[Math.ceil(sorted.length * 0.5) - 1].toFixed(1),
      p95: sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(1), max: sorted.at(-1)!.toFixed(1) };
  };
  console.log('[F2] Object browser update latency in ms', {
    scroll: summarize(timings.scrollMs),
    searchPerKey: timings.searchMs.map((value) => value.toFixed(1)),
  });

  await expect(browser.getByRole('status')).toHaveText('匹配 2600 项');
  for (let i = 0; i < 35; i++) await search.press('ArrowDown');
  const active = browser.getByRole('button', { name: 'Alpha 地点 35', exact: true });
  await expect(active).toHaveAttribute('data-keyboard-active', 'true');
  await expect(active).toBeInViewport();

  await search.clear();
  await viewport.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(lastRelation).toBeInViewport();
  const atEnd = await budget();
  expect(atEnd.visible).toBeGreaterThan(10);
  expect(atEnd.mounted).toBeLessThanOrEqual(atEnd.visible + 8);
});
