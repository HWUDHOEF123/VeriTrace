import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentCitationFlag, AgentProposalStatus, AgentProposalNode, AgentSession, AgentSSEEvent, AgentStepNode, AgentTurnRequest, PatchAgentSessionRequest } from '../../api/agent-types';
import { makeCaseInfo, makeEntity, makeRelation } from '../../api/__tests__/fixtures';
import type { Snapshot } from '../../api/types';
import { formatCaseTime } from '../../engine/time/format';
import { analysis as copy } from '../../i18n/zh-CN/analysis';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { AgentPanel } from '../AgentPanel';
import { AnalysisPanel } from '../../inspector/AnalysisPanel';
import { AgentWrite } from '../AgentWrite';
import { AnswerMarkdown } from '../AnswerMarkdown';
import { StepBar } from '../StepBar';
import { CitationChip } from '../CitationChip';
import { CitationQuote } from '../CitationQuote';
import { answerBody, errorText, formatEventTime, recordTurnFrame, sessionAt } from '../session';
import { ApiError, onQuotaExhaustion } from '../../api/client';
import { encodeFrames, golden, recordedAnswer, streamResponse } from './golden';

const initial = useWorkbenchStore.getState();
const snapshot: Snapshot = {
  schema_version: '2.1', case: makeCaseInfo('case-1'), version: 7,
  entities: [], relations: [], sources: [], reviews: [], layout: { version: 0, positions: {} },
};

beforeEach(() => {
  sessionStorage.clear();
  useWorkbenchStore.setState({ ...initial, snapshot, appMode: 'live', activeCaseId: snapshot.case.id }, true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function panel(current = snapshot) {
  return render(<AgentPanel snapshot={current} open inspect={vi.fn()} close={vi.fn()} />);
}

function withLatestEvent(timestamp: number): Snapshot {
  return { ...snapshot, entities: [makeEntity({ id: 'later-event', first_seen_ts: timestamp })] };
}

const hints = () => within(screen.getByRole('group', { name: '视图提示' }));
const button = (name: string) => screen.getByRole('button', { name });
const fill = (value: string) => fireEvent.change(screen.getByRole('textbox', { name: '提问' }), { target: { value } });

async function confirmCurrentAnswer() {
  await screen.findByRole('button', { name: '复制（含引用）' });
  fireEvent.click(button('会话树'));
  fireEvent.click(screen.getByRole('treeitem', { name: /^回答：/, selected: true }));
}

function historyNetwork() {
  const active = { ...golden.turn_1.reopened, title: '同名调查' };
  const inactive = { ...golden.session, id: 'sess2', title: active.title };
  const reads: string[] = [];
  const writes: { method: string; path: string; body?: object }[] = [];
  const result = { active, reads, writes, fail: false };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const path = String(url).split('/agent/')[1];
    const method = init?.method;
    if (path === 'sessions') return Response.json([active, inactive]);
    if (method === 'PATCH' || method === 'DELETE') {
      writes.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return result.fail ? Response.json({ code: 'invalid_state' }, { status: 409 }) : new Response(null, { status: 204 });
    }
    reads.push(path);
    return Response.json(path.startsWith('sessions/sess1') ? active : inactive);
  });
  return result;
}

async function openHistory() {
  panel();
  await confirmCurrentAnswer();
  fill('保留这份追问草稿');
  const trigger = button('历史会话');
  fireEvent.click(trigger);
  const history = within(screen.getByRole('group', { name: '历史会话' }));
  const [activeRow, inactiveRow] = history.getAllByRole('listitem');
  return { history, activeRow: within(activeRow), inactiveRow: within(inactiveRow) };
}

function expectActiveDraft() {
  expect(screen.getByTestId('analysis-answer')).toHaveTextContent('现有材料无法确认哪一种解释成立');
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue('保留这份追问草稿');
  expect(screen.getByText('接续：' + golden.turn_1.request.text)).toBeVisible();
}

it('[F6][09] targets inactive history actions by id when session titles match', async () => {
  const { active, writes, reads } = historyNetwork();
  const { history, activeRow, inactiveRow } = await openHistory();
  const pencil = inactiveRow.getByRole('button', { name: `重命名会话「${active.title}」` });
  assertActiveRow();
  fireEvent.click(pencil);
  const editor = inactiveRow.getByRole('textbox', { name: `会话「${active.title}」的名称` });
  expect(editor).toHaveFocus();
  expect(editor).toMatchObject({ selectionStart: 0, selectionEnd: active.title.length });
  fireEvent.change(editor, { target: { value: '第一份改名草稿' } });
  fireEvent.keyDown(editor, { key: 'Escape' });
  expect(pencil).toHaveFocus();
  expect(writes).toEqual([]);

  fireEvent.click(pencil);
  const editing = inactiveRow.getByRole('textbox');
  fireEvent.change(editing, { target: { value: '  另一份调查  ' } });
  fireEvent.keyDown(editing, { key: 'Enter' });
  fireEvent.blur(editing);
  await inactiveRow.findByRole('button', { name: '另一份调查' });
  const remove = inactiveRow.getByRole('button', { name: '删除会话「另一份调查」' });
  remove.focus();
  fireEvent.click(remove);
  expect(screen.getByRole('dialog', { name: '删除会话' })).toHaveTextContent('删除会话「另一份调查」及其所有分支？');
  fireEvent(screen.getByRole('dialog', { name: '删除会话' }), new Event('cancel', { bubbles: false, cancelable: true }));
  expect(remove).toHaveFocus();
  expect(writes).toEqual([{ method: 'PATCH', path: 'sessions/sess2', body: { title: '另一份调查' } }]);
  fireEvent.click(remove);
  fireEvent.click(button('确认删除'));
  await waitFor(() => expect(history.getAllByRole('listitem')).toHaveLength(1));
  expect(writes).toEqual([
    { method: 'PATCH', path: 'sessions/sess2', body: { title: '另一份调查' } },
    { method: 'DELETE', path: 'sessions/sess2' },
  ]);
  expect(reads).toEqual(['sessions/sess1']);
  assertActiveRow();
  expectActiveDraft();

  function assertActiveRow() {
    expect(activeRow.getByRole('button', { name: active.title })).toHaveAttribute('aria-current', 'true');
  }
});

it('[F6][09] keeps the name input and saved row when history writes fail', async () => {
  const network = historyNetwork();
  network.fail = true;
  const { activeRow, inactiveRow } = await openHistory();
  fireEvent.click(inactiveRow.getByRole('button', { name: '重命名会话「同名调查」' }));
  const editor = inactiveRow.getByRole('textbox');
  fireEvent.change(editor, { target: { value: '保存失败的调查标题' } });
  fireEvent.keyDown(editor, { key: 'Enter' });
  await inactiveRow.findByText('保存失败，请重试。');
  expect(editor).toHaveValue('保存失败的调查标题');
  expect(editor).toHaveFocus();
  fireEvent.keyDown(editor, { key: 'Escape' });
  expect(inactiveRow.getByRole('button', { name: '同名调查' })).toBeVisible();

  fireEvent.click(activeRow.getByRole('button', { name: '删除会话「同名调查」' }));
  fireEvent.click(button('确认删除'));
  await waitFor(() => expect(button('新会话')).toBeEnabled());
  expect(activeRow.getByRole('button', { name: '同名调查' })).toHaveAttribute('aria-current', 'true');
  expectActiveDraft();
  expect(network.writes).toEqual([
    { method: 'PATCH', path: 'sessions/sess2', body: { title: '保存失败的调查标题' } },
    { method: 'DELETE', path: 'sessions/sess1' },
  ]);

  network.fail = false;
  fireEvent.click(activeRow.getByRole('button', { name: '删除会话「同名调查」' }));
  fireEvent.click(button('确认删除'));
  await waitFor(() => expect(inactiveRow.getByRole('button', { name: '同名调查' })).toHaveAttribute('aria-current', 'true'));
  expect(network.reads).toEqual(['sessions/sess1', 'sessions/sess2']);
  expect(screen.queryByTestId('analysis-answer')).toBeNull();
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue('');
  expect(screen.queryByText('接续：' + golden.turn_1.request.text)).toBeNull();
});

function network({ initial, readBranch, next = golden.turn_1.reopened, readGate, stream = () => streamResponse(golden.turn_1.frames) }: {
  initial?: AgentSession;
  readBranch?: (path: string) => AgentSession | Response | Promise<AgentSession | Response>;
  next?: AgentSession | (() => AgentSession);
  readGate?: Promise<void>;
  stream?: (signal?: AbortSignal) => Response;
}) {
  const requests: AgentTurnRequest[] = [];
  const reads: string[] = [];
  const patches: PatchAgentSessionRequest[] = [];
  let completed = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const path = String(url).split('/agent/')[1] ?? '';
    if (path === 'sessions') return Response.json(init?.method === 'POST' ? golden.session : initial ? [initial] : []);
    if (path.endsWith('/turns')) {
      requests.push(JSON.parse(String(init?.body)));
      completed = true;
      return stream(init?.signal ?? undefined);
    }
    if (path.startsWith('sessions/')) {
      if (init?.method === 'PATCH') {
        patches.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      reads.push(path);
      if (!completed) {
        const value = await readBranch?.(path);
        return value instanceof Response ? value : Response.json(value ?? initial);
      }
      if (readGate) await readGate;
      return Response.json(typeof next === 'function' ? next() : next);
    }
    throw new Error('Unexpected request ' + url);
  });
  return { requests, reads, patches };
}

it('[F6] renders the golden answer identically from fragmented SSE and from GET ?leaf=', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  let releaseSaved!: () => void;
  const readGate = new Promise<void>(resolve => { releaseSaved = resolve; });
  const calls = network({ stream: () => new Response(body), readGate });
  const rendered = panel();
  await screen.findByText('从一个问题开始');
  fill(golden.turn_1.request.text);
  fireEvent.click(button('发送问题'));
  await screen.findByRole('button', { name: '停止生成' });
  const [first, rest] = [golden.turn_1.frames.slice(0, -3), golden.turn_1.frames.slice(-3)];
  const encoder = new TextEncoder();
  await act(async () => controller.enqueue(encoder.encode(encodeFrames(first.slice(0, 1)))));
  expect(screen.getByTestId('analysis-process').firstElementChild).toHaveTextContent('正在分析');
  const receipt = first.findIndex(frame => frame.event === 'step');
  await act(async () => controller.enqueue(encoder.encode(encodeFrames(first.slice(1, receipt)))));
  expect(screen.getByTestId('analysis-answer')).toHaveTextContent('先找出双方各自对停机原因的说法。');
  await act(async () => controller.enqueue(encoder.encode(encodeFrames(first.slice(receipt)))));
  expect(screen.getByTestId('analysis-answer')).not.toHaveTextContent('先找出双方各自对停机原因的说法。');
  expect(screen.queryByText('思考过程')).toBeNull();
  for (const frame of first) if (frame.event === 'reasoning') expect(screen.queryByText(frame.data.text)).toBeNull();
  const process = screen.getByTestId('analysis-process');
  expect(process.firstElementChild).toHaveTextContent('读取河湾检测组的 1 条原文摘录。');
  expect(screen.getByTestId('analysis-process')).not.toHaveAttribute('open');
  expect(screen.queryByRole('button', { name: '复制（含引用）' })).toBeNull();
  await act(async () => controller.enqueue(encoder.encode(encodeFrames(rest.slice(0, 1)))));
  expect(screen.getByTestId('analysis-answer')).not.toHaveTextContent('下一步');
  expect(screen.queryByRole('group', { name: '下一步' })).toBeNull();

  await act(async () => {
    controller.enqueue(encoder.encode(encodeFrames(rest.slice(1))));
    controller.close();
  });
  function view() {
    const process = screen.getByTestId('analysis-process');
    if (!process.hasAttribute('open')) fireEvent.click(process.querySelector('summary')!);
    const answer = screen.getByTestId('analysis-answer');
    return {
      text: answer.textContent,
      citations: within(answer).getAllByRole('button').map(item => item.textContent),
      process: screen.getByTestId('analysis-process').textContent,
      suggestions: within(screen.getByRole('group', { name: '下一步' })).getAllByRole('button').map(item => item.textContent),
    };
  }
  const streamed = view();
  expect(streamed.process).toContain('调查过程 · 4 步 · 用时 3 秒');
  expect(screen.getByTestId('analysis-process').querySelectorAll('h4')).toHaveLength(2);
  expect(streamed.process).toContain('先找出双方各自对停机原因的说法。');
  expect(streamed.process).toContain('核对原文摘录');
  expect(calls.patches).toEqual([]);
  expect(screen.queryByRole('time')).toBeNull();
  releaseSaved();
  await screen.findByRole('time');
  expect(screen.getByRole('time')).toHaveAttribute('datetime', new Date(golden.turn_1.reopened.path.at(-1)!.created_at_ts).toISOString());
  expect(calls.reads).toEqual(['sessions/sess1?leaf=a1']);
  expect(calls.patches).toEqual([]);
  expect(view()).toEqual(streamed);
  rendered.unmount();
  vi.restoreAllMocks();

  const reopening = network({ initial: golden.turn_1.reopened });
  panel();
  await screen.findByRole('button', { name: '复制（含引用）' });
  expect(reopening.reads).toEqual(['sessions/sess1?leaf=a1']);
  expect(view()).toEqual(streamed);
});

it.each(['direct', 'action', 'proposal'] as const)('[F6] streams a %s reply without retaining a tool preamble', async kind => {
  const answer = '这是直接可见的最终答复。';
  const saved = recordedAnswer(answer, { items: [], judgments: [] }, '检查案件记录');
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const calls = network({ next: saved.reopened, stream: () => new Response(new ReadableStream({
    start(value) { controller = value; },
  })) });
  const emit = (...frames: AgentSSEEvent[]) => act(async () => {
    controller.enqueue(new TextEncoder().encode(encodeFrames(frames)));
  });
  panel();
  await screen.findByText('从一个问题开始');
  fill('检查案件记录');
  fireEvent.click(button('发送问题'));
  await screen.findByRole('button', { name: '停止生成' });
  await emit(saved.frames[0]);
  if (kind !== 'direct') {
    await emit({ event: 'token', data: { text: '先处理这个请求。' } });
    expect(screen.getByTestId('analysis-answer')).toHaveTextContent('先处理这个请求。');
    await emit(golden.turn_2.frames.find(frame => frame.event === kind)!);
    expect(screen.queryByTestId('analysis-answer')).toBeNull();
  }
  await emit({ event: 'token', data: { text: answer } });
  expect(screen.getByTestId('analysis-answer')).toHaveAttribute('data-streaming', 'true');
  expect(screen.getByTestId('analysis-answer')).toHaveTextContent(answer);
  await emit(saved.frames.at(-1)!);
  await act(async () => controller.close());
  await waitFor(() => expect(button('新会话')).toBeEnabled());
  expect(calls.reads).toEqual([`sessions/sess1?leaf=${saved.reopened.last_leaf_id}`]);
  expect(calls.patches).toEqual([]);
  expect(screen.getByTestId('analysis-answer').textContent).toBe(answer);
});

it('[F6] buffers partial and complete suggestion headings without suppressing an ordinary heading', () => {
  const text = '结论。\n\n';
  for (const heading of ['#', '##', '## ', '## 下', '## 下一', '## 下一步', '## 下一步\n- 跟进？']) {
    expect(answerBody(text + heading, true)).toBe('结论。');
  }
  expect(answerBody(text + '## 下一轮证据', true)).toContain('## 下一轮证据');
  expect(answerBody(text + '## 下一步\n- 跟进？')).toBe('结论。');
});

it.each<[AgentCitationFlag, string]>([
  ['invalid', '无效引用'], ['refuted', '已证伪'], ['hypothesis', '含人工猜想'],
  ['unsourced', '无信源摘录'], ['synthetic', '含推演'], ['changed', '已变化'], ['deleted', '已删除'],
])('[F6] displays citation flag %s as text', (flag, label) => {
  render(<CitationChip tag="R1" item={{ tag: 'R1', flags: [flag] }} snapshot={snapshot} inspect={vi.fn()} />);
  fireEvent.click(button('[R1]'));
  expect(within(screen.getByRole('group', { name: '引用 [R1]' })).getByText(label)).toBeVisible();
});

it('[F6] renders the answer without judgment markers when judgments are empty', () => {
  const invalid = golden.citation_validation;
  const unsupported = '目前材料不足。（置信度：低）';
  render(<AnswerMarkdown text={invalid.text + '\n- ' + unsupported} citation={tag => '[' + tag + ']'}
    judgments={invalid.citations.judgments} />);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(screen.queryByText('无效引用 R99')).not.toBeInTheDocument();
  expect(screen.queryByText('缺乏依据')).not.toBeInTheDocument();
});

it('[F6] keeps an unlocated historical citation in the preview and suppresses deleted wording', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ text: '原先保存的摘录' }));
  const inspect = vi.fn();
  const item = { tag: 'S1', source_id: 's1', flags: [] };
  const binding = { stepId: 'read', tag: { ...item, chunk_index: 0, read_version: 1 } };
  const current: Snapshot = { ...snapshot, sources: [{ id: 's1', title: '材料', kind: 'note', source_type: 'note',
    reliability_tier: 2, tier_origin: 'manual', reference_time_ts: 1, status: 'committed',
    synthetic: false, current_chunk: 1, chunk_count: 1, stage: null }] };
  const view = render(<CitationChip tag="S1" item={item} binding={binding} snapshot={current} inspect={inspect} />);
  fireEvent.click(button('[S1]'), { detail: 1 });
  expect(await screen.findByText('原先保存的摘录')).toBeVisible();
  expect(screen.getByText(/未定位/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '打开信源详情' })).toBeNull();
  view.rerender(<CitationChip tag="S1" item={item} binding={binding} snapshot={snapshot} inspect={inspect} />);
  expect(screen.getByText('已删除')).toBeVisible();
  expect(screen.queryByText('原先保存的摘录')).toBeNull();
  expect(inspect).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['suggested', 'typed'] as const)('[F6] sends an %s follow-up on the completed leaf', async origin => {
  const initial = structuredClone(golden.turn_1.reopened);
  for (const node of initial.path) if (node.kind === 'user') node.payload.evidence_cutoff_date = '2025-01-04';
  const asOf = Date.UTC(2025, 0, 7, 12);
  useWorkbenchStore.setState({ asOfTs: asOf });
  const { requests, reads, patches } = network({
    initial, next: golden.turn_2.reopened, stream: () => streamResponse(golden.turn_2.frames),
  });
  panel(withLatestEvent(asOf + 86_400_000));
  const suggested = await screen.findByRole('button', { name: '能否找到停机前后的供电记录与流量联锁日志？' });
  fireEvent.click(suggested);
  const suggestedText = suggested.textContent!;
  expect(hints().getByText('截至 2025-01-07 20:00')).toBeVisible();
  expect(screen.getByTestId('analysis-turn')).toHaveTextContent('仅用截至 2025-01-04 的材料');
  const edited = '请先检查时间戳。';
  if (origin === 'typed') fill(edited);
  fireEvent.click(button('发送问题'));
  await waitFor(() => expect(button('新会话')).toBeEnabled());
  expect(reads).toEqual(['sessions/sess1', 'sessions/sess1?leaf=a2']);
  expect(patches).toEqual([]);
  expect(requests[0]).not.toHaveProperty('evidence_cutoff_date');
  expect(requests).toEqual([expect.objectContaining({
    parent_id: 'a1', origin, expected_mode: 'review', text: origin === 'typed' ? edited : suggestedText,
    time_scope: 'timeline', view: expect.objectContaining({ as_of_ts: asOf }),
  })]);
});

it('[F6] rewrites and re-asks a follow-up on the original parent', async () => {
  const initial = structuredClone(golden.turn_2.reopened);
  for (const node of initial.path) if (node.kind === 'user' && node.id === 'u2') node.payload.evidence_cutoff_date = '2025-01-05';
  const { requests, reads, patches } = network({
    initial, next: golden.turn_2.reopened, stream: () => streamResponse(golden.turn_2.frames),
  });
  const asOf = Date.UTC(2025, 0, 3, 12);
  panel(withLatestEvent(asOf + 86_400_000));
  const rewrites = await screen.findAllByRole('button', { name: '改写重问' });
  fireEvent.click(rewrites[1]);
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue(golden.turn_2.request.text);
  expect(screen.getAllByTestId('analysis-turn')[1]).toHaveTextContent('仅用截至 2025-01-05 的材料');
  fill('改写后的问题');
  act(() => useWorkbenchStore.setState({ asOfTs: asOf }));
  fireEvent.click(button('发送问题'));
  await waitFor(() => expect(button('新会话')).toBeEnabled());
  expect(reads).toEqual(['sessions/sess1', 'sessions/sess1?leaf=a2']);
  expect(patches).toEqual([]);
  expect(requests[0]).toMatchObject({ parent_id: 'a1', origin: 'typed', text: '改写后的问题',
    time_scope: 'timeline', view: { as_of_ts: asOf } });
});

it.each([
  ['isPlaying', 'full_case'], ['isScrubbing', 'timeline'],
] as const)('[F3][F6] samples the live cursor while %s and submits %s', async (motion, expectedScope) => {
  const settled = Date.UTC(2025, 5, 30, 15, 30, 42, 125);
  const asOf = Date.UTC(2025, 5, 30, 20, 15, 7, 321);
  const range = { minTs: settled, maxTs: asOf };
  const current = withLatestEvent(expectedScope === 'full_case' ? asOf : asOf + 60_000);
  current.case = { ...snapshot.case, timezone: 'Asia/Shanghai' };
  current.entities.push(makeEntity({ id: 'first-event', first_seen_ts: settled }));
  useWorkbenchStore.setState({ asOfTs: settled, settledAsOfTs: settled, timelineRange: range });
  const { requests } = network({});
  panel(current);
  await screen.findByText('从一个问题开始');
  expect(hints().getByText('截至 2025-06-30 23:30:42')).toBeVisible();
  fill('分析材料');
  act(() => useWorkbenchStore.setState({ [motion]: true, asOfTs: asOf }));
  expect(hints().getByText('跟随时间轴')).toBeVisible();
  expect(hints().getByRole('button', { name: '时间切面 · 跟随时间轴', pressed: true })).toBeVisible();
  expect(requests).toEqual([]);
  fireEvent.keyDown(screen.getByRole('textbox', { name: '提问' }), { key: 'Enter' });
  await waitFor(() => expect(requests[0]).toMatchObject({
    time_scope: expectedScope, view: { as_of_ts: asOf, window_start_ts: settled }, parent_id: null,
  }));
  expect(useWorkbenchStore.getState()[motion]).toBe(true);
  act(() => useWorkbenchStore.setState({ [motion]: false }));
  expect(hints().getByText('截至 2025-07-01 04:15:07')).toBeVisible();
});

it.each([null, Date.UTC(2025, 0, 3, 12)])('[F6] sends the first question with cursor %s', async asOfTs => {
  useWorkbenchStore.setState({ asOfTs });
  const { requests } = network({});
  panel(asOfTs === null ? snapshot : withLatestEvent(asOfTs + 86_400_000));
  await screen.findByText('从一个问题开始');
  expect(hints().getByText(asOfTs === null ? '全案分析' : '截至 2025-01-03 20:00')).toBeVisible();
  expect(hints().queryByRole('combobox')).not.toBeInTheDocument();
  fill('分析案件材料');
  fireEvent.click(button('发送问题'));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).not.toHaveProperty('evidence_cutoff_date');
  expect(requests[0].time_scope).toBe(asOfTs === null ? 'full_case' : 'timeline');
  expect(requests[0].expected_mode).toBe('read_only');
  expect(requests[0].view.as_of_ts).toBe(asOfTs ?? 0);
});

it('[F6][09] uses the case end without a custom range and permits cursor-scoped overrides', async () => {
  const latest = Date.UTC(2025, 0, 7, 12);
  useWorkbenchStore.setState({ asOfTs: latest });
  const { requests } = network({});
  const current = withLatestEvent(latest);
  current.entities.push(makeEntity({ id: 'first-event', first_seen_ts: latest - 10_000 }));
  panel(current);
  await screen.findByText('从一个问题开始');
  const scope = () => within(screen.getByRole('group', { name: '分析范围' }));
  async function submit(text: string, timeScope: 'full_case' | 'timeline', cursor: number) {
    const previous = requests.length;
    fill(text);
    fireEvent.click(button('发送问题'));
    await waitFor(() => expect(requests).toHaveLength(previous + 1));
    expect(requests[previous]).toMatchObject({ time_scope: timeScope, view: { as_of_ts: cursor } });
    await waitFor(() => expect(button('新会话')).toBeEnabled());
  }
  expect(scope().getByRole('button', { name: '全案分析', pressed: true })).toBeVisible();
  await submit('全案', 'full_case', latest);
  const latestSlice = scope().getByRole('button', { name: '时间切面 · 截至 2025-01-07 20:00' });
  fireEvent.click(latestSlice);
  expect(latestSlice).toHaveAttribute('aria-pressed', 'true');
  await submit('末尾切面', 'timeline', latest);

  const earlier = latest - 1000;
  act(() => useWorkbenchStore.setState({ asOfTs: earlier,
    timelineRange: { minTs: latest - 10_000, maxTs: earlier } }));
  expect(scope().getByRole('button', { name: '时间切面 · 截至 2025-01-07 19:59:59', pressed: true })).toBeVisible();
  await submit('切面', 'timeline', earlier);
  fireEvent.click(scope().getByRole('button', { name: '全案分析' }));
  expect(scope().getByRole('button', { name: '全案分析', pressed: true })).toBeVisible();
  await submit('提前全案', 'full_case', earlier);
  act(() => useWorkbenchStore.setState({ asOfTs: latest - 2000 }));
  expect(scope().getByRole('button', { name: '时间切面 · 截至 2025-01-07 19:59:58', pressed: true })).toBeVisible();
});

it('[F6][09] clears selected and detail hints together', async () => {
  const current = { ...snapshot, entities: [makeEntity({ id: 'a', name: '甲' }), makeEntity({ id: 'b', name: '乙' })] };
  useWorkbenchStore.setState({ snapshot: current, analysisHintIds: ['a'], analysisDetailHint: { kind: 'entity', id: 'b' } });
  network({});
  panel(current);
  await screen.findByText('从一个问题开始');
  expect(hints().getByText('甲')).toBeVisible();
  expect(hints().getByText('详情 · 乙')).toBeVisible();
  fireEvent.click(button('清空提示'));
  expect(hints().queryByText('甲')).toBeNull();
  expect(hints().queryByText('详情 · 乙')).toBeNull();
  expect(useWorkbenchStore.getState().analysisHintIds).toEqual([]);
});

it('[F6][09] shows a jump badge only for pending proposals on writable cases', async () => {
  const root = golden.turn_2.reopened;
  const scroll = vi.fn();
  network({ initial: root });
  const view = panel();
  const badge = await screen.findByRole('button', { name: '待确认提议 (1)' });
  const card = document.querySelector('.vt-analysis-proposal')!;
  Object.defineProperty(card, 'scrollIntoView', { value: scroll });
  fireEvent.click(badge);
  expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
  view.unmount();
  vi.restoreAllMocks();
  const dismissed = { ...root, nodes: root.nodes.map(node => node.kind === 'proposal' ? { ...node, status: 'dismissed' as const } : node) };
  network({ initial: dismissed });
  const next = panel();
  await screen.findByText('已忽略');
  expect(screen.queryByRole('button', { name: /待确认提议/ })).toBeNull();
  next.unmount();
  vi.restoreAllMocks();
  const sample = { ...snapshot, case: { ...snapshot.case, read_only: true } };
  useWorkbenchStore.setState({ snapshot: sample });
  network({ initial: root });
  panel(sample);
  await screen.findByText('官方示例仅支持只读模式');
  expect(screen.queryByRole('button', { name: /待确认提议/ })).toBeNull();
});

it('[F6] continues the conversation after an empty result at an earlier cursor', async () => {
  const notice = '这个时间点没有可分析的图谱记录。';
  const saved = structuredClone(golden.turn_1.reopened);
  saved.path = saved.path.filter(node => node.kind === 'user' || node.kind === 'assistant');
  saved.nodes = [{ ...saved.nodes[0] }, { ...saved.nodes.at(-1)!, parent_id: saved.nodes[0].id }];
  const asOf = Date.UTC(2025, 0, 3, 12);
  for (const node of saved.path) {
    if (node.kind === 'user') {
      node.payload.time_scope = 'timeline';
      node.payload.view.as_of_ts = asOf;
    }
    if (node.kind === 'assistant') {
      node.payload = { ...node.payload, text: notice, next_steps: [], citations: { items: [], judgments: [] } };
    }
  }
  const frames: AgentSSEEvent[] = [
    golden.turn_1.frames[0], { event: 'token', data: { text: notice } }, golden.turn_1.frames.at(-1)!,
  ];
  useWorkbenchStore.setState({ asOfTs: asOf });
  const { requests } = network({ next: saved, stream: () => streamResponse(frames) });
  const later = asOf + 86_400_000;
  panel(withLatestEvent(later + 86_400_000));
  await screen.findByText('从一个问题开始');
  fill('这时发生了什么？');
  fireEvent.click(button('发送问题'));
  expect(await screen.findByTestId('analysis-answer')).toHaveTextContent(notice);
  await waitFor(() => expect(button('新会话')).toBeEnabled());
  expect(requests).toHaveLength(1);
  act(() => useWorkbenchStore.setState({ asOfTs: later }));
  expect(hints().getByText('截至 2025-01-04 20:00')).toBeVisible();
  expect(screen.getByTestId('analysis-turn')).toHaveTextContent('截至 2025-01-03 20:00');
  fill('原文怎么说？');
  fireEvent.click(button('发送问题'));
  await waitFor(() => expect(requests[1]).toMatchObject({
    parent_id: 'a1', time_scope: 'timeline', view: { as_of_ts: later },
  }));
});

it('[F6] changes the next turn mode through PATCH and preserves the mode on earlier questions', async () => {
  const { patches, requests } = network({ initial: golden.turn_1.reopened });
  panel();
  await screen.findByRole('button', { name: '复制（含引用）' });
  fireEvent.click(button('权限模式 · 需审核'));
  fireEvent.click(screen.getByRole('button', { name: /自动整理.*整理立即执行，裁决须确认/ }));
  await waitFor(() => expect(button('权限模式 · 自动整理')).toBeEnabled());
  expect(screen.getByTestId('analysis-turn').querySelector('.vt-analysis-question small')).toHaveTextContent('需审核');
  expect(patches).toEqual([{ mode: 'auto_organize' }]);
  expect(requests).toEqual([]);
});

it('[F6] opens a different case with its own analysis scope and draft', async () => {
  network({});
  const asOfTs = Date.UTC(2025, 0, 3, 12);
  useWorkbenchStore.setState({ analysisPanelOpen: true, asOfTs });
  render(<AnalysisPanel inspect={vi.fn()} close={vi.fn()} />);
  await screen.findByText('从一个问题开始');
  fill('上一案件的问题');
  const next = { ...snapshot, case: makeCaseInfo('case-2') };
  act(() => useWorkbenchStore.setState({ snapshot: next, activeCaseId: next.case.id }));
  act(() => useWorkbenchStore.getState().openAnalysis());
  await screen.findByText('从一个问题开始');
  expect(hints().getByText('截至 2025-01-03 20:00')).toBeVisible();
  expect(screen.getByLabelText('提问')).toHaveValue('');
});

it('[F6] uses the current cursor when starting a new session', async () => {
  network({ initial: golden.turn_1.reopened });
  useWorkbenchStore.setState({ asOfTs: Date.UTC(2025, 0, 3, 12) });
  panel();
  await screen.findByRole('button', { name: '复制（含引用）' });
  expect(hints().getByText('截至 2025-01-03 20:00')).toBeVisible();
  expect(screen.getByTestId('analysis-turn')).toHaveTextContent('全案分析');
  fireEvent.click(button('新会话'));
  await screen.findByText('从一个问题开始');
  expect(hints().getByText('截至 2025-01-03 20:00')).toBeVisible();
});

it('[F6] keeps the current scope and draft if opening a new session fails', async () => {
  const saved = golden.turn_1.reopened;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/sessions')) {
      if (init?.method === 'POST') throw new TypeError('Connection lost');
      return Response.json([saved]);
    }
    return Response.json(saved);
  });
  useWorkbenchStore.setState({ asOfTs: Date.UTC(2025, 0, 3, 12) });
  panel();
  await confirmCurrentAnswer();
  fill('失败后保留这份草稿');
  fireEvent.click(button('新会话'));
  await screen.findByRole('alert');
  expect(hints().getByText('截至 2025-01-03 20:00')).toBeVisible();
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue('失败后保留这份草稿');
  expect(screen.getByText('接续：' + golden.turn_1.request.text)).toBeVisible();
});

it('[F6] prevents an unknown parent from silently becoming an empty path', () => {
  expect(() => sessionAt(golden.turn_1.reopened, 'another-leaf')).toThrow();
  expect(sessionAt(golden.turn_1.reopened, null).path).toEqual([]);
});

it.each([false, true])('[F6] restores the bound parent before POST when permission changed = %s', async modeChanged => {
  const root: AgentSession = { ...golden.turn_1.reopened, path: golden.turn_1.reopened.path.map(node =>
    node.kind === 'user' ? { ...node, payload: { ...node.payload, evidence_cutoff_date: '2025-03-01' } } : node) };
  const text = '同级问题';
  const other: AgentSession = { ...root, nodes: [...root.nodes,
    { id: 'u-other', kind: 'user', status: 'done', parent_id: null, question_text: text },
    { id: 'a-other', kind: 'assistant', status: 'done', parent_id: 'u-other' },
  ], path: [ { id: 'u-other', kind: 'user', created_at_ts: root.updated_at_ts, payload: { ...golden.turn_1.request, text } }, root.path.at(-1)! ]
    .map(node => node.kind === 'assistant' ? { ...node, id: 'a-other' } : node) as AgentSession['path'] };
  const initial = { ...root, nodes: other.nodes };
  const refreshed: AgentSession = { ...initial, mode: 'auto_organize' };
  const { reads, requests, patches } = network({
    initial,
    readBranch: path => path.endsWith('a-other') ? other
      : modeChanged && path.endsWith('a1') ? refreshed : initial,
    next: modeChanged ? refreshed : golden.turn_2.reopened,
    stream: () => modeChanged ? Response.json({
      code: 'invalid_state', details: { reason: 'session_mode_changed' },
    }, { status: 409 }) : streamResponse(golden.turn_2.frames),
  });
  const asOf = Date.UTC(2025, 2, 7, 12);
  panel(withLatestEvent(asOf + 86_400_000));
  fill('保留草稿');
  await confirmCurrentAnswer();
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveFocus();
  expect(reads).toEqual(['sessions/sess1']);
  expect(button('上一分支')).toBeDisabled();
  fireEvent.click(button('下一分支'));
  await waitFor(() => expect(document.getElementById('analysis-question-u-other')).toHaveFocus());
  expect(button('下一分支')).toBeDisabled();
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue('保留草稿');
  expect(screen.getByText('接续：' + golden.turn_1.request.text)).toBeVisible();
  expect(requests).toEqual([]);
  expect(patches).toEqual([]);
  act(() => useWorkbenchStore.setState({ asOfTs: asOf }));
  fireEvent.click(button('发送问题'));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(reads.slice(0, 3)).toEqual(['sessions/sess1', 'sessions/sess1?leaf=a-other', 'sessions/sess1?leaf=a1']);
  expect(requests[0]).toMatchObject({ parent_id: 'a1', text: '保留草稿', time_scope: 'timeline',
    expected_mode: 'review', view: { as_of_ts: asOf } });
  if (modeChanged) {
    expect(await screen.findByRole('alert')).toHaveTextContent('会话权限已变化');
    expect(button('权限模式 · 自动整理')).toBeEnabled();
    expect(screen.getByTestId('analysis-turn')).toHaveTextContent(text);
    expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue('保留草稿');
    expect(screen.getByText('接续：' + golden.turn_1.request.text)).toBeVisible();
    expect(requests).toHaveLength(1);
    expect(patches).toEqual([]);
  }
});

function branchedSession() {
  const initial: AgentSession = { ...golden.session, last_leaf_id: 'tree-a2', nodes: [], path: [] };
  const paths = new Map<string, AgentSession['path']>();
  const branches = [[0, null], [1, 0], [4, 0], [2, 1], [3, 1], [5, 4]] as const;
  for (const [id, ancestor] of branches) {
    const u = `tree-u${id}`;
    const a = `tree-a${id}`;
    const parent = ancestor === null ? null : `tree-a${ancestor}`;
    const text = `问题 ${id}`;
    initial.nodes.push(
      { id: u, kind: 'user', parent_id: parent, status: 'done', question_text: text },
      { id: a, kind: 'assistant', parent_id: u, status: 'done', answer_preview: id === 3 ? undefined : `回答摘要 ${id}` },
    );
    paths.set(a, [...(parent ? paths.get(parent)! : []),
      { id: u, kind: 'user', created_at_ts: 1, payload: { ...golden.turn_1.request, text } },
      { id: a, kind: 'assistant', created_at_ts: 2, payload: {
        text: `回答正文 ${id}`, citations: { items: [], judgments: [] }, next_steps: [], model: '', thinking: 'off',
      } },
    ]);
  }
  initial.path = paths.get(initial.last_leaf_id!)!;
  return { initial, read: (path: string) => ({ ...initial, path: paths.get(path.split('leaf=')[1]) ?? initial.path }) };
}

const treeRow = (name: string) => screen.getByRole('treeitem', { name });
const treeTrigger = () => button('会话树');
const composerInput = () => screen.getByRole('textbox', { name: '提问' });

it('[F6] offers follow-up only for a different composer parent and sends the retargeted draft', async () => {
  const { reads, patches, requests } = network({ initial: golden.turn_2.reopened });
  panel();
  await screen.findByText(golden.turn_2.request.text);
  const [older, latest] = screen.getAllByTestId('analysis-turn').map(turn => within(turn));
  const followUp = { name: '从这里追问' };
  expect(older.getByRole('button', followUp)).toBeEnabled();
  expect(latest.queryByRole('button', followUp)).not.toBeInTheDocument();

  const draft = '用另一份记录核对。';
  fill(draft);
  fireEvent.click(older.getByRole('button', { name: '改写重问' }));
  expect(screen.getByText('改写：' + golden.turn_1.request.text)).toBeVisible();
  expect(latest.getByRole('button', followUp)).toBeEnabled();
  expect(older.getByRole('button', followUp)).toBeEnabled();

  fireEvent.click(older.getByRole('button', followUp));
  expect(older.queryByRole('button', followUp)).not.toBeInTheDocument();
  expect(screen.getByText('接续：' + golden.turn_1.request.text)).toBeVisible();
  fireEvent.click(latest.getByRole('button', followUp));
  expect(latest.queryByRole('button', followUp)).not.toBeInTheDocument();
  expect(older.getByRole('button', followUp)).toBeEnabled();
  expect(screen.getByText('接续：' + golden.turn_2.request.text)).toBeVisible();
  expect(composerInput()).toHaveFocus();
  expect(composerInput()).toHaveValue(draft);
  expect(reads).toEqual(['sessions/sess1']);
  expect(patches).toEqual([]);
  expect(requests).toEqual([]);
  fireEvent.click(button('发送问题'));
  await waitFor(() => expect(requests).toEqual([expect.objectContaining({ parent_id: 'a2', text: draft })]));
});

it.each(['', '（信源已删除）'])('[F6] omits follow-up for an unreadable older answer %j', async text => {
  const saved = golden.turn_2.reopened;
  network({ initial: { ...saved, path: saved.path.map(node => node.kind === 'assistant' && node.id === 'a1'
    ? { ...node, payload: { ...node.payload, text } } : node) } });
  panel();
  await screen.findByText(golden.turn_2.request.text);
  const older = within(screen.getAllByTestId('analysis-turn')[0]);
  expect(older.getByRole('button', { name: '复制（含引用）' })).toBeVisible();
  expect(older.queryByRole('button', { name: '从这里追问' })).not.toBeInTheDocument();
});

it.each([
  { row: '问题：问题 0', parent: null, chip: '改写：问题 0', kept: '保留原草稿', shown: ['回答正文 0', '回答正文 1', '回答正文 2'] },
  { row: '回答：回答摘要 0', parent: 'tree-a0', chip: '接续：问题 0', kept: '保留原草稿', shown: ['回答正文 0'] },
  { row: '问题：问题 5', parent: 'tree-a4', chip: '改写：问题 5', kept: '', shown: ['回答正文 0', '回答正文 4'] },
  { row: '回答：回答摘要 4', parent: 'tree-a4', chip: '接续：问题 4', kept: '保留原草稿', shown: ['回答正文 0', '回答正文 4'] },
])('[F6] confirms $row on its exact parent and sends the bound draft', async ({ row, parent, chip, kept, shown }) => {
  const { initial, read } = branchedSession();
  const { reads, requests, patches } = network({ initial, readBranch: read,
    stream: () => Response.json({ code: 'invalid_state' }, { status: 409 }),
  });
  const asOf = Date.UTC(2025, 0, 3, 12);
  panel(withLatestEvent(asOf + 86_400_000));
  await screen.findByText('回答正文 2');
  fill(kept);
  fireEvent.click(treeTrigger());
  const current = treeRow('回答：回答摘要 2');
  expect(current).toHaveFocus();
  expect(current).toHaveAttribute('aria-selected', 'true');
  expect(current).toHaveAttribute('aria-level', '6');
  expect(current).toHaveAttribute('data-on-path', 'true');
  fireEvent.keyDown(current, { key: 'ArrowDown' });
  const question = treeRow('问题：问题 3');
  expect(question).toHaveFocus();
  expect(question).toHaveAttribute('aria-selected', 'false');
  fireEvent.keyDown(question, { key: 'ArrowRight' });
  expect(treeRow('回答：查看回答')).toHaveFocus();
  fireEvent.keyDown(treeRow('回答：查看回答'), { key: 'Escape' });
  expect(treeTrigger()).toHaveFocus();
  expect(screen.queryByRole('tree', { name: '会话树' })).toBeNull();
  expect(reads).toEqual(['sessions/sess1']);
  expect(composerInput()).toHaveValue(kept);
  expect(screen.getByText('回答正文 2')).toBeVisible();

  fireEvent.click(treeTrigger());
  const rows = screen.getAllByRole('treeitem');
  const index = rows.indexOf(treeRow(row));
  fireEvent.keyDown(treeRow('回答：回答摘要 2'), { key: 'Home' });
  for (const step of rows.slice(0, index)) fireEvent.keyDown(step, { key: 'ArrowDown' });
  expect(treeRow(row)).toHaveFocus();
  fireEvent.keyDown(treeRow(row), { key: 'Enter' });
  expect(await screen.findByText(chip)).toBeVisible();
  expect(screen.queryByRole('tree', { name: '会话树' })).toBeNull();
  expect(composerInput()).toHaveFocus();
  expect(composerInput()).toHaveValue(kept || '问题 5');
  expect(screen.queryAllByTestId('analysis-answer').map(answer => answer.textContent)).toEqual(shown);
  expect(reads).toEqual(parent === 'tree-a4' ? ['sessions/sess1', 'sessions/sess1?leaf=tree-a4'] : ['sessions/sess1']);
  expect(requests).toEqual([]);

  fireEvent.click(treeTrigger());
  expect(treeRow(row)).toHaveFocus();
  expect(treeRow(row)).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(treeRow(row), { key: 'Escape' });
  act(() => useWorkbenchStore.setState({ asOfTs: asOf }));
  fireEvent.click(button('发送问题'));
  await waitFor(() => expect(requests[0]).toMatchObject({
    parent_id: parent, text: kept || '问题 5', time_scope: 'timeline', view: { as_of_ts: asOf },
  }));
  expect(patches).toEqual([]);
  expect(reads).toHaveLength(parent === 'tree-a4' ? 2 : 1);
});

it('[F6] cancels the pending read before native close and keeps the focused row mounted until toggle', async () => {
  const { initial, read } = branchedSession();
  let resolveOld!: (value: AgentSession) => void;
  const pending = new Promise<AgentSession>(resolve => { resolveOld = resolve; });
  network({ initial, readBranch: path => path.endsWith('tree-a4') ? pending : read(path) });
  panel();
  await screen.findByText('回答正文 2');
  fireEvent.click(treeTrigger());
  const tree = screen.getByRole('tree', { name: '会话树' });
  const row = treeRow('回答：回答摘要 4');
  fireEvent.click(row);
  expect(row).toHaveFocus();
  fireEvent(tree, Object.assign(new Event('beforetoggle'), { newState: 'closed' }));
  expect(row).toHaveFocus();
  await act(async () => resolveOld(read('leaf=tree-a4')));
  expect(screen.queryByText('接续：问题 4')).not.toBeInTheDocument();

  const outside = composerInput();
  outside.focus();
  fireEvent(tree, Object.assign(new Event('toggle'), { newState: 'closed' }));
  expect(tree).not.toBeVisible();
  expect(outside).toHaveFocus();
});

it('[F6] rolls back a failed exact read and ignores an older response after a second choice', async () => {
  const { initial, read } = branchedSession();
  let resolveOld!: (value: AgentSession) => void;
  const pending = new Promise<AgentSession>(resolve => { resolveOld = resolve; });
  let attempts = 0;
  const { reads, patches } = network({ initial, readBranch: path => path.endsWith('tree-a4')
    ? ++attempts === 1 ? Response.json({ code: 'not_found' }, { status: 404 }) : pending
    : read(path),
  });
  panel();
  await screen.findByText('回答正文 2');
  fireEvent.click(treeTrigger());
  fireEvent.click(treeRow('回答：回答摘要 2'));
  fill('保留目标和草稿');
  fireEvent.click(treeTrigger());
  fireEvent.click(treeRow('回答：回答摘要 4'));
  expect(await screen.findByRole('alert')).toHaveTextContent('找不到该会话或对象');
  expect(screen.getByText('回答正文 2')).toBeVisible();
  expect(screen.getByText('接续：问题 2')).toBeVisible();
  expect(composerInput()).toHaveValue('保留目标和草稿');
  fireEvent.click(treeRow('回答：回答摘要 4'));
  fireEvent.click(treeRow('回答：回答摘要 0'));
  await act(async () => resolveOld(read('leaf=tree-a4')));
  expect(screen.getByText('接续：问题 0')).toBeVisible();
  expect(screen.getByText('回答正文 0')).toBeVisible();
  expect(screen.queryByText('回答正文 4')).toBeNull();
  expect(composerInput()).toHaveValue('保留目标和草稿');
  expect(reads).toEqual(['sessions/sess1', 'sessions/sess1?leaf=tree-a4', 'sessions/sess1?leaf=tree-a4']);
  expect(patches).toEqual([]);
});

it('[F6] cancels a pending selection when sending and keeps tree browsing read-only during the turn', async () => {
  const { initial, read } = branchedSession();
  let resolveOld!: (value: AgentSession) => void;
  const pending = new Promise<AgentSession>(resolve => { resolveOld = resolve; });
  let finish!: ReadableStreamDefaultController<Uint8Array>;
  const { requests } = network({ initial, readBranch: path => path.endsWith('tree-a4') ? pending : read(path),
    stream: () => new Response(new ReadableStream({ start(controller) { finish = controller; } })),
  });
  panel();
  await screen.findByText('回答正文 2');
  fill('发送当前分支');
  fireEvent.click(treeTrigger());
  fireEvent.click(treeRow('回答：回答摘要 4'));
  fireEvent.click(button('发送问题'));
  await screen.findByRole('button', { name: '停止生成' });
  await act(async () => resolveOld(read('leaf=tree-a4')));

  const root = treeRow('问题：问题 0');
  expect(root).toHaveAttribute('aria-disabled', 'true');
  fireEvent.keyDown(document.activeElement!, { key: 'Home' });
  expect(root).toHaveFocus();
  fireEvent.keyDown(root, { key: 'Enter' });
  expect(screen.getByRole('tree', { name: '会话树' })).toBeVisible();
  expect(screen.queryByText('改写：问题 0')).toBeNull();
  expect(screen.getByText('回答正文 2')).toBeVisible();
  expect(requests).toEqual([expect.objectContaining({ parent_id: 'tree-a2', text: '发送当前分支' })]);
  await act(async () => finish.close());
});

it('[F6] discards open tree previews on source deletion even when the refresh fails', async () => {
  const { initial, read } = branchedSession();
  let resolveOld!: (value: AgentSession) => void;
  const pending = new Promise<AgentSession>(resolve => { resolveOld = resolve; });
  const { reads } = network({ initial, readBranch: path => {
    if (path.endsWith('tree-a4')) return pending;
    return path.includes('?leaf=') ? Response.json({ code: 'not_found' }, { status: 404 }) : read(path);
  } });
  const current: Snapshot = { ...snapshot, sources: [{ id: 's1', title: '材料', kind: 'note', source_type: 'note',
    reliability_tier: 2, tier_origin: 'manual', reference_time_ts: 1, status: 'committed',
    synthetic: false, current_chunk: 1, chunk_count: 1, stage: null }] };
  const view = panel(current);
  await screen.findByText('回答正文 2');
  fireEvent.click(treeTrigger());
  fireEvent.click(treeRow('回答：回答摘要 4'));
  view.rerender(<AgentPanel snapshot={snapshot} open inspect={vi.fn()} close={vi.fn()} />);
  expect(screen.queryAllByRole('treeitem', { name: /回答摘要/ })).toEqual([]);
  expect(screen.queryByText('回答正文 2')).toBeNull();
  expect(await screen.findByRole('alert')).toHaveTextContent('找不到该会话或对象');
  await act(async () => resolveOld(read('leaf=tree-a4')));
  expect(screen.getAllByRole('treeitem', { name: '回答：查看回答' })).toHaveLength(6);
  expect(screen.queryAllByRole('treeitem', { name: /回答摘要/ })).toEqual([]);
  expect(reads).toEqual(['sessions/sess1', 'sessions/sess1?leaf=tree-a4', 'sessions/sess1?leaf=tree-a2']);
});

it('[F6] locates the actual reading step and exposes the issued tags', async () => {
  const current = { ...snapshot, relations: [makeRelation({ id: 'r1', from_entity: 'a', to_entity: 'b' })] };
  network({ initial: golden.turn_1.reopened });
  panel(current);
  const answer = await screen.findByTestId('analysis-answer');
  fireEvent.click(within(answer).getAllByRole('button', { name: '[R1]' })[0]);
  fireEvent.click(button('定位本次读取'));
  const step = document.getElementById('analysis-step-st1');
  expect(step).toHaveAttribute('open');
  expect(step?.querySelector('summary')).toHaveFocus();
  expect(screen.getByTestId('analysis-process')).toHaveAttribute('open');
  expect(step).toHaveTextContent('[R1]');
});

it.each([
  { summary: '已载入卷宗（0 段原文，1 条仅分析师记录）', tag: 'R1' },
  { summary: '本轮没有可用原文。', tag: null },
])('[F6] describes the dossier-only result $summary without counting a tool call', ({ summary, tag }) => {
  const step: AgentStepNode = { kind: 'step', id: 'system', created_at_ts: 1, payload: {
    name: 'read_source', args: {}, summary_zh: summary,
    issued_tags: tag ? [{ tag, relation_id: 'r1', relation_version: 1 }] : [],
  } };
  render(<StepBar steps={[step]} skeleton={new Map()} snapshot={snapshot} running={false}
    elapsed="1200" expanded={true} toggle={vi.fn()} highlight={vi.fn()} />);
  expect(screen.getByTestId('analysis-process').firstElementChild?.textContent).toBe(summary + ' · 用时 1.2 秒');
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  expect(screen.getByLabelText('本步引用')).toHaveTextContent(tag ? '[' + tag + ']' : '本步没有发放引用');
});

it('[F6] keeps a failed lookup with its retry, identifies the dossier and locates a repeated source tag', async () => {
  const root = golden.turn_1.reopened;
  const quote = root.path.find((node): node is AgentStepNode => node.kind === 'step' && node.id === 'st3')!;
  const user = root.path[0];
  const answer = root.path.at(-1)!;
  const steps: AgentStepNode[] = [
    { ...quote, id: 'system', payload: { ...quote.payload, batch: undefined, name: 'read_source', summary_zh: '已载入全部原文（1 份材料）' } },
    { ...quote, id: 'failed', payload: { ...quote.payload, batch: 1, summary_zh: '读取失败', issued_tags: [] } },
    { ...quote, id: 'sibling', payload: { ...quote.payload, batch: 1, name: 'case_overview', summary_zh: '已查看案件概况', issued_tags: [] } },
    { ...quote, id: 'miss', payload: { ...quote.payload, batch: 2, summary_zh: '在当前范围（时刻 / 可见性）未找到', issued_tags: [] } },
    { ...quote, id: 'read', payload: { ...quote.payload, batch: 3 } },
  ];
  const path = [user, ...steps, answer];
  network({ initial: { ...root, path, nodes: path.map((node, i) => ({
    id: node.id, kind: node.kind, status: node.id === 'failed' ? 'error' : 'done', parent_id: path[i - 1]?.id ?? null,
  })) } });
  const current: Snapshot = { ...snapshot, sources: [{ id: 's1', title: '材料', kind: 'note', source_type: 'note',
    reliability_tier: 2, tier_origin: 'manual', reference_time_ts: 1, status: 'committed',
    synthetic: false, current_chunk: 1, chunk_count: 1, stage: null }] };
  panel(current);
  const body = await screen.findByTestId('analysis-answer');
  fireEvent.focus(within(body).getAllByRole('button', { name: '[S1]' })[0]);
  fireEvent.click(await screen.findByRole('button', { name: '定位本次读取' }));
  const process = screen.getByTestId('analysis-process');
  expect(process.firstElementChild).toHaveTextContent('调查过程 · 4 步');
  const groups = process.querySelectorAll('section');
  expect(groups).toHaveLength(3);
  expect(groups[0]).toHaveTextContent('已载入卷宗（1 份材料）');
  expect(groups[1].querySelectorAll('li')).toHaveLength(3);
  expect(groups[1]).toHaveTextContent('此步骤未完成');
  expect(groups[1]).toHaveTextContent('此范围内未找到');
  expect(document.getElementById('analysis-step-read')?.querySelector('summary')).toHaveFocus();
});

it.each([
  { code: 'deepseek_quota_exhausted', message: copy.errors.deepseek_quota_exhausted },
  { code: 'embedding_quota_exhausted', message: copy.errors.embedding_quota_exhausted },
  { code: undefined, message: copy.errors.provider_error },
] as const)('[F6][08] renders the reopened failure for $code without announcing current exhaustion', async ({ code, message }) => {
  const user = golden.turn_1.reopened.path.find(node => node.kind === 'user')!;
  const { reads, requests } = network({ initial: {
    ...golden.session, last_leaf_id: user.id, turn_count: 1, path: [user],
    nodes: [{ id: user.id, kind: 'user', status: 'error', parent_id: null, ...(code && { stop_code: code }) }],
  } });
  sessionStorage.setItem(`vt-analysis:${snapshot.case.id}:${golden.session.id}`, user.id);
  const balanceRefresh = vi.fn();
  const unsubscribe = onQuotaExhaustion(balanceRefresh);
  try {
    panel();
    expect(await within(await screen.findByTestId('analysis-turn')).findByRole('status')).toHaveTextContent(message);
    expect(button(copy.retry)).toBeEnabled();
    expect(reads).toEqual([`sessions/${golden.session.id}?leaf=${user.id}`]);
    expect(requests).toEqual([]);
    expect(balanceRefresh).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
  }
});

it('[F6] stops the active request and retries as a sibling without copying the partial answer', async () => {
  const first = golden.turn_1.reopened;
  const originalTs = Date.UTC(2025, 0, 3, 12);
  const nextTs = Date.UTC(2025, 0, 5, 12);
  const request = { ...golden.turn_2.request, time_scope: 'timeline' as const,
    view: { ...golden.turn_2.request.view, as_of_ts: originalTs } };
  useWorkbenchStore.setState({ asOfTs: originalTs });
  const userId = 'stopped-user';
  const stopped: AgentSession = {
    ...first,
    nodes: [...first.nodes, { id: userId, parent_id: 'a1', kind: 'user', status: 'canceled', question_text: request.text }],
    path: [...first.path, { id: userId, kind: 'user', created_at_ts: first.updated_at_ts, payload: request }],
  };
  let activeSignal: AbortSignal | undefined;
  const { requests } = network({
    initial: first,
    next: () => requests.length === 1 ? stopped : golden.turn_2.reopened,
    stream(signal) {
      if (requests.length === 2) return streamResponse(golden.turn_2.frames);
      activeSignal = signal;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(encodeFrames([
            { event: 'turn', data: { user_node_id: userId } },
            { event: 'token', data: { text: '尚未完成的回答' } },
          ])));
          signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      }));
    },
  });
  panel(withLatestEvent(nextTs + 86_400_000));
  await screen.findByRole('button', { name: '复制（含引用）' });
  fill(request.text);
  fireEvent.click(button('发送问题'));
  await screen.findByText('尚未完成的回答');
  expect(screen.getAllByTestId('analysis-turn')[1]).toHaveTextContent('截至 2025-01-03 20:00');
  act(() => useWorkbenchStore.setState({ asOfTs: nextTs }));
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ time_scope: 'timeline', view: { as_of_ts: originalTs } });
  fireEvent.click(button('停止生成'));
  const retry = await screen.findByRole('button', { name: '重问' });
  await waitFor(() => expect(retry).toBeEnabled());
  expect(activeSignal?.aborted).toBe(true);
  expect(screen.queryByText('尚未完成的回答')).toBeNull();
  expect(screen.getAllByRole('button', { name: '复制（含引用）' })).toHaveLength(1);
  expect(screen.getAllByTestId('analysis-turn')[1]).toHaveTextContent('截至 2025-01-03 20:00');
  fireEvent.click(retry);
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests.map(({ parent_id, text }) => ({ parent_id, text }))).toEqual([
    { parent_id: 'a1', text: request.text }, { parent_id: 'a1', text: request.text },
  ]);
  expect(requests[1]).toMatchObject({ time_scope: 'timeline', view: { as_of_ts: nextTs } });
});

it.each([
  { details: { reason: 'legacy_evidence_cutoff' }, expected: '当前分析设置无法提交，请刷新工作台后重新发送。' },
  { details: { errors: [{ loc: ['body', 'view'], type: 'missing' }] }, expected: '操作暂时无法完成，请重试。' },
])('[F6] shows $expected for a rejected turn and preserves the draft', async ({ details, expected }) => {
  const { requests } = network({
    initial: golden.turn_1.reopened,
    stream: () => Response.json({ code: 'invalid_state', details }, { status: 422 }),
  });
  panel();
  await confirmCurrentAnswer();
  fill('这份草稿需要保留');
  fireEvent.click(button('发送问题'));
  expect(await screen.findByRole('alert')).toHaveTextContent(expected);
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue('这份草稿需要保留');
  expect(screen.getByText('接续：' + golden.turn_1.request.text)).toBeVisible();
  expect(screen.getAllByTestId('analysis-turn')).toHaveLength(1);
  expect(requests).toHaveLength(1);
});

it('[F6] retains the bound draft when a different tab already has a running turn', async () => {
  const { requests } = network({
    initial: golden.turn_1.reopened,
    stream: () => Response.json({ code: 'invalid_state', message: 'A turn is already running',
      details: { reason: 'turn_running' } }, { status: 409 }),
  });
  panel();
  await confirmCurrentAnswer();
  fill('草稿应可以继续编辑');
  fireEvent.click(button('发送问题'));
  await screen.findByText('这个会话仍在生成回答，请稍后重问。');
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue('草稿应可以继续编辑');
  expect(screen.getByText('接续：' + golden.turn_1.request.text)).toBeVisible();
  expect(screen.getAllByTestId('analysis-turn')).toHaveLength(1);
  expect(requests[0].parent_id).toBe('a1');
});

it('[F6] waits for disconnect cleanup and recovers a write committed before its SSE frame', async () => {
  const saved = golden.turn_2.reopened;
  const tail = saved.path.find(node => node.id === 'p1')!;
  const userId = golden.turn_2.frames.find(frame => frame.event === 'turn')!.data.user_node_id;
  const through = (leaf: string) => saved.path.slice(0, saved.path.findIndex(node => node.id === leaf) + 1);
  const canceled: AgentSession = { ...saved, last_leaf_id: 'a1', path: through(tail.id),
    nodes: saved.nodes.filter(node => node.id !== 'a2').map(node =>
      node.id === userId ? { ...node, status: 'canceled' } : node),
  };
  let read = 0;
  const { requests } = network({ initial: golden.turn_1.reopened,
    next: () => {
      read++;
      if (read === 1) return { ...canceled, path: through(userId),
        nodes: canceled.nodes.filter(node => through(userId).some(item => item.id === node.id))
          .map(node => node.id === userId ? { ...node, status: 'running' } : node),
      };
      return { ...canceled, path: read === 2 ? through(userId) : canceled.path };
    },
    stream(signal) {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(encodeFrames([
            { event: 'turn', data: { user_node_id: userId } },
            { event: 'token', data: { text: '仅在浏览器收到的草稿' } },
          ])));
          signal?.addEventListener('abort', () => controller.close(), { once: true });
        },
      }));
    },
  });
  panel();
  await screen.findByRole('button', { name: '复制（含引用）' });
  fill(golden.turn_2.request.text);
  fireEvent.click(button('发送问题'));
  await screen.findByText('仅在浏览器收到的草稿');
  fireEvent.click(button('停止生成'));
  const proposal = await screen.findByRole('region', { name: tail.kind === 'proposal' ? tail.payload.preview.title : '' });
  expect(proposal).toHaveTextContent('待确认');
  expect(screen.getByText('已停止生成。')).toBeVisible();
  expect(screen.queryByText('仅在浏览器收到的草稿')).toBeNull();
  expect(requests).toHaveLength(1);
});

it('[F6] aborts the old case stream and reopens its committed answer when done was lost', async () => {
  const first = golden.turn_1.reopened;
  const completed = golden.turn_2.reopened;
  const next = { ...snapshot, case: makeCaseInfo('case-2') };
  let activeSignal: AbortSignal | null | undefined;
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const path = String(url);
    if (path.endsWith('/case-2/agent/sessions')) return Response.json([]);
    calls.push(path.split('/agent/')[1]);
    if (path.endsWith('/sessions')) return Response.json([first]);
    if (path.endsWith('/turns')) {
      activeSignal = init?.signal;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(encodeFrames([
            golden.turn_2.frames[0], { event: 'token', data: { text: '尚未收到回执' } },
          ])));
          activeSignal?.addEventListener('abort', () => controller.error(activeSignal?.reason), { once: true });
        },
      }));
    }
    if (path.endsWith('?leaf=u2')) return Response.json({
      ...completed, path: completed.path.slice(0, completed.path.findIndex(node => node.id === 'u2') + 1),
    });
    if (path.endsWith('?leaf=a2')) return Response.json(completed);
    if (path.endsWith('/sessions/sess1')) return Response.json(first);
    throw new Error('Unexpected request ' + url);
  });
  useWorkbenchStore.setState({ analysisPanelOpen: true });
  render(<AnalysisPanel inspect={vi.fn()} close={vi.fn()} />);
  await screen.findByRole('button', { name: '复制（含引用）' });
  fill(golden.turn_2.request.text);
  fireEvent.click(button('发送问题'));
  await screen.findByText('尚未收到回执');
  act(() => useWorkbenchStore.setState({ snapshot: next, activeCaseId: next.case.id }));
  act(() => useWorkbenchStore.getState().openAnalysis());
  await screen.findByText('从一个问题开始');
  expect(activeSignal?.aborted).toBe(true);
  expect(screen.queryByText('尚未收到回执')).toBeNull();
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue('');

  act(() => useWorkbenchStore.setState({ snapshot, activeCaseId: snapshot.case.id }));
  act(() => useWorkbenchStore.getState().openAnalysis());
  await waitFor(() => expect(screen.getAllByRole('button', { name: '复制（含引用）' })).toHaveLength(2));
  expect(screen.queryByText('已停止生成。')).toBeNull();
  expect(calls.slice(-2)).toEqual(['sessions/sess1?leaf=u2', 'sessions/sess1?leaf=a2']);
  expect(calls.filter(path => path.endsWith('/turns'))).toHaveLength(1);
});

it('[F6] discards an old case mode refresh after switching cases', async () => {
  const saved = golden.turn_1.reopened;
  const other = { ...snapshot, case: makeCaseInfo('case-2') };
  let pending!: (response: Response) => void;
  const refresh = new Promise<Response>(resolve => { pending = resolve; });
  let refreshSignal: AbortSignal | null | undefined;
  let posted = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const path = String(url);
    if (path.endsWith('/sessions')) return Response.json([saved]);
    if (path.endsWith('/turns')) {
      posted = true;
      return Response.json({ code: 'invalid_state', details: { reason: 'session_mode_changed' } }, { status: 409 });
    }
    if (posted && path.includes('/case-1/')) {
      refreshSignal = init?.signal;
      return refresh;
    }
    return Response.json(saved);
  });
  useWorkbenchStore.setState({ analysisPanelOpen: true });
  render(<AnalysisPanel inspect={vi.fn()} close={vi.fn()} />);
  await screen.findByRole('button', { name: '复制（含引用）' });
  fill('上一案件的提问');
  fireEvent.click(button('发送问题'));
  await waitFor(() => expect(refreshSignal).toBeDefined());

  act(() => useWorkbenchStore.setState({ snapshot: other, activeCaseId: other.case.id }));
  act(() => useWorkbenchStore.getState().openAnalysis());
  await waitFor(() => expect(button('权限模式 · 需审核')).toBeEnabled());
  fill('新案件的草稿');
  await act(async () => pending(Response.json({ ...saved, mode: 'auto_organize' })));
  expect(refreshSignal?.aborted).toBe(true);
  expect(button('权限模式 · 需审核')).toBeEnabled();
  expect(screen.getByRole('textbox', { name: '提问' })).toHaveValue('新案件的草稿');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('[F6] lets the IME and Shift+Enter handle Enter without starting a turn', async () => {
  const { requests } = network({});
  panel();
  await screen.findByText('从一个问题开始');
  fill('检查证据');
  const field = screen.getByRole('textbox', { name: '提问' });
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true, keyCode: 229 });
  fireEvent.keyDown(field, { key: 'Enter', shiftKey: true });
  expect(requests).toEqual([]);
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(requests).toHaveLength(1));
});

const slashList = () => screen.getByRole('listbox', { name: '斜杠命令' });

it('[F6][09] filters and selects a slash command without sending or consuming composition and Shift+Enter', async () => {
  const { requests } = network({ initial: golden.turn_1.reopened });
  panel();
  await screen.findByRole('button', { name: '权限模式 · 需审核' });
  const field = composerInput();
  expect(field).toHaveAttribute('placeholder', expect.stringContaining('/'));
  fireEvent.focus(field);
  fill(' /');
  const options = within(slashList()).getAllByRole('option');
  expect(options.map(option => option.querySelector('code')?.textContent)).toEqual([
    '/create_hypothesis', '/set_visibility', '/set_tags', '/resolve_review', '/merge_entities', '/edit_relation_times', '/set_verification',
  ]);
  fill('/标签');
  expect(within(slashList()).getAllByRole('option')).toHaveLength(1);
  expect(within(slashList()).getByRole('option', { name: '修改标签 /set_tags' })).toHaveAttribute('aria-selected', 'true');
  fill('/set_');
  const selected = within(slashList()).getByRole('option', { name: '修改标签 /set_tags' });
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  expect(field).toHaveAttribute('aria-activedescendant', selected.id);
  for (const modifiers of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }]) {
    expect(fireEvent.keyDown(field, { key: 'Enter', ...modifiers })).toBe(true);
    expect(field).toHaveValue('/set_');
  }
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(field).toHaveFocus();
  expect(field).toHaveValue('/set_tags ');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(button('发送问题')).toBeDisabled();
  fill('/set_tags\n   ');
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(requests).toEqual([]);
  const text = '/set_tags\n把这条关系  标为重点';
  fill(text);
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(requests[0]).toMatchObject({ text, origin: 'typed', expected_mode: 'review', parent_id: 'a1' }));
});

it('[F6][09] keeps the slash draft across permission changes and admission failure', async () => {
  const { requests, patches } = network({ initial: { ...golden.turn_1.reopened, mode: 'read_only' },
    stream: () => Response.json({ code: 'invalid_state', details: { reason: 'session_mode_changed' } }, { status: 409 }) });
  panel();
  await screen.findByRole('button', { name: '复制（含引用）' });
  const field = composerInput();
  fill('/标签');
  const option = () => within(slashList()).getByRole('option', { name: '修改标签 /set_tags' });
  expect(option()).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByText('当前为只读。在权限模式中切换为需审核或自动整理后可选择命令。')).toBeVisible();
  fireEvent.click(option());
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(field).toHaveValue('/标签');
  expect(requests).toEqual([]);
  fireEvent.blur(field);
  fireEvent.click(button('权限模式 · 只读'));
  fireEvent.click(screen.getByRole('button', { name: /需审核.*所有修改须确认/ }));
  await screen.findByRole('button', { name: '权限模式 · 需审核' });
  expect(patches).toEqual([{ mode: 'review' }]);
  expect(field).toHaveValue('/标签');
  fireEvent.focus(field);
  fireEvent.click(option());
  expect(field).toHaveFocus();
  expect(field).toHaveValue('/set_tags ');
  fill('/set_tags 修改标签');
  fireEvent.click(button('发送问题'));
  await screen.findByRole('alert');
  expect(requests).toHaveLength(1);
  expect(field).toHaveValue('/set_tags 修改标签');
});

it.each(['/mnt/证据', 'https://example.test/set_tags', '请查看 /set_tags', '/SET_TAGS', '/set_tags.md'])('[F6] sends ordinary slash text %s unchanged', async text => {
  const { requests } = network({});
  panel();
  await screen.findByText('从一个问题开始');
  fill(text);
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.keyDown(composerInput(), { key: 'Enter' });
  await waitFor(() => expect(requests[0]?.text).toBe(text));
});

it('[F6] keeps an unedited slash suggestion on its original parent and suggested origin', async () => {
  const text = '/set_tags 把这条关系标为重点';
  const initial = structuredClone(golden.turn_1.reopened);
  initial.mode = 'auto_organize';
  for (const node of initial.path) if (node.kind === 'assistant') node.payload.next_steps = [text];
  const { requests, patches } = network({ initial });
  panel();
  fireEvent.click(await screen.findByRole('button', { name: text }));
  expect(composerInput()).toHaveValue(text);
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.keyDown(composerInput(), { key: 'Enter' });
  await waitFor(() => expect(requests[0]).toMatchObject({ text, origin: 'suggested', expected_mode: 'auto_organize', parent_id: 'a1' }));
  expect(patches).toEqual([]);
});

it('[F6] hides all graph-write UI on an official read-only sample while accepting questions', async () => {
  const current = { ...snapshot, case: { ...snapshot.case, read_only: true, is_sample: true } };
  useWorkbenchStore.setState({ snapshot: current });
  const { requests } = network({ initial: golden.turn_2.reopened });
  panel(current);
  await screen.findAllByRole('button', { name: '复制（含引用）' });
  expect(button('权限模式 · 只读')).toBeDisabled();
  expect(screen.getByText('官方示例仅支持只读模式')).toBeVisible();
  for (const action of ['确认', '忽略', '撤销']) expect(screen.queryByRole('button', { name: action })).toBeNull();
  expect(screen.queryByText('已记录待核实假设')).toBeNull();
  expect(screen.queryByText('作用于整个案件')).toBeNull();
  expect(screen.queryByText('将停机原因冲突保留为待定')).toBeNull();
  fill('补证问题');
  expect(button('发送问题')).toBeEnabled();
  fireEvent.click(button('发送问题'));
  await waitFor(() => expect(requests[0]).toMatchObject({ expected_mode: 'read_only', text: '补证问题' }));
});

it('[F6][09] keeps official sample commands disabled and dismisses discovery with Escape', async () => {
  const current = { ...snapshot, case: { ...snapshot.case, read_only: true, is_sample: true } };
  useWorkbenchStore.setState({ snapshot: current });
  const { requests, patches } = network({ initial: golden.turn_1.reopened });
  panel(current);
  await screen.findByRole('button', { name: '复制（含引用）' });
  expect(screen.queryByRole('listbox')).toBeNull();
  fill('/');
  expect(slashList()).toHaveAccessibleDescription('官方示例仅支持只读模式');
  const options = within(slashList()).getAllByRole('option');
  expect(options).toHaveLength(7);
  expect(options.every(option => option.getAttribute('aria-disabled') === 'true')).toBe(true);
  const field = composerInput();
  fireEvent.keyDown(field, { key: 'Enter' });
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(field).toHaveValue('/');
  expect(requests).toEqual([]);
  expect(patches).toEqual([]);
});

it.each([
  ['2026-12-31T16:07:00Z', '0:07', '2027-01-01 00:07'],
  ['2027-01-01T16:05:00Z', '1月2日 0:05', '2027-01-02 00:05'],
  ['2025-12-31T16:07:00Z', '1月1日 0:07', '2026-01-01 00:07'],
])('[F6] formats assistant timestamp %s in the case timezone', async (iso, label, title) => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T03:00:00Z'));
  const root = golden.turn_1.reopened;
  network({ initial: { ...root, path: root.path.map(node => node.kind === 'assistant'
    ? { ...node, created_at_ts: Date.parse(iso) } : node) } });
  panel({ ...snapshot, case: { ...snapshot.case, timezone: 'Asia/Shanghai' } });
  const time = await screen.findByRole('time');
  expect(time).toHaveTextContent(label);
  expect(time).toHaveAttribute('title', title);
  expect(time).toHaveAttribute('datetime', new Date(iso).toISOString());
});

it('[F6] ends the answer with named icon buttons and briefly confirms copying the cited text', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  network({ initial: golden.turn_1.reopened });
  panel();
  const copy = await screen.findByRole('button', { name: '复制（含引用）' });
  const toolbar = screen.getByTestId('analysis-turn').lastElementChild! as HTMLElement;
  expect(within(toolbar).getAllByRole('button')).toEqual([copy, button('高亮此回合的引用')]);
  expect(copy).toHaveAttribute('title', '复制（含引用）');
  fireEvent.click(button('改写重问'));
  expect(within(toolbar).getAllByRole('button')).toEqual([copy, button('高亮此回合的引用'), button('从这里追问')]);
  expect(button('从这里追问')).toHaveAttribute('title', '从这里追问');
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  vi.useFakeTimers();
  try {
    await act(async () => fireEvent.click(copy));
    const answer = golden.turn_1.reopened.path.at(-1)!;
    expect(writeText).toHaveBeenCalledWith(answer.kind === 'assistant' && answer.payload.text);
    expect(copy.querySelector('.lucide-check')).toBeInTheDocument();
    expect(useWorkbenchStore.getState().toasts.at(-1)?.level).toBe('success');
    act(() => vi.advanceTimersByTime(1500));
    expect(copy.querySelector('.lucide-copy')).toBeInTheDocument();
    writeText.mockRejectedValueOnce(new Error('clipboard denied'));
    await act(async () => fireEvent.click(copy));
    expect(copy.querySelector('.lucide-copy')).toBeInTheDocument();
    expect(useWorkbenchStore.getState().toasts.at(-1)?.level).toBe('error');
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('[F6][09] labels the thinking control and the canvas highlight toggle', async () => {
  const current = { ...snapshot, relations: [makeRelation({ id: 'r1', from_entity: 'a', to_entity: 'b' })] };
  useWorkbenchStore.setState({ snapshot: current });
  network({ initial: golden.turn_1.reopened });
  panel(current);
  const trigger = button('思考 · 关闭');
  expect(trigger).toBeVisible();
  fireEvent.click(trigger);
  const thinking = screen.getByRole('group', { name: '思考等级' });
  expect(thinking).toHaveAccessibleDescription('更高的思考等级回答更慢，适合复杂推理');
  const highlight = await screen.findByRole('button', { name: '高亮此回合的引用' });
  expect(highlight).toHaveAccessibleName('高亮此回合的引用');
  expect(highlight).toHaveAttribute('title', '在画布上高亮此回合引用的对象');
  expect(highlight).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(highlight);
  expect(highlight).toHaveAttribute('aria-pressed', 'true');
  expect(useWorkbenchStore.getState().analysisHighlightedRelationIds).toEqual(['r1']);
  fireEvent.click(highlight);
  expect(highlight).toHaveAttribute('aria-pressed', 'false');
  expect(useWorkbenchStore.getState().analysisHighlightedRelationIds).toEqual([]);
});

it('[F6][09] combines an unchanged field and labels both values of an actual change', () => {
  const node = golden.confirmation.reopened_node as AgentProposalNode;
  const proposal = { ...node, payload: { ...node.payload, preview: {
    ...node.payload.preview,
    warnings: ['确认前请核对现有记录'],
  } } };
  render(<AgentWrite node={proposal} status="pending" busy={false} command={vi.fn()} />);
  const kept = screen.getByText('复核状态：保持 开放', { exact: true }).closest('li')!;
  expect(within(kept).queryByText('变更前')).toBeNull();
  expect(within(kept).queryByText('变更后')).toBeNull();
  const updated = screen.getByRole('heading', { name: '复核说明' }).closest('li')!;
  const before = within(updated).getByText('变更前').parentElement!;
  const after = within(updated).getByText('变更后').parentElement!;
  expect(before).toHaveTextContent('−变更前无');
  expect(before.querySelector('del')).toHaveTextContent('无');
  expect(after).toHaveTextContent('+变更后等待供电记录和冷却流量联锁日志。');
  expect(screen.queryByText('此提议不改变字段值')).toBeNull();
  const warning = screen.getByText('确认前请核对现有记录');
  expect(warning).toHaveAttribute('data-variant', 'warning');
  expect(warning.compareDocumentPosition(button('确认')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText('待确认').closest('.vt-analysis-actions')).toBeNull();
  expect(button('忽略')).toHaveAttribute('data-variant', 'ghost');
});

it('[F6][09] warns above the comparison when all fields keep their values', () => {
  const base = golden.confirmation.reopened_node as AgentProposalNode;
  const node = { ...base, payload: { ...base.payload, preview: {
    ...base.payload.preview,
    changes: [{ label: '复核状态', before: '开放', after: '开放' }],
  } } };
  render(<AgentWrite node={node} status="pending" busy={false} command={vi.fn()} />);
  const warning = screen.getByText('此提议不改变字段值');
  const kept = screen.getByText('复核状态：保持 开放', { exact: true });
  expect(warning).toHaveAttribute('data-variant', 'warning');
  expect(warning.compareDocumentPosition(kept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByText('变更前')).toBeNull();
  expect(screen.queryByText('变更后')).toBeNull();
});

const undoCases = [
  { kind: 'resolve_review', decisionId: 'decision-1', undoPath: '/decisions/decision-1/undo' },
  { kind: 'create_hypothesis', decisionId: null, undoPath: '/agent/actions/p1/undo' },
  { kind: 'set_visibility', decisionId: null, undoPath: '/agent/actions/p1/undo' },
] as const;

it.each([
  { status: 'undone', message: '已撤销', lost: false },
  { status: 'applied', message: '已执行', lost: true },
] as const)('[F6] displays the stored $status after confirming from an outdated tab', async ({ status, message, lost }) => {
  const session = golden.turn_2.reopened;
  const proposal = session.path.find((node): node is AgentProposalNode => node.id === 'p1' && node.kind === 'proposal')!;
  let confirmations = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const path = String(url).split('/agent/')[1];
    if (path === 'proposals/p1/confirm' && init?.method === 'POST') {
      confirmations++;
      if (lost) throw new TypeError('Connection lost after confirming');
      return Response.json({ decision_id: 'decision-1', version: 9 });
    }
    if (path === 'sessions') return Response.json([session]);
    if (path.startsWith('sessions/')) return Response.json({ ...session,
      nodes: session.nodes.map(node => node.id === 'p1' ? { ...node, status: confirmations ? status : 'pending' } : node),
      path: confirmations ? session.path.map(node => node.id === 'p1'
        ? { ...proposal, payload: { ...proposal.payload, decision_id: 'decision-1' } } : node) : session.path,
    });
    throw new Error('Unexpected request ' + url);
  });
  panel();
  const card = within(await screen.findByRole('region', { name: proposal.payload.preview.title }));
  fireEvent.click(card.getByRole('button', { name: '确认' }));
  expect(await card.findByText(message, { exact: status === 'undone' })).toBeVisible();
  expect(card.queryAllByRole('button', { name: '撤销' })).toHaveLength(status === 'undone' ? 0 : 1);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(confirmations).toBe(1);
});

for (const reopened of [false, true]) {
  it.each(undoCases)(`[F6] sends $kind undo to $undoPath (${reopened ? 'reopened' : 'just confirmed'})`, async testCase => {
    const root = golden.turn_2.reopened;
    const saved = root.path.find((node): node is AgentProposalNode => node.id === 'p1' && node.kind === 'proposal')!;
    let status: AgentProposalStatus = reopened ? 'applied' : 'pending';
    const session = (): AgentSession => ({
      ...root,
      nodes: root.nodes.map(node => node.id === 'p1' ? { ...node, status } : node),
      path: root.path.map(node => node.id === 'p1' ? {
        ...saved, payload: { ...saved.payload, kind: testCase.kind, decision_id: status === 'applied' ? testCase.decisionId ?? undefined : undefined },
      } : node),
    });
    const posts: string[] = [];
    const caseApi = '/api/v1/cases/case-1';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const path = String(url).slice(caseApi.length);
      if (path === '/agent/sessions') return Response.json([session()]);
      if (path.startsWith('/agent/sessions/')) return Response.json(session());
      if (init?.method === 'POST') posts.push(path);
      if (path === '/agent/proposals/p1/confirm') {
        status = 'applied';
        return Response.json({ decision_id: testCase.decisionId, version: 9 });
      }
      if (path === testCase.undoPath) {
        status = 'undone';
        return Response.json({ version: 10 });
      }
      throw new Error('Unexpected request ' + url);
    });
    panel();
    const card = within(await screen.findByRole('region', { name: saved.payload.preview.title }));
    if (!reopened) fireEvent.click(card.getByRole('button', { name: '确认' }));
    const undo = await card.findByRole('button', { name: '撤销' });
    expect(undo.parentElement).toHaveTextContent('已执行 · 撤销');
    await waitFor(() => expect(undo).toBeEnabled());
    fireEvent.click(undo);
    expect(await card.findByText('已撤销')).toBeVisible();
    expect(posts).toEqual(reopened ? [testCase.undoPath] : ['/agent/proposals/p1/confirm', testCase.undoPath]);
  });
}

it.each<[AgentProposalStatus, string]>([
  ['pending', '待确认'], ['applied', '已执行'], ['dismissed', '已忽略'], ['stale', '提议已过期'], ['undone', '已撤销'],
])('[F6] renders the proposal state %s and its eligible controls', (status, label) => {
  const proposal = golden.confirmation.reopened_node as AgentProposalNode;
  const command = vi.fn();
  const card = render(<AgentWrite node={proposal} status={status} busy={false} command={command} />);
  expect(card.container.querySelector('[data-status]')).toHaveAttribute('data-status', status);
  expect(screen.getByText(label, { exact: status !== 'applied' })).toBeVisible();
  const confirm = screen.queryByRole('button', { name: '确认' });
  const dismiss = screen.queryByRole('button', { name: '忽略' });
  const undo = screen.queryByRole('button', { name: '撤销' });
  if (status === 'pending') {
    expect(confirm).toBeEnabled();
    expect(dismiss).toBeEnabled();
    fireEvent.click(confirm!);
    expect(command).toHaveBeenCalledExactlyOnceWith(proposal, 'confirm');
  } else {
    expect(confirm).toBeNull();
    expect(dismiss).toBeNull();
  }
  if (status === 'applied') {
    expect(undo).toBeEnabled();
    expect(screen.getByText('作用于整个案件')).toBeVisible();
  } else expect(undo).toBeNull();
});

const timeFixtures = import.meta.glob('../../../../fixtures/contracts/time-display-vectors.json', {
  import: 'default', eager: true,
});
const vectors = Object.values(timeFixtures)[0];
it.skipIf(!vectors)('[05][09] matches the shared time-display vectors', () => {
  const rows = vectors as {
    ts: number; timezone: string; inferred: boolean; fallbackReferenceStart: boolean; expected: string;
  }[];
  expect(rows.length).toBeGreaterThan(0);
  for (const item of rows) {
    expect(formatCaseTime(item.ts, item.timezone, {
      inferred: item.inferred, fallbackReferenceStart: item.fallbackReferenceStart,
    })).toBe(item.expected);
  }
});


it('[F6] keeps fenced headings and strips suggestions only at the final level-two heading', () => {
  expect(answerBody('正文\n```md\n## 下一步\n```\n## 后续\n内容')).toContain('## 下一步');
  expect(answerBody('正文\n## 下一步\n建议\n## 其他\n内容')).toContain('建议');
  expect(answerBody('正文\n~~~\n## 其他\n~~~\n  ## 下一步\n- 检查')).toBe('正文\n~~~\n## 其他\n~~~');
});

it('[F6] renders safe markdown blocks and keeps citation text inside code literal', () => {
  const citation = vi.fn((tag: string) => <button>{tag}</button>);
  const { container } = render(<AnswerMarkdown judgments={[]} citation={citation}
    text={'```ts\n[R1]\n## title\n```\n| 证据 | 内容 |\n| --- | --- |\n| [S1] | ***重点*** |\n> 引文\n\n---\n1. 一\n\n2. 二\n\n张_三_和_李_四 foo_bar_baz'} />);
  expect(container.querySelector('pre code')).toHaveTextContent('[R1]');
  expect(citation).toHaveBeenCalledWith('S1');
  expect(citation).not.toHaveBeenCalledWith('R1');
  expect(container.querySelector('table tbody td')).toHaveTextContent('S1');
  expect(container.querySelector('strong em')).toHaveTextContent('重点');
  expect(container.querySelector('blockquote')).toHaveTextContent('引文');
  expect(container.querySelector('hr')).toBeInTheDocument();
  expect(container.querySelectorAll('ol')).toHaveLength(1);
  expect(container.querySelector('ol')?.children).toHaveLength(2);
  expect(container).toHaveTextContent('张_三_和_李_四 foo_bar_baz');
});

it('[F6] appends resolved citations when copying and disables redacted answers', async () => {
  const answerText = '结论 [S1] [R1]';
  const root = golden.turn_1.reopened;
  const initial = { ...root, path: root.path.map(node => node.kind === 'assistant' ? { ...node,
    payload: { ...node.payload, text: answerText, citations: { items: [
      { tag: 'S1', source_id: 's1', flags: [] }, { tag: 'R1', relation_id: 'r1', flags: [] },
    ], judgments: [] } } } : node) } as AgentSession;
  const current: Snapshot = { ...snapshot, relations: [makeRelation({ id: 'r1', from_entity: 'a', to_entity: 'b', statement: '关系陈述' })],
    sources: [{ id: 's1', title: '材料标题', speaker: '发言人', kind: 'note', source_type: 'note', reliability_tier: 2,
      reference_time_ts: 1, status: 'committed', synthetic: false, current_chunk: 1, chunk_count: 1, stage: null }] };
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  network({ initial });
  const view = panel(current);
  fireEvent.click(await screen.findByRole('button', { name: '复制（含引用）' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/## 引用出处[\s\S]*材料标题[\s\S]*关系陈述/)));
  view.unmount();
  vi.restoreAllMocks();
  network({ initial: { ...initial, path: initial.path.map(node => node.kind === 'assistant' ? { ...node,
    payload: { ...node.payload, text: '（信源已删除）' } } : node) } });
  panel(current);
  expect(await screen.findByRole('button', { name: '复制（含引用）' })).toBeDisabled();
  vi.unstubAllGlobals();
});


it('[F6] preserves the incomplete error and displays cutoffs at whole-second precision', () => {
  expect(errorText(new ApiError(0, 'network_error', '连接中断，未收到完整回答。'))).toBe('连接中断，未收到完整回答。');
  expect(formatEventTime(Date.parse('2026-01-01T10:30:45Z'), 'UTC')).toBe('2026-01-01 10:30:45');
  expect(formatEventTime(Date.parse('2026-01-01T10:30:45.123Z'), 'UTC')).toBe('2026-01-01 10:30:45');
  expect(formatEventTime(Date.parse('2026-01-01T10:30:00.999Z'), 'Asia/Shanghai')).toBe('2026-01-01 18:30');
  expect(formatEventTime(Date.parse('2026-03-29T00:59:59.999Z'), 'Europe/London')).toBe('2026-03-29 00:59:59');
  expect(formatEventTime(Date.parse('2026-03-29T01:00:00.999Z'), 'Europe/London')).toBe('2026-03-29 02:00');
});

it('[F6] caches quote per snapshot and resets immediately when its tag changes', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => Response.json({ text: String(url).includes('/S2') ? '第二段' : '第一段' }));
  const view = render(<CitationQuote caseId="quote-case" snapshotVersion={9} stepId="step" tag="S1" />);
  expect(await screen.findByText('第一段')).toBeVisible();
  view.rerender(<CitationQuote caseId="quote-case" snapshotVersion={9} stepId="step" tag="S2" />);
  expect(screen.queryByText('第一段')).not.toBeInTheDocument();
  expect(await screen.findByText('第二段')).toBeVisible();
  view.rerender(<CitationQuote caseId="quote-case" snapshotVersion={9} stepId="step" tag="S1" />);
  expect(screen.getByText('第一段')).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(2);
  view.rerender(<CitationQuote caseId="quote-case" snapshotVersion={10} stepId="step" tag="S1" />);
  expect(await screen.findByText('第一段')).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(3);
});


it('[F6] keeps streaming action summaries and the original label after undo', () => {
  const base = { ...golden.session, path: [], nodes: [] };
  const updated = recordTurnFrame(base, { event: 'action', data: { node_id: 'act', kind: 'set_visibility',
    summary_zh: '已隐藏 2 个实体', undo_available: true } }, golden.turn_1.request);
  const action = updated.path[0];
  if (action.kind !== 'action') throw new Error('expected action');
  const view = render(<AgentWrite node={action} status="undone" busy={false} command={vi.fn()} />);
  expect(view.container).toHaveTextContent('已撤销 · 已隐藏 2 个实体');
  expect(view.container).not.toHaveTextContent('作用于整个案件');
});

it('[F6] skips answer retry telemetry and toggles step highlights with a canvas focus request', () => {
  const step: AgentStepNode = { kind: 'step', id: 'search', created_at_ts: 1, payload: {
    name: 'search', args: {}, summary_zh: '找到关系', issued_tags: [{ tag: 'R1', relation_id: 'r1', relation_version: 1 }],
  } };
  const retry: AgentStepNode = { ...step, id: 'retry', payload: { ...step.payload, name: 'answer_retry', summary_zh: '重试回答' } };
  const highlight = vi.fn();
  render(<StepBar steps={[step, retry]} skeleton={new Map()} snapshot={snapshot} running={false}
    expanded toggle={vi.fn()} highlight={highlight} />);
  expect(screen.getByTestId('analysis-process')).toHaveTextContent('调查过程 · 1 步');
  expect(screen.getByTestId('analysis-process')).not.toHaveTextContent('用时未记录');
  expect(screen.getByTestId('analysis-process')).not.toHaveTextContent('重试回答');
  fireEvent.click(button('在画布定位'));
  expect(highlight).toHaveBeenLastCalledWith(['r1']);
  expect(useWorkbenchStore.getState().analysisFocusRequest).toEqual({ caseId: 'case-1', relationIds: ['r1'] });
  fireEvent.click(button('在画布定位'));
  expect(highlight).toHaveBeenLastCalledWith([]);
});


it('[F6] silently refreshes an open session after an external snapshot revision without losing the draft or anchor', async () => {
  const { reads } = network({ initial: golden.turn_1.reopened });
  const view = panel();
  await confirmCurrentAnswer();
  fill('保留草稿');
  expect(screen.getByText('接续：' + golden.turn_1.request.text)).toBeVisible();
  view.rerender(<AgentPanel snapshot={{ ...snapshot, version: snapshot.version + 1 }} open inspect={vi.fn()} close={vi.fn()} />);
  await waitFor(() => expect(reads).toHaveLength(2));
  expect(composerInput()).toHaveValue('保留草稿');
  expect(screen.getByText('接续：' + golden.turn_1.request.text)).toBeVisible();
  expect(button('发送问题')).toBeEnabled();
});


it('[F6] keyboard activation opens citation controls and pointer leave closes the portal', () => {
  vi.useFakeTimers();
  try {
    const relation = makeRelation({ id: 'r1', from_entity: 'a', to_entity: 'b' });
    const inspect = vi.fn();
    render(<CitationChip tag="R1" item={{ tag: 'R1', relation_id: 'r1', flags: [] }}
      binding={{ stepId: 'step', tag: { tag: 'R1', relation_id: 'r1', relation_version: relation.version } }}
      snapshot={{ ...snapshot, relations: [relation] }} inspect={inspect} locateStep={vi.fn()} />);
    fireEvent.click(button('[R1]'));
    const popover = screen.getByRole('group', { name: '引用 [R1]' });
    expect(within(popover).getByRole('button', { name: '打开详情' })).toBeVisible();
    expect(inspect).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(20));
    fireEvent.pointerLeave(popover);
    act(() => vi.advanceTimersByTime(151));
    expect(screen.queryByRole('group', { name: '引用 [R1]' })).toBeNull();
    fireEvent.click(button('[R1]'), { detail: 1 });
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ kind: 'relation', id: 'r1' }),
      expect.anything(), button('[R1]'));
  } finally { vi.useRealTimers(); }
});
