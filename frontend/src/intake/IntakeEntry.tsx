import { useCallback, useEffect, useState } from 'react';
import { Upload } from 'lucide-react';
import { Kbd } from '../components/ui';
import { intake } from '../i18n/zh-CN/source-import';
import { AddSourceModal } from '../panels/AddSourceModal';
import { readDrop, type PickedFile } from '../panels/importFiles';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { useWorkbenchStore } from '../store/workbenchStore';
import { IntakeTray } from './IntakeTray';

type DialogState = {
  initialImportId?: string;
  initialDraftId?: string;
  initialFiles?: PickedFile[];
  initialError?: string;
};

export function IntakeEntry() {
  const canImport = useWorkbenchStore(state => selectWorkspaceMode(state).canImport);
  const caseId = useWorkbenchStore(state => state.activeCaseId);
  return canImport && caseId ? <CaseIntake key={caseId} caseId={caseId} /> : null;
}

function CaseIntake({ caseId }: { caseId: string }) {
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dragging, setDragging] = useState(false);
  const close = useCallback(() => setDialog(null), []);

  useEffect(() => {
    let depth = 0;
    let canceled = false;
    let current = true;
    const fileDrag = (event: DragEvent) => event.dataTransfer?.types.includes('Files') &&
      !document.querySelector('dialog[open]');
    const enter = (event: DragEvent) => {
      if (!fileDrag(event)) return;
      event.preventDefault();
      depth++;
      if (!canceled) setDragging(true);
    };
    const over = (event: DragEvent) => {
      if (!fileDrag(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = canceled ? 'none' : 'copy';
    };
    const leave = (event: DragEvent) => {
      if (!fileDrag(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        canceled = false;
        setDragging(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || depth === 0 || canceled) return;
      event.preventDefault();
      event.stopPropagation();
      canceled = true;
      setDragging(false);
    };
    const drop = async (event: DragEvent) => {
      if (!fileDrag(event)) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      if (canceled) {
        canceled = false;
        return;
      }
      try {
        const files = await readDrop(event.dataTransfer!);
        if (current) setDialog(files.length ? { initialFiles: files } : { initialError: intake.noFiles });
      } catch {
        if (current) setDialog({ initialError: intake.readError });
      }
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    window.addEventListener('keydown', escape, true);
    return () => {
      current = false;
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
      window.removeEventListener('keydown', escape, true);
    };
  }, []);

  return <>
    <IntakeTray caseId={caseId} openReceipt={id => setDialog({ initialImportId: id })}
      openDraft={id => setDialog({ initialDraftId: id })}
      openPreview={(initialFiles, initialError) => setDialog({ initialFiles, initialError })} />
    {dragging && <div className="vt-intake-drop" role="status">
      <div><Upload size={28} aria-hidden="true" /><strong>{intake.dropToPreview}</strong>
        <small><Kbd>Esc</Kbd> {intake.dragDismiss}</small></div>
    </div>}
    {dialog && <AddSourceModal open onClose={close} {...dialog} />}
  </>;
}
