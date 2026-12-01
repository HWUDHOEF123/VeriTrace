import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuthQuota } from '../api/types';
import { WorkspaceAccount } from '../cases/WorkspaceAccount';
import { authText as t } from '../i18n/zh-CN/auth';
import { workspace } from '../i18n/zh-CN/workspace';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const limited = { unlimited: false, deepseek_remaining: 1200, embedding_remaining: 3000 } satisfies AuthQuota;
const unlimited = { unlimited: true, deepseek_remaining: null, embedding_remaining: null } satisfies AuthQuota;

it('validates confirmation, shows a localized failure and saves the password', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(limited))
    .mockResolvedValueOnce(Response.json({ code: 'invalid_state', message: 'private server message' }, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  render(<WorkspaceAccount account={{ user: { id: 'owner', username: '分析员' }, signOut: vi.fn() }} />);
  fireEvent.click(screen.getByLabelText(workspace.account));
  await screen.findByText(t.deepseekQuotaLabel);
  fireEvent.click(screen.getByRole('button', { name: t.changePassword }));
  const dialog = within(screen.getByRole('dialog', { name: t.changePassword }));
  const submit = dialog.getByRole('button', { name: t.savePassword });
  fireEvent.change(dialog.getByLabelText(t.currentPassword), { target: { value: 'old password' } });
  fireEvent.change(dialog.getByLabelText(t.newPassword, { exact: true }), { target: { value: 'new password' } });
  fireEvent.change(dialog.getByLabelText(t.confirmPassword), { target: { value: 'wrong confirmation' } });
  fireEvent.click(submit);
  expect(dialog.getByRole('alert').textContent).toBe(t.passwordMismatch);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/v1/auth/quota']);
  fireEvent.change(dialog.getByLabelText(t.confirmPassword), { target: { value: 'new password' } });
  fireEvent.click(submit);
  expect((await dialog.findByRole('alert')).textContent).toBe(t.invalidCurrentPassword);
  expect(dialog.queryByText('private server message')).toBeNull();
  expect(fetch).toHaveBeenCalledWith('/api/v1/auth/password', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ current_password: 'old password', new_password: 'new password' }),
  }));
  fireEvent.click(submit);
  expect((await screen.findByRole('status')).textContent).toBe(t.passwordChanged);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('[08] discards an old account’s quota read and an in-flight redemption on sign-out', async () => {
  let firstRead!: (response: Response) => void;
  let redeem!: (response: Response) => void;
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => new Promise(resolve => { firstRead = resolve; }))
    .mockResolvedValueOnce(Response.json(limited))
    .mockImplementationOnce(() => new Promise(resolve => { redeem = resolve; }))
    .mockResolvedValueOnce(Response.json(limited));
  const signOut = vi.fn();
  const one = { id: 'one', username: '分析员甲' };
  const two = { id: 'two', username: '分析员乙' };
  const view = render(<WorkspaceAccount account={{ user: one, signOut }} />);
  fireEvent.click(screen.getByLabelText(workspace.account));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

  view.rerender(<WorkspaceAccount account={{ user: two, signOut }} />);
  fireEvent.click(screen.getByLabelText(workspace.account));
  await screen.findByText('1,200');
  await act(() => firstRead(Response.json(unlimited)));
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(screen.queryByText(t.unlimitedQuota)).toBeNull();

  fireEvent.change(screen.getByLabelText(t.upgradeCode), { target: { value: 'example-upgrade' } });
  fireEvent.click(screen.getByRole('button', { name: t.redeemQuota }));
  expect(fetch).toHaveBeenCalledTimes(3);
  view.rerender(<WorkspaceAccount account={{ user: null, signOut: null }} />);
  await act(() => redeem(Response.json(unlimited)));
  expect(fetch.mock.calls[2][1]?.signal?.aborted).toBe(true);
  expect(screen.queryByLabelText(workspace.account)).toBeNull();
  view.rerender(<WorkspaceAccount account={{ user: two, signOut }} />);
  fireEvent.click(screen.getByLabelText(workspace.account));
  await screen.findByText('1,200');
  expect((screen.getByLabelText(t.upgradeCode) as HTMLInputElement).value).toBe('');
});
