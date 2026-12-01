import { afterEach, expect, test, vi } from 'vitest';
import { workspaceStorageKey } from '../persistence/preferences';
import { createWorkbenchStore } from '../workbenchStore';

afterEach(() => vi.unstubAllGlobals());

test('[09][10] applies responsive defaults without persisting over account choices', () => {
  const key = workspaceStorageKey('analyst');
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => name === key ? JSON.stringify({ leftPanelOpen: true, rightPanelOpen: false }) : null,
    setItem,
  });
  const store = createWorkbenchStore();
  const { applyViewportPanelDefaults, resetSession } = store.getState();

  applyViewportPanelDefaults(1100);
  expect(store.getState()).toMatchObject({ leftPanelOpen: true, rightPanelOpen: false });
  applyViewportPanelDefaults(900);
  expect(store.getState()).toMatchObject({ leftPanelOpen: false, rightPanelOpen: false });
  applyViewportPanelDefaults(1280);
  expect(store.getState()).toMatchObject({ leftPanelOpen: true, rightPanelOpen: true });

  resetSession('analyst');
  applyViewportPanelDefaults(900);
  expect(store.getState()).toMatchObject({ leftPanelOpen: true, rightPanelOpen: false });
  applyViewportPanelDefaults(1440);
  expect(store.getState()).toMatchObject({ leftPanelOpen: true, rightPanelOpen: false });
  expect(setItem).not.toHaveBeenCalled();
});
