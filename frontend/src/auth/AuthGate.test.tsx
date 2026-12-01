import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { currentAuthGeneration, listCases } from '../api/client';
import type { CreateSourceImportRequest } from '../api/types';
import { authText as t } from '../i18n/zh-CN/auth';
import { uploadQueue } from '../intake/uploadQueue';
import { useWorkbenchStore } from '../store/workbenchStore';
import { AuthGate, type AuthAccount } from './AuthGate';

const alice = { id: 'one', username: '分析员甲' };
const bob = { id: 'two', username: '分析员乙' };
const privateHealth = { app_mode: 'live', auth_required: true, status: 'ok' };
const password = 'a test passphrase';
const rejected = (status: number, code = 'invalid_state') =>
  Response.json({ code, message: 'Error' }, { status });
const requests = () => vi.spyOn(globalThis, 'fetch');

class Channel {
  static active: Channel;
  constructor(readonly name: string) { Channel.active = this; }
  onmessage: ((event: { data: unknown }) => void) | null = null;
  postMessage = vi.fn();
  close = vi.fn();
  receive() { this.onmessage?.({ data: 'changed' }); }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function Workspace({ account, mounted }: { account: AuthAccount; mounted?: () => void }) {
  const [draft, setDraft] = useState('');
  useEffect(() => { mounted?.(); }, [mounted]);
  return <section aria-label="workspace">
    <span>{account.user?.username ?? 'public'}</span>
    <input aria-label="draft" value={draft} onChange={event => setDraft(event.target.value)} />
    {account.signOut && <button onClick={() => { void account.signOut?.(); }}>logout</button>}
  </section>;
}

function start(mounted?: () => void) {
  return render(<AuthGate>{account => <Workspace account={account} mounted={mounted} />}</AuthGate>);
}

function submitForm(mode: 'register' | 'login', name = alice.username, secret = password) {
  fireEvent.change(screen.getByLabelText(t.username), { target: { value: name } });
  fireEvent.change(screen.getByLabelText(t.password), { target: { value: secret } });
  fireEvent.click(screen.getByRole('button', { name: t[mode] }));
}

it.each([
  ['invite_required', t.inviteRequired],
  ['registration_closed', t.registrationClosed],
])('shows a localized registration error for %s', async (reason, message) => {
  const fetch = requests()
    .mockResolvedValueOnce(Response.json(privateHealth))
    .mockResolvedValueOnce(Response.json({ user: null }))
    .mockResolvedValueOnce(Response.json({
      code: 'invalid_state', message: 'private server message', details: { reason },
    }, { status: 403 }));
  start();
  fireEvent.click(await screen.findByRole('button', { name: t.signUpInstead }));
  const invite = screen.getByLabelText(t.inviteCode);
  expect(invite.hasAttribute('required')).toBe(false);
  fireEvent.change(invite, { target: { value: '团队邀请码' } });
  submitForm('register');
  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(screen.queryByText('private server message')).toBeNull();
  expect(fetch).toHaveBeenLastCalledWith('/api/v1/auth/register', expect.objectContaining({
    body: JSON.stringify({ username: alice.username, password, invite_code: '团队邀请码' }),
  }));
});

beforeEach(() => { vi.stubGlobal('BroadcastChannel', Channel); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([
  { app_mode: 'fixture', auth_required: true },
  { app_mode: 'live', auth_required: false },
  { app_mode: 'live' },
])('[M2] opens public mode only after health resolves %j', async health => {
  const pending = deferred<Response>();
  const fetch = requests().mockReturnValueOnce(pending.promise);
  start();
  expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
  pending.resolve(Response.json(health));
  expect(await screen.findByText('public')).toBeDefined();
  expect(screen.queryByText('logout')).toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/v1/health']);
});

it.each([{ app_mode: 'unknown' }, { app_mode: 'live', auth_required: null }])(
  '[M2] blocks malformed scope and lets the user retry %j', async health => {
    const fetch = requests().mockResolvedValueOnce(Response.json(health))
      .mockResolvedValueOnce(Response.json(privateHealth))
      .mockResolvedValueOnce(Response.json({ user: null }));
    start();
    expect(await screen.findByRole('alert')).toBeDefined();
    expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
    fireEvent.click(screen.getByText(t.retry));
    expect(await screen.findByText(t.loginHeading)).toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(3);
  },
);

it('[M2] verifies a private session before protected children can request data', async () => {
  const pending = deferred<Response>();
  const fetch = requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json([]));
  start(() => { void listCases(); });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
  await act(async () => { pending.resolve(Response.json({ user: alice })); });
  expect(await screen.findByText(alice.username)).toBeDefined();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/health', '/api/v1/auth/session', '/api/v1/cases',
  ]);
});

it('[M2] fails closed on session service failure and malformed user data', async () => {
  requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({ user: {} }))
    .mockResolvedValueOnce(Response.json({ user: null }));
  start();
  await screen.findByText(t.sessionError);
  fireEvent.click(screen.getByText(t.retry));
  await screen.findByText(t.sessionError);
  expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
  fireEvent.click(screen.getByText(t.retry));
  expect(await screen.findByText(t.loginHeading)).toBeDefined();
});

it('[M2] registers, signs out and signs back in with localized feedback', async () => {
  const fetch = requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockResolvedValueOnce(Response.json({ user: null }))
    .mockResolvedValueOnce(rejected(409))
    .mockResolvedValueOnce(Response.json({ user: alice }, { status: 201 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(rejected(401))
    .mockResolvedValueOnce(Response.json({ user: alice }));
  const write = vi.spyOn(Storage.prototype, 'setItem');
  start();
  fireEvent.click(await screen.findByText(t.signUpInstead));
  expect(screen.getByLabelText(t.password).getAttribute('autocomplete')).toBe('new-password');
  submitForm('register', 'x');
  expect(screen.getByRole('alert').textContent).toBe(t.usernameHint);
  submitForm('register', alice.username, 'short');
  expect(screen.getByRole('alert').textContent).toBe(t.passwordHint);
  expect(fetch).toHaveBeenCalledTimes(2);
  submitForm('register');
  await screen.findByText(t.unavailable);
  submitForm('register');
  await screen.findByText(alice.username);
  expect(screen.getByRole('status').textContent).toBe(t.registered);
  fireEvent.click(screen.getByText('logout'));
  await screen.findByText(t.signedOut);
  submitForm('login');
  await screen.findByText(t.invalidCredentials);
  expect(screen.queryByText(t.expired)).toBeNull();
  submitForm('login');
  await screen.findByText(alice.username);
  expect(Channel.active.postMessage.mock.calls).toEqual([['changed'], ['changed'], ['changed']]);
  expect(write).not.toHaveBeenCalled();
});

it.each(['register', 'login'] as const)(
  '[M2][08] requires six password code points for %s',
  async mode => {
    const fetch = requests().mockResolvedValueOnce(Response.json(privateHealth))
      .mockResolvedValueOnce(Response.json({ user: null }))
      .mockResolvedValueOnce(Response.json({ user: alice }, { status: mode === 'register' ? 201 : 200 }));
    start();
    await screen.findByText(t.loginHeading);
    if (mode === 'register') fireEvent.click(screen.getByText(t.signUpInstead));

    submitForm(mode, alice.username, '🔑'.repeat(5));
    expect(screen.getByRole('alert').textContent).toBe(t.passwordHint);
    expect(fetch).toHaveBeenCalledTimes(2);

    const minimum = '🔑'.repeat(6);
    submitForm(mode, alice.username, minimum);
    await screen.findByText(alice.username);
    expect(fetch).toHaveBeenLastCalledWith(
      `/api/v1/auth/${mode}`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ username: alice.username, password: minimum }),
      }),
    );
  },
);

it('[M2] unmounts on guarded 401 and ignores an earlier positive focus check', async () => {
  const pending = deferred<Response>();
  requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockResolvedValueOnce(Response.json({ user: alice }))
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(rejected(401, 'unauthorized'));
  start();
  await screen.findByText(alice.username);
  fireEvent.focus(window);
  await act(async () => { await expect(listCases()).rejects.toMatchObject({ status: 401 }); });
  expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
  await screen.findByText(t.expired);
  await act(async () => { pending.resolve(Response.json({ user: alice })); });
  expect(screen.getByText(t.loginHeading)).toBeDefined();
});

it('[08] ignores a 401 sent during login after the new session opens', async () => {
  const pendingLogin = deferred<Response>();
  const oldRequest = deferred<Response>();
  requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockResolvedValueOnce(Response.json({ user: null }))
    .mockReturnValueOnce(pendingLogin.promise)
    .mockReturnValueOnce(oldRequest.promise)
    .mockResolvedValueOnce(rejected(401, 'unauthorized'));
  start();
  await screen.findByText(t.loginHeading);
  submitForm('login');
  const oldError = expect(listCases()).rejects.toMatchObject({ status: 401 });
  pendingLogin.resolve(Response.json({ user: alice }));
  await screen.findByText(alice.username);
  await act(async () => {
    oldRequest.resolve(rejected(401, 'unauthorized'));
    await oldError;
  });
  expect(screen.queryByText(alice.username)).not.toBeNull();
  await act(async () => { await expect(listCases()).rejects.toMatchObject({ status: 401 }); });
  expect(screen.getByText(t.expired)).toBeDefined();
});

it('[M2] preserves the same account on focus and remounts a changed account by ID', async () => {
  requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockResolvedValueOnce(Response.json({ user: alice }))
    .mockResolvedValueOnce(Response.json({ user: alice }))
    .mockResolvedValueOnce(Response.json({ user: bob }))
    .mockResolvedValueOnce(Response.json({ user: null }));
  const mounted = vi.fn();
  start(mounted);
  await screen.findByText(alice.username);
  fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'personal' } });
  await act(async () => { fireEvent.focus(window); });
  expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('personal');
  expect(mounted).toHaveBeenCalledTimes(1);
  fireEvent.focus(window);
  await screen.findByText(bob.username);
  expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('');
  expect(mounted).toHaveBeenCalledTimes(2);
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
  await screen.findByText(t.loginHeading);
});

it.each(['network', '503'] as const)(
  '[08] preserves a verified workspace on a transient %s focus failure and reconciles the next session',
  async failure => {
    const fetch = requests().mockResolvedValueOnce(Response.json(privateHealth))
      .mockResolvedValueOnce(Response.json({ user: alice }));
    if (failure === 'network') fetch.mockRejectedValueOnce(new TypeError('offline'));
    else fetch.mockResolvedValueOnce(rejected(503));
    const nextUser = failure === 'network' ? null : bob;
    fetch.mockResolvedValueOnce(Response.json({ user: nextUser }));

    const mounted = vi.fn();
    start(mounted);
    await screen.findByText(alice.username);
    fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'personal' } });
    const generation = currentAuthGeneration();
    await act(async () => { fireEvent.focus(window); });
    expect(currentAuthGeneration()).toBe(generation);
    expect(screen.getByText(alice.username)).toBeDefined();
    expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('personal');
    expect(mounted).toHaveBeenCalledTimes(1);

    await act(async () => { fireEvent.focus(window); });
    expect(currentAuthGeneration()).toBeGreaterThan(generation);
    expect(screen.queryByText(alice.username)).toBeNull();
    if (nextUser) {
      expect(screen.getByText(nextUser.username)).toBeDefined();
      expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('');
      expect(mounted).toHaveBeenCalledTimes(2);
    } else {
      expect(screen.getByText(t.expired)).toBeDefined();
      expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
    }
  },
);

it.each([
  ['fixture', 'focus', 'network'],
  ['fixture', 'pageshow', '503'],
  ['live', 'focus', '503'],
  ['live', 'pageshow', 'network'],
] as const)('[09][F1] keeps the open %s workspace and uploads mounted during a %s check and %s failure',
  async (app_mode, event, failure) => {
    const pending = deferred<Response>();
    const fetch = requests().mockResolvedValueOnce(Response.json({ app_mode, auth_required: false }))
      .mockReturnValueOnce(pending.promise);
    const mounted = vi.fn();
    start(mounted);
    const draft = await screen.findByLabelText('draft');
    fireEvent.change(draft, { target: { value: 'unsent draft' } });
    useWorkbenchStore.setState({ activeCaseId: 'open-case' });
    const body: CreateSourceImportRequest = { name: '资料', items: [] };
    const prepared = deferred<CreateSourceImportRequest>();
    const submission = uploadQueue.submit('open-case', 'pending', body, [], [], prepared.promise);
    const queue = uploadQueue.getSnapshot();
    expect(queue.submissions.has('pending')).toBe(true);
    const generation = currentAuthGeneration();
    try {
      if (event === 'focus') fireEvent.focus(window);
      else fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(screen.getByLabelText('draft')).toBe(draft);
      expect(uploadQueue.getSnapshot()).toBe(queue);

      await act(async () => {
        if (failure === '503') pending.resolve(rejected(503));
        else pending.reject(new TypeError('offline'));
      });
      expect(screen.getByLabelText('draft')).toBe(draft);
      expect((draft as HTMLInputElement).value).toBe('unsent draft');
      expect(mounted).toHaveBeenCalledTimes(1);
      expect(currentAuthGeneration()).toBe(generation);
      expect(uploadQueue.getSnapshot()).toBe(queue);
    } finally {
      cleanup();
      prepared.resolve(body);
      await submission;
      useWorkbenchStore.setState({ activeCaseId: null });
    }
  },
);

it('[09][F1] invalidates open-mode uploads before waiting for a newly required session', async () => {
  const session = deferred<Response>();
  const fetch = requests().mockResolvedValueOnce(Response.json({ app_mode: 'live', auth_required: false }))
    .mockResolvedValueOnce(Response.json(privateHealth)).mockReturnValueOnce(session.promise);
  start();
  await screen.findByText('public');
  useWorkbenchStore.setState({ activeCaseId: 'open-case' });
  const body: CreateSourceImportRequest = { name: '资料', items: [] };
  const prepared = deferred<CreateSourceImportRequest>();
  const submission = uploadQueue.submit('open-case', 'pending', body, [], [], prepared.promise);
  try {
    await act(async () => { fireEvent.focus(window); });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/v1/health', '/api/v1/health', '/api/v1/auth/session']);
    expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
    expect(uploadQueue.getSnapshot().submissions.size).toBe(0);
    await act(async () => { session.resolve(Response.json({ user: null })); });
    expect(screen.getByText(t.loginHeading)).toBeDefined();
  } finally {
    cleanup();
    prepared.resolve(body);
    await submission;
    useWorkbenchStore.setState({ activeCaseId: null });
  }
});

it('[08] stays locked when an offline focus check supersedes cross-tab revalidation', async () => {
  const pending = deferred<Response>();
  requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockResolvedValueOnce(Response.json({ user: alice }))
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new TypeError('offline'));
  start();
  await screen.findByText(alice.username);
  await act(async () => {
    Channel.active.receive();
    fireEvent.focus(window);
  });
  expect(screen.getByText(t.sessionError)).toBeDefined();
  expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
  await act(async () => { pending.resolve(Response.json({ user: alice })); });
  expect(screen.getByText(t.sessionError)).toBeDefined();
  expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
});

it('[M2] locks immediately on cross-tab changes and reads the actual cookie session', async () => {
  const pending = deferred<Response>();
  requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockResolvedValueOnce(Response.json({ user: alice }))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json({ user: bob }));
  start();
  await screen.findByText(alice.username);
  act(() => { Channel.active.receive(); });
  expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
  pending.resolve(Response.json({ user: null }));
  await screen.findByText(t.loginHeading);
  act(() => { Channel.active.receive(); });
  await screen.findByText(bob.username);
});

it('[M2] keeps a failed logout locked through focus and allows retry', async () => {
  const fetch = requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockResolvedValueOnce(Response.json({ user: alice }))
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  start();
  fireEvent.click(await screen.findByText('logout'));
  await screen.findByText(t.logoutError);
  fireEvent.focus(window);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
  fireEvent.click(screen.getByText(t.retryLogout));
  await screen.findByText(t.signedOut);
});

it('[M2] reconciles a concurrent tab change before showing the result of login', async () => {
  const pendingLogin = deferred<Response>();
  const pendingSession = deferred<Response>();
  requests().mockResolvedValueOnce(Response.json(privateHealth))
    .mockResolvedValueOnce(Response.json({ user: null }))
    .mockReturnValueOnce(pendingLogin.promise)
    .mockReturnValueOnce(pendingSession.promise);
  const mounted = vi.fn();
  start(mounted);
  await screen.findByText(t.loginHeading);
  submitForm('login');
  act(() => { Channel.active.receive(); });
  await act(async () => { pendingLogin.resolve(Response.json({ user: alice })); });
  expect(mounted).not.toHaveBeenCalled();
  await act(async () => { pendingSession.resolve(Response.json({ user: bob })); });
  await screen.findByText(bob.username);
  expect(mounted).toHaveBeenCalledTimes(1);
});

it('[M2] detects expiry in a visible idle tab', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    requests().mockResolvedValueOnce(Response.json(privateHealth))
      .mockResolvedValueOnce(Response.json({ user: alice }))
      .mockResolvedValueOnce(Response.json({ user: null }));
    start();
    await screen.findByText(alice.username);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByText(t.expired)).toBeDefined();
    expect(screen.queryByRole('region', { name: 'workspace' })).toBeNull();
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});
