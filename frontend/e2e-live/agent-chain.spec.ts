import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { expect, test as base, type Locator, type Page, type Response } from '@playwright/test';
import type { AgentSession, AgentSSEEvent, ConfirmProposalResponse } from '../src/api/agent-types';
import type { Snapshot } from '../src/api/types';
import { analysis } from '../src/i18n/zh-CN/analysis';

const start = Date.UTC(2025, 0, 2);
const organization = 'team';
const event = 'meeting';
const document = 'notice';
const statement = '现场组安排了复盘会议。';
const hypothesis = '复盘会议可能讨论了交接通知。';
const question = '案件中已有哪条会议记录？';
const answer = '现有人工记录显示，现场组安排了复盘会议 [R1]。';
const suggestion = '请隐藏这条会议记录。';

function call(name: string, args: Record<string, unknown>) {
  return { finish_reason: 'tool_calls', calls: [{ id: `call_${name}`, name, arguments: args }] };
}

function turn(text: string, rounds: ReturnType<typeof call>[] = [], delay = 0) {
  return { model_rounds: rounds, model_final: { finish_reason: 'stop', text, delay_s: delay } };
}

const test = base.extend<{
  liveCase: {
    id: string;
    api: string;
    relationId: string;
    script: (turns: Record<string, ReturnType<typeof turn>>) => Promise<void>;
  };
}>({
  liveCase: async ({ page }, use, testInfo) => {
    const request = page.request;
    const scriptPath = testInfo.config.metadata.agentScriptPath as string;
    const health = await request.get('/api/v1/health');
    expect(await health.json()).toMatchObject({ status: 'ok', app_mode: 'live', auth_required: true });
    expect((await request.get('/api/v1/cases')).status()).toBe(401);
    await expect(await request.post('/api/v1/auth/register', {
      data: { username: `agent-${randomUUID().slice(0, 16)}`, password: randomUUID() },
    })).toBeOK();
    const created = await request.post('/api/v1/cases', { data: { name: '交接调查', timezone: 'UTC' } });
    await expect(created).toBeOK();
    const { id } = await created.json() as { id: string };
    const api = `/api/v1/cases/${id}`;
    try {
      let version = 0;
      for (const [entityId, name, type] of [
        [organization, '现场组', 'Organization'], [event, '复盘会议', 'Event'], [document, '交接通知', 'Object'],
      ]) {
        const response = await request.put(`${api}/manual-entities/${entityId}`, { data: { name, type } });
        await expect(response).toBeOK();
        ({ version } = await response.json());
      }
      const response = await request.post(`${api}/relations`, { data: {
        version, from_entity: organization, to_entity: event, relation_type: 'RELATED_TO',
        predicate: '安排', statement, modality: 'stated', valid_at_ts: start,
      } });
      await expect(response).toBeOK();
      const { id: relationId } = await response.json() as { id: string };
      await use({ id, api, relationId, script: async turns => {
        const script = Object.fromEntries(Object.entries(turns).map(([text, data], index) => [
          `turn_${index + 1}`, { request: { text }, ...data },
        ]));
        await writeFile(scriptPath, JSON.stringify(script), { mode: 0o600 });
      } });
    } finally {
      try {
        const deleted = await request.delete(api);
        await expect(deleted).toBeOK();
        expect(deleted.status()).toBe(204);
        expect((await request.get(api)).status()).toBe(404);
      } finally {
        await rm(scriptPath, { force: true });
      }
    }
  },
});

const panel = (page: Page) => page.getByRole('region', { name: 'AI 分析', exact: true });
const button = (parent: Page | Locator, name: string) => parent.getByRole('button', { name, exact: true });
const input = (page: Page) => panel(page).getByRole('textbox', { name: '提问' });
const edge = (page: Page, id: string) => page.getByTestId(`relation-edge-${id}`);
const turns = (page: Page) => panel(page).getByTestId('analysis-turn');

test('[08][10] signs up and changes the password through the account menu', async ({ page, request }) => {
  const username = `account-${randomUUID().slice(0, 16)}`;
  const password = randomUUID();
  const nextPassword = randomUUID();
  const auth = '/api/v1/auth';
  const provider = '/api/v1/providers/llm';
  expect((await request.get(provider)).status()).toBe(401);

  await page.goto('/cases');
  await button(page, '注册新账号').click();
  await expect(page.getByLabel('邀请码（选填）')).toBeVisible();
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  const providerResponse = page.waitForResponse(response => new URL(response.url()).pathname === provider);
  await button(page, '注册并登录').click();
  expect((await providerResponse).status()).toBe(200);
  await expect(await request.post(`${auth}/login`, { data: { username, password } })).toBeOK();

  await page.getByLabel('当前账号').click();
  await button(page, '修改密码').click();
  const dialog = page.getByRole('dialog', { name: '修改密码' });
  await dialog.getByLabel('旧密码', { exact: true }).fill(password);
  await dialog.getByLabel('新密码', { exact: true }).fill(nextPassword);
  await dialog.getByLabel('确认新密码', { exact: true }).fill(nextPassword);
  const changed = page.waitForResponse(response => new URL(response.url()).pathname === `${auth}/password`);
  await button(dialog, '保存密码').click();
  expect((await changed).status()).toBe(204);
  await expect(dialog).toBeHidden();
  expect((await page.request.get(provider)).status()).toBe(200);
  expect((await request.get(provider)).status()).toBe(401);
  await expect(await request.post(`${auth}/login`, { data: { username, password: nextPassword } })).toBeOK();
});

async function open(page: Page, liveCase: { id: string; relationId: string }) {
  await page.goto(`/cases/${liveCase.id}`);
  await expect(edge(page, liveCase.relationId)).toBeVisible();
  await button(page, 'AI 分析').click();
  await expect(input(page)).toBeVisible();
}

async function send(page: Page, text?: string) {
  if (text !== undefined) await input(page).fill(text);
  await button(panel(page), '发送问题').click();
}

function nextTurn(page: Page) {
  return page.waitForResponse(response => response.request().method() === 'POST'
    && /\/agent\/sessions\/[^/]+\/turns$/.test(new URL(response.url()).pathname));
}

async function readTurn(response: Response): Promise<AgentSSEEvent[]> {
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('text/event-stream');
  const frames = [...(await response.text()).matchAll(/^event: (\w+)\ndata: (.+)$/gm)]
    .map(([, event, data]) => ({ event, data: JSON.parse(data) }) as AgentSSEEvent);
  expect(frames.filter(frame => frame.event === 'done' || frame.event === 'error')
    .map(frame => frame.event)).toEqual(['done']);
  return frames;
}

test('[F6][11] reads without selection, reopens the same leaf and switches real siblings', async ({ page, liveCase }) => {
  const followUp = '这条记录能确认到什么程度？';
  const firstRewrite = '记录里提到了谁？';
  const secondRewrite = '还缺少什么信息？';
  // The public manual-relation API creates no source excerpts, so get verifies the seeded relation itself.
  await liveCase.script({
    [question]: turn(`${answer}\n\n## 下一步\n- ${suggestion}`, [
      call('list_relations', {
        entity_ids: [organization], other_entity_ids: [], source_ids: [], types: [], verification_states: [],
        modalities: [], has_open_review: 'any', at_ts: 'reference', window: 'none', include_history: true,
        include_future: false, order: 'time', cursor: '', limit: 5, include_hidden: false,
      }),
      call('get', { ids: [liveCase.relationId], include_hidden: false }),
    ]),
    [followUp]: turn('会议安排仍待核实 [R1]。'),
    [firstRewrite]: turn('该人工记录提到了现场组 [R1]。'),
    [secondRewrite]: turn('可补充会议通知或签到记录。'),
  });

  await open(page, liveCase);
  const sent = nextTurn(page);
  await send(page, question);
  const response = await sent;
  expect(response.request().postDataJSON()).toMatchObject({
    text: question, parent_id: null, origin: 'typed', time_scope: 'timeline', view: { selected_ids: [] },
  });
  expect(response.request().postDataJSON()).not.toHaveProperty('evidence_cutoff_date');
  const frames = await readTurn(response);
  const steps = frames.filter(frame => frame.event === 'step').map(frame => frame.data);
  expect(steps.map(step => [step.batch, step.name, step.status]))
    .toEqual([[undefined, 'read_source', 'done'], [1, 'list_relations', 'done'], [2, 'get', 'done']]);
  expect(steps[0].summary_zh).toBe('已载入时间点卷宗（1 条关系，0 段原文）');
  expect(frames.find(frame => frame.event === 'citations')?.data).toMatchObject({
    items: [{ tag: 'R1', relation_id: liveCase.relationId, flags: expect.arrayContaining(['unsourced']) }],
  });
  expect(frames.flatMap(frame => frame.event === 'token' ? [frame.data.text] : []).join(''))
    .toBe(`${answer}\n\n## 下一步\n- ${suggestion}`);
  const done = frames.find(frame => frame.event === 'done')!;
  expect(done.data.next_steps).toEqual([suggestion]);
  const leaf = done.data.assistant_node_id;
  const sessionPath = new URL(response.url()).pathname.replace(/\/turns$/, '');
  const process = panel(page).getByTestId('analysis-process');
  const summary = process.locator(':scope > summary');
  await expect(process).toHaveCount(1);
  await expect(summary).toHaveText(/^调查过程 · 2 步 · 用时 [\d.]+ 秒$/);
  expect((await summary.boundingBox())!.height).toBeLessThan(25);
  await expect(process.getByRole('listitem')).toHaveCount(0);
  await summary.click();
  await expect(process.getByRole('heading', { name: analysis.timelineDossier })).toBeVisible();
  await summary.click();

  const renderedAnswer = panel(page).getByTestId('analysis-answer');
  await expect(renderedAnswer).toHaveText(answer);
  await button(renderedAnswer, '[R1]').click();
  await expect(page.getByRole('region', { name: '详情', exact: true })).toContainText(statement);
  await button(page, '← 返回 AI 分析').click();
  await expect(button(renderedAnswer, '[R1]')).toBeVisible();
  await expect(button(panel(page).getByRole('group', { name: '下一步' }), suggestion)).toBeEnabled();

  const reopened = page.waitForResponse(raw => {
    const url = new URL(raw.url());
    return raw.request().method() === 'GET' && url.pathname === sessionPath && url.searchParams.get('leaf') === leaf;
  });
  await page.reload();
  await expect(edge(page, liveCase.relationId)).toBeVisible();
  if (!await panel(page).isVisible()) await button(page, 'AI 分析').click();
  const saved = await reopened;
  expect(saved.status()).toBe(200);
  const session = await saved.json() as AgentSession;
  await summary.click();
  await expect(process.getByRole('listitem')).toHaveCount(3);
  await summary.click();
  expect(session.path.at(-1)).toMatchObject({ id: leaf, kind: 'assistant', payload: {
    text: answer, citations: frames.find(frame => frame.event === 'citations')?.data, next_steps: [suggestion],
  } });
  await expect(turns(page)).toContainText(question);
  await expect(renderedAnswer).toHaveText(answer);
  await expect(button(renderedAnswer, '[R1]')).toBeVisible();
  await expect(summary).toHaveText(/^调查过程 · 2 步 · 用时 [\d.]+ 秒$/);
  await expect(button(panel(page), suggestion)).toBeVisible();

  const sentFollowUp = nextTurn(page);
  await send(page, followUp);
  const followUpResponse = await sentFollowUp;
  expect(followUpResponse.request().postDataJSON()).toMatchObject({ parent_id: leaf, text: followUp });
  await readTurn(followUpResponse);
  await expect(turns(page)).toHaveCount(2);
  const latest = turns(page).last();
  await expect(button(latest, '[R1]')).toBeVisible();
  await button(panel(page), '会话树').click();
  const tree = panel(page).getByRole('tree');
  await expect(tree.getByRole('treeitem')).toHaveCount(4);
  await expect(tree.getByRole('treeitem', { name: question })).toBeVisible();
  await expect(tree.getByRole('treeitem', { name: followUp })).toBeVisible();
  await expect(tree.getByRole('treeitem', { name: '会议安排仍待核实' })).toBeVisible();
  await page.keyboard.press('Escape');

  for (const rewrite of [firstRewrite, secondRewrite]) {
    await latest.locator('.vt-analysis-question').hover();
    await button(latest, '改写重问').click();
    const sentRewrite = nextTurn(page);
    await send(page, rewrite);
    const rewritten = await sentRewrite;
    expect(rewritten.request().postDataJSON()).toMatchObject({ parent_id: leaf, text: rewrite });
    await readTurn(rewritten);
    await expect(latest).toContainText(rewrite);
  }
  await button(latest, '上一分支').click();
  await expect(latest).toContainText('2/3');
  await expect(latest).toContainText(firstRewrite);
  await button(latest, '上一分支').click();
  await expect(latest).toContainText(followUp);
  await button(latest, '下一分支').click();
  await expect(latest).toContainText(firstRewrite);
  await button(latest, '下一分支').click();
  await expect(latest).toContainText(secondRewrite);
});

test('[F6][11] propagates actions, confirmations and both undo routes to the canvas', async ({ page, liveCase }) => {
  const create = `请创建人工猜想：${hypothesis}`;
  const verify = '请将原来的会议安排记录标为已核实。';
  await liveCase.script({
    [create]: turn('已记录人工猜想。', [call('act', {
      kind: 'create_hypothesis', reason: '分析师要求记录候选解释', args: {
        from_entity: event, to_entity: document, relation_type: 'RELATED_TO', predicate: '讨论',
        statement: hypothesis, modality: 'suspected', valid_at_ts: start, invalid_at_ts: 'open', tags: [],
      },
    })]),
    [verify]: turn(`已提议修改核实状态，等待确认。\n\n## 下一步\n- ${suggestion}`, [call('act', {
      kind: 'set_verification', reason: '分析师要求修改核实状态',
      args: { relation_id: liveCase.relationId, verification_state: 'verified' },
    })]),
    [suggestion]: turn('已提议隐藏会议记录，等待确认。', [call('act', {
      kind: 'set_visibility', reason: '暂时隐藏会议记录',
      args: { entities: [], relations: [{ id: liveCase.relationId, hidden: true }] },
    })]),
  });
  await open(page, liveCase);

  await button(panel(page), '权限模式 · 需审核').click();
  await panel(page).getByRole('button', { name: /自动整理.*整理立即执行/ }).click();
  await expect(button(panel(page), '权限模式 · 自动整理')).toBeEnabled();
  const created = page.waitForResponse(raw => new URL(raw.url()).pathname === `${liveCase.api}/snapshot` && raw.ok());
  const sent = nextTurn(page);
  await send(page, create);
  const response = await sent;
  expect(response.request().postDataJSON()).toMatchObject({ origin: 'typed' });
  expect(await readTurn(response)).toContainEqual({ event: 'action', data: expect.objectContaining({
    kind: 'create_hypothesis', undo_available: true,
  }) });
  const snapshot = await (await created).json() as Snapshot;
  const newRelation = snapshot.relations.find(relation => relation.statement === hypothesis);
  expect(newRelation).toMatchObject({ is_unsourced_hypothesis: true });
  const newEdge = edge(page, newRelation!.id);
  await expect(newEdge).toBeVisible();
  await button(turns(page).last(), '撤销').click();
  await expect(turns(page).last().getByText('已撤销', { exact: true })).toBeVisible();
  await expect(newEdge).toHaveCount(0);

  await send(page, verify);
  const verification = panel(page).getByRole('region', { name: '修改核实状态' });
  const seedEdge = edge(page, liveCase.relationId);
  await expect(verification).toContainText('待确认');
  await expect(seedEdge).toHaveAttribute('data-verification-state', 'unverified');
  const confirmation = page.waitForResponse(raw => /\/agent\/proposals\/[^/]+\/confirm$/.test(raw.url()));
  await button(verification, '确认').click();
  const confirmed = await confirmation;
  expect(confirmed.status()).toBe(200);
  const { decision_id } = await confirmed.json() as ConfirmProposalResponse;
  expect(decision_id).toBeTruthy();
  await expect(seedEdge).toHaveAttribute('data-verification-state', 'verified');
  await expect(verification).toContainText('已执行 · 撤销');
  const undone = page.waitForResponse(raw => new URL(raw.url()).pathname === `${liveCase.api}/decisions/${decision_id}/undo`);
  await button(verification, '撤销').click();
  expect((await undone).status()).toBe(200);
  await expect(verification).toContainText('已撤销');
  await expect(seedEdge).toHaveAttribute('data-verification-state', 'unverified');

  await button(panel(page).getByRole('group', { name: '下一步' }), suggestion).click();
  await expect(input(page)).toHaveValue(suggestion);
  const sentSuggestion = nextTurn(page);
  await send(page);
  const suggested = await sentSuggestion;
  expect(suggested.request().postDataJSON()).toMatchObject({ origin: 'suggested', text: suggestion });
  const frames = await readTurn(suggested);
  expect(frames.some(frame => frame.event === 'action')).toBe(false);
  const proposal = frames.find(frame => frame.event === 'proposal')!;
  expect(proposal.data.kind).toBe('set_visibility');
  const visibility = panel(page).getByRole('region', { name: '修改可见性' });
  await expect(visibility).toContainText('待确认');
  await expect(seedEdge).toBeVisible();
  const visibilityConfirmation = page.waitForResponse(raw => new URL(raw.url()).pathname
    === `${liveCase.api}/agent/proposals/${proposal.data.node_id}/confirm`);
  await button(visibility, '确认').click();
  const visibilityReceipt = await visibilityConfirmation;
  expect(visibilityReceipt.status()).toBe(200);
  expect(await visibilityReceipt.json()).toMatchObject({ decision_id: null });
  await expect(visibility).toContainText('已执行 · 撤销');
  await expect(seedEdge).toHaveAttribute('data-analyst-hidden', 'true');
  await expect(seedEdge).toHaveAttribute('data-faded', 'true');
  const actionUndo = page.waitForResponse(raw => new URL(raw.url()).pathname
    === `${liveCase.api}/agent/actions/${proposal.data.node_id}/undo`);
  await button(visibility, '撤销').click();
  expect((await actionUndo).status()).toBe(200);
  await expect(visibility).toContainText('已撤销');
  await expect(seedEdge).toBeVisible();
  await expect(seedEdge).not.toHaveAttribute('data-analyst-hidden');
});

test('[F6][11] switching from organizing to review requires a proposal for a typed organizing write', async ({ page, liveCase }) => {
  const hide = '请隐藏该条记录。';
  await liveCase.script({
    [hide]: turn('请查看本轮整理结果。', [
      call('case_overview', { include_hidden: false }),
      call('act', { kind: 'set_visibility', reason: '整理视图',
        args: { entities: [], relations: [{ id: liveCase.relationId, hidden: true }] } }),
    ]),
  });
  await open(page, liveCase);
  await button(panel(page), '权限模式 · 需审核').click();
  await panel(page).getByRole('button', { name: /自动整理.*整理立即执行/ }).click();
  const sent = nextTurn(page);
  await send(page, hide);
  const frames = await readTurn(await sent);
  const tools = frames.filter(frame => frame.event === 'step').map(frame => frame.data);
  expect(tools.slice(0, 2).map(step => [step.batch, step.name, step.status]))
    .toEqual([[undefined, 'read_source', 'done'], [1, 'case_overview', 'done']]);
  expect(frames.find(frame => frame.event === 'action')?.data.kind).toBe('set_visibility');
  await expect(turns(page).locator('.vt-analysis-question').getByText(analysis.modes.auto_organize, { exact: true })).toBeVisible();
  const seedEdge = edge(page, liveCase.relationId);
  await expect(seedEdge).toHaveAttribute('data-analyst-hidden', 'true');
  await expect(seedEdge).toHaveAttribute('data-faded', 'true');
  await button(turns(page), '撤销').click();
  await expect(seedEdge).toBeVisible();
  await expect(seedEdge).not.toHaveAttribute('data-analyst-hidden');
  await button(panel(page), '权限模式 · 自动整理').click();
  await panel(page).getByRole('button', { name: /需审核.*所有修改须确认/ }).click();
  const sentWrite = nextTurn(page);
  await send(page, hide);
  const writes = await readTurn(await sentWrite);
  expect(writes.some(frame => frame.event === 'action')).toBe(false);
  expect(writes.find(frame => frame.event === 'proposal')?.data.kind).toBe('set_visibility');
  await expect(turns(page).last().locator('.vt-analysis-question').getByText(analysis.modes.review, { exact: true })).toBeVisible();
  await expect(turns(page).last().getByRole('region', { name: '修改可见性' })).toContainText('待确认');
  await expect(seedEdge).toBeVisible();
  await expect(seedEdge).not.toHaveAttribute('data-analyst-hidden');
});

test('[F6][11] stops the provider, persists cancellation and successfully asks again', async ({ page, liveCase }) => {
  const analyze = '请概览案件中的记录。';
  const steps = [call('case_overview', { include_hidden: false })];
  await liveCase.script({ [analyze]: turn('未停止的回答。', steps, 30) });
  await open(page, liveCase);
  const started = nextTurn(page);
  await send(page, analyze);
  const sessionPath = new URL((await started).url()).pathname.replace(/\/turns$/, '');
  await expect(turns(page).getByTestId('analysis-process').locator(':scope > summary'))
    .toHaveText('查看案件概览，共 3 个实体、1 条关系、0 项开放复核。');
  await button(panel(page), '停止生成').click();
  await expect(turns(page).getByText('已停止生成。', { exact: true })).toBeVisible();
  await expect(turns(page).getByTestId('analysis-answer')).toHaveCount(0);
  await expect.poll(async () => {
    const response = await page.request.get(sessionPath);
    await expect(response).toBeOK();
    return (await response.json() as AgentSession).nodes.find(node => node.kind === 'user')?.status;
  }).toBe('canceled');

  await liveCase.script({ [analyze]: turn('案件包含一条人工会议记录。', steps) });
  const retried = nextTurn(page);
  await button(turns(page), '重问').click();
  const retry = await retried;
  expect(retry.request().postDataJSON()).toMatchObject({ parent_id: null, text: analyze });
  await readTurn(retry);
  await expect(turns(page)).toContainText('2/2');
  await expect(turns(page).getByTestId('analysis-answer')).toHaveText('案件包含一条人工会议记录。');
  await expect(turns(page).getByTestId('analysis-process').locator(':scope > summary'))
    .toHaveText(/^调查过程 · 1 步 · 用时 [\d.]+ 秒$/);
  await button(turns(page), '上一分支').click();
  await expect(turns(page).getByText('已停止生成。', { exact: true })).toBeVisible();
});
