import { expect, test, type Page, type Route } from '@playwright/test';
import type { PatchRelationRequest, Snapshot } from '../src/api/types';
import { caseInfo, entity, relation } from './liveGraph';

const casePath = '/cases/tags-case';
const nextCasePath = '/cases/next-tags-case';
const relationId = 'location';
const start = Date.UTC(2025, 0, 1);
const site = entity('a', '海湾货场', { first_seen_ts: start });
const original = relation(relationId, 'a', 'b', '货场位于北岸', { display_valid_at_ts: start, valid_at_ts: start });

async function stubCase(page: Page, options: {
  tags?: string[];
  mode?: 'sample' | 'fixture';
  announceRevisions?: boolean;
  save?: (route: Route, snapshot: Snapshot) => Promise<void>;
} = {}) {
  const info = caseInfo({ id: 'tags-case', name: '港口核查',
    read_only: options.mode === 'sample', is_sample: options.mode === 'sample',
  });
  const snapshot: Snapshot = {
    schema_version: '2.1', case: info, version: 1, entities: [site, { ...site, id: 'b', name: '北岸仓库' }],
    relations: [{ ...original, ...(options.tags && { tags: options.tags }) }], reviews: [], sources: [],
    layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 240, y: 0 } } },
  };
  const next: Snapshot = {
    ...snapshot, case: { ...info, id: 'next-tags-case', name: '第二案件' },
    relations: [{ ...original, tags: ['第二案件标签'] }],
  };
  const requests: PatchRelationRequest[] = [];
  const snapshotReads: string[] = [];
  await page.route('**/api/v1/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice('/api/v1'.length);
    const current = path.startsWith(nextCasePath) ? next : snapshot;
    const scope = `/cases/${current.case.id}`;
    switch (path) {
      case '/health': return route.fulfill({ json: { status: 'ok', app_mode: options.mode === 'fixture' ? 'fixture' : 'live', auth_required: false } });
      case '/providers/llm': return route.fulfill({ json: { model: 'stub', thinking_levels: [] } });
      case '/cases': return route.fulfill({ json: [info, next.case] });
      case scope: return route.fulfill({ json: current.case });
      case '/templates':
      case scope + '/decisions':
      case scope + '/source-imports':
      case scope + '/image-drafts':
      case scope + '/sources': return route.fulfill({ json: [] });
      case scope + '/snapshot':
        snapshotReads.push(current.case.id);
        return route.fulfill({ json: current });
      case scope + '/layout':
        expect(request.method()).toBe('GET');
        return route.fulfill({ json: { ...current.layout, undo_decision_id: null } });
      case scope + '/brief': return route.fulfill({ json: { version: 0, text: '', updated_at_ts: 0 } });
      case scope + '/events': return route.fulfill({ contentType: 'text/event-stream',
        body: `id: test:1\nevent: hello\ndata: {"version":${options.announceRevisions ? current.version : 1}}\n\n` });
      case `${scope}/relations/${relationId}`: {
        expect(scope).toBe(casePath);
        expect(request.method()).toBe('PATCH');
        const body: PatchRelationRequest = request.postDataJSON();
        requests.push(body);
        if (options.save) return options.save(route, snapshot);
        expect(body.version).toBe(snapshot.relations[0].version);
        snapshot.relations[0].tags = body.tags!;
        snapshot.relations[0].version++;
        return route.fulfill({ json: { version: ++snapshot.version } });
      }
      default: throw new Error(`Unexpected API request ${request.method()} ${path}`);
    }
  });
  await page.goto(casePath);
  return { requests, snapshot, snapshotReads };
}

function browser(page: Page) {
  return page.getByRole('complementary', { name: '对象浏览器' });
}

function tagGroup(page: Page) {
  return page.getByRole('complementary', { name: '检查器面板' }).getByRole('group', { name: '关系标签', exact: true });
}

async function showTags(page: Page) {
  const section = page.getByRole('region', { name: '关系标签', exact: true });
  const disclosure = section.locator('details');
  await expect(disclosure).toBeVisible();
  if (await disclosure.getAttribute('open') === null) await disclosure.locator('summary').click();
}

function editRelation(page: Page) {
  return page.getByRole('region', { name: '详情' }).getByRole('button', { name: '编辑关系', exact: true });
}

function relationDialog(page: Page) {
  return page.getByRole('dialog', { name: '编辑关系' });
}

async function openRelation(page: Page) {
  await browser(page).getByRole('searchbox').fill('LOCATED_AT');
  const row = browser(page).locator(`button[data-relation-id="${relationId}"]`);
  await row.click();
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: '详情' }).getByRole('heading', { name: original.statement! })).toBeVisible();
  await expect(page.getByRole('tab', { name: '修改', exact: true })).toHaveCount(0);
  return tagGroup(page);
}

test.use({ reducedMotion: 'reduce' });

test('[F2][F4][M2] adds and corrects tags on a versioned relation, searches by tag and clears the list', async ({ page }) => {
  const api = await stubCase(page);
  const group = await openRelation(page);
  const edit = editRelation(page);
  const dialog = relationDialog(page);
  const input = dialog.getByRole('textbox', { name: '新标签' });
  await expect(edit).toBeVisible();
  await edit.press('Enter');
  await expect(dialog.getByLabel('关系陈述')).toBeFocused();
  await input.fill('临时');
  await input.press('Escape');
  await expect(edit).toBeFocused();
  expect(api.requests).toEqual([]);

  await edit.click();
  await input.fill('  PortReview  ');
  await input.dispatchEvent('compositionstart');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await expect(input).toHaveValue('  PortReview  ');
  await expect(dialog.getByRole('button', { name: '移除标签 PortReview' })).toHaveCount(0);
  await input.dispatchEvent('compositionend');
  await input.press('Enter');
  await expect(dialog.getByRole('button', { name: '移除标签 PortReview' })).toBeVisible();
  expect(api.requests).toEqual([]);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await showTags(page);
  await expect(group.getByText('PortReview', { exact: true })).toBeVisible();
  await expect(input).toHaveCount(0);
  expect(api.requests).toEqual([{ tags: ['PortReview'], version: 1 }]);

  const search = browser(page).getByRole('searchbox');
  await search.fill('portreview');
  const categories = browser(page).getByRole('group', { name: '关系分类' });
  const location = categories.getByRole('button', { name: '位于 1' });
  await expect(location).toBeVisible();
  await location.click();
  await expect(location).toHaveAttribute('aria-expanded', 'false');
  const scope = browser(page).getByRole('group', { name: '关系范围' });
  await expect(scope.getByRole('button', { name: '当前可见 1' })).toHaveAttribute('aria-pressed', 'true');
  await scope.getByRole('button', { name: '全部范围 1' }).click();
  await expect(location).toHaveAttribute('aria-expanded', 'false');

  await edit.click();
  await input.fill('PortReview已核实');
  await dialog.getByRole('button', { name: '添加标签' }).click();
  await dialog.getByRole('button', { name: '移除标签 PortReview', exact: true }).press('Enter');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(group.getByText('PortReview已核实', { exact: true })).toBeVisible();
  await expect(location).toHaveAttribute('aria-expanded', 'false');
  expect(api.requests[1]).toEqual({ tags: ['PortReview已核实'], version: 2 });

  await edit.click();
  await dialog.getByRole('button', { name: '移除标签 PortReview已核实' }).click();
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(edit).toBeVisible();
  await expect(group.getByText('PortReview已核实', { exact: true })).toHaveCount(0);
  await expect(location).toHaveCount(0);
  expect(api.requests[2]).toEqual({ tags: [], version: 3 });
});

test('[F2][F4][M2] counts Unicode code points and limits the list to eight tags', async ({ page }) => {
  const tags = ['甲', '乙', '丙', '丁', '戊', '己', '庚'];
  const api = await stubCase(page, { tags });
  const group = await openRelation(page);
  await editRelation(page).click();
  const dialog = relationDialog(page);
  const input = dialog.getByRole('textbox', { name: '新标签' });
  const add = dialog.getByRole('button', { name: '添加标签' });
  await input.fill('𠮷'.repeat(25));
  await input.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText('24');
  await expect(add).toBeDisabled();
  await input.fill('𠮷'.repeat(24));
  await add.click();
  await expect(add).toBeDisabled();
  await expect(input).toBeDisabled();
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await showTags(page);
  await expect(group.getByText('𠮷'.repeat(24), { exact: true })).toBeVisible();
  expect(api.requests).toEqual([{ tags: [...tags, '𠮷'.repeat(24)], version: 1 }]);
});

for (const mode of ['sample', 'fixture', 'preview'] as const) {
  test(`[F2][F4][M2] ${mode === 'preview' ? 'restores saved tags after preview' : `shows effective tags without editing controls in ${mode}`}`, async ({ page }) => {
    const api = await stubCase(page, { tags: ['待核对'], mode: mode === 'preview' ? undefined : mode });
    const group = await openRelation(page);
    if (mode === 'preview') {
      await editRelation(page).click();
      const input = relationDialog(page).getByRole('textbox', { name: '新标签' });
      await input.fill('本地草稿');
      await input.press('Escape');
      await expect(relationDialog(page)).toBeHidden();
      await page.getByRole('button', { name: '预览', exact: true }).click();
      await expect(browser(page)).toHaveCount(0);
      await expect(page.getByRole('region', { name: /^(详情|AI 分析)$/ })).toHaveCount(0);
      await expect(group).toHaveCount(0);
      await expect(page.getByTestId(`relation-edge-${relationId}`)).toBeVisible();
      await page.getByRole('button', { name: '退出预览', exact: true }).click();
      await expect(editRelation(page)).toBeVisible();
      await showTags(page);
      await expect(group.getByText('本地草稿', { exact: true })).toHaveCount(0);
    } else {
      await expect(editRelation(page)).toHaveCount(0);
      await showTags(page);
      await expect(group.getByRole('button')).toHaveCount(0);
    }
    await expect(group.getByText('待核对', { exact: true })).toBeVisible();
    await expect(group.getByRole('textbox')).toHaveCount(0);
    expect(api.requests).toEqual([]);
  });
}

test('[F2][F4][M2] retains the draft on stale and writes again only after confirmation', async ({ page }) => {
  const api = await stubCase(page, {
    tags: ['初始标签'],
    async save(route, snapshot) {
      const body: PatchRelationRequest = route.request().postDataJSON();
      expect(body.version).toBe(snapshot.relations[0].version);
      if (snapshot.version === 1) {
        snapshot.version++;
        snapshot.relations[0].tags = ['他人修改'];
        snapshot.relations[0].version++;
        return route.fulfill({ status: 409, json: { code: 'stale_version', message: '', details: { version: snapshot.relations[0].version } } });
      }
      snapshot.relations[0].tags = body.tags!;
      snapshot.relations[0].version++;
      return route.fulfill({ json: { version: ++snapshot.version } });
    },
  });
  const group = await openRelation(page);
  await editRelation(page).click();
  const dialog = relationDialog(page);
  await dialog.getByRole('button', { name: '移除标签 初始标签' }).click();
  const input = dialog.getByRole('textbox', { name: '新标签' });
  await input.fill('草稿标签');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('案件已有新版本');
  await expect(dialog.getByText('当前标签 · 他人修改', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('草稿标签');
  expect(api.requests).toEqual([{ tags: ['草稿标签'], version: 1 }]);
  const save = dialog.getByRole('button', { name: '保存', exact: true });
  await expect(save).toBeDisabled();
  await input.press('Enter');
  expect(api.requests).toHaveLength(1);
  await dialog.getByRole('button', { name: '按当前版本继续编辑' }).click();
  await save.click();
  await expect(editRelation(page)).toBeVisible();
  await showTags(page);
  await expect(group.getByText('草稿标签', { exact: true })).toBeVisible();
  expect(api.requests).toEqual([{ tags: ['草稿标签'], version: 1 }, { tags: ['草稿标签'], version: 2 }]);
});

test('[F2][F4][M2] keeps the draft when a newer revision arrives before Save', async ({ page }) => {
  const api = await stubCase(page, { tags: ['初始标签'], announceRevisions: true });
  const group = await openRelation(page);
  await editRelation(page).click();
  const dialog = relationDialog(page);
  await dialog.getByRole('textbox', { name: '新标签' }).fill('本地修改');
  api.snapshot.relations[0].tags = ['远端修改'];
  api.snapshot.relations[0].version = 2;
  api.snapshot.version = 2;
  await expect(dialog.getByText('当前标签 · 远端修改', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: '新标签' })).toHaveValue('本地修改');
  expect(api.requests).toEqual([]);
  const save = dialog.getByRole('button', { name: '保存', exact: true });
  await expect(save).toBeDisabled();
  await dialog.getByRole('button', { name: '按当前版本继续编辑' }).click();
  await save.click();
  await showTags(page);
  await expect(group.getByText('本地修改', { exact: true })).toBeVisible();
  expect(api.requests).toEqual([{ tags: ['初始标签', '本地修改'], version: 2 }]);
});

test('[F2][F4][M2] ignores an in-flight save response after switching cases with the same relation ID', async ({ page }) => {
  let releaseReply!: () => void;
  const reply = new Promise<void>(resolve => { releaseReply = resolve; });
  const api = await stubCase(page, { tags: ['第一案件标签'], async save(route) {
    await reply;
    return route.fulfill({ json: { version: 2 } });
  } });
  try {
    const group = await openRelation(page);
    await page.evaluate(({ casePath, nextCasePath }) => {
      window.history.replaceState(null, '', nextCasePath);
      window.history.pushState(null, '', casePath);
    }, { casePath, nextCasePath });
    await editRelation(page).click();
    const dialog = relationDialog(page);
    await dialog.getByRole('textbox', { name: '新标签' }).fill('第一案件草稿');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => api.requests).toHaveLength(1);

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`${nextCasePath}$`));
    await openRelation(page);
    await showTags(page);
    await expect(group.getByText('第二案件标签', { exact: true })).toBeVisible();
    await editRelation(page).click();
    const input = dialog.getByRole('textbox', { name: '新标签' });
    await expect(input).toHaveValue('');
    await input.fill('第二案件草稿');

    const firstReads = api.snapshotReads.filter(id => id === 'tags-case').length;
    const nextReads = api.snapshotReads.filter(id => id === 'next-tags-case').length;
    const response = page.waitForResponse(res => res.request().method() === 'PATCH' && res.url().endsWith('/relations/' + relationId));
    releaseReply();
    await (await response).finished();
    await expect(input).toHaveValue('第二案件草稿');
    expect(api.snapshotReads.filter(id => id === 'tags-case')).toHaveLength(firstReads);
    expect(api.snapshotReads.filter(id => id === 'next-tags-case')).toHaveLength(nextReads);
    expect(api.requests).toEqual([{ tags: ['第一案件标签', '第一案件草稿'], version: 1 }]);
  } finally {
    releaseReply();
  }
});
