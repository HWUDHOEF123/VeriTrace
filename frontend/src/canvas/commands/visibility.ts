import { useRef, useState } from 'react';
import type { Snapshot } from '../../api/types';
import { inspector as copy } from '../../i18n/zh-CN/inspector';
import { useWorkbenchStore } from '../../store/workbenchStore';

export function useVisibilityCommand() {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');

  async function change(snapshot: Snapshot, entityIds: readonly string[], relationIds: readonly string[], hidden: boolean) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setStatus('');
    try {
      const applied = await useWorkbenchStore.getState().updateVisibility(snapshot.case.id, {
        version: snapshot.version,
        entities: entityIds.map(id => ({ id, hidden })),
        relations: relationIds.map(id => ({ id, hidden })),
      });
      const total = entityIds.length + relationIds.length;
      if (applied < total && useWorkbenchStore.getState().activeCaseId === snapshot.case.id) {
        setStatus(copy.visibilityIncomplete(applied, total));
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return { busy, change, status };
}
