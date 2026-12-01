import { Button } from '../components/ui';
import { workspace } from '../i18n/zh-CN/workspace';
import { selectSyncStatus } from '../store/selectors/syncStatus';
import { useWorkbenchStore } from '../store/workbenchStore';

const labels = {
  live: workspace.connected,
  syncing: workspace.syncing,
  reconnecting: workspace.reconnecting,
  stale: workspace.disconnected,
};

export function SyncIndicator() {
  const status = useWorkbenchStore(selectSyncStatus);
  return <div className="vt-sync-status">
    <span role="status" aria-label={labels[status]} title={labels[status]}
      className="vt-sync-dot" data-status={status} />
    {status === 'stale' && <Button size="sm" onClick={() => void useWorkbenchStore.getState().refreshSnapshot(true)}>
      {workspace.refreshNow}
    </Button>}
  </div>;
}
