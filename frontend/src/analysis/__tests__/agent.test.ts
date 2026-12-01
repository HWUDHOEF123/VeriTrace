import { afterEach, expect, it, vi } from 'vitest';
import { streamAgentTurn } from '../../api/agent';
import { advanceAuthGeneration, onQuotaExhaustion, onUnauthorized } from '../../api/client';
import type { AgentSSEEvent } from '../../api/agent-types';
import { errorText } from '../session';
import { encodeFrames, golden } from './golden';

afterEach(() => vi.restoreAllMocks());

function send(receive = vi.fn<(event: AgentSSEEvent) => void>(), signal = new AbortController().signal) {
  return streamAgentTurn('case/1', golden.session.id, golden.turn_1.request, receive, signal);
}

it('[F6][08] decodes fragmented UTF-8, CRLF and heartbeats and dispatches one terminal frame', async () => {
  const frames = golden.turn_1.frames;
  const wire = ': heartbeat\r\n\r\n' + encodeFrames([...frames, golden.error_frame]).replaceAll('\n', '\r\n');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(wire);
      for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset, offset + 7));
      controller.close();
    },
  });
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
  const receive = vi.fn<(event: AgentSSEEvent) => void>();
  await send(receive);
  expect(receive.mock.calls.map(([event]) => event)).toEqual(frames);
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/v1/cases/case%2F1/agent/sessions/sess1/turns', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(golden.turn_1.request), signal: expect.any(AbortSignal),
  });
});

it('[F6][08] reports premature EOF, discards the truncated terminal frame and respects cancellation', async () => {
  const token = { event: 'token', data: { text: '部分回答' } } as const;
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    encodeFrames([token]) + 'event: done\ndata: {"assistant_node_id":"truncated"}\n',
  ));
  const receive = vi.fn<(event: AgentSSEEvent) => void>();
  await expect(send(receive)).rejects.toMatchObject({ code: 'network_error', message: '连接中断，未收到完整回答。' });
  expect(receive.mock.calls).toEqual([[token]]);
  const controller = new AbortController();
  controller.abort();
  receive.mockClear();
  await send(receive, controller.signal);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(receive).not.toHaveBeenCalled();
});

it('[F6][08] preserves the network and structured conflict error codes', async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({ code: 'invalid_state', details: { reason: 'turn_running' } }, { status: 409 }));
  await expect(send()).rejects.toMatchObject({ status: 0, code: 'network_error' });
  await expect(send()).rejects.toMatchObject({ status: 409, code: 'invalid_state', details: { reason: 'turn_running' } });
});

it.each([
  ['deepseek_quota_exhausted', 'DeepSeek'],
  ['embedding_quota_exhausted', 'Qwen'],
] as const)('[F6][08] reports %s for HTTP admission and the terminal stream', async (reason, model) => {
  const frame = { event: 'error', data: { code: reason, message: 'server diagnostic' } } as const;
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ code: 'invalid_state', details: { reason } }, { status: 429 }))
    .mockResolvedValueOnce(new Response(encodeFrames([frame])));
  const listener = vi.fn();
  const unsubscribe = onQuotaExhaustion(listener);
  try {
    await expect(send().catch(errorText)).resolves.toContain(`${model} `);
    expect(listener).toHaveBeenCalledTimes(1);
    const receive = vi.fn<(event: AgentSSEEvent) => void>();
    await send(receive);
    expect(receive).toHaveBeenCalledExactlyOnceWith(frame);
    expect(errorText(frame.data.code)).toContain(`${model} `);
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
  }
});

it('[F6][08] checks the captured auth generation for a turn', async () => {
  const unauthorized = () => Response.json({ code: 'unauthorized' }, { status: 401 });
  let respond!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { respond = resolve; });
  const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(delayed).mockResolvedValueOnce(unauthorized());
  const listener = vi.fn();
  const unsubscribe = onUnauthorized(listener);
  try {
    const oldRequest = expect(send()).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    advanceAuthGeneration();
    respond(unauthorized());
    await oldRequest;
    expect(listener).not.toHaveBeenCalled();
    await expect(send()).rejects.toMatchObject({ status: 401 });
    expect(listener).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
  }
});

it('[F6][08] does not expire the current auth session if a turn aborts during 401 decoding', async () => {
  let sendBody!: (body: { code: string }) => void;
  const response = new Response(null, { status: 401 });
  const body = new Promise<{ code: string }>(resolve => { sendBody = resolve; });
  const readBody = vi.spyOn(response, 'json').mockReturnValue(body);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
  const listener = vi.fn();
  const unsubscribe = onUnauthorized(listener);
  try {
    const controller = new AbortController();
    const rejected = expect(send(vi.fn(), controller.signal)).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => expect(readBody).toHaveBeenCalledTimes(1));
    controller.abort();
    sendBody({ code: 'unauthorized' });
    await rejected;
    expect(listener).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
  }
});
