import { useState, type FormEvent } from 'react';
import { Play } from 'lucide-react';
import type { RegisterRequest } from '../api/types';
import { BrandMark } from '../components/BrandMark';
import { Button } from '../components/ui';
import { authText as t } from '../i18n/zh-CN/auth';
import { introText as intro } from '../i18n/zh-CN/intro';
import { IntroVideoDialog } from '../intro/IntroVideoDialog';
import { authErrorMessage } from './authErrors';

export type FormMode = 'login' | 'register';

function ProductIntro() {
  const [open, setOpen] = useState(false);
  return (
    <div className="vt-auth-intro">
      <p className="vt-auth-brand">
        <BrandMark />{t.brand}<span>{intro.positioning}</span>
      </p>
      <p className="vt-auth-headline">{intro.headline}</p>
      <p className="vt-auth-description">{intro.description}</p>
      <button type="button" className="vt-auth-demo" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <picture>
          <source media="(width < 960px)" srcSet="/media/veritrace-lk99-v1-small.webp" />
          <img src="/media/veritrace-lk99-v1.webp" alt="" width="1440" height="810" />
        </picture>
        <span className="vt-auth-watch">
          <Play size={15} fill="currentColor" aria-hidden="true" />
          <span>{intro.watch}</span>
        </span>
        <span className="vt-auth-duration">{intro.duration}</span>
        <span className="vt-auth-caption">{intro.caseTitle}</span>
      </button>
      <IntroVideoDialog open={open} onClose={() => setOpen(false)} />
    </div>
  );
}

export function AuthForm({ notice, authenticate }: {
  notice?: string;
  authenticate: (mode: FormMode, credentials: RegisterRequest) => Promise<void>;
}) {
  const [mode, setMode] = useState<FormMode>('login');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const username = String(fields.get('username') ?? '').normalize('NFKC');
    const password = String(fields.get('password') ?? '');
    const inviteCode = String(fields.get('invite_code') ?? '');
    const nameLength = Array.from(username).length;
    const passwordLength = Array.from(password).length;
    if (!/^[\p{L}\p{N}._-]+$/u.test(username) || nameLength < 3 || nameLength > 32) {
      setError(t.usernameHint);
      return;
    }
    if (passwordLength < 6 || passwordLength > 128) {
      setError(t.passwordHint);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await authenticate(mode, {
        username, password, ...(mode === 'register' && inviteCode ? { invite_code: inviteCode } : {}),
      });
    } catch (cause) {
      setError(authErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  const isLogin = mode === 'login';
  return (
    <main className="vt-auth vt-auth-landing" lang="zh-CN">
      <ProductIntro />
      <section className="vt-auth-card" aria-labelledby="vt-auth-title">
        <h1 id="vt-auth-title">{isLogin ? t.loginHeading : t.registerHeading}</h1>
        {notice && <p role="status">{notice}</p>}
        <form key={mode} onSubmit={submit} aria-busy={busy}>
          <label htmlFor="vt-auth-name">{t.username}</label>
          <input className="vt-input" id="vt-auth-name" name="username" required autoComplete="username"
            autoCapitalize="none" spellCheck={false} maxLength={256}
            aria-describedby="vt-auth-name-hint" />
          <p id="vt-auth-name-hint" className="vt-auth-hint">{t.usernameHint}</p>
          <label htmlFor="vt-auth-password">{t.password}</label>
          <input className="vt-input" id="vt-auth-password" name="password" type="password" required maxLength={256}
            autoComplete={isLogin ? 'current-password' : 'new-password'}
            aria-describedby="vt-auth-password-hint" />
          <p id="vt-auth-password-hint" className="vt-auth-hint">{t.passwordHint}</p>
          {!isLogin && <>
            <label htmlFor="vt-auth-invite">{t.inviteCode}</label>
            <input className="vt-input" id="vt-auth-invite" name="invite_code" autoComplete="off"
              type="password" aria-describedby="vt-auth-invite-hint" />
            <p id="vt-auth-invite-hint" className="vt-auth-hint">{t.inviteHint}</p>
          </>}
          {error && <p role="alert">{error}</p>}
          <Button variant="primary" size="lg" type="submit" disabled={busy}>
            {busy ? t.submitting : isLogin ? t.login : t.register}
          </Button>
        </form>
        <Button variant="ghost" size="lg" className="vt-auth-switch" disabled={busy} onClick={() => {
          setMode(isLogin ? 'register' : 'login');
          setError('');
        }}>{isLogin ? t.signUpInstead : t.signInInstead}</Button>
      </section>
    </main>
  );
}
