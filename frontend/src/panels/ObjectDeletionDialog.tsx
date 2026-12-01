import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import { getEntityDisplayName, type ObjectDeletionPreview, type ObjectDeleteTargets } from '../api/types';
import { CaseDialog } from '../cases/CaseDialog';
import { Button } from '../components/ui';
import { objectDeletion as copy, zhCN } from '../i18n/zh-CN';
import { useWorkbenchStore } from '../store/workbenchStore';

function DeletionImpact({ preview, targets }: { preview: ObjectDeletionPreview; targets: ObjectDeleteTargets }) {
  const entities = useWorkbenchStore(state => state.entityById);
  const relations = useWorkbenchStore(state => state.relationsById);
  const selectedIds = new Set(targets.entity_ids);
  const directEntities = preview.deleted_entity_ids.filter(id => selectedIds.has(id));
  const memberCount = preview.deleted_entity_ids.length - directEntities.length;
  const rows = [
    {
      label: copy.entities(directEntities.length),
      samples: directEntities.slice(0, 3).map(id => ({ id, label: entities[id] ? getEntityDisplayName(entities[id]) : id })),
    },
    {
      label: copy.relations(preview.deleted_relation_ids.length),
      samples: preview.deleted_relation_ids.slice(0, 3).map(id => ({ id, label: relations[id]?.statement || relations[id]?.predicate || id })),
    },
    { label: copy.reviews(preview.affected_review_ids.length) },
    { label: copy.merges(preview.affected_merge_ids.length) },
  ];
  return (
    <section aria-label={copy.effects} className="vt-insp-surface space-y-2 text-xs">
      <h3 className="font-semibold">{copy.effects}</h3>
      {memberCount > 0 && <p className="text-[var(--vt-danger-text)]">{copy.mergedMembers(memberCount)}</p>}
      <ul className="space-y-1 text-[var(--vt-text-secondary)]">
        {rows.map(({ label, samples }) => <li key={label}>
          {label}
          {samples && samples.length > 0 && <ul className="mt-0.5 list-inside list-disc break-words text-[var(--vt-text-muted)]">
            {samples.map(item => <li key={item.id}>{item.label}</li>)}
          </ul>}
        </li>)}
      </ul>
    </section>
  );
}

function blockedMessage(reason: unknown) {
  if (reason === 'source_busy') return copy.busy;
  if (reason === 'unsafe_object_deletion') return copy.unsafe;
  if (reason === 'stale_version' || reason === 'target_revision_changed') return copy.stale;
  return copy.previewFailed;
}

export function ObjectDeletionDialog({ caseId, targets, onClose }: {
  caseId: string;
  targets: ObjectDeleteTargets;
  onClose: () => void;
}) {
  const descriptionId = useId();
  const loadPreview = useWorkbenchStore(state => state.previewObjectDeletion);
  const [attempt, setAttempt] = useState(0);
  const [checked, setChecked] = useState<{
    caseId: string;
    targets: ObjectDeleteTargets;
    attempt: typeof attempt;
    result?: ObjectDeletionPreview | null;
    error?: string;
  }>();
  const [deleting, setDeleting] = useState(false);
  const [failed, setFailed] = useState(false);
  const lock = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    async function preview() {
      const request = { caseId, targets, attempt };
      try {
        const result = await loadPreview(caseId, targets, controller.signal);
        if (!controller.signal.aborted) setChecked({ ...request, result });
      } catch (error) {
        const reason = error instanceof ApiError ? error.details?.reason ?? error.code : undefined;
        if (!controller.signal.aborted) setChecked({ ...request, error: blockedMessage(reason) });
      }
    }
    void preview();
    return () => controller.abort();
  }, [attempt, caseId, loadPreview, targets]);

  const current = checked?.attempt === attempt && checked.caseId === caseId && checked.targets === targets;
  const preview = current ? checked.result : null;
  const confirmed = !failed && preview?.can_delete && !preview.blocked_reason ? preview : null;
  const message = failed ? copy.deleteFailed : current
    ? checked.error ?? blockedMessage(preview?.blocked_reason) : undefined;

  function dismiss() {
    if (!lock.current) onClose();
  }

  async function confirm() {
    const state = useWorkbenchStore.getState();
    if (lock.current || !confirmed || state.snapshot?.case.id !== caseId) return;
    lock.current = true;
    setDeleting(true);
    try {
      const removed = await state.deleteObjects(caseId, { ...targets, expected_target_versions: confirmed.target_versions });
      if (removed) onClose();
      else setFailed(true);
    } finally {
      lock.current = false;
      setDeleting(false);
    }
  }

  return (
    <CaseDialog title={copy.title} describedBy={descriptionId} onClose={dismiss} closeDisabled={deleting}>
      <div className="vt-dialog-body space-y-4">
        <p id={descriptionId} className="rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg">
          {copy.warning}
        </p>
        {confirmed ? <DeletionImpact preview={confirmed} targets={targets} /> : message ? (
          <div className="space-y-2">
            <p role="alert" className="text-xs text-[var(--vt-danger-text)]">{message}</p>
            <Button type="button" disabled={deleting} onClick={() => {
              setFailed(false);
              setAttempt(current => current + 1);
            }}>{copy.retry}</Button>
          </div>
        ) : <p role="status" className="text-sm">{copy.checking}</p>}
        <footer className="flex justify-end gap-2">
          <Button type="button" autoFocus disabled={deleting} onClick={dismiss}>{zhCN.actions.cancel}</Button>
          <Button type="button" variant="danger" disabled={deleting || !confirmed}
            onClick={() => void confirm()}>{copy.confirm}</Button>
        </footer>
      </div>
    </CaseDialog>
  );
}
