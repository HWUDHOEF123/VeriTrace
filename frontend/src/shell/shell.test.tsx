import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { Snapshot } from '../api/types';
import { makeCaseInfo } from '../api/__tests__/fixtures';
import { useWorkbenchStore } from '../store/workbenchStore';
import { ModeBadge } from './ModeBadge';
import { SyncIndicator } from './SyncIndicator';

const baseline = useWorkbenchStore.getState();
const snapshot: Snapshot = {
  schema_version: '2.1', case: makeCaseInfo('case-1'), version: 1, entities: [], relations: [], reviews: [], sources: [],
  layout: { version: 0, positions: {} },
};

afterEach(() => {
  cleanup();
  useWorkbenchStore.setState(baseline);
});

test.each([
  ['live', false, false, null],
  ['live', true, false, '官方示例 · 只读'],
  ['fixture', true, false, '离线演示 · 只读'],
  ['fixture', true, true, '预览中'],
] as const)('[09] names the badge for %s (sample %s, preview %s)', (appMode, isSample, isPreview, label) => {
  useWorkbenchStore.setState({
    appMode, isPreview, activeCaseId: snapshot.case.id,
    snapshot: { ...snapshot, case: { ...snapshot.case, is_sample: isSample } },
  });
  render(<ModeBadge />);
  if (label) expect(screen.getByRole('status', { name: label })).toHaveTextContent(label);
  else expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

test.each([
  ['live', '实时连接已建立', 'idle', true, 0],
  ['syncing', '正在同步', 'syncing', true, 0],
  ['reconnecting', '正在重连', 'idle', false, 1],
  ['stale', '实时连接未建立', 'stale', false, 0],
] as const)('[09] displays sync status %s and offers retry when stale', (status, label, activity, connected, attempts) => {
  const refreshSnapshot = vi.fn();
  useWorkbenchStore.setState({
    activeCaseId: snapshot.case.id, snapshot, loading: false, snapshotSyncActivity: activity,
    sseConnected: connected, sseReconnectAttempts: attempts, refreshSnapshot,
  });
  render(<SyncIndicator />);
  expect(screen.getByRole('status', { name: label })).toHaveAttribute('data-status', status);
  expect(screen.getByRole('status', { name: label })).toHaveAttribute('title', label);
  if (status === 'stale') {
    fireEvent.click(screen.getByRole('button', { name: '立即刷新' }));
    expect(refreshSnapshot).toHaveBeenCalledExactlyOnceWith(true);
  } else {
    expect(screen.queryByRole('button', { name: '立即刷新' })).not.toBeInTheDocument();
  }
});
