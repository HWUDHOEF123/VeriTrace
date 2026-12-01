import type { WorkbenchState } from '../workbenchStore';

type SyncState = Pick<WorkbenchState, 'activeCaseId' | 'snapshot' | 'loading' |
  'snapshotSyncActivity' | 'sseConnected' | 'sseReconnectAttempts'>;

export type SyncStatus = 'live' | 'syncing' | 'reconnecting' | 'stale';

export function selectSyncStatus(state: SyncState): SyncStatus {
  if (!state.activeCaseId || state.snapshotSyncActivity === 'stale') return 'stale';
  if (state.sseReconnectAttempts > 0) return 'reconnecting';
  if (state.loading || state.snapshotSyncActivity === 'syncing') return 'syncing';
  return state.sseConnected && state.snapshot?.case.id === state.activeCaseId ? 'live' : 'stale';
}
