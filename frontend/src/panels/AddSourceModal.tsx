import { useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { CaseInfo, Source } from '../api/types';
import { Dialog, IconButton } from '../components/ui';
import { intake } from '../i18n/zh-CN/source-import';
import { zhCN } from '../i18n/zh-CN';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { useWorkbenchStore } from '../store/workbenchStore';
import { SourceEditor } from './SourceEditor';
import { SourceImportFlow } from './SourceImportFlow';
import type { PickedFile } from './importFiles';
import './source-import.css';

export interface AddSourceModalProps {
  open: boolean;
  onClose: () => void;
  initialDraftId?: string | null;
  initialImportId?: string | null;
  initialFiles?: PickedFile[];
  initialError?: string;
  reimport?: Source;
}

export function AddSourceModal(props: AddSourceModalProps) {
  const info = useWorkbenchStore(s => s.snapshot?.case);
  const activeId = useWorkbenchStore(s => s.activeCaseId);
  if (!props.open || !info || info.id !== activeId) return null;
  return <SourceDialog key={JSON.stringify([info.id, props.initialImportId, props.initialDraftId, props.reimport?.id])}
    {...props} info={info} />;
}

function SourceDialog({ info, initialDraftId, initialImportId, initialFiles, initialError, reimport, onClose }: AddSourceModalProps & { info: CaseInfo }) {
  const item = useWorkbenchStore(s => initialDraftId ? s.sourceImports.flatMap(batch => batch.items).find(i => i.draft_id === initialDraftId) : undefined);
  const readOnly = useWorkbenchStore(s => !selectWorkspaceMode(s).canImport);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const changeBusy = (value: boolean) => {
    submitting.current = value;
    setBusy(value);
  };
  const dismiss = () => { if (!submitting.current) onClose(); };
  return <Dialog open title={reimport ? intake.reimportTitle : zhCN.actions.addSource} onClose={dismiss}>
    <IconButton className="si-close" size="sm" variant="ghost" label={zhCN.actions.close} disabled={busy} onClick={dismiss}>
      <X size={19} aria-hidden="true" />
    </IconButton>
    <div className="si-body" ref={node => {
      // CaseDate finds its portal host using the explicit dialog role.
      node?.closest('dialog')?.setAttribute('role', 'dialog');
    }}>
      {readOnly ? <p>{intake.readOnly}</p> : reimport ?
        <SourceEditor info={info} reimport={reimport} onDone={onClose} onBusyChange={changeBusy} /> : initialDraftId ?
        <SourceEditor key={item?.id ?? initialDraftId} info={info} draftId={initialDraftId} item={item} onDone={onClose} />
        : <SourceImportFlow info={info} initialImportId={initialImportId}
          initialFiles={initialFiles} initialError={initialError} close={onClose} onBusyChange={changeBusy} />}
    </div>
  </Dialog>;
}
