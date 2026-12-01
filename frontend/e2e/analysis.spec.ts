import { expect, test, type Locator, type Page } from '@playwright/test';
import type { AgentSession, AgentSSEEvent } from '../src/api/agent-types';
import type { ThinkingLevel } from '../src/api/types';
import { golden, type RecordedTurn } from '../src/analysis/__tests__/golden';
import { agentFixture } from '../src/analysis/__tests__/mockAgent';
import { UI_STORAGE_KEY } from '../src/store/persistence/preferences';
import { button, detail, dock, endpoint, graphSnapshot, mockGraph, path, relation } from './liveGraph';

const analysis = (page: Page) => page.getByRole('region', { name: 'AI 分析' });
const sessionTree = (page: Page) => analysis(page).getByRole('tree');
const scope = (page: Page) => analysis(page).getByRole('group', { name: '分析范围', exact: true });
const timelineScope = (page: Page, cutoff: string) => button(scope(page), `时间切面 · ${cutoff}`);
const input = (page: Page) => analysis(page).getByRole('textbox', { name: '提问' });
const question = golden.turn_1.request.text;
const followUp = golden.turn_2.request.text;
const suggestion = '能否找到停机前后的供电记录与流量联锁日志？';
const proposalTitle = '将停机原因冲突保留为待定';
const asOf = golden.turn_1.request.view.as_of_ts;
const relationStart = asOf - 3_600_000;
const latestCutoff = '截至 2026-07-14 10:00';

async function expectScope(page: Page, cutoff: string, selected: 'timeline' | 'full_case') {
  await expect(scope(page).getByRole('button')).toHaveCount(2);
  await expect(timelineScope(page, cutoff)).toHaveAttribute('aria-pressed', String(selected === 'timeline'));
  await expect(button(scope(page), '全案分析')).toHaveAttribute('aria-pressed', String(selected === 'full_case'));
}

async function open(page: Page, recordings: RecordedTurn[] = [golden.turn_1, golden.turn_2],
  { readOnly = false, initial, start = relationStart, holdCaseEvents = false, backend, thinkingLevels }:
  { readOnly?: boolean; initial?: AgentSession; start?: number; holdCaseEvents?: boolean;
    backend?: ReturnType<typeof agentFixture>; thinkingLevels?: ThinkingLevel[] } = {}) {
  const snapshot = graphSnapshot();
  snapshot.case = { ...snapshot.case, timezone: 'Asia/Shanghai', read_only: readOnly, is_sample: readOnly };
  snapshot.entities = snapshot.entities.map(entity => ({ ...entity, first_seen_ts: start }));
  snapshot.sources = ['s1', 's2'].map((id, i) => ({
    id, title: i ? '检测报告' : '现场运维记录', kind: 'note', source_type: 'note', reliability_tier: 2,
    tier_origin: 'manual', tier_reason: null, reference_time_ts: asOf, synthetic: false,
    status: 'committed', current_chunk: 1, chunk_count: 1, stage: null,
  }));
  snapshot.relations = [
    relation('r1', 'a', 'c', '现场运维组把停机归因于供电波动',
      { version: 3, best_source_tier: 2, display_valid_at_ts: relationStart, valid_at_ts: relationStart }),
    relation('r2', 'b', 'c', '检测组怀疑冷却流量联锁动作',
      { version: 2, best_source_tier: 2, display_valid_at_ts: relationStart, valid_at_ts: relationStart }),
  ];
  await mockGraph(page, snapshot);
  if (thinkingLevels) await page.route('**/api/v1/providers/llm', route => route.fulfill({
    json: { model: 'recorded-agent', thinking_levels: thinkingLevels, recipient_hosts: [] },
  }));
  if (holdCaseEvents) {
    // A finite SSE response triggers a reconnect and layout refresh. Hold it through the traffic check.
    const closed = new Promise<void>(resolve => page.once('close', resolve));
    await page.route(url => url.pathname === `${endpoint}/events`, () => closed);
  }
  const calls = backend ?? agentFixture(endpoint, recordings, initial, readOnly);
  await calls.attach(page);
  await page.goto(path);
  await expect(page.getByTestId('entity-node-a')).toBeVisible();
  await page.keyboard.press('q');
  await expect(input(page)).toBeFocused();
  return { ...calls, snapshot };
}

async function ask(page: Page, value?: string) {
  if (value) await input(page).fill(value);
  await button(analysis(page), '发送问题').click();
}

async function confirmCurrentAnswer(page: Page) {
  await button(analysis(page), '会话树').click();
  await sessionTree(page).getByRole('treeitem', { name: /^回答：/, selected: true }).click();
}

function thirdBranch(id: string, text: string, parent?: AgentSession): RecordedTurn {
  const original = golden.turn_1;
  const nodes = original.reopened.nodes.map(node => ({
    ...node, id: node.id + id, parent_id: node.parent_id === null ? parent?.last_leaf_id ?? null : node.parent_id + id,
    ...(node.kind === 'user' && { question_text: text }),
  }));
  return {
    frames: original.frames.map((frame): AgentSSEEvent => {
      switch (frame.event) {
        case 'turn': return { ...frame, data: { user_node_id: frame.data.user_node_id + id } };
        case 'step': return { ...frame, data: { ...frame.data, node_id: frame.data.node_id + id } };
        case 'done': return { ...frame, data: { ...frame.data, assistant_node_id: frame.data.assistant_node_id + id } };
        default: return frame;
      }
    }),
    reopened: {
      ...original.reopened, nodes: [...(parent?.nodes ?? []), ...nodes], last_leaf_id: 'a1' + id,
      path: [...(parent?.path ?? []), ...original.reopened.path.map(node => node.kind === 'user'
        ? { ...node, id: node.id + id, payload: { ...node.payload, text } }
        : { ...node, id: node.id + id })],
    },
  };
}

test('[F6][09] asks with nothing selected and collapses the process to one line', async ({ page }) => {
  const calls = await open(page);
  await expect(page.getByTestId('selection-toolbar')).toHaveCount(0);
  await expect(button(analysis(page), '发送问题')).toBeDisabled();
  await expectScope(page, latestCutoff, 'full_case');
  await ask(page, question);
  const process = analysis(page).getByTestId('analysis-process');
  await expect(process.locator(':scope > summary')).toHaveText('调查过程 · 4 步 · 用时 3 秒');
  const height = await process.locator(':scope > summary').evaluate(element => element.getBoundingClientRect().height);
  expect(height).toBeLessThan(25);
  await expect(process.getByRole('listitem')).toHaveCount(0);
  await expect(analysis(page).getByTestId('analysis-answer')).toContainText('现有材料无法确认哪一种解释成立');
  await expect(page.getByTestId('relation-edge-highlight-r1')).toHaveCount(0);
  await process.locator(':scope > summary').click();
  await expect(process.getByRole('listitem')).toHaveCount(4);
  await process.locator('li summary').filter({ hasText: '找到 2 条' }).click();
  await expect(page.getByTestId('relation-edge-highlight-r1')).toBeAttached();
  expect(calls.requests).toMatchObject([{ parent_id: null, text: question, origin: 'typed', expected_mode: 'read_only',
    time_scope: 'full_case', view: { selected_ids: [], as_of_ts: asOf } }]);
});

test('[F6][09] selects a supported thinking level before explicitly sending a follow-up', async ({ page }) => {
  const calls = await open(page, [golden.turn_2], { initial: golden.turn_1.reopened, thinkingLevels: ['off', 'medium'] });
  const panel = analysis(page);
  const separator = page.getByRole('separator', { name: '调整检查器宽度' });
  await separator.press('Home');
  await expect(separator).toHaveAttribute('aria-valuenow', '320');
  const mode = button(panel, '权限模式 · 需审核');
  const thinking = button(panel, '思考 · 关闭');
  const send = button(panel, '发送问题');
  const [modeBox, thinkingBox, sendBox, inputBox] = await Promise.all([mode, thinking, send, input(page)].map(item => item.boundingBox()));
  expect(modeBox!.x).toBeCloseTo(inputBox!.x, 0);
  expect(modeBox!.x + modeBox!.width).toBeLessThan(thinkingBox!.x);
  expect(thinkingBox!.x + thinkingBox!.width).toBeLessThan(sendBox!.x);
  expect(sendBox!.x + sendBox!.width).toBeCloseTo(inputBox!.x + inputBox!.width, 0);
  expect(thinkingBox!.y).toBe(modeBox!.y);
  expect(sendBox!.y).toBeCloseTo(modeBox!.y, -1);

  async function checkMenuBounds(menu: Locator) {
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    expect(await menu.evaluate(node => [node.scrollWidth - node.clientWidth, node.scrollHeight - node.clientHeight])).toEqual([0, 0]);
  }

  const output = process.env.ANALYSIS_SCOPE_SCREENSHOTS;
  await mode.press('Enter');
  const permissions = panel.getByRole('group', { name: '权限模式 · 需审核' });
  await checkMenuBounds(permissions);
  const review = permissions.getByRole('button', { name: /^需审核 /, pressed: true });
  await review.focus();
  await page.keyboard.press('Escape');
  await expect(permissions).toBeHidden();
  await expect(mode).toBeFocused();
  await mode.click();
  if (output) await page.screenshot({ path: `${output}/light-320-permission-open.png`, animations: 'disabled' });
  await input(page).click({ position: { x: inputBox!.width - 12, y: 24 } });
  await expect(permissions).toBeHidden();
  await expect(input(page)).toBeFocused();

  await input(page).fill(followUp);
  const before = calls.reads.slice();
  await thinking.press('Enter');
  const thinkingPopover = panel.getByRole('group', { name: '思考 · 关闭', exact: true });
  await checkMenuBounds(thinkingPopover);
  const choices = thinkingPopover.getByRole('group', { name: '思考等级' });
  await expect(choices).toHaveAccessibleDescription('更高的思考等级回答更慢，适合复杂推理');
  await expect(choices.getByRole('button')).toHaveText(['关闭', '中']);
  const off = choices.getByRole('button', { name: '关闭', pressed: true });
  const medium = choices.getByRole('button', { name: '中', pressed: false });
  await page.keyboard.press('Tab');
  await expect(off).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(medium).toBeFocused();
  if (output) await page.screenshot({ path: `${output}/light-320-thinking-open.png`, animations: 'disabled' });
  await page.keyboard.press('Enter');
  await expect(thinkingPopover).toBeHidden();
  await expect(button(panel, '思考 · 中')).toBeFocused();
  await expect(input(page)).toHaveValue(followUp);
  await expect(panel.getByTestId('analysis-turn')).toHaveCount(1);
  await expect(panel.getByTestId('analysis-turn')).toContainText(question);
  expect(calls.requests).toEqual([]);
  expect(calls.patches).toEqual([]);
  expect(calls.reads).toEqual(before);
  await send.click();
  await expect(panel.getByTestId('analysis-turn')).toHaveCount(2);
  expect(calls.requests).toMatchObject([{ thinking: 'medium', parent_id: 'a1', text: followUp, expected_mode: 'review' }]);

  let finishPermission!: () => void;
  const permissionGate = new Promise<void>(resolve => { finishPermission = resolve; });
  await page.route(`**${endpoint}/agent/sessions/${golden.session.id}`, async route => {
    if (route.request().method() === 'PATCH') await permissionGate;
    await route.fallback();
  });
  await expect(mode).toBeEnabled();
  await mode.press('Enter');
  await permissions.getByRole('button', { name: /^自动整理 / }).press('Enter');
  await expect(mode).toBeDisabled();
  await expect(button(panel, '思考 · 中')).toBeDisabled();
  await expect(permissions).toBeHidden();
  finishPermission();
  await expect(button(panel, '权限模式 · 自动整理')).toBeFocused();
  expect(calls.patches).toEqual([{ mode: 'auto_organize' }]);

  await page.setViewportSize({ width: 500, height: 900 });
  const selectedThinking = button(panel, '思考 · 中');
  await expect.poll(async () => (await send.boundingBox())!.y - (await selectedThinking.boundingBox())!.y).toBeGreaterThan(0);
  const [wrappedSend, narrowInput] = await Promise.all([send.boundingBox(), input(page).boundingBox()]);
  expect(wrappedSend!.x + wrappedSend!.width).toBeCloseTo(narrowInput!.x + narrowInput!.width, 0);
  await selectedThinking.press('Enter');
  const narrowMenu = panel.getByRole('group', { name: '思考 · 中', exact: true });
  await checkMenuBounds(narrowMenu);
  await expect(narrowMenu.getByRole('button', { name: '中', pressed: true })).toBeVisible();
});

test('[F6][09] keeps history row actions aligned and keyboard operable in a 320 px dock', async ({ page }) => {
  const active = { ...golden.turn_1.reopened, title: '当前调查' };
  const inactive = { ...golden.session, id: 'sess2', title: '一条用于检查历史会话标题截断的长标题'.repeat(4) };
  const fixture = agentFixture(endpoint, [], active);
  const writes: { method: string; title?: string }[] = [];
  let finishRename!: () => void;
  const renameGate = new Promise<void>(resolve => { finishRename = resolve; });
  await open(page, [], { backend: { ...fixture, async attach(target) {
    await fixture.attach(target);
    await target.route(`${endpoint}/agent/sessions`, route => route.fulfill({ json: [active, inactive] }));
    await target.route(`${endpoint}/agent/sessions/${inactive.id}`, async route => {
      const method = route.request().method();
      if (method === 'PATCH') {
        writes.push({ method, title: route.request().postDataJSON().title });
        await renameGate;
        return route.fulfill({ json: { ...inactive, title: writes[0].title } });
      }
      expect(method).toBe('DELETE');
      writes.push({ method });
      return route.fulfill({ status: 204 });
    });
  } } });
  const separator = page.getByRole('separator', { name: '调整检查器宽度' });
  await separator.press('Home');
  await expect(separator).toHaveAttribute('aria-valuenow', '320');
  await confirmCurrentAnswer(page);
  await input(page).fill('需要保留的草稿');
  const trigger = button(analysis(page), '历史会话');
  const history = page.getByRole('group', { name: '历史会话' });
  await trigger.press('Enter');
  await expect(history).toBeVisible();
  const [currentRow, otherRow] = await history.getByRole('listitem').all();
  const select = button(otherRow, inactive.title);
  const pencil = button(otherRow, `重命名会话「${inactive.title}」`);
  const trash = button(otherRow, `删除会话「${inactive.title}」`);
  const [nameBox, pencilBox, trashBox, currentTrashBox] = await Promise.all([
    select.boundingBox(), pencil.boundingBox(), trash.boundingBox(), button(currentRow, '删除会话「当前调查」').boundingBox(),
  ]);
  expect(pencilBox!.x - nameBox!.x - nameBox!.width).toBeLessThan(8);
  expect(pencilBox!.x).toBeGreaterThanOrEqual(nameBox!.x + nameBox!.width);
  expect(trashBox!.x).toBe(currentTrashBox!.x);
  for (const box of [pencilBox!, trashBox!]) {
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
    expect(box.y + box.height / 2).toBeCloseTo(nameBox!.y + nameBox!.height / 2);
  }
  expect(await select.locator('span').evaluate(span => span.scrollWidth > span.clientWidth)).toBe(true);
  await expect(button(currentRow, active.title)).toHaveAttribute('aria-current', 'true');

  await select.focus();
  await page.keyboard.press('Tab');
  await expect(pencil).toBeFocused();
  await page.keyboard.press('Enter');
  const editor = otherRow.getByRole('textbox');
  try {
    await expect(editor).toBeFocused();
    expect(await editor.evaluate((field: HTMLInputElement) => [field.selectionStart, field.selectionEnd])).toEqual([0, inactive.title.length]);
    await editor.fill('取消这次改名');
    await editor.press('Escape');
    await expect(pencil).toBeFocused();
    await expect(history).toBeVisible();
    expect(writes).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(history).toBeHidden();
    await expect(trigger).toBeFocused();

    await trigger.press('Enter');
    await pencil.press('Enter');
    await editor.fill('另一份调查');
    await editor.press('Tab');
    await expect.poll(() => writes).toEqual([{ method: 'PATCH', title: '另一份调查' }]);
    await expect(history).toBeVisible();
    await expect(trigger).toBeEnabled();
    await expect(trash).toBeDisabled();
  } finally {
    finishRename();
  }
  await expect(button(otherRow, '另一份调查')).toBeVisible();
  const remove = button(otherRow, '删除会话「另一份调查」');
  const dialog = page.getByRole('dialog', { name: '删除会话', exact: true });
  const cancel = button(dialog, '取消');
  await remove.press('Enter');
  await expect(dialog).toContainText('删除会话「另一份调查」及其所有分支？');
  await expect(cancel).toBeFocused();
  await cancel.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(remove).toBeFocused();
  expect(writes).toHaveLength(1);
  await remove.press('Enter');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(button(dialog, '确认删除')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(history.getByRole('listitem')).toHaveCount(1);
  await expect(trigger).toBeFocused();
  await expect(input(page)).toHaveValue('需要保留的草稿');
  await expect(analysis(page).getByText(`接续：${question}`)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(history).toBeHidden();
  expect(writes).toEqual([{ method: 'PATCH', title: '另一份调查' }, { method: 'DELETE' }]);
});

test('[F6][08] refreshes stale permission across two tabs and waits for explicit resubmission', async ({ page, context }) => {
  const other = await context.newPage();
  const initial = golden.turn_1.reopened;
  const later = thirdBranch('-other', '另一个标签页的问题', initial);
  const resubmitted = thirdBranch('-resubmitted', suggestion, initial);
  const calls = agentFixture(endpoint, [later, resubmitted], initial);
  await open(page, [], { backend: calls });
  await open(other, [], { backend: calls });

  await expectScope(page, latestCutoff, 'full_case');
  await timelineScope(page, latestCutoff).click();
  await expectScope(page, latestCutoff, 'timeline');
  await button(analysis(page), suggestion).click();
  await expect(input(page)).toHaveValue(suggestion);
  await expect(button(analysis(page), '权限模式 · 需审核')).toBeEnabled();
  await button(analysis(other), '权限模式 · 需审核').click();
  await analysis(other).getByRole('button', { name: /自动整理.*整理立即执行/ }).click();
  await expect(button(analysis(other), '权限模式 · 自动整理')).toBeEnabled();
  await ask(other, '另一个标签页的问题');
  await expect(analysis(other).getByTestId('analysis-turn')).toHaveCount(2);

  await ask(page);
  await expect(analysis(page).getByRole('alert')).toContainText('会话权限已变化');
  await expect(button(analysis(page), '权限模式 · 自动整理')).toBeEnabled();
  await expect(input(page)).toHaveValue(suggestion);
  await expect(analysis(page).getByText('接续：' + question, { exact: true })).toBeVisible();
  await expectScope(page, latestCutoff, 'timeline');
  await expect(analysis(page).getByTestId('analysis-turn')).toHaveCount(1);
  expect(calls.requests).toHaveLength(2);
  expect(calls.requests[0]).toMatchObject({ expected_mode: 'auto_organize', parent_id: 'a1',
    text: '另一个标签页的问题', origin: 'typed', time_scope: 'full_case', view: { selected_ids: [], as_of_ts: asOf } });
  expect(calls.requests[1]).toMatchObject({
    expected_mode: 'review', origin: 'suggested', parent_id: 'a1', text: suggestion, time_scope: 'timeline',
    view: { selected_ids: [], as_of_ts: asOf },
  });

  await ask(page);
  await expect(analysis(page).getByTestId('analysis-turn')).toHaveCount(2);
  expect(calls.requests).toHaveLength(3);
  expect(calls.requests[2]).toEqual({ ...calls.requests[1], expected_mode: 'auto_organize' });
  expect(calls.patches).toEqual([{ mode: 'auto_organize' }]);
});

test('[F6][09] keeps citation previews open while reading their text', async ({ page }) => {
  await page.clock.install();
  await open(page, [], { initial: golden.turn_1.reopened });
  const answer = analysis(page).getByTestId('analysis-answer');
  const relation = button(answer, '[R1]').first();
  const relationPopup = page.getByRole('group', { name: '引用 [R1]' });
  const statement = relationPopup.getByText('现场运维组把停机归因于供电波动', { exact: true });
  const locate = button(relationPopup, '定位本次读取');
  const jump = button(relationPopup, '⏱ 跳到起点');

  await relation.focus();
  await page.keyboard.press('Enter');
  await expect(locate).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(jump).toBeFocused();
  await page.clock.runFor(200);
  await expect(relation).toHaveAttribute('aria-expanded', 'true');
  await statement.click();
  await page.clock.runFor(200);
  await expect(statement).toBeVisible();
  await expect(relation).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(relation).toHaveAttribute('aria-expanded', 'false');

  const source = button(answer, '[S1]').first();
  const sourcePopup = page.getByRole('group', { name: '引用 [S1]' });
  const quote = sourcePopup.getByText(golden.quote.response.text, { exact: true });
  await source.hover();
  await expect(quote).toBeVisible();
  await button(sourcePopup, '定位本次读取').focus();
  await quote.click({ clickCount: 3 });
  await page.clock.runFor(200);
  await expect(quote).toBeVisible();
  expect(await page.evaluate(() => window.getSelection()?.toString().trim())).toBe(golden.quote.response.text);
  await page.mouse.move(0, 0);
  await expect(source).toHaveAttribute('aria-expanded', 'false');
});

test('[F6][A7] checks the original wording and restores branch, draft and scroll after Detail', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  const draft = '先核对记录，再继续。';
  const next = thirdBranch('-retargeted', draft, golden.turn_2.reopened);
  const calls = await open(page, [golden.turn_2, next], { initial: golden.turn_1.reopened });
  await expect(analysis(page).getByTestId('analysis-answer')).toBeVisible();
  await ask(page, followUp);
  await expect(analysis(page).getByRole('heading', { name: proposalTitle })).toBeVisible();
  const turns = analysis(page).getByTestId('analysis-turn');
  const olderFollowUp = button(turns.nth(0), '从这里追问');
  const latestFollowUp = button(turns.nth(1), '从这里追问');
  await expect(latestFollowUp).toHaveCount(0);
  await olderFollowUp.click();
  await expect(olderFollowUp).toHaveCount(0);
  await expect(latestFollowUp).toBeEnabled();
  await input(page).fill(draft);
  const log = analysis(page).getByTestId('analysis-log');
  const cite = button(analysis(page).getByTestId('analysis-answer').first(), '[S1]').first();
  await cite.scrollIntoViewIfNeeded();
  const scrollTop = await log.evaluate(element => element.scrollTop);
  const scrollable = await log.evaluate(element => element.scrollHeight > element.clientHeight);
  expect(scrollable).toBe(true);
  await cite.hover();
  const popup = page.getByRole('group', { name: '引用 [S1]' });
  await expect(popup.getByText(golden.quote.response.text, { exact: true })).toBeVisible();
  await expect(popup).toContainText('第 0 块');
  await expect(popup).toContainText('字符 0–25');
  await button(popup, '打开信源详情').click();
  await expect(detail(page)).toContainText('现场运维记录');
  const passage = detail(page).getByRole('region', { name: '引用 [S1]' });
  await expect(passage).toBeFocused();
  await expect(passage.locator('mark')).toHaveText(golden.quote.response.text);
  await expect(analysis(page)).toBeHidden();
  await button(page, '← 返回 AI 分析').click();
  await expect(input(page)).toHaveValue(draft);
  await expect(analysis(page).getByText('接续：' + question, { exact: true })).toBeVisible();
  await expect(analysis(page).getByRole('heading', { name: proposalTitle })).toBeVisible();
  await expect.poll(() => log.evaluate(element => element.scrollTop)).toBe(scrollTop);
  expect(calls.requests).toEqual([expect.objectContaining({ parent_id: 'a1', text: followUp })]);
  expect(calls.reads).toContain('a2');
  expect(calls.patches).toEqual([]);
  await latestFollowUp.click();
  await expect(olderFollowUp).toBeEnabled();
  await expect(latestFollowUp).toHaveCount(0);
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveValue(draft);
  await ask(page);
  await expect(turns.nth(2)).toContainText(draft);
  expect(calls.requests[1]).toMatchObject({ parent_id: 'a2', text: draft });
});

test('[F6][09] adds the selected relation as a removable view hint', async ({ page }) => {
  await page.setViewportSize({ width: 1750, height: 900 });
  const next = thirdBranch('-without-hint', followUp, golden.turn_1.reopened);
  const calls = await open(page, [golden.turn_1, next]);
  const edge = page.locator('.react-flow__edge[data-id="r1"]');
  await edge.press('Enter');
  await button(dock(page), '问 AI').click();
  const hints = analysis(page).getByRole('group', { name: '视图提示' });
  const selected = button(hints, '移除提示：现场运维组把停机归因于供电波动');
  await expect(selected).toBeVisible();
  await expectScope(page, latestCutoff, 'full_case');
  await timelineScope(page, latestCutoff).click();
  await expectScope(page, latestCutoff, 'timeline');
  await ask(page, question);
  await expect(analysis(page).getByTestId('analysis-answer')).toBeVisible();
  await expect(selected).toBeVisible();
  await selected.click();
  await expect(selected).toHaveCount(0);
  await expectScope(page, latestCutoff, 'timeline');
  await ask(page, followUp);
  await expect(analysis(page).getByTestId('analysis-answer')).toHaveCount(2);
  expect(calls.requests).toMatchObject([
    { text: question, parent_id: null, time_scope: 'timeline', view: { selected_ids: ['r1'], as_of_ts: asOf } },
    { text: followUp, parent_id: 'a1', time_scope: 'timeline', view: { selected_ids: [], as_of_ts: asOf } },
  ]);
  for (const request of calls.requests) expect(request).not.toHaveProperty('evidence_cutoff_date');
});

test('[F6][08] opens two issued ranges of one source and never reuses a redacted or unavailable quote', async ({ page }) => {
  const cutoff = '2026-07-13';
  const first = '例行检查：设备待命。';
  const second = '例行检查：设备启动。';
  const later = '次日补记：设备已停机。';
  const chunk = first + second + later;
  const initial = structuredClone(golden.turn_1.reopened);
  for (const node of initial.path) {
    if (node.kind === 'user') node.payload.evidence_cutoff_date = cutoff;
    if (node.kind === 'assistant') {
      for (const item of node.payload.citations.items) if (item.tag === 'S2') delete item.source_id;
    }
    if (node.kind === 'step') for (const binding of node.payload.issued_tags) if ('source_id' in binding) {
      binding.source_id = 's1';
      binding.char_range = binding.tag === 'S1' ? [0, first.length] : [first.length, first.length + second.length];
    }
  }
  const { snapshot } = await open(page, [], { initial });
  await timelineScope(page, latestCutoff).click();
  let publishedVersion = snapshot.version;
  await page.route(url => url.pathname === `${endpoint}/events`, route => {
    if (publishedVersion === snapshot.version) return route.fallback();
    publishedVersion = snapshot.version;
    return route.fulfill({ contentType: 'text/event-stream',
      body: `id: mock:${publishedVersion}\nevent: graph.changed\ndata: ${JSON.stringify({ version: publishedVersion })}\n\n` });
  });
  const ranges = new Map([['/st3/quote/S1', [0, first.length]], ['/st4/quote/S2', [first.length, first.length + second.length]]]);
  let state: 'available' | 'redacted' | 'stale' | 'whole_chunk' = 'available';
  const fullReads = new Set<string>();
  let releaseStale!: () => void;
  const staleReply = new Promise<void>(resolve => { releaseStale = resolve; });
  await page.route('**/agent/nodes/*/quote/*', async route => {
    const url = new URL(route.request().url());
    const target = url.pathname.split('/nodes')[1];
    const range = ranges.get(target)!;
    const fullRange = url.searchParams.get('full_range') === 'true';
    if (fullRange) fullReads.add(target);
    if (state === 'stale') {
      await staleReply;
      return route.fulfill({ status: 409, json: { code: 'stale_version', message: '范围已变化' } });
    }
    if (state === 'redacted') return route.fulfill({ json: { text: '（信源已删除）' } });
    if (state === 'whole_chunk') return route.fulfill({ json: { text: chunk } });
    return route.fulfill({ json: { text: fullRange ? chunk.slice(range[0], range[1]) : '例行检查' } });
  });
  const answer = analysis(page).getByTestId('analysis-answer');
  const firstChip = button(answer, '[S1]').first();
  const popup = page.getByRole('group', { name: '引用 [S1]', exact: true });
  for (const [tag, text, location] of [
    ['S1', first, `字符 0–${first.length}`],
    ['S2', second, `字符 ${first.length}–${first.length + second.length}`],
  ]) {
    const chip = button(answer, `[${tag}]`).first();
    if (tag === 'S1') {
      await chip.press('Enter');
      await expect(chip).toHaveAttribute('aria-expanded', 'true');
      await expect(popup.getByText('例行检查', { exact: true })).toBeVisible();
      await expect(popup).toContainText(location);
      await expect(button(popup, '定位本次读取')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(button(popup, '打开信源详情')).toBeFocused();
      await page.keyboard.press('Enter');
    } else {
      await chip.click();
    }
    const passage = detail(page).getByRole('region', { name: `引用 [${tag}]` });
    await expect(passage).toBeFocused();
    await expect(detail(page)).toContainText('现场运维记录');
    await expect(passage).toContainText('第 0 块');
    await expect(passage).toContainText(location);
    await expect(passage.locator('mark')).toHaveText(text);
    await expect(passage).not.toContainText(tag === 'S1' ? second : first);
    await expect(passage).not.toContainText(later);
    await button(page, '← 返回 AI 分析').click();
    await expect(chip).toBeFocused();
    await expect(analysis(page).getByTestId('analysis-turn')).toContainText(`仅用截至 ${cutoff} 的材料`);
    await expectScope(page, latestCutoff, 'timeline');
  }
  expect([...fullReads]).toEqual(['/st3/quote/S1', '/st4/quote/S2']);

  await firstChip.click();
  const passage = detail(page).getByRole('region', { name: '引用 [S1]' });
  await expect(passage.locator('mark')).toHaveText(first);
  for (const change of ['stale', 'whole_chunk', 'redacted'] as const) {
    state = change;
    const response = page.waitForResponse(result => {
      const url = new URL(result.url());
      return url.pathname.endsWith('/st3/quote/S1') && url.searchParams.get('full_range') === 'true';
    });
    snapshot.version++;
    if (change === 'stale') {
      try {
        await expect(passage.getByRole('status')).toHaveText('正在读取原话…');
        await expect(passage).not.toContainText(first);
      } finally {
        releaseStale();
      }
    }
    expect((await response).status()).toBe(change === 'stale' ? 409 : 200);
    await expect(passage.getByRole('status')).toHaveText(change === 'redacted' ? '（信源已删除）' : '无法核对这处引用的原文范围。');
    await expect(passage.locator('mark')).toHaveCount(0);
    for (const text of [first, second, later]) await expect(passage).not.toContainText(text);
  }
  await button(page, '← 返回 AI 分析').click();
  await expect(firstChip).toBeFocused();
  await firstChip.press('Enter');
  await expect(popup.getByRole('status')).toHaveText('（信源已删除）');
  await expect(popup.getByText('例行检查', { exact: true })).toHaveCount(0);

  const savedAnswer = initial.path.find(node => node.kind === 'assistant')!;
  savedAnswer.payload.text = '（信源已删除）';
  savedAnswer.payload.next_steps = [];
  snapshot.sources = snapshot.sources.filter(source => source.id !== 's1');
  snapshot.version++;
  await expect(answer).toHaveText('（信源已删除）');
  await expect(firstChip).toHaveCount(0);
  await expect(popup).toBeHidden();
});

test('[F6] fills an editable suggestion and sends an edited follow-up as typed', async ({ page }) => {
  const edited = '先比较两份记录里的时间。';
  const next = thirdBranch('-edited-suggestion', edited, golden.turn_1.reopened);
  const calls = await open(page, [golden.turn_1, next]);
  await ask(page, question);
  await button(analysis(page), suggestion).click();
  await expect(input(page)).toHaveValue(suggestion);
  await ask(page, edited);
  await expect(analysis(page).getByTestId('analysis-turn')).toHaveCount(2);
  expect(calls.requests[1]).toMatchObject({ parent_id: 'a1', text: edited, origin: 'typed',
    expected_mode: 'read_only', time_scope: 'full_case', view: { selected_ids: [], as_of_ts: asOf } });
});

test('[F6] rewrites sibling questions and switches at ‹ 2/3 ›', async ({ page }) => {
  const rewrite1 = '为什么目前还无法确定停机原因？';
  const rewrite2 = '请比较两份记录里的推断。';
  const start = Date.UTC(2026, 6, 12, 16, 30);
  await page.addInitScript(({ key, savedTs }) => localStorage.setItem(key,
    JSON.stringify({ timelineTsByCase: { 'graph-workflow': savedTs } })), { key: UI_STORAGE_KEY, savedTs: start });
  const first = structuredClone(golden.turn_1);
  const second = thirdBranch('-b', rewrite1);
  const third = thirdBranch('-c', rewrite2);
  for (const [branch, timestamp] of [[first, start], [second, start], [third, asOf]] as const) {
    for (const node of branch.reopened.path) if (node.kind === 'user') {
      node.payload.time_scope = 'timeline';
      node.payload.view = { ...node.payload.view, as_of_ts: timestamp };
    }
  }
  const [calls] = await Promise.all([
    open(page, [first, second, third], { start, holdCaseEvents: true }),
    page.waitForRequest(request => new URL(request.url()).pathname === `${endpoint}/events`),
  ]);
  const slider = page.getByTestId('timeline-slider');
  const earlierCutoff = '截至 2026-07-13 00:30';
  await expectScope(page, earlierCutoff, 'timeline');
  await expect(analysis(page).getByRole('group', { name: '视图提示' }).getByRole('combobox')).toHaveCount(0);
  await ask(page, question);
  const turn = analysis(page).getByTestId('analysis-turn');
  async function rewrite(text: string) {
    await turn.locator('.vt-analysis-question').hover();
    await button(turn, '改写重问').click();
    await expect(turn).toContainText('截至 2026-07-13 00:30');
    if (text === rewrite2) {
      await slider.press('End');
      await expectScope(page, latestCutoff, 'full_case');
      await timelineScope(page, latestCutoff).click();
      await expectScope(page, latestCutoff, 'timeline');
      expect(calls.requests).toHaveLength(2);
    }
    await ask(page, text);
    await expect(turn.getByText(text, { exact: true })).toBeVisible();
  }
  await rewrite(rewrite1);
  await rewrite(rewrite2);
  await expect.poll(() => calls.reads).toEqual(['a1', 'a1-b', 'a1-c']);
  expect(calls.patches).toEqual([]);
  await button(turn, '上一分支').click();
  await expect(turn).toContainText('2/3');
  await expect(turn.getByText(rewrite1, { exact: true })).toBeVisible();
  await button(turn, '上一分支').click();
  await expect(turn.getByText(question, { exact: true })).toBeVisible();
  await expect(turn).toContainText('截至 2026-07-13 00:30');
  await button(turn, '下一分支').click();
  await expect(turn.getByText(rewrite1, { exact: true })).toBeVisible();
  await expect(turn).toContainText('截至 2026-07-13 00:30');
  await expectScope(page, latestCutoff, 'timeline');
  await button(turn, '下一分支').click();
  await expect(turn.getByText(rewrite2, { exact: true })).toBeVisible();
  await expect(turn).toContainText('截至 2026-07-14 10:00');
  const apiCalls: string[] = [];
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith('/api/')) apiCalls.push(`${request.method()} ${pathname}`);
  });
  await slider.click({ position: { x: 12, y: 5 } });
  await expect(timelineScope(page, latestCutoff)).toHaveCount(0);
  await slider.press('Home');
  await expectScope(page, earlierCutoff, 'timeline');
  await expect(turn).toContainText('截至 2026-07-14 10:00');
  expect(apiCalls).toEqual([]);
  expect(calls.requests.map(request => request.parent_id)).toEqual([null, null, null]);
  expect(calls.requests.map(request => request.time_scope)).toEqual(['timeline', 'timeline', 'timeline']);
  expect(calls.requests.map(request => request.view.selected_ids)).toEqual([[], [], []]);
  for (const request of calls.requests) expect(request).not.toHaveProperty('evidence_cutoff_date');
  expect(calls.requests.map(request => request.view.as_of_ts)).toEqual([start, start, asOf]);
  expect(calls.reads).toContain('a1-b');
  expect(calls.patches).toEqual([]);
});

test('[F6] browses transcript siblings and sends from an older suggestion', async ({ page }) => {
  const deep = thirdBranch('-deep', '第三层的问题', golden.turn_2.reopened);
  const alternate = thirdBranch('-alt', '第二层的另一分支', golden.turn_1.reopened);
  const calls = await open(page, [deep, alternate, golden.turn_2], { initial: golden.turn_2.reopened });
  await ask(page, '第三层的问题');
  const turns = analysis(page).getByTestId('analysis-turn');
  await expect(turns).toHaveCount(3);
  await turns.nth(1).locator('.vt-analysis-question').hover();
  await button(turns.nth(1), '改写重问').click();
  await ask(page, '第二层的另一分支');
  await expect(turns).toHaveCount(2);
  await button(turns.first(), suggestion).press('Enter');
  await expect(input(page)).toBeFocused();
  await expect(analysis(page).getByText('接续：' + question, { exact: true })).toBeVisible();
  const before = calls.patches.length;
  await button(turns.nth(1), '上一分支').press('Enter');
  await expect(turns).toHaveCount(3);
  await expect(turns.nth(1)).toContainText(followUp);
  expect(calls.reads.at(-1)).toBe('a1-deep');
  expect(calls.patches).toHaveLength(before);
  await expect(input(page)).toHaveValue(suggestion);
  await page.getByTestId('timeline-slider').press('Home');
  await input(page).press('Enter');
  await expect(turns).toHaveCount(2);
  expect(calls.requests.at(-1)).toMatchObject({ parent_id: 'a1', text: suggestion, origin: 'suggested',
    time_scope: 'timeline', view: { as_of_ts: relationStart } });
});

test('[F6][12] confirms session tree rows as explicit submission targets', async ({ page }) => {
  const earlier = golden.turn_2.reopened;
  const deep = thirdBranch('-deep', '第三层的问题', earlier);
  const alternateQuestion = '第二层的另一分支';
  const alternate = thirdBranch('-alt', alternateQuestion, golden.turn_1.reopened);
  const otherRoot = thirdBranch('-root', '另一个根问题');
  const earlierAnswer = '已将“冷却流量联锁可能触发停机”记为待核实的人工猜想。';
  const nodes = new Map([...deep.reopened.nodes, ...alternate.reopened.nodes, ...otherRoot.reopened.nodes]
    .map(node => [node.id, node.id === 'a2' ? { ...node, answer_preview: earlierAnswer } : node]));
  const initial = { ...alternate.reopened, nodes: [...nodes.values()] };
  const continuation = '保留草稿并从第二层回答继续。';
  const rewrite = '保留草稿并改写根问题。';
  const continued = thirdBranch('-continued', continuation, earlier);
  const rewritten = thirdBranch('-rewritten', rewrite);
  const calls = await open(page, [continued, rewritten], { initial });
  const exactReads: string[] = [];
  const sessionPath = `${endpoint}/agent/sessions/${initial.id}`;
  await page.route(url => url.pathname === sessionPath && url.searchParams.get('leaf') === 'a2', route => {
    exactReads.push('a2');
    return route.fulfill({ json: { ...initial, path: earlier.path } });
  });

  const separator = page.getByRole('separator', { name: '调整检查器宽度' });
  await separator.press('Home');
  await expect(separator).toHaveAttribute('aria-valuenow', '320');
  const turns = analysis(page).getByTestId('analysis-turn');
  await expect(turns.last()).toContainText(alternateQuestion);
  await confirmCurrentAnswer(page);
  await input(page).fill(continuation);
  const trigger = button(analysis(page), '会话树');
  const tree = sessionTree(page);
  const row = (name: string) => tree.getByRole('treeitem', { name });
  const reads = calls.reads.slice();

  await expect(trigger).toBeVisible();
  await trigger.press('Enter');
  await expect(row('第三层的问题')).toBeVisible();
  await expect(row('另一个根问题')).toBeVisible();
  await row(question).focus();
  await expect(row(question)).toBeFocused();
  await row(question).press('ArrowDown');
  await expect(row(question)).not.toBeFocused();
  await expect(tree.locator('[role="treeitem"]:focus')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tree).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(turns.last()).toContainText(alternateQuestion);
  await expect(input(page)).toHaveValue(continuation);
  await expect(analysis(page).getByText(`接续：${alternateQuestion}`, { exact: true })).toBeVisible();
  expect(calls.reads).toEqual(reads);
  expect(exactReads).toEqual([]);
  expect(calls.requests).toEqual([]);
  expect(calls.patches).toEqual([]);

  await trigger.press('Enter');
  await row(earlierAnswer).press('Enter');
  await expect(tree).toBeHidden();
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveValue(continuation);
  await expect(analysis(page).getByText(`接续：${followUp}`, { exact: true })).toBeVisible();
  expect(exactReads).toEqual(['a2']);
  expect(calls.reads).toEqual(reads);
  expect(calls.requests).toEqual([]);
  expect(calls.patches).toEqual([]);

  let finishTurn!: () => void;
  const turnGate = new Promise<void>(resolve => { finishTurn = resolve; });
  await page.route(`${sessionPath}/turns`, async route => {
    await turnGate;
    await route.fallback();
  }, { times: 1 });
  try {
    const posting = page.waitForRequest(request => new URL(request.url()).pathname === `${sessionPath}/turns`);
    await ask(page);
    expect((await posting).postDataJSON()).toMatchObject({ parent_id: 'a2', text: continuation });
    await expect(button(analysis(page), '停止生成')).toBeVisible();
    await expect(button(turns.first(), '从这里追问')).toBeDisabled();
    await trigger.press('Enter');
    await row(question).press('ArrowDown');
    await row(question).press('Enter');
    await expect(tree).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tree).toBeHidden();
  } finally {
    finishTurn();
  }
  await expect(turns.last()).toContainText(continuation);
  await expect.poll(() => calls.reads.at(-1)).toBe('a1-continued');
  await expect(button(analysis(page), '新会话')).toBeEnabled();
  expect(exactReads).toEqual(['a2']);
  expect(calls.requests).toHaveLength(1);

  await confirmCurrentAnswer(page);
  await input(page).fill(rewrite);
  await trigger.click();
  await row(question).click();
  await expect(tree).toBeHidden();
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveValue(rewrite);
  expect(calls.requests).toHaveLength(1);
  expect(calls.patches).toEqual([]);
  await ask(page);
  await expect(turns).toHaveCount(1);
  await expect(turns.first()).toContainText(rewrite);
  expect(calls.requests[1]).toMatchObject({ parent_id: null, text: rewrite });
});

test('[F6] confirms a pending proposal explicitly and verifies the repeated receipt', async ({ page }) => {
  const initial = structuredClone(golden.turn_2.reopened);
  for (const node of initial.path) if (node.kind === 'user') node.payload.evidence_cutoff_date = '2026-07-11';
  const calls = await open(page, [], { initial });
  await expect(analysis(page).getByTestId('analysis-turn').last()).toContainText('仅用截至 2026-07-11 的材料');
  await expectScope(page, latestCutoff, 'full_case');
  const card = analysis(page).getByRole('region', { name: proposalTitle });
  await expect(card).toContainText('待确认');
  await expect(card.getByText('变更前').first()).toBeVisible();
  expect(calls.confirmations).toEqual([]);
  await button(card, '确认').click();
  await expect(card).toContainText('已执行 · 撤销');
  await expect(card).toContainText('作用于整个案件');
  await expect(button(card, '确认')).toHaveCount(0);
  const retry = await page.evaluate(async url => {
    const response = await fetch(url, { method: 'POST' });
    return response.json();
  }, endpoint + '/agent/proposals/' + golden.confirmation.node_id + '/confirm');
  expect(retry).toEqual(golden.confirmation.receipt);
  expect(calls.confirmations).toEqual([golden.confirmation.receipt, golden.confirmation.retry_receipt]);
  expect(calls.requests).toEqual([]);
});

test('[F6][08] undoes a confirmed downgraded proposal through its action endpoint', async ({ page }) => {
  const { node_id: id } = golden.confirmation;
  const root = golden.turn_2.reopened;
  const title = '记录候选解释';
  const initial: AgentSession = { ...root, path: root.path.map(node => node.kind === 'proposal' && node.id === id ? {
    ...node, payload: { ...node.payload, kind: 'create_hypothesis', preview: {
      title, summary_zh: '将候选解释记录为待核实假设。',
      changes: [{ label: '关系', before: '无', after: '待核实假设' }], warnings: [],
    } },
  } : node) };
  await open(page, [], { initial });
  const confirmPath = endpoint + '/agent/proposals/' + id + '/confirm';
  const undoPath = endpoint + '/agent/actions/' + id + '/undo';
  const posts: string[] = [];
  let status: 'pending' | 'applied' | 'undone' = 'pending';
  await page.route(url => url.pathname === endpoint + '/agent/sessions/' + initial.id,
    route => route.fulfill({ json: { ...initial,
      nodes: initial.nodes.map(node => node.id === id ? { ...node, status } : node),
    } }));
  await page.route('**' + confirmPath, route => {
    expect(route.request().method()).toBe('POST');
    posts.push(confirmPath);
    status = 'applied';
    return route.fulfill({ json: { decision_id: null, version: 9 } });
  });
  await page.route('**' + undoPath, route => {
    expect(route.request().method()).toBe('POST');
    posts.push(undoPath);
    status = 'undone';
    return route.fulfill({ json: { version: 10 } });
  });
  const card = analysis(page).getByRole('region', { name: title });
  await button(card, '确认').click();
  await expect(card).toContainText('已执行 · 撤销');
  await button(card, '撤销').click();
  await expect(card).toContainText('已撤销');
  expect(posts).toEqual([confirmPath, undoPath]);
});

test('[F6][09] retains questions and hides all write affordances in the official sample', async ({ page }) => {
  const calls = await open(page, [golden.turn_2], { readOnly: true, initial: golden.turn_1.reopened });
  await ask(page, followUp);
  await expect(analysis(page).getByTestId('analysis-turn')).toHaveCount(2);
  await expect(analysis(page).getByRole('button', { name: /^(确认|忽略|撤销)$/ })).toHaveCount(0);
  await expect(analysis(page).getByText(proposalTitle)).toHaveCount(0);
  await expect(analysis(page).getByText('已记录待核实假设')).toHaveCount(0);
  await expect(analysis(page).getByText('作用于整个案件')).toHaveCount(0);
  expect(calls.requests).toHaveLength(1);
  expect(calls.confirmations).toEqual([]);
});

test('[09] keeps independent Detail and AI widths within the canvas budget', async ({ page }) => {
  await open(page);
  const separator = page.getByRole('separator', { name: '调整检查器宽度' });
  await expect(separator).toHaveAttribute('aria-valuenow', '420');
  const handle = (await separator.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x - 320, handle.y + handle.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(separator).toHaveAttribute('aria-valuenow', '720');
  await expect(separator).toHaveAttribute('aria-valuemax', '720');
  await page.getByTestId('rail-detail-toggle').click();
  await expect(separator).toHaveAttribute('aria-valuenow', '360');
  await page.getByTestId('rail-analysis-toggle').click();
  await expect(separator).toHaveAttribute('aria-valuenow', '720');
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect.poll(async () => (await page.getByTestId('graph-canvas').boundingBox())!.width).toBeGreaterThanOrEqual(439);
  await expect.poll(async () => Number(await separator.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(550);
  await expect.poll(async () => Number(await separator.getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(320);
});

async function contrast(locator: Locator) {
  return locator.evaluate(element => {
    const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    function rgba(color: string) {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data].map(value => value / 255);
    }
    function over(top: number[], base: number[]) {
      return top.slice(0, 3).map((value, index) => value * top[3] + base[index] * (1 - top[3]));
    }
    function luminance(rgb: number[]) {
      return rgb.reduce((sum, channel, index) => sum + [0.2126, 0.7152, 0.0722][index] *
        (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4), 0);
    }
    const layers = [];
    for (let layer: Element | null = element; layer; layer = layer.parentElement) {
      const color = rgba(getComputedStyle(layer).backgroundColor);
      layers.unshift(color);
      if (color[3] === 1) break;
    }
    const background = layers.reduce((base, layer) => over(layer, base), [1, 1, 1]);
    const foreground = over(rgba(getComputedStyle(element).color), background);
    const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (values[0] + 0.05) / (values[1] + 0.05);
  });
}

test('[F6][09] preserves preview width across deep forks at 320 px', async ({ page }) => {
  const initial = golden.turn_1.reopened;
  const forks = Array.from({ length: 24 }, (_, i) => i).flatMap<AgentSession['nodes'][number]>(i => {
    const parent_id = i === 0 ? 'a1' : `fork-answer-${i - 1}`;
    return [
      { id: `fork-question-${i}`, parent_id, kind: 'user', status: 'done', question_text: `追问 ${i}` },
      { id: `fork-answer-${i}`, parent_id: `fork-question-${i}`, kind: 'assistant', status: 'done',
        answer_preview: `第 ${i} 层回复：${'核对证据原文和时间'.repeat(8)}` },
      { id: `fork-sibling-${i}`, parent_id, kind: 'user', status: 'canceled', question_text: `另一分支 ${i}` },
    ];
  });
  await open(page, [], { initial: { ...initial, nodes: [...initial.nodes, ...forks] } });
  await page.getByRole('separator', { name: '调整检查器宽度' }).press('Home');
  await button(analysis(page), '会话树').press('Enter');
  const tree = sessionTree(page);
  const row = tree.getByRole('treeitem', { name: /第 23 层回复/ });
  await expect(row).toHaveAttribute('aria-level', '50');
  const preview = row.locator('.vt-analysis-tree-preview');
  expect(await preview.evaluate(element => element.clientWidth)).toBeGreaterThan(180);
  expect(await tree.locator('.vt-analysis-menu').evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
});

for (const theme of ['light', 'dark'] as const) {
  test(`[F6][09] keeps the question and its cutoff readable at 320 px in ${theme}`, async ({ page }) => {
    const timestamp = Date.UTC(2026, 6, 12, 16, 30, 45, 123);
    const cutoff = '截至 2026-07-13 00:30:45';
    const longQuestion = '请比较两份记录里的停机原因，核对每种解释对应的原文和记录时间。\n还有哪些信息需要进一步确认？';
    const shorterQuestion = '还缺哪些记录？';
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(({ key, themeMode, savedTs }) => localStorage.setItem(key,
      JSON.stringify({ themeMode, timelineTsByCase: { 'graph-workflow': savedTs } })),
    { key: UI_STORAGE_KEY, themeMode: theme, savedTs: timestamp });
    const initial = thirdBranch('-long', longQuestion).reopened;
    const sibling = thirdBranch('-sibling', shorterQuestion);
    for (const node of [...initial.path, ...sibling.reopened.path]) if (node.kind === 'user') {
      node.payload.time_scope = 'timeline';
      node.payload.view = { ...node.payload.view, as_of_ts: timestamp };
    }
    initial.nodes.push(...sibling.reopened.nodes);
    const calls = await open(page, [sibling], { initial, start: timestamp });
    await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', theme);
    const separator = page.getByRole('separator', { name: '调整检查器宽度' });
    await separator.press('Home');
    await expect(separator).toHaveAttribute('aria-valuenow', '320');

    const card = analysis(page).locator('.vt-analysis-question');
    const bubble = card.locator('.vt-analysis-question-bubble');
    await expect(bubble).toHaveText(longQuestion);
    await expect(bubble).toHaveCSS('white-space', 'pre-wrap');
    const permission = card.getByText('需审核', { exact: true });
    const savedCutoff = card.getByText(cutoff, { exact: true });
    await expect(savedCutoff).toBeVisible();
    for (const label of [permission, savedCutoff]) {
      await expect(label).toHaveCSS('font-size', '11px');
      expect(await contrast(label)).toBeGreaterThanOrEqual(4.5);
    }
    await expect(savedCutoff).toHaveCSS('white-space', 'nowrap');
    const [cardBox, textBox, cutoffBox] = await Promise.all([card, bubble, savedCutoff].map(item => item.boundingBox()));
    expect(textBox!.height).toBeGreaterThan(40);
    expect(cutoffBox!.y - textBox!.y - textBox!.height).toBeGreaterThanOrEqual(8);
    expect(cutoffBox!.x + cutoffBox!.width).toBeLessThan(cardBox!.x + cardBox!.width);

    const rewrite = button(card, '改写重问');
    const next = button(card, '下一分支');
    await expect(button(card, '上一分支')).toBeDisabled();
    await expect(card.getByText('1/2', { exact: true })).toBeVisible();
    await next.focus();
    await page.keyboard.press('Tab');
    await expect(rewrite).toBeFocused();
    await expect(rewrite).toHaveCSS('opacity', '1');
    const editBox = (await rewrite.boundingBox())!;
    expect(Math.min(editBox.width, editBox.height)).toBeGreaterThanOrEqual(24);
    expect(cardBox!.x + cardBox!.width - editBox.x - editBox.width).toBeLessThanOrEqual(16);

    const fullCase = button(scope(page), '全案分析');
    const timeline = button(scope(page), `时间切面 · ${cutoff}`);
    await expect(timeline).toHaveAttribute('aria-pressed', 'true');
    const output = process.env.ANALYSIS_SCOPE_SCREENSHOTS;
    for (const [choice, state] of [[fullCase, 'full-case'], [timeline, 'timeline']] as const) {
      await choice.click();
      await expect(choice).toHaveAttribute('aria-pressed', 'true');
      expect(await contrast(choice)).toBeGreaterThanOrEqual(4.5);
      await expect(savedCutoff).toBeVisible();
      await card.hover();
      if (output) await analysis(page).screenshot({ path: `${output}/${theme}-320-${state}.png`, animations: 'disabled' });
    }
    await rewrite.press('Enter');
    await expect(input(page)).toHaveValue(longQuestion);
    await ask(page, shorterQuestion);
    await expect(bubble).toHaveText(shorterQuestion);
    await expect(savedCutoff).toBeVisible();
    const [shortBubble, footer] = await Promise.all([bubble, card.locator('.vt-analysis-question-footer')].map(item => item.boundingBox()));
    expect(shortBubble!.width).toBeLessThan(footer!.width);
    expect(shortBubble!.x + shortBubble!.width).toBeCloseTo(footer!.x + footer!.width, 0);
    expect(calls.requests).toHaveLength(1);
    expect(calls.requests[0]).toMatchObject({ parent_id: null, time_scope: 'timeline', view: { as_of_ts: timestamp } });
    if (output) {
      await analysis(page).screenshot({ path: `${output}/${theme}-320-short.png`, animations: 'disabled' });
      for (let step = 0; step < 6; step++) await separator.press('ArrowLeft');
      await page.screenshot({ path: `${output}/${theme}-desktop-short.png`, animations: 'disabled' });
    }
    await button(card, '上一分支').click();
    await expect(bubble).toHaveText(longQuestion);
    await expect(savedCutoff).toBeVisible();

    await page.setViewportSize({ width: 500, height: 900 });
    await expect(savedCutoff).toHaveCSS('white-space', 'normal');
    for (const element of [scope(page), card]) {
      expect(await element.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
    }
  });

  test(`[F6][09] keeps branched session tree previews on one line at 320 px in ${theme}`, async ({ page }) => {
    await page.addInitScript(({ key, theme }) => localStorage.setItem(key, JSON.stringify({ themeMode: theme })),
      { key: UI_STORAGE_KEY, theme });
    const earlier = golden.turn_2.reopened;
    const longQuestion = `第三层的问题：${'核对最初的调查记录'.repeat(8)}\n再检查后续记录。`;
    const longAnswer = `第一份记录支持停机前的时间顺序。\n${'进一步核查原始材料和补充说明。'.repeat(4)}`;
    const deep = thirdBranch('-deep', longQuestion, earlier).reopened;
    const alternate = thirdBranch('-alt', '第二层的另一分支', golden.turn_1.reopened).reopened;
    const nodes = new Map([...deep.nodes, ...alternate.nodes].map(node =>
      [node.id, node.id === 'a2' ? { ...node, answer_preview: longAnswer } : node]));
    nodes.set('failed', { id: 'failed', parent_id: 'a2', kind: 'user', status: 'error',
      question_text: `没有收到回答。\n${'核对记录'.repeat(20)}` });
    nodes.set('stopped', { id: 'stopped', parent_id: 'a2', kind: 'user', status: 'canceled',
      question_text: `手动停止了回答。\n${'核对记录'.repeat(20)}` });
    await open(page, [], { initial: { ...deep, nodes: [...nodes.values()] } });
    await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', theme);
    const separator = page.getByRole('separator', { name: '调整检查器宽度' });
    await separator.press('Home');
    await expect(separator).toHaveAttribute('aria-valuenow', '320');
    await button(analysis(page), '会话树').press('Enter');
    const tree = sessionTree(page);
    const menu = tree.locator('.vt-analysis-menu');
    for (const [name, role, status] of [
      ['第三层的问题', '问'], ['第一份记录', '答'], ['没有收到回答', '问', '回答失败'], ['手动停止了回答', '问', '已停止'],
    ] as const) {
      const row = tree.getByRole('treeitem', { name });
      const preview = row.locator('.vt-analysis-tree-preview');
      expect(await preview.evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return new Set(Array.from(range.getClientRects(), rect => rect.y)).size;
      })).toBe(1);
      expect(await preview.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
      await expect(preview).toHaveCSS('text-overflow', 'ellipsis');
      const label = row.getByText(role, { exact: true });
      await expect(label).toBeVisible();
      expect(await contrast(label)).toBeGreaterThanOrEqual(4.5);
      expect(await contrast(preview)).toBeGreaterThanOrEqual(4.5);
      if (status) {
        const statusBox = (await row.getByText(status, { exact: true }).boundingBox())!;
        const previewBox = (await preview.boundingBox())!;
        expect(Math.abs(statusBox.y + statusBox.height / 2 - previewBox.y - previewBox.height / 2)).toBeLessThan(1);
      }
    }
    expect(await menu.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
    const output = process.env.SESSION_TREE_SCREENSHOTS;
    if (output) {
      await tree.getByRole('treeitem', { selected: true }).press('ArrowUp');
      await tree.screenshot({ path: `${output}/${theme}-320.png`, animations: 'disabled' });
    }
  });

  test(`[F6] keeps the answer toolbar on one line in ${theme} at default and minimum dock widths`, async ({ page }) => {
    await page.addInitScript(({ key, theme }) => localStorage.setItem(key, JSON.stringify({ themeMode: theme })),
      { key: UI_STORAGE_KEY, theme });
    await open(page, [], { initial: golden.turn_1.reopened });
    await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', theme);
    const turn = analysis(page).getByTestId('analysis-turn');
    const toolbar = turn.locator('.vt-analysis-answer-toolbar');
    const copy = button(toolbar, '复制（含引用）');
    const highlight = button(toolbar, '高亮此回合的引用');
    const follow = button(toolbar, '从这里追问');
    const time = toolbar.locator('time');
    const separator = page.getByRole('separator', { name: '调整检查器宽度' });
    for (const width of [420, 320]) {
      if (width === 320) await separator.press('Home');
      await expect(separator).toHaveAttribute('aria-valuenow', String(width));
      for (const eligible of [false, true]) {
        if (eligible) await button(turn, '改写重问').click();
        await expect(follow).toHaveCount(eligible ? 1 : 0);
        await copy.focus();
        await page.keyboard.press('Tab');
        await expect(highlight).toBeFocused();
        await page.keyboard.press('Tab');
        if (eligible) {
          await expect(follow).toBeFocused();
        } else {
          await expect(button(scope(page), '全案分析')).toBeFocused();
          await page.keyboard.press('Tab');
          await expect(timelineScope(page, latestCutoff)).toBeFocused();
          await page.keyboard.press('Tab');
          await expect(input(page)).toBeFocused();
        }
        const actions = eligible ? [copy, highlight, follow] : [copy, highlight];
        const boxes = await Promise.all([...actions, time].map(item => item.boundingBox()));
        const row = boxes[0]!;
        for (const [i, box] of boxes.entries()) {
          expect(Math.abs(box!.y + box!.height / 2 - row.y - row.height / 2)).toBeLessThan(1);
          if (i > 0) expect(box!.x).toBeGreaterThanOrEqual(boxes[i - 1]!.x + boxes[i - 1]!.width);
          if (i < actions.length) expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(24);
        }
        expect(await contrast(time)).toBeGreaterThanOrEqual(4.5);
      }
      const output = process.env.ANSWER_TOOLBAR_SCREENSHOTS;
      if (output) await analysis(page).screenshot({ path: `${output}/${theme}-${width}.png`, animations: 'disabled' });
      await button(analysis(page), `移除提示：改写：${question}`).click();
    }
  });
}

for (const theme of ['light', 'dark'] as const) for (const [width, height] of [[1440, 900], [1100, 800]]) {
  test(`[09] checks WCAG AA in ${theme} at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(({ key, theme }) => localStorage.setItem(key, JSON.stringify({ themeMode: theme })),
      { key: UI_STORAGE_KEY, theme });
    const calls = await open(page);
    await expect(page.getByTestId('workbench-root')).toHaveAttribute('data-workbench-theme', theme);
    const output = process.env.R8_ANALYSIS_SCREENSHOTS ?? process.env.R7_ANALYSIS_SCREENSHOTS;
    const shot = async (state: string) => {
      if (output) await page.screenshot({ path: `${output}/${width}x${height}-${theme}-${state}.png`, animations: 'disabled' });
    };
    await expect(analysis(page).getByText('从一个问题开始', { exact: true })).toBeVisible();
    await shot('empty');
    await ask(page, question);
    const chip = button(analysis(page), '[R1]').first();
    await expect(chip).toBeVisible();
    await expect(button(analysis(page), suggestion)).toBeVisible();
    expect(await contrast(chip)).toBeGreaterThanOrEqual(4.5);
    const processBar = analysis(page).getByTestId('analysis-process');
    const summary = processBar.locator(':scope > summary');
    await summary.scrollIntoViewIfNeeded();
    await shot('collapsed');
    await summary.click();
    await processBar.getByRole('heading').first().scrollIntoViewIfNeeded();
    await shot('expanded');
    await confirmCurrentAnswer(page);
    await shot('anchor');
    await button(analysis(page), '权限模式 · 只读').click();
    await expect(analysis(page).getByText('整理立即执行，裁决须确认')).toBeVisible();
    await shot('mode');
    await analysis(page).getByRole('button', { name: /^需审核.*所有修改须确认/ }).click();
    await expect(button(analysis(page), '权限模式 · 需审核')).toBeEnabled();
    await ask(page, followUp);
    const card = analysis(page).getByRole('region', { name: proposalTitle });
    const before = card.getByText('变更前').first();
    const after = card.getByText('变更后').first();
    await expect(before).toBeVisible();
    expect(calls.patches).toEqual([{ mode: 'review' }]);
    expect(calls.requests).toMatchObject([
      { parent_id: null, text: question, expected_mode: 'read_only' },
      { parent_id: 'a1', text: followUp, expected_mode: 'review' },
    ]);
    expect((await after.boundingBox())!.y).toBeGreaterThan((await before.boundingBox())!.y);
    const title = card.getByRole('heading', { name: proposalTitle, exact: true });
    const field = card.getByRole('heading', { name: '复核说明', exact: true });
    for (const label of [title, field, before, after, button(card, '确认')]) {
      expect(await contrast(label)).toBeGreaterThanOrEqual(4.5);
    }
    await shot('proposal');
    await button(analysis(page), '会话树').click();
    const tree = sessionTree(page);
    await expect(tree.getByRole('treeitem', { name: question })).toHaveAccessibleDescription('位于当前阅读路径');
    await expect(tree.getByRole('treeitem', { name: followUp })).toHaveAccessibleDescription('位于当前阅读路径');
    await shot('tree');
    await page.keyboard.press('Escape');
    const separator = page.getByRole('separator', { name: '调整检查器宽度' });
    await separator.press('Home');
    await expect(separator).toHaveAttribute('aria-valuenow', '320');
    const confirmBox = (await button(card, '确认').boundingBox())!;
    const dismissBox = (await button(card, '忽略').boundingBox())!;
    expect(dismissBox.y).toBeGreaterThanOrEqual(confirmBox.y + confirmBox.height);
  });
}
