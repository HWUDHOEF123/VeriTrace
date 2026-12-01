import { mockAgent } from '../src/analysis/__tests__/mockAgent';
import { recordedAnswer } from '../src/analysis/__tests__/golden';
import { expect, test, type Page } from '@playwright/test';
import type { CaseLayoutState, EvidenceDetail, PatchLayoutRequest, Snapshot, Source } from '../src/api/types';
import { entity, relation } from './liveGraph';

const casePath = '/cases/scenario-a-nvidia';
const caseApi = `**/api/v1${casePath}`;
const start = Date.UTC(2025, 0, 1);
const middle = Date.UTC(2025, 0, 5);
const end = Date.UTC(2025, 0, 11);
const panel = (page: Page) => page.getByLabel('检查器面板');
const detail = (page: Page) => panel(page).getByRole('region', { name: '详情' });

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

const source: Source = {
  id: 'audit-source', title: '审计信源', kind: 'note', source_type: 'note', reliability_tier: 1,
  reference_time_ts: start, synthetic: false, status: 'committed', current_chunk: 1, chunk_count: 1,
};

function evidenceFor(relationId: string, showImage = false): EvidenceDetail {
  return {
    id: 'ev-' + relationId, source_id: source.id, title: source.title, origin_key: 'audit-origin',
    episode_id: 'audit-episode', chunk_index: 0, reliability_tier: 1, reference_time_ts: start,
    raw_from_entity: relationId[0], raw_to_entity: relationId[1], statement: '合作 ' + relationId,
    modality: 'stated', asserted_by: null, auto_tags: [], valid_at_ts: start, invalid_at_ts: null,
    synthetic: false, excerpt: '证据摘录 ' + relationId, located: 'auto', chunk: { index: 0, start: 0, end: 8 },
    ...(showImage && { image_id: relationId }),
  };
}

function link(id: string, from: string, to: string, fromTs: number, toTs: number | null, showImage = false) {
  return relation(id, from, to, '合作 ' + id, {
    relation_type: 'AFFILIATED_WITH', predicate: '合作', valid_at_ts: fromTs, display_valid_at_ts: fromTs,
    invalid_at_ts: toTs, best_source_tier: 1, evidence_count: 1, independent_origin_count: 1, confidence: 'medium',
    evidences: [evidenceFor(id, showImage)],
  });
}

async function openAuditCase(page: Page, options: {
  readOnly?: boolean;
  delayEvidence?: Promise<void>;
  delayWrites?: Promise<void>;
  imageEvidence?: boolean;
  cold?: { isPublished: () => boolean; publication: Promise<void>; sources: () => Source[] };
} = {}) {
  const fixture = await page.request.get(`/api/v1${casePath}/snapshot`);
  expect(fixture.ok()).toBe(true);
  const base = await fixture.json() as Snapshot;
  const caseInfo = { ...base.case, read_only: options.readOnly ?? false, is_sample: options.readOnly ?? false };
  let layout: CaseLayoutState = {
    version: 2, positions: { a: { x: 0, y: 0 }, b: { x: 220, y: 130 }, c: { x: 425, y: 0 } },
    undo_decision_id: null,
  };
  const evidenceRequests: string[] = [];
  const images: string[] = [];
  const writes: PatchLayoutRequest[] = [];
  await page.route('**/api/v1/health', route => route.fulfill({
    json: { status: 'ok', app_mode: 'live', auth_required: false },
  }));
  await page.route('**/api/v1/cases', route => route.fulfill({ json: [caseInfo] }));
  await page.route(`${caseApi}/snapshot`, route => {
    if (options.cold && !options.cold.isPublished()) {
      return route.fulfill({ status: 503, json: { code: 'snapshot_busy', message: 'Snapshot is updating' } });
    }
    const snapshot: Snapshot = {
      ...base, case: caseInfo,
      version: 10, layout, reviews: [], sources: [source],
      entities: ['a', 'b', 'c'].map(id => entity(id, '机构 ' + id, { type: 'Organization', first_seen_ts: start })),
      relations: [link('ab', 'a', 'b', start, middle, options.imageEvidence), link('bc', 'b', 'c', start, middle, options.imageEvidence),
        link('ac', 'a', 'c', middle, null, options.imageEvidence), link('late', 'c', 'b', end, null, options.imageEvidence)],
    };
    return route.fulfill({ json: snapshot });
  });
  await page.route(`${caseApi}/events*`, async route => {
    await options.cold?.publication;
    return route.fulfill({
      contentType: 'text/event-stream',
      body: options.cold
        ? 'id: audit:0\nevent: hello\ndata: {"version":9}\n\nid: audit:1\nevent: graph.changed\ndata: {"version":10}\n\n'
        : 'id: audit:0\nevent: hello\ndata: {"version":10}\n\n',
    });
  });
  await page.route(`${caseApi}/sources`, route => route.fulfill({ json: options.cold?.sources() ?? [source] }));
  for (const suffix of ['image-drafts', 'source-imports', 'decisions']) {
    await page.route(`${caseApi}/${suffix}`, route => route.fulfill({ json: [] }));
  }
  await page.route(caseApi + '/relations/*/evidence*', async route => {
    const url = new URL(route.request().url());
    expect(route.request().method()).toBe('GET');
    expect(url.searchParams.get('snapshot_version')).toBe('10');
    const relationId = url.pathname.split('/').at(-2)!;
    evidenceRequests.push(relationId);
    await options.delayEvidence;
    const evidence = { ...evidenceFor(relationId, options.imageEvidence), excerpt: '证据详情 ' + relationId };
    await route.fulfill({ json: { relation_id: relationId, evidences: [evidence] } });
  });
  if (options.imageEvidence) {
    await page.route(`${caseApi}/images/*`, route => {
      images.push(new URL(route.request().url()).pathname.split('/').at(-1)!);
      return route.fulfill({
        contentType: 'image/gif',
        body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
      });
    });
  }
  await page.route(`${caseApi}/layout`, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: layout });
    const body = route.request().postDataJSON() as PatchLayoutRequest;
    expect(body.layout_version).toBe(layout.version);
    writes.push(body);
    await options.delayWrites;
    layout = { version: layout.version + 1, undo_decision_id: 'layout-undo',
      positions: { ...layout.positions, ...body.positions } };
    return route.fulfill({ json: layout });
  });
  await mockAgent(page, '/api/v1' + casePath, [recordedAnswer('合作证据 [R1]', {
    items: [{ tag: 'R1', relation_id: 'ac', flags: [] }], judgments: [],
  }, '合作依据是什么？')]);
  await page.goto(casePath);
  if (!options.cold) await expect(page.getByTestId('entity-node-a')).toBeVisible();
  return { evidenceRequests, images, writes, layout: () => layout };
}

async function startPath(page: Page) {
  const inspector = detail(page);
  await page.getByTestId('entity-node-a').click();
  await page.getByTestId('entity-node-c').click({ modifiers: ['Shift'] });
  await page.keyboard.press('p');
  await inspector.getByRole('button', { name: '包含历史' }).click();
  await expect(inspector).toContainText('共 1 跳');
}

test('[F3][F5] uses snapshot evidence during scrubbing and loads details only after opening a hop', async ({ page }) => {
  const { evidenceRequests } = await openAuditCase(page);
  await startPath(page);
  const inspector = detail(page);
  const hop = inspector.getByRole('button', { name: /第 1 跳.*合作 ac/ });
  await expect(hop).toContainText('证据摘录 ac');
  await expect(hop).toContainText('证据强度 · 中');
  const slider = await page.getByTestId('timeline-slider').boundingBox();
  const x = slider!.x + slider!.width * 0.15;
  const y = slider!.y + slider!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await expect(page.getByTestId('path-active-banner')).toContainText('2 跳');
  await expect(inspector).toContainText('证据摘录 ac');
  await expect(inspector).toContainText('时间轴停稳后更新路径详情');
  expect(evidenceRequests).toEqual([]);
  await page.mouse.up();
  await expect(inspector).toContainText('证据摘录 ab');
  expect(evidenceRequests).toEqual([]);
  await inspector.getByRole('button', { name: /第 1 跳.*合作 ab/ }).click();
  await expect(inspector).toContainText('证据详情 ab');
  expect(evidenceRequests).toEqual(['ab']);
});

test('[F3][F5] snapshot evidence text stays available without loading new images during a scrub', async ({ page }) => {
  const { evidenceRequests, images } = await openAuditCase(page, { imageEvidence: true });
  await startPath(page);
  const inspector = detail(page);
  await expect(inspector).toContainText('证据摘录 ac');
  const slider = page.getByTestId('timeline-slider');
  await slider.press('Home');
  await expect(inspector).toContainText('证据摘录 ab');
  await slider.press('End');
  await expect(inspector).toContainText('证据摘录 ac');
  const imageToggle = inspector.getByRole('button', { name: '图片证据' });
  const evidenceImages = inspector.getByRole('img', { name: '审计信源' });
  await imageToggle.click();
  await expect.poll(() => images).toEqual(['ac']);
  const bounds = (await slider.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width * 0.15, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await expect(page.getByTestId('path-active-banner')).toContainText('2 跳');
  await expect(inspector).toContainText('证据摘录 ac');
  await expect(evidenceImages).toHaveCount(0);
  expect(images).toEqual(['ac']);
  expect(evidenceRequests).toEqual([]);
  await page.mouse.up();
  await expect(inspector).toContainText('证据摘录 ab');
  await expect(imageToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(evidenceImages).toHaveCount(0);
  expect(images).toEqual(['ac']);
  expect(evidenceRequests).toEqual([]);

  await imageToggle.click();
  await expect.poll(() => [...images].sort()).toEqual(['ab', 'ac', 'bc']);
  await expect(evidenceImages).toHaveCount(2);
  expect(evidenceRequests).toEqual([]);
});

test('[F3][F5] updates the local path during playback without evidence reads', async ({ page }) => {
  const { evidenceRequests } = await openAuditCase(page);
  await startPath(page);
  const inspector = detail(page);
  await expect(inspector).toContainText('证据摘录 ac');
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect(page.getByTestId('path-active-banner')).toContainText('2 跳');
  await expect(inspector).toContainText('共 1 跳');
  expect(evidenceRequests).toEqual([]);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await expect(inspector).toContainText('共 2 跳');
  await expect(inspector).toContainText('证据摘录 ab');
  expect(evidenceRequests).toEqual([]);
});

test('[F3][F2] selecting a relation during playback leaves its evidence idle until pause', async ({ page }) => {
  const { evidenceRequests } = await openAuditCase(page);
  await page.getByRole('button', { name: '播放', exact: true }).click();
  const earlyEdge = page.locator('.react-flow__edge[data-id="ab"]');
  await expect(earlyEdge).toBeVisible();
  await earlyEdge.press('Enter');
  await expect(detail(page)).toContainText('合作 ab');
  expect(evidenceRequests).toEqual([]);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await expect(detail(page)).toContainText('证据详情 ab');
  expect(evidenceRequests).toEqual(['ab']);
});

test('[F6][F2][09] citation selection waits on one slow evidence request and restores cached evidence after preview', async ({ page }) => {
  const response = gate();
  const { evidenceRequests } = await openAuditCase(page, { delayEvidence: response.promise });
  await page.getByTestId('entity-node-a').click();
  const analysisToggle = page.getByTestId('rail-analysis-toggle');
  await analysisToggle.click();
  const analysis = page.getByRole('region', { name: 'AI 分析' });
  const citation = analysis.getByRole('button', { name: '[R1]', exact: true });
  const loadedExcerpt = detail(page).getByText('证据详情 ac', { exact: true });
  await analysis.getByRole('textbox').fill('合作依据是什么？');
  await analysis.getByRole('button', { name: '发送问题' }).click();
  await analysis.getByRole('button', { name: '高亮此回合的引用' }).click();
  await citation.click();
  await expect(detail(page)).toBeVisible();
  await expect(analysis).toBeHidden();
  await expect(page.getByTestId('relation-edge-highlight-ac')).toBeAttached();
  await expect.poll(() => evidenceRequests.length).toBeGreaterThanOrEqual(1);
  await expect(detail(page)).toContainText('证据摘录 ac');
  await expect(loadedExcerpt).toBeHidden();
  response.open();
  await expect(loadedExcerpt).toBeVisible();
  expect(evidenceRequests).toEqual(['ac']);
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(page.getByRole('region', { name: /^(详情|AI 分析)$/ })).toHaveCount(0);
  await expect(page.getByText('证据详情 ac', { exact: true })).toBeHidden();
  expect(evidenceRequests).toEqual(['ac']);
  await page.getByRole('button', { name: '退出预览', exact: true }).click();
  await expect(detail(page)).toBeVisible();
  await expect(analysis).toBeHidden();
  await expect(loadedExcerpt).toBeVisible();
  await expect(detail(page)).toContainText('审计信源');
  expect(evidenceRequests).toEqual(['ac']);

  await analysisToggle.click();
  await expect(citation).toBeVisible();
  await expect(detail(page)).toBeHidden();
  await analysis.getByRole('button', { name: '高亮此回合的引用' }).click();
  await citation.click();
  await expect(loadedExcerpt).toBeVisible();
  expect(evidenceRequests).toEqual(['ac']);
});

test('[F2] warns before unloading unsaved coordinates and removes the warning after the PATCH', async ({ page }) => {
  const response = gate();
  const { writes, layout } = await openAuditCase(page, { delayWrites: response.promise });
  const dialogs: string[] = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
  const node = (await page.getByTestId('entity-node-a').boundingBox())!;
  const x = node.x + node.width / 2;
  const y = node.y + node.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 45, y + 35, { steps: 5 });
  await page.mouse.up();
  await page.evaluate(() => location.reload());
  await expect.poll(() => dialogs).toEqual(['beforeunload']);
  await expect.poll(() => writes.length).toBe(1);
  await page.evaluate(() => location.reload());
  await expect.poll(() => dialogs).toEqual(['beforeunload', 'beforeunload']);
  response.open();
  await page.getByTestId('canvas-controls').getByRole('button', { name: '排版', exact: true }).click();
  await expect(page.getByRole('button', { name: '撤销排版' })).toBeEnabled();
  const saved = layout().positions.a;
  expect(saved).not.toEqual({ x: 0, y: 0 });
  await page.reload();
  const reloaded = page.getByTestId('rf__node-a');
  await expect(reloaded).toBeVisible();
  const actual = await reloaded.evaluate(el => {
    const transform = new DOMMatrixReadOnly(getComputedStyle(el).transform);
    return { x: transform.m41, y: transform.m42 };
  });
  expect(actual.x).toBeCloseTo(saved.x);
  expect(actual.y).toBeCloseTo(saved.y);
  expect(dialogs).toHaveLength(2);
  expect(writes).toHaveLength(1);
});

test('[F2][09] a second touch ends a node drag and saves just the dragged node', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  const { writes } = await openAuditCase(page);
  const card = page.getByTestId('entity-node-a');
  const bounds = (await card.boundingBox())!;
  const x = Math.round(bounds.x + bounds.width / 2);
  const y = Math.round(bounds.y + bounds.height / 2);
  const first = { id: 1, x: x + 45, y: y + 35 };
  const second = { id: 2, x: x + 140, y: y + 90 };
  const layout = page.getByTestId('canvas-controls').getByRole('button', { name: '排版', exact: true });
  await expect(layout).toBeEnabled();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x, y }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: x + 15, y: y + 10 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [first] });
  await expect(layout).toBeDisabled();
  const position = () => page.getByTestId('rf__node-a').evaluate(node => {
    const transform = new DOMMatrixReadOnly(getComputedStyle(node).transform);
    return { x: transform.m41, y: transform.m42 };
  });
  await expect.poll(position).not.toEqual({ x: 0, y: 0 });
  const preview = await position();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first, second] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...first, x: first.x + 20 }, second] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(layout).toBeEnabled();
  await expect.poll(() => writes).toHaveLength(1);
  expect(writes[0].operation).toBe('move');
  expect(Object.keys(writes[0].positions)).toEqual(['a']);
  expect(writes[0].positions.a.x).toBeCloseTo(preview.x);
  expect(writes[0].positions.a.y).toBeCloseTo(preview.y);
});

test('[F2] official samples drag, arrange and undo locally and reopen at the original coordinates', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && /\/layout(?:\/undo)?$/.test(new URL(request.url()).pathname)) {
      requests.push(request.method());
    }
  });
  const { writes } = await openAuditCase(page, { readOnly: true });
  const coordinates = () => page.locator('.react-flow__node').evaluateAll(nodes =>
    Object.fromEntries(nodes.map(el => [el.getAttribute('data-id'), (el as HTMLElement).style.transform])));
  const storage = () => page.evaluate(() => ({ ...localStorage }));
  const original = await coordinates();
  const drag = async () => {
    const node = (await page.getByTestId('entity-node-a').boundingBox())!;
    const x = node.x + node.width / 2;
    const y = node.y + node.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 45, y + 35, { steps: 5 });
    await page.mouse.up();
  };
  const dialogs: string[] = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.accept(); });

  const dock = page.getByTestId('canvas-controls');
  const openLayout = () => dock.getByRole('button', { name: '排版', exact: true }).click();
  const openingStorage = await storage();
  await drag();
  await expect.poll(coordinates).not.toEqual(original);
  await openLayout();
  await expect(dock.getByRole('group', { name: '排版方式' }).getByRole('button')).toHaveText([
    '相连实体集中排列', '围绕选中实体排列', '按关系方向横向排列', '按实体类型排列', '按时间先后排列', '紧凑排列', '撤销排版',
  ]);
  await dock.getByRole('button', { name: '撤销排版' }).click();
  await expect.poll(coordinates).toEqual(original);
  await openLayout();
  await dock.getByRole('button', { name: '相连实体集中排列' }).click();
  await expect.poll(coordinates).not.toEqual(original);
  const grouped = await coordinates();
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(page.getByRole('group', { name: '画布工具', exact: true })).toHaveCount(0);
  await expect(panel(page)).toBeHidden();
  await expect.poll(coordinates).toEqual(grouped);
  await page.getByRole('button', { name: '退出预览', exact: true }).click();
  await expect(page.getByTestId('rail-analysis-toggle')).toBeVisible();
  await expect.poll(coordinates).toEqual(grouped);
  await openLayout();
  await dock.getByRole('button', { name: '按关系方向横向排列' }).click();
  await expect.poll(coordinates).not.toEqual(grouped);
  await openLayout();
  await dock.getByRole('button', { name: '撤销排版' }).click();
  await expect.poll(coordinates).toEqual(grouped);
  await openLayout();
  await expect(dock.getByRole('button', { name: '撤销排版' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  expect(await storage()).toEqual(openingStorage);

  await drag();
  await expect.poll(coordinates).not.toEqual(grouped);
  await page.reload();
  await expect(page.getByTestId('entity-node-a')).toBeVisible();
  await expect.poll(coordinates).toEqual(original);
  await openLayout();
  await expect(dock.getByRole('button', { name: '撤销排版' })).toHaveCount(0);
  expect(dialogs).toEqual([]);
  expect(requests).toEqual([]);
  expect(writes).toEqual([]);
});

for (const readOnly of [false, true]) {
  test(`[F1][F2][F3] cold case ${readOnly ? 'hides resume in a read-only case' : 'resumes a source before the graph can publish'}`, async ({ page }) => {
    const publication = gate();
    let published = false;
    const failed: Source = {
      id: 'audit-failed', kind: 'document', title: '中断信源',
      reference_time_ts: start, reliability_tier: 1, source_type: 'official',
      status: 'partial', current_chunk: 2, chunk_count: 3, synthetic: false,
    };
    let state = failed;
    let resumes = 0;
    await page.route('**/api/v1/sources/audit-failed/resume', route => {
      expect(route.request().method()).toBe('POST');
      resumes += 1;
      state = { ...state, status: 'queued' };
      return route.fulfill({ status: 202, json: { source_id: failed.id } });
    });
    await openAuditCase(page, { readOnly, cold: {
      isPublished: () => published, publication: publication.promise,
      sources: () => [state, { ...state, id: 'other', title: '正在摄入的信源', status: 'extracting' }],
    } });
    await expect(page.getByRole('heading', { name: '案件图谱正在等待摄入完成' })).toBeVisible();
    await expect(page.getByTestId('graph-canvas')).toHaveCount(0);
    const resume = page.getByRole('button', { name: '继续摄入', exact: true });
    if (readOnly) {
      await expect(resume).toHaveCount(0);
    } else {
      const recoverable = page.getByRole('list', { name: '可继续摄入的信源' });
      await expect(recoverable).toContainText(failed.title);
      await expect(recoverable).not.toContainText('正在摄入的信源');
      await resume.click();
      await expect(resume).toHaveCount(0);
      await expect(page.getByTestId('graph-canvas')).toHaveCount(0);
    }
    published = true;
    publication.open();
    await expect(page.getByTestId('entity-node-a')).toBeVisible();
    await expect(resume).toHaveCount(0);
    expect(resumes).toBe(readOnly ? 0 : 1);
  });
}
