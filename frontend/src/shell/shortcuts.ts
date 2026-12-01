import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { workspace } from '../i18n/zh-CN/workspace';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { useWorkbenchStore } from '../store/workbenchStore';

type Mode = ReturnType<typeof selectWorkspaceMode>['kind'];
type Scope = keyof typeof workspace.shortcuts.scopes;
type ShellAction = 'showHelp' | 'focusSearch' | 'dismissDrawer' | 'toggleTimeline';
type CanvasKey = 'p' | 'q' | 'h' | 'v' | ' ';
type Key = CanvasKey | 'escape' | '?' | 'k' | 't' | 'arrowleft';
type CanvasShortcutHandlers = Partial<Record<CanvasKey | 'dismiss', () => boolean>> & { clear?: () => void };

export interface ShellShortcutActions {
  caseId: string;
  showHelp: () => void;
  focusSearch: () => void;
  dismissDrawer: () => boolean;
  dismissGuide?: () => boolean;
  toggleTimeline: () => void;
}

interface Shortcut {
  key: Key;
  keys: readonly string[];
  scope: Scope;
  label: string;
  modes: readonly Mode[];
  guard: 'plain' | 'letter' | 'search';
  action?: ShellAction;
}

const working = ['live', 'live_sample', 'fixture'] as const;
const all = [...working, 'preview'] as const;
const labels = workspace.shortcuts;

export const shortcuts: readonly Shortcut[] = [
  { key: 'escape', keys: ['Esc'], scope: 'global', label: labels.escape, modes: all, guard: 'plain', action: 'dismissDrawer' },
  { key: '?', keys: ['?'], scope: 'workbench', label: labels.help, modes: all, guard: 'plain', action: 'showHelp' },
  { key: 'k', keys: ['Cmd/Ctrl+K'], scope: 'workbench', label: labels.search, modes: working, guard: 'search', action: 'focusSearch' },
  { key: 't', keys: ['T'], scope: 'workbench', label: labels.timeline, modes: all, guard: 'letter', action: 'toggleTimeline' },
  { key: 'p', keys: ['P'], scope: 'canvas', label: labels.path, modes: working, guard: 'letter' },
  { key: 'q', keys: ['Q'], scope: 'canvas', label: labels.analysis, modes: ['live', 'live_sample'], guard: 'letter' },
  { key: 'h', keys: ['H'], scope: 'canvas', label: labels.pan, modes: working, guard: 'letter' },
  { key: 'v', keys: ['V'], scope: 'canvas', label: labels.select, modes: working, guard: 'letter' },
  { key: ' ', keys: ['Space'], scope: 'canvas', label: labels.space, modes: working, guard: 'plain' },
  { key: 'arrowleft', keys: ['←', '→', 'Home', 'End'], scope: 'sidebar', label: labels.resize, modes: working, guard: 'plain' },
];

const textInput = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';
const openAutoPopover = '[popover="auto"]:popover-open';
const dialog = 'dialog[open], [role="alertdialog"]:not([hidden]), [aria-modal="true"]:not(dialog, [hidden])';
const spaceControl = 'button, a[href], summary, [role="button"], [role="menuitem"], .react-flow__node:focus-visible';
let shell: { actions: RefObject<ShellShortcutActions | null>; inDirectory: boolean } | undefined;
let canvas: { handlers: RefObject<CanvasShortcutHandlers>; caseId: string } | undefined;

function shortcutContext(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  const key = event.code === 'Space' ? ' ' : event.key.toLowerCase();
  const shortcut = shortcuts.find(entry => entry.key === key);
  if (!shortcut) return;
  const state = useWorkbenchStore.getState();
  const shellActions = shell?.actions.current;
  const workbench = shellActions?.caseId === state.activeCaseId ? shellActions : undefined;
  const inDirectory = shell?.inDirectory ?? false;
  if (inDirectory ? shortcut.action !== 'focusSearch' : shell && !workbench && shortcut.key !== 'escape') return;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  const mode = selectWorkspaceMode(state).kind;
  const handlers = !inDirectory && mode !== 'preview' && canvas && canvas.caseId === state.snapshot?.case.id &&
    (shortcut.key === 'escape' || canvas.caseId === state.activeCaseId) ? canvas.handlers.current : undefined;
  return {
    shortcut, target, workbench, inDirectory, handlers, enabled: shortcut.modes.includes(mode),
    modified: event.metaKey || event.ctrlKey || event.altKey,
    modalOpen: Boolean(document.querySelector(dialog) || target?.closest('[role="dialog"], [role="alertdialog"]')),
  };
}

function handleShellKey(event: KeyboardEvent) {
  const context = shortcutContext(event);
  if (!context) return;
  const { shortcut, target, workbench, inDirectory, handlers, enabled, modified, modalOpen } = context;
  if (modalOpen || event.repeat || shortcut.scope === 'canvas') return;
  const popoverOpen = typeof HTMLElement.prototype.hidePopover === 'function' &&
    document.querySelector(openAutoPopover);
  if (popoverOpen) {
    if (shortcut.key === 'escape' && !target?.closest(textInput)?.closest(openAutoPopover)) event.stopPropagation();
    return;
  }
  if (shortcut.guard === 'search') {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    if (inDirectory) {
      const search = document.querySelector<HTMLInputElement>('[data-case-directory-search]');
      if (!search) return;
      event.preventDefault();
      search.focus();
      search.select();
    } else if (workbench) {
      event.preventDefault();
      if (enabled) workbench.focusSearch();
    }
    return;
  }
  if (modified || !enabled) return;
  const accountMenu = target?.closest('.vt-account[open]');
  if (shortcut.action === 'toggleTimeline' && workbench && !accountMenu && !event.shiftKey &&
      !target?.closest(textInput) && !document.querySelector('.vt-timeline-range-popover, [data-timeline-calendar]')) {
    event.preventDefault();
    workbench.toggleTimeline();
  } else if (shortcut.action === 'showHelp' && workbench && !accountMenu && !target?.closest(textInput)) {
    event.preventDefault();
    workbench.showHelp();
  } else if (shortcut.key === 'escape') {
    const dismissCanvas = !event.shiftKey && !target?.closest(textInput) && handlers?.dismiss?.();
    const dismissGuide = !accountMenu && !event.shiftKey && !target?.closest(textInput) && !target?.closest('[data-resizing]');
    const handled = dismissCanvas || (dismissGuide && workbench?.dismissGuide?.()) ||
      (!accountMenu && !target?.closest('[data-resizing]') && workbench?.dismissDrawer());
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }
}

function handleCanvasKey(event: KeyboardEvent) {
  const context = shortcutContext(event);
  if (!context) return;
  const { shortcut, target, handlers, enabled, modified, modalOpen } = context;
  if (!handlers || !enabled || modalOpen || modified || event.shiftKey || target?.closest(textInput)) return;
  // Let the focused control consume its own key before applying canvas commands.
  switch (shortcut.key) {
    case 'escape':
      if (!event.repeat) handlers.clear?.();
      break;
    case ' ':
      if (!target?.closest(spaceControl) && handlers[' ']?.()) event.preventDefault();
      break;
    case 'p':
    case 'q':
    case 'h':
    case 'v':
      if (!event.repeat && handlers[shortcut.key]?.()) event.preventDefault();
      break;
  }
}

function syncListeners() {
  if (shell || canvas) {
    window.addEventListener('keydown', handleShellKey, true);
    window.addEventListener('keydown', handleCanvasKey);
  } else {
    window.removeEventListener('keydown', handleShellKey, true);
    window.removeEventListener('keydown', handleCanvasKey);
  }
}

export function useShellShortcuts(actions: RefObject<ShellShortcutActions | null>, inDirectory: boolean) {
  useEffect(() => {
    const entry = { actions, inDirectory };
    shell = entry;
    syncListeners();
    return () => {
      if (shell === entry) shell = undefined;
      syncListeners();
    };
  }, [actions, inDirectory]);
}

export function useRegisterShortcutHandlers(caseId: string | null, handlers: CanvasShortcutHandlers) {
  const latest = useRef(handlers);
  useLayoutEffect(() => { latest.current = handlers; }, [handlers]);
  useEffect(() => {
    if (!caseId) return;
    const entry = { handlers: latest, caseId };
    canvas = entry;
    syncListeners();
    return () => {
      if (canvas === entry) canvas = undefined;
      syncListeners();
    };
  }, [caseId]);
}
