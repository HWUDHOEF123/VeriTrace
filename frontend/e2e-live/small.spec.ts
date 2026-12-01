import { randomUUID } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { AgentSSEEvent, AgentSession, AgentTurnRequest } from '../src/api/agent-types';
import writeTurn from '../../fixtures/contracts/agent-small-lookup.json' with { type: 'json' };
import type { Snapshot } from '../src/api/types';
import { computeTimeSpan } from '../src/engine/temporal';

async function openPanel(page: Page, id: string) {
  await page.goto(`/cases/${id}`);
  const panel = page.getByRole('region', { name: 'AI 分析', exact: true });
  if (!await panel.isVisible()) await page.getByRole('button', { name: 'AI 分析', exact: true }).click();
  return panel;
}

function readTurn(body: string) {
  const events = [...body.matchAll(/^event: (\w+)\ndata: (.+)$/gm)]
    .map(([, event, data]) => ({ event, data: JSON.parse(data) }) as AgentSSEEvent);
  expect(events.at(-1)?.event).toBe('done');
  return events;
}

async function ask(page: Page, panel: Locator, question: string) {
  await panel.getByRole('textbox', { name: '提问' }).fill(question);
  const sent = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/turns'));
  await panel.getByRole('button', { name: '发送问题' }).click();
  const response = await sent;
  expect(response.status()).toBe(200);
  return { events: readTurn(await response.text()), submitted: response.request().postDataJSON() };
}

test('[F6] small-case S citation navigation and lookup-backed review proposal', async ({ page }, info) => {
  const path = info.config.metadata.agentScriptPath as string;
  const request = page.request;
  const read = '第一份材料怎么说？';
  const followUp = '这条猜想还要做什么？';
  await expect(await request.post('/api/v1/auth/register', { data: {
    username: 'r9-' + randomUUID().slice(0, 12), password: randomUUID(),
  } })).toBeOK();
  const created = await request.post('/api/v1/cases', { data: { name: '小案件查找', timezone: 'UTC' } });
  await expect(created).toBeOK();
  const { id } = await created.json();
  try {
    for (const [key, name] of [['a', '甲组'], ['b', '乙组']]) {
      await expect(await request.put(`/api/v1/cases/${id}/manual-entities/${key}`, {
        data: { name, type: 'Organization' },
      })).toBeOK();
    }
    await writeFile(path, JSON.stringify({
      turn_1: { request: { text: read }, model_rounds: [],
        model_final: { text: '可查阅这份材料的原文 [S1]。', finish_reason: 'stop' } },
      turn_2: writeTurn,
      turn_3: { request: { text: followUp }, model_rounds: [],
        model_final: { text: '这条猜想仍需审核。', finish_reason: 'stop' } },
    }), { mode: 0o600 });

    const sample = 'scenario-a-nvidia';
    const sampleResponse = await request.get(`/api/v1/cases/${sample}/snapshot`);
    await expect(sampleResponse).toBeOK();
    const snapshot = await sampleResponse.json() as Snapshot;
    const samplePanel = await openPanel(page, sample);
    const first = await ask(page, samplePanel, read);
    expect(first.submitted).toMatchObject({
      time_scope: 'timeline', view: { as_of_ts: computeTimeSpan(snapshot).maxTs },
    });
    expect(first.submitted).not.toHaveProperty('evidence_cutoff_date');
    await expect(samplePanel.getByRole('button', { name: /权限模式 · 只读/ })).toBeDisabled();
    const steps = first.events.filter(e => e.event === 'step');
    expect(steps).toHaveLength(1);
    expect(steps[0].data).toMatchObject({ name: 'read_source', status: 'done',
      summary_zh: /^已载入时间点卷宗/,
    });
    expect(steps[0].data.batch).toBeUndefined();
    const citation = first.events.find(e => e.event === 'citations')?.data.items[0];
    const source = snapshot.sources.find(s => s.id === citation?.source_id)!;
    expect(source).toBeDefined();
    expect(citation).toMatchObject({ tag: 'S1', flags: source.synthetic ? ['synthetic'] : [] });
    await samplePanel.getByRole('button', { name: '[S1]', exact: true }).click();
    await expect(page.getByRole('region', { name: '详情', exact: true })).toContainText(source.title);
    await page.getByRole('button', { name: '← 返回 AI 分析' }).click();
    await expect(samplePanel.getByRole('button', { name: '[S1]', exact: true })).toBeVisible();

    const response = await request.get(`/api/v1/cases/${id}/snapshot`);
    await expect(response).toBeOK();
    const manualSnapshot = await response.json() as Snapshot;
    const asOfTs = computeTimeSpan(manualSnapshot).maxTs;
    // Seed the historical full-case turn with its small-case lookup tool through the public API.
    const sessions = `/api/v1/cases/${id}/agent/sessions`;
    const createdSession = await request.post(sessions, { data: {} });
    await expect(createdSession).toBeOK();
    const session = await createdSession.json() as AgentSession;
    const seeded = await request.post(`${sessions}/${session.id}/turns`, { data: {
      text: writeTurn.request.text, parent_id: null, origin: 'typed', time_scope: 'full_case',
      view: { selected_ids: [], as_of_ts: asOfTs },
    } satisfies AgentTurnRequest });
    await expect(seeded).toBeOK();
    const events = readTurn(await seeded.text());
    expect(events.slice(1, 3).map(e => e.event)).toEqual(['step', 'proposal']);
    expect(events.filter(e => e.event === 'step').map(({ data }) => ({
      name: data.name,
      status: data.status,
      batch: data.batch,
      summary: data.summary_zh,
      tags: data.issued_tags,
    }))).toEqual([
      { name: 'lookup', status: 'done', batch: 1, summary: '找到 2 个修改对象。', tags: [] },
    ]);
    expect(events.find(e => e.event === 'proposal')?.data.kind).toBe('create_hypothesis');
    expect(events.some(e => e.event === 'action')).toBe(false);
    const panel = await openPanel(page, id);
    const turns = panel.getByTestId('analysis-turn');
    await expect(turns).toContainText('全案分析');
    await expect(panel.getByRole('button', { name: '确认', exact: true })).toBeVisible();
    await expect(panel).toContainText('待确认');
    const process = panel.getByTestId('analysis-process');
    await process.locator(':scope > summary').click();
    await expect(process.getByRole('heading', { name: '查找「甲组 乙组」的修改对象' })).toBeVisible();

    const next = await ask(page, panel, followUp);
    expect(next.submitted).toMatchObject({
      parent_id: events.find(e => e.event === 'done')!.data.assistant_node_id,
      time_scope: 'timeline', view: { as_of_ts: asOfTs },
    });
    expect(next.submitted).not.toHaveProperty('evidence_cutoff_date');
    await expect(turns).toHaveCount(2);
    await expect(turns.first()).toContainText('全案分析');
    await expect(turns.last()).toContainText('截至 ');
  } finally {
    await rm(path, { force: true });
    await expect(await request.delete(`/api/v1/cases/${id}`)).toBeOK();
  }
});
