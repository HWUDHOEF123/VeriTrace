import { CircleUserRound, KeyRound, LogOut, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { changePassword, getAuthQuota, onQuotaExhaustion, redeemQuota } from '../api/client';
import type { AuthQuota, AuthUser } from '../api/types';
import type { AuthAccount } from '../auth/AuthGate';
import { authErrorMessage } from '../auth/authErrors';
import { Button, Dialog, IconButton } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';
import { authText as t } from '../i18n/zh-CN/auth';
import { workspace } from '../i18n/zh-CN/workspace';

export function WorkspaceAccount({ account }: { account?: AuthAccount }) {
  if (!account?.user || !account.signOut) return null;
  const version = account.health?.app_mode === 'live' ? account.health.version : undefined;
  return <AccountMenu key={account.user.id} user={account.user} signOut={account.signOut} version={version} />;
}

function AccountMenu({ user, signOut, version }: { user: AuthUser; signOut: () => Promise<void>; version?: string }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const quotaRead = useRef<AbortController>(null);
  const quotaRedeem = useRef<AbortController>(null);
  const [quota, setQuota] = useState<AuthQuota>();
  const [quotaReadFailed, setQuotaReadFailed] = useState(false);
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState('');
  const hintId = useId();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const refreshQuota = useCallback(async () => {
    if (!menu.current?.open || quotaRedeem.current) return;
    quotaRead.current?.abort();
    const controller = new AbortController();
    quotaRead.current = controller;
    setQuotaReadFailed(false);
    try {
      const balance = await getAuthQuota(controller.signal);
      if (!controller.signal.aborted) setQuota(balance);
    } catch {
      if (!controller.signal.aborted) setQuotaReadFailed(true);
    }
  }, []);

  useEffect(() => {
    const unsubscribe = onQuotaExhaustion(() => { void refreshQuota(); });
    return () => {
      unsubscribe();
      quotaRead.current?.abort();
      quotaRedeem.current?.abort();
    };
  }, [refreshQuota]);

  useEffect(() => {
    const details = menu.current;
    if (!details) return;
    const dismissOutside = (event: Event) => {
      if (details.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    };
    const dismissWithEscape = (event: KeyboardEvent) => {
      if (!details.open || event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      details.open = false;
      details.querySelector('summary')?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    // Clicking static menu content can blur to the viewport without focusing another control.
    document.addEventListener('focusin', dismissOutside, true);
    document.addEventListener('keydown', dismissWithEscape, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
      document.removeEventListener('keydown', dismissWithEscape, true);
    };
  }, []);

  async function submitRedemption(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (quotaRedeem.current) return;
    const invite_code = String(new FormData(event.currentTarget).get('invite_code') ?? '');
    if (!invite_code) return;
    quotaRead.current?.abort();
    const controller = new AbortController();
    quotaRedeem.current = controller;
    setRedeemError('');
    setRedeeming(true);
    try {
      const balance = await redeemQuota({ invite_code }, controller.signal);
      if (controller.signal.aborted) return;
      if (menu.current?.open && menu.current.contains(document.activeElement)) {
        menu.current.querySelector('summary')?.focus();
      }
      setQuota(balance);
      setQuotaReadFailed(false);
    } catch (cause) {
      if (!controller.signal.aborted) setRedeemError(authErrorMessage(cause));
    } finally {
      if (!controller.signal.aborted) {
        quotaRedeem.current = null;
        setRedeeming(false);
      }
    }
  }

  async function submitPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const current = String(fields.get('current_password') ?? '');
    const next = String(fields.get('new_password') ?? '');
    if ([current, next].some(password => {
      const length = Array.from(password).length;
      return length < 6 || length > 128;
    })) {
      setError(t.passwordHint);
      return;
    }
    if (next !== fields.get('confirm_password')) {
      setError(t.passwordMismatch);
      return;
    }

    setError('');
    setBusy(true);
    try {
      await changePassword({ current_password: current, new_password: next });
      setPasswordOpen(false);
      setNotice(t.passwordChanged);
    } catch (cause) {
      setError(authErrorMessage(cause, true));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <details ref={menu} className="vt-account" onToggle={() => { void refreshQuota(); }}>
        <summary className="vt-btn" data-variant="secondary" aria-label={workspace.account} title={workspace.account}>
          <CircleUserRound size={16} aria-hidden="true" />
          <span className="vt-topbar-action-text max-w-24 truncate">{user.username}</span>
        </summary>
        <div className="vt-account-options">
          <p className="truncate px-2 pt-1 text-xs font-semibold">{user.username}</p>
          {version && <p className="px-2 text-xs">{t.version(version)}</p>}
          <div className="grid gap-2 px-2 pb-2 text-xs" aria-live="polite">
            {quota?.unlimited ? <p>{t.unlimitedQuota}</p> : quota ? (
              <div className="vt-account-quota">
                <h2>{t.quotaHeading}</h2>
                <dl>
                  <dt>{t.deepseekQuotaLabel}</dt>
                  <dd>
                    <span>{quota.deepseek_remaining?.toLocaleString('zh-CN')}</span>{' '}
                    <span>{t.quotaUnit}</span>
                  </dd>
                  <dt>{t.embeddingQuotaLabel}</dt>
                  <dd>
                    <span>{quota.embedding_remaining?.toLocaleString('zh-CN')}</span>{' '}
                    <span>{t.quotaUnit}</span>
                  </dd>
                </dl>
              </div>
            ) : !quotaReadFailed && <p>{t.quotaLoading}</p>}
            {quotaReadFailed && <p>{t.quotaReadFailed}</p>}
          </div>
          {!quota?.unlimited && <form className="grid gap-1 px-2 pb-2 text-xs" onSubmit={submitRedemption} aria-busy={redeeming}>
            <label className="grid gap-1">
              {t.upgradeCode}
              <input className="vt-input min-w-0" name="invite_code" type="password" required
                autoComplete="off" readOnly={redeeming} />
            </label>
            {redeemError && <p role="alert">{redeemError}</p>}
            <Button variant="secondary" size="sm" type="submit" aria-disabled={redeeming}>
              {redeeming ? t.submitting : t.redeemQuota}
            </Button>
          </form>}
          <Button onClick={() => {
            menu.current?.querySelector('summary')?.focus();
            if (menu.current) menu.current.open = false;
            setError('');
            setNotice('');
            setPasswordOpen(true);
          }}>
            <KeyRound size={15} aria-hidden="true" />
            {t.changePassword}
          </Button>
          <Button onClick={() => void signOut()}>
            <LogOut size={15} aria-hidden="true" />
            {workspace.signOut}
          </Button>
        </div>
      </details>
      {notice && <span className="sr-only" role="status">{notice}</span>}
      <Dialog title={t.changePassword} open={passwordOpen}
        className="[&>h2]:pr-9 [&>h2]:wrap-anywhere"
        onClose={() => { if (!busy) setPasswordOpen(false); }}
        onKeyDown={event => event.stopPropagation()}>
        {passwordOpen && (
          <>
            <IconButton className="absolute top-3 right-3" label={zhCN.actions.close} variant="ghost"
              disabled={busy} onClick={() => setPasswordOpen(false)}>
              <X size={16} aria-hidden="true" />
            </IconButton>
            <form className="vt-dialog-body grid gap-3" onSubmit={submitPassword} aria-busy={busy}>
              <label className="vt-field">
                {t.currentPassword}
                <input className="vt-input" name="current_password" type="password"
                  required autoFocus autoComplete="current-password" maxLength={256} />
              </label>
              <div className="vt-field">
                <label htmlFor={`${hintId}-password`}>{t.newPassword}</label>
                <input id={`${hintId}-password`} className="vt-input" name="new_password" type="password" required
                  autoComplete="new-password" maxLength={256} aria-describedby={hintId} />
                <p id={hintId} className="text-vt-xs font-normal text-fg-muted">{t.passwordHint}</p>
              </div>
              <label className="vt-field">
                {t.confirmPassword}
                <input className="vt-input" name="confirm_password" type="password"
                  required autoComplete="new-password" maxLength={256} />
              </label>
              {error && <p role="alert" className="rounded-vt-sm border border-danger-border bg-danger-bg px-3 py-2 text-vt-sm text-danger-fg">{error}</p>}
              <footer className="flex justify-end gap-2">
                <Button variant="secondary" disabled={busy} onClick={() => setPasswordOpen(false)}>
                  {zhCN.actions.cancel}
                </Button>
                <Button variant="primary" type="submit" disabled={busy}>
                  {busy ? t.submitting : t.savePassword}
                </Button>
              </footer>
            </form>
          </>
        )}
      </Dialog>
    </>
  );
}
