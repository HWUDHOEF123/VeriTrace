import { useEffect, useId, useRef, useState } from 'react';
import type { CaseInfo } from '../api/types';
import { Button } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';
import { workspace } from '../i18n/zh-CN/workspace';
import { useWorkbenchStore } from '../store/workbenchStore';
import { CaseDialog } from './CaseDialog';

export function CaseDelete({ entry, onClose }: { entry: CaseInfo; onClose: () => void }) {
  const removeCase = useWorkbenchStore(state => state.removeCase);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();

  useEffect(() => cancelButton.current?.focus(), []);

  async function confirmDeletion() {
    if (pending.current) return;
    pending.current = true;
    setDeleting(true);
    setError(null);
    const failure = await removeCase(entry.id);
    pending.current = false;
    if (failure) {
      setError(failure);
      setDeleting(false);
    } else {
      onClose();
    }
  }

  function dismiss() {
    if (!pending.current) onClose();
  }

  return (
    <CaseDialog title={workspace.deleteCaseTitle} describedBy={descriptionId} closeDisabled={deleting} onClose={dismiss}>
      <div className="space-y-4">
        <div id={descriptionId} className="space-y-2 text-sm">
          <p className="wrap-anywhere whitespace-pre-wrap font-semibold">{entry.name}</p>
          <p>{workspace.deleteCaseExplanation}</p>
        </div>
        {error && <p role="alert" className="text-sm text-[var(--vt-danger-text)]">{error}</p>}
        <footer className="flex justify-end gap-2">
          <Button ref={cancelButton} disabled={deleting} onClick={dismiss}>
            {zhCN.actions.cancel}
          </Button>
          <Button variant="danger" aria-disabled={deleting} onClick={() => void confirmDeletion()}>
            {deleting ? workspace.deletingCase : workspace.confirmCaseDeletion}
          </Button>
        </footer>
      </div>
    </CaseDialog>
  );
}
