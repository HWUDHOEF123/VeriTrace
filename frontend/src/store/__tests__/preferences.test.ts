import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceStorageKey } from '../persistence/preferences';
import { createWorkbenchStore, UI_STORAGE_KEY } from '../workbenchStore';

describe('workspace preferences [09][10]', () => {
  beforeEach(() => {
    const entries = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('migrates legacy dark preference and defaults to light', () => {
    expect(createWorkbenchStore().getState()).toMatchObject({ themeMode: 'light', workbenchTheme: 'light' });
    window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ workbenchTheme: 'dark' }));
    const store = createWorkbenchStore();
    expect(store.getState()).toMatchObject({ themeMode: 'dark', workbenchTheme: 'dark' });
    store.getState().setWorkbenchTheme('light');
    expect(createWorkbenchStore().getState()).toMatchObject({ themeMode: 'light', workbenchTheme: 'light' });
  });

  it('follows system changes and disposes the listener on mode or account change', () => {
    const media = Object.assign(new EventTarget(), { matches: true });
    const add = vi.spyOn(media, 'addEventListener');
    const remove = vi.spyOn(media, 'removeEventListener');
    const matchMedia = vi.fn(() => media);
    vi.stubGlobal('matchMedia', matchMedia);
    const emit = (matches: boolean) => {
      media.matches = matches;
      media.dispatchEvent(Object.assign(new Event('change'), { matches }));
    };
    window.localStorage.setItem(workspaceStorageKey('alice'), JSON.stringify({ themeMode: 'system' }));

    const store = createWorkbenchStore();
    store.getState().resetSession('alice');
    expect(matchMedia).toHaveBeenCalledExactlyOnceWith('(prefers-color-scheme: dark)');
    expect(store.getState()).toMatchObject({ themeMode: 'system', workbenchTheme: 'dark' });
    emit(false);
    expect(store.getState().workbenchTheme).toBe('light');
    emit(true);
    expect(store.getState().workbenchTheme).toBe('dark');

    store.getState().setThemeMode('light');
    expect(remove).toHaveBeenCalledExactlyOnceWith('change', add.mock.calls[0][1]);
    store.getState().setThemeMode('system');
    expect(JSON.parse(window.localStorage.getItem(workspaceStorageKey('alice'))!)).toMatchObject({ themeMode: 'system' });
    store.getState().resetSession();
    expect(remove).toHaveBeenLastCalledWith('change', add.mock.calls[1][1]);
    emit(true);
    expect(store.getState()).toMatchObject({ themeMode: 'light', workbenchTheme: 'light' });
  });

  it('resolves system to light when matchMedia is absent', () => {
    vi.stubGlobal('matchMedia', undefined);
    const store = createWorkbenchStore();
    store.getState().setThemeMode('system');
    expect(store.getState()).toMatchObject({ themeMode: 'system', workbenchTheme: 'light' });
  });

  it('round-trips partial sidebar updates for each account', () => {
    const store = createWorkbenchStore();
    store.getState().resetSession('alice/a');
    store.getState().setSidebarWidths({ left: 278 });
    store.getState().setSidebarWidths({ right: 393 });
    expect(store.getState().sidebarWidths).toEqual({ left: 278, right: 393 });
    const restored = createWorkbenchStore();
    restored.getState().resetSession('bob');
    expect(restored.getState().sidebarWidths).toEqual({});
    restored.getState().setSidebarWidths({ right: 320 });
    restored.getState().resetSession('alice/a');
    expect(restored.getState().sidebarWidths).toEqual({ left: 278, right: 393 });
    restored.getState().resetSession('bob');
    expect(restored.getState().sidebarWidths).toEqual({ right: 320 });
    expect(window.localStorage.getItem(UI_STORAGE_KEY)).toBeNull();
  });

  it.each([{}, { caseGuideArmed: false }, { caseGuideArmed: true }])(
    'defaults the guide to on without rewriting stored preferences %j [09]', (stored) => {
      const key = workspaceStorageKey('alice');
      const saved = JSON.stringify({ ...stored, themeMode: 'dark' });
      window.localStorage.setItem(key, saved);
      const store = createWorkbenchStore();
      store.getState().resetSession('alice');
      expect(store.getState().caseGuideEnabled).toBe(true);
      expect(window.localStorage.getItem(key)).toBe(saved);
    },
  );

  it('keeps explicit guide choices through logout and reload, scoped to the account [09]', () => {
    const alice = workspaceStorageKey('alice');
    const store = createWorkbenchStore();
    store.getState().resetSession('alice');
    expect(store.getState().caseGuideEnabled).toBe(true);
    store.getState().setCaseGuideEnabled(false);
    expect(JSON.parse(window.localStorage.getItem(alice)!)).toEqual({ caseGuideEnabled: false });
    store.getState().resetSession();
    store.getState().resetSession('bob');
    expect(store.getState().caseGuideEnabled).toBe(true);
    expect(window.localStorage.getItem(workspaceStorageKey('bob'))).toBeNull();
    const reloaded = createWorkbenchStore();
    reloaded.getState().resetSession('alice');
    expect(reloaded.getState().caseGuideEnabled).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(alice)!)).toEqual({ caseGuideEnabled: false });
    reloaded.getState().setCaseGuideEnabled(true);
    reloaded.getState().resetSession('alice');
    expect(reloaded.getState().caseGuideEnabled).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(alice)!)).toEqual({ caseGuideEnabled: true });
    expect(window.localStorage.getItem(UI_STORAGE_KEY)).toBeNull();
  });

  it('honors guide toggles for the current session when storage throws [09]', async () => {
    const unavailable = () => { throw new DOMException('Storage unavailable', 'SecurityError'); };
    vi.stubGlobal('localStorage', { getItem: unavailable, setItem: unavailable });
    const store = createWorkbenchStore();
    store.getState().resetSession('alice');
    expect(store.getState().caseGuideEnabled).toBe(true);
    store.getState().setCaseGuideEnabled(false);
    await store.getState().selectCase(null);
    expect(store.getState().caseGuideEnabled).toBe(false);
  });

  it('saves the account cursor at discrete jumps, scrub release and playback pause [F3][10]', () => {
    const store = createWorkbenchStore();
    store.getState().resetSession('alice');
    store.setState({ activeCaseId: 'a' });
    const { setAsOfTs, jumpToAsOfTs, setIsScrubbing, setIsPlaying } = store.getState();
    const readCursor = () => JSON.parse(window.localStorage.getItem(workspaceStorageKey('alice')) ?? '{}')
      .timelineTsByCase?.a;
    jumpToAsOfTs(100);
    expect(readCursor()).toBe(100);
    setIsScrubbing(true);
    setAsOfTs(200);
    expect(readCursor()).toBe(100);
    setIsScrubbing(false);
    expect(readCursor()).toBe(200);
    setIsPlaying(true);
    setAsOfTs(300);
    expect(readCursor()).toBe(200);
    setIsPlaying(false);
    expect(readCursor()).toBe(300);
    expect(window.localStorage.getItem(UI_STORAGE_KEY)).toBeNull();
  });
});
