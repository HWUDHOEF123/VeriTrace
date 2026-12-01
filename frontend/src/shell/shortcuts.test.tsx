import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { makeCaseInfo } from '../api/__tests__/fixtures';
import type { Snapshot } from '../api/types';
import { useWorkbenchStore } from '../store/workbenchStore';
import { useRegisterShortcutHandlers, useShellShortcuts, type ShellShortcutActions } from './shortcuts';

const baseline = useWorkbenchStore.getState();
const caseId = 'case-shortcuts';
const snapshot: Snapshot = {
  schema_version: '2.1', case: makeCaseInfo(caseId), version: 1, entities: [], relations: [], reviews: [], sources: [],
  layout: { version: 0, positions: {} },
};
type Handlers = Parameters<typeof useRegisterShortcutHandlers>[1];

function Registry({ handlers, actions }: { handlers: Handlers; actions: ShellShortcutActions }) {
  useShellShortcuts(useRef(actions), false);
  useRegisterShortcutHandlers(caseId, handlers);
  return null;
}

function start(handlers: Handlers, state: Partial<typeof baseline> = {}) {
  useWorkbenchStore.setState({ activeCaseId: caseId, appMode: 'live', snapshot, ...state });
  const actions = { caseId, showHelp: vi.fn(), focusSearch: vi.fn(), dismissDrawer: vi.fn(() => true), toggleTimeline: vi.fn() };
  render(<Registry handlers={handlers} actions={actions} />);
  return actions;
}

afterEach(() => {
  cleanup();
  useWorkbenchStore.setState(baseline);
});

test('[09] suppresses P with an open dialog and re-enables it when the dialog closes', () => {
  const p = vi.fn(() => true);
  start({ p });
  const modal = render(<dialog open><button>关闭</button></dialog>);
  fireEvent.keyDown(screen.getByRole('button', { name: '关闭' }), { key: 'p' });
  fireEvent.keyDown(document.body, { key: 'p' });
  expect(p).not.toHaveBeenCalled();
  modal.unmount();
  fireEvent.keyDown(document.body, { key: 'p' });
  expect(p).toHaveBeenCalledOnce();
});

test('[F3][09] executes T in the registry and suppresses it while a dialog is open', () => {
  const actions = start({});
  const modal = render(<dialog open><button>关闭</button></dialog>);
  fireEvent.keyDown(screen.getByRole('button', { name: '关闭' }), { key: 't' });
  fireEvent.keyDown(document.body, { key: 't' });
  expect(actions.toggleTimeline).not.toHaveBeenCalled();
  modal.unmount();
  expect(fireEvent.keyDown(document.body, { key: 't' })).toBe(false);
  expect(actions.toggleTimeline).toHaveBeenCalledOnce();
});

test('[09] permits help, Escape and T in preview while suppressing the other shortcuts', () => {
  const canvas = vi.fn(() => true);
  const actions = start({ p: canvas, q: canvas, h: canvas, v: canvas, ' ': canvas, dismiss: canvas, clear: canvas },
    { isPreview: true });
  for (const key of ['p', 'q', 'h', 'v', ' ']) fireEvent.keyDown(document.body, { key });
  fireEvent.keyDown(document.body, { key: 'k', metaKey: true });
  fireEvent.keyDown(document.body, { key: '?' });
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(fireEvent.keyDown(document.body, { key: 't' })).toBe(false);
  expect(canvas).not.toHaveBeenCalled();
  expect(actions.focusSearch).not.toHaveBeenCalled();
  expect(actions.showHelp).toHaveBeenCalledOnce();
  expect(actions.dismissDrawer).toHaveBeenCalledOnce();
  expect(actions.toggleTimeline).toHaveBeenCalledOnce();
});

test('[09] suppresses Q in fixture while keeping pathfinding on P', () => {
  const p = vi.fn(() => true);
  const q = vi.fn(() => true);
  start({ p, q }, { appMode: 'fixture' });
  fireEvent.keyDown(document.body, { key: 'q' });
  fireEvent.keyDown(document.body, { key: 'p' });
  expect(q).not.toHaveBeenCalled();
  expect(p).toHaveBeenCalledOnce();
});

test('[09] dismisses and clears the displayed canvas with Escape even without an active case', () => {
  const p = vi.fn(() => true);
  const dismiss = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const clear = vi.fn();
  start({ p, dismiss, clear }, { activeCaseId: null });
  fireEvent.keyDown(document.body, { key: 'p' });
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(p).not.toHaveBeenCalled();
  expect(dismiss).toHaveBeenCalledOnce();
  expect(clear).not.toHaveBeenCalled();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(clear).toHaveBeenCalledOnce();
});

test('[09] Escape dismisses a canvas menu first and consumes guide dismissal before drawer or selection', () => {
  useWorkbenchStore.setState({ activeCaseId: caseId, appMode: 'live', snapshot });
  const dismiss = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const clear = vi.fn();
  const dismissGuide = vi.fn(() => true);
  const dismissDrawer = vi.fn();
  const actions = { caseId, dismissGuide, dismissDrawer, showHelp: vi.fn(), focusSearch: vi.fn(), toggleTimeline: vi.fn() };
  render(<Registry handlers={{ dismiss, clear }} actions={actions} />);
  expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(false);
  expect(dismissGuide).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(false);
  expect(dismissGuide).toHaveBeenCalledOnce();
  expect(dismissDrawer).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});
