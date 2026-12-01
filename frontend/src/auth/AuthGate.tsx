import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { advanceAuthGeneration, ApiError, getAuthSession, getHealth, login, logout, onUnauthorized, register } from '../api/client';
import type { AuthSession, AuthUser, HealthInfo, RegisterRequest } from '../api/types';
import { BrandMark } from '../components/BrandMark';
import { Button } from '../components/ui';
import { authText as t } from '../i18n/zh-CN/auth';
import { AuthForm, type FormMode } from './AuthForm';
import './auth.css';

export interface AuthAccount {
  user: AuthUser | null;
  signOut: (() => Promise<void>) | null;
  health?: HealthInfo;
}

type View =
  | { kind: 'checking' | 'error' | 'open' | 'logging-out' | 'logout-error' }
  | { kind: 'guest'; notice?: string }
  | { kind: 'member'; user: AuthUser; notice?: string };

const SESSION_CHANNEL = 'veritrace.auth.changed';

function sessionUser(session: AuthSession): AuthUser | null {
  const user = session.user;
  if (user === null) return null;
  if (typeof user?.id === 'string' && user.id && typeof user.username === 'string' && user.username) {
    return user;
  }
  throw new Error('Invalid session response');
}

export function AuthGate({ children }: { children: (account: AuthAccount) => ReactNode }) {
  const [view, setView] = useState<View>({ kind: 'checking' });
  const scope = useRef<'unknown' | 'open' | 'private'>('unknown');
  const lastHealth = useRef<HealthInfo | undefined>(undefined);
  const revision = useRef(0);
  const userId = useRef<string | null>(null);
  const mutation = useRef<'login' | 'logout' | 'retry-logout' | null>(null);
  const remoteChange = useRef(false);
  const publish = useRef<() => void>(() => {});

  const check = useCallback(async (lock = false) => {
    if (mutation.current) return;
    const id = ++revision.current;
    if (lock) {
      // Invalidate the verified identity before another check can start.
      userId.current = null;
      advanceAuthGeneration();
      setView({ kind: 'checking' });
    }
    try {
      if (scope.current !== 'private') {
        const health = await getHealth();
        if (id !== revision.current) return;
        if (health.app_mode === 'fixture' || (health.app_mode === 'live' &&
            (health.auth_required === false || health.auth_required === undefined))) {
          lastHealth.current = health;
          scope.current = 'open';
          setView({ kind: 'open' });
          return;
        }
        if (health.app_mode !== 'live' || health.auth_required !== true) {
          throw new Error('Invalid health response');
        }
        lastHealth.current = health;
        if (scope.current === 'open') advanceAuthGeneration();
        scope.current = 'private';
        setView({ kind: 'checking' });
      }
      const session = await getAuthSession();
      if (id !== revision.current) return;
      const user = sessionUser(session);
      const nextUserId = user?.id ?? null;
      if (lock || nextUserId !== userId.current) advanceAuthGeneration();
      userId.current = nextUserId;
      setView(previous => {
        if (user) return { kind: 'member', user };
        if (previous.kind === 'guest') return previous;
        return { kind: 'guest', notice: previous.kind === 'member' ? t.expired : undefined };
      });
    } catch (error) {
      if (id !== revision.current) return;
      if ((scope.current === 'open' || userId.current !== null) && error instanceof ApiError &&
          (error.status === 0 || (error.status >= 500 && error.status < 600))) return;
      advanceAuthGeneration();
      userId.current = null;
      if (scope.current === 'open') scope.current = 'unknown';
      setView({ kind: 'error' });
    }
  }, []);

  useEffect(() => {
    void check();
    const focus = () => { void check(); };
    const visible = () => { if (document.visibilityState === 'visible') focus(); };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) void check(scope.current !== 'open');
    };
    const changed = () => {
      // Ignore the sender's identity. Read the shared HttpOnly session from the server.
      if (mutation.current) remoteChange.current = true;
      else if (scope.current !== 'open') void check(true);
    };
    const unsubscribe = onUnauthorized(() => {
      if (mutation.current) return;
      ++revision.current;
      advanceAuthGeneration();
      userId.current = null;
      scope.current = 'private';
      setView({ kind: 'guest', notice: t.expired });
    });

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel === 'function') {
      try { channel = new BroadcastChannel(SESSION_CHANNEL); }
      catch { /* Storage may still be available in restricted browser contexts. */ }
    }
    if (channel) channel.onmessage = event => { if (event.data === 'changed') changed(); };
    const storageChange = (event: StorageEvent) => {
      if (event.key === SESSION_CHANNEL && event.newValue !== null) changed();
    };
    publish.current = () => {
      if (channel) {
        try { channel.postMessage('changed'); return; }
        catch { /* Fall back to the same-origin storage event. */ }
      }
      try {
        // Transient wake-up signal for browsers without BroadcastChannel.
        localStorage.setItem(SESSION_CHANNEL, 'changed');
        localStorage.removeItem(SESSION_CHANNEL);
      } catch { /* Focus and visibility checks also synchronize the session. */ }
    };

    window.addEventListener('focus', focus);
    window.addEventListener('pageshow', restored);
    window.addEventListener('storage', storageChange);
    document.addEventListener('visibilitychange', visible);
    const timer = window.setInterval(() => {
      if (scope.current === 'private') visible();
    }, 60_000);
    return () => {
      ++revision.current;
      advanceAuthGeneration();
      mutation.current = null;
      remoteChange.current = false;
      unsubscribe();
      channel?.close();
      publish.current = () => {};
      window.removeEventListener('focus', focus);
      window.removeEventListener('pageshow', restored);
      window.removeEventListener('storage', storageChange);
      document.removeEventListener('visibilitychange', visible);
      window.clearInterval(timer);
    };
  }, [check]);

  const finishMutation = useCallback(() => {
    mutation.current = null;
    if (remoteChange.current) {
      remoteChange.current = false;
      void check(true);
    }
  }, [check]);

  const authenticate = async (mode: FormMode, credentials: RegisterRequest) => {
    if (mutation.current) return;
    const id = ++revision.current;
    mutation.current = 'login';
    try {
      const session = await (mode === 'login' ? login : register)(credentials);
      if (id !== revision.current) return;
      const user = sessionUser(session);
      if (!user) throw new Error('Missing authenticated user');
      advanceAuthGeneration();
      userId.current = user.id;
      publish.current();
      setView({ kind: 'member', user, notice: mode === 'login' ? t.signedIn : t.registered });
    } finally {
      if (id === revision.current) finishMutation();
    }
  };

  const signOut = useCallback(async () => {
    // Keep the workspace closed until logout is confirmed, including network retries.
    if (mutation.current && mutation.current !== 'retry-logout') return;
    const id = ++revision.current;
    mutation.current = 'logout';
    advanceAuthGeneration();
    userId.current = null;
    setView({ kind: 'logging-out' });
    try {
      await logout();
      if (id !== revision.current) return;
      advanceAuthGeneration();
      publish.current();
      setView({ kind: 'guest', notice: t.signedOut });
      finishMutation();
    } catch {
      if (id === revision.current) {
        mutation.current = 'retry-logout';
        setView({ kind: 'logout-error' });
      }
    }
  }, [finishMutation]);

  if (view.kind === 'open') return <Fragment key="open">{children({ user: null, signOut: null, health: lastHealth.current })}</Fragment>;
  if (view.kind === 'member') return (
    <Fragment key={`user:${view.user.id}`}>
      {view.notice && <span className="sr-only" role="status">{view.notice}</span>}
      {children({ user: view.user, signOut, health: lastHealth.current })}
    </Fragment>
  );
  if (view.kind === 'guest') return <AuthForm notice={view.notice} authenticate={authenticate} />;

  const failed = view.kind === 'error' || view.kind === 'logout-error';
  return (
    <main className="vt-auth" lang="zh-CN">
      <div className="vt-auth-card">
        <p className="vt-auth-brand"><BrandMark />{t.brand}</p>
        <p role={failed ? 'alert' : 'status'}>{{
          checking: t.checking, error: t.sessionError,
          'logging-out': t.loggingOut, 'logout-error': t.logoutError,
        }[view.kind]}</p>
        {failed && <Button variant="primary" size="lg" onClick={() => {
          if (view.kind === 'logout-error') void signOut();
          else void check(true);
        }}>{view.kind === 'logout-error' ? t.retryLogout : t.retry}</Button>}
      </div>
    </main>
  );
}
