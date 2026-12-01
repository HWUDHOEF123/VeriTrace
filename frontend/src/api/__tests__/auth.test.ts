import { afterEach, expect, it, vi } from 'vitest';
import {
  advanceAuthGeneration, CaseEventStream, getAuthQuota, getAuthSession, getSnapshot, listCases, login, logout,
  onAuthGenerationChange, onUnauthorized, redeemQuota, register, renameCase, uploadSourceImportItem,
} from '../client';

afterEach(() => { vi.restoreAllMocks(); });

const unauthorized = () => Response.json({ code: 'unauthorized' }, { status: 401 });
const uploadDocument = () => uploadSourceImportItem('case-1', 'batch', 'item', [
  new File(['text'], 'source.txt', { type: 'text/plain' }),
], 'document');

it.each([
  ['snapshot', () => getSnapshot('case-1')],
  ['multipart upload', uploadDocument],
  ['quota read', () => getAuthQuota()],
  ['quota redemption', () => redeemQuota({ invite_code: 'test-upgrade' })],
] as const)('[08] checks the captured auth generation for %s', async (_name, send) => {
  let respond!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { respond = resolve; });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(delayed).mockResolvedValueOnce(unauthorized());
  const listener = vi.fn();
  const unsubscribe = onUnauthorized(listener);
  try {
    const oldRequest = expect(send()).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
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

it('stops an import upload when the auth session changes during file preparation [F1][08]', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(unauthorized());
  const upload = uploadDocument();
  advanceAuthGeneration();
  await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetchMock).not.toHaveBeenCalled();
});

it('[F1] notifies auth-generation subscribers synchronously until they unsubscribe', () => {
  const listener = vi.fn();
  const unsubscribe = onAuthGenerationChange(listener);
  advanceAuthGeneration();
  advanceAuthGeneration();
  expect(listener).toHaveBeenCalledTimes(2);
  expect(listener.mock.calls[1][0]).toBe(listener.mock.calls[0][0] + 1);
  unsubscribe();
  advanceAuthGeneration();
  expect(listener).toHaveBeenCalledTimes(2);
});

it('[F1] forwards the upload abort signal and rejects a canceled upload with AbortError', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
  }));
  const controller = new AbortController();
  const uploaded = uploadSourceImportItem('case-1', 'batch', 'item', [
    new File(['text'], 'source.txt', { type: 'text/plain' }),
  ], 'document', controller.signal);
  const rejected = expect(uploaded).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  expect(fetchMock.mock.lastCall?.[1]?.signal).toBe(controller.signal);
  controller.abort();
  await rejected;
});

it('[08] checks the session of each case event connection', async () => {
  let respond!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { respond = resolve; });
  vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(delayed).mockResolvedValueOnce(unauthorized());
  const listener = vi.fn();
  const unsubscribe = onUnauthorized(listener);
  const oldError = vi.fn();
  const currentError = vi.fn();
  const oldStream = new CaseEventStream('case-1', { onEvent: vi.fn(), onError: oldError });
  const currentStream = new CaseEventStream('case-1', { onEvent: vi.fn(), onError: currentError });
  try {
    oldStream.start();
    advanceAuthGeneration();
    respond(unauthorized());
    await vi.waitFor(() => expect(oldError).toHaveBeenCalledTimes(1));
    oldStream.close();
    expect(listener).not.toHaveBeenCalled();
    currentStream.start();
    await vi.waitFor(() => expect(currentError).toHaveBeenCalledTimes(1));
    expect(listener).toHaveBeenCalledTimes(1);
  } finally {
    oldStream.close();
    currentStream.close();
    unsubscribe();
  }
});

it('[08] sends same-origin auth and rename requests and accepts empty logout', async () => {
  const request = vi.spyOn(globalThis, 'fetch');
  const credentials = { username: '分析员', password: 'a test passphrase' };
  const session = { user: { id: 'u1', username: credentials.username } };
  request.mockResolvedValueOnce(Response.json({ user: null }))
    .mockResolvedValueOnce(Response.json(session, { status: 201 }))
    .mockResolvedValueOnce(Response.json(session))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ version: 8 }));
  expect(await getAuthSession()).toEqual({ user: null });
  expect(await register(credentials)).toEqual(session);
  expect(await login(credentials)).toEqual(session);
  expect(await logout()).toBeUndefined();
  expect(await renameCase('a/b', { name: '新名称' })).toEqual({ version: 8 });
  expect(request.mock.calls.map(([path, init]) => [path, init?.method ?? 'GET', init?.body])).toEqual([
    ['/api/v1/auth/session', 'GET', undefined],
    ['/api/v1/auth/register', 'POST', JSON.stringify(credentials)],
    ['/api/v1/auth/login', 'POST', JSON.stringify(credentials)],
    ['/api/v1/auth/logout', 'POST', undefined],
    ['/api/v1/cases/a%2Fb', 'PATCH', JSON.stringify({ name: '新名称' })],
  ]);
});

it('[08] notifies only on protected 401 unauthorized and keeps login failures local', async () => {
  const spy = vi.spyOn(globalThis, 'fetch');
  const listener = vi.fn();
  const unsubscribe = onUnauthorized(listener);
  try {
    for (const [call, status, code, expected] of [
      [listCases, 401, 'invalid_state', 0],
      [listCases, 404, 'not_found', 0],
      [() => login({ username: 'sam', password: 'incorrect password' }), 401, 'unauthorized', 0],
      [listCases, 401, 'unauthorized', 1],
    ] as const) {
      spy.mockResolvedValueOnce(Response.json({ code, message: 'Rejected' }, { status }));
      await expect(call()).rejects.toMatchObject({ name: 'ApiError', code, status });
      expect(listener).toHaveBeenCalledTimes(expected);
    }
  } finally {
    unsubscribe();
  }
});
