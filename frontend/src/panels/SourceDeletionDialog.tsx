import { useEffect, useId, useRef, useState } from 'react';
import { getEntityDisplayName, type Source, type SourceDeletionPreview } from '../api/types';
import { CaseDialog } from '../cases/CaseDialog';
import { Button } from '../components/ui';
import { objectBrowser, zhCN } from '../i18n/zh-CN';
import { canEditCase, useWorkbenchStore } from '../store/workbenchStore';

const copy = objectBrowser.deleteSource;
const SAMPLE_LIMIT = 3;
const PREVIEW_DEBOUNCE_MS = 300;

export function SourceDeletionDialog({ caseId, source, onClose }: {
  caseId: string;
  source: Source;
  onClose: () => void;
}) {
  const { id, status } = source;
  const descriptionId = useId();
  const version = useWorkbenchStore(s => s.snapshot?.case.id === caseId ? s.snapshot.version : undefined);
  const entityById = useWorkbenchStore(s => s.entityById);
  const relationsById = useWorkbenchStore(s => s.relationsById);
  const [attempt, setAttempt] = useState<{ targetVersion?: number }>({});
  const [checked, setChecked] = useState<{
    attempt: typeof attempt;
    version?: number;
    status?: Source['status'];
    retained: string[] | undefined;
    preview: SourceDeletionPreview | null;
  }>();
  const [retained, setRetained] = useState<string[]>();
  const [failure, setFailure] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  const pending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const initial = useWorkbenchStore.getState();
    const scheduledVersion = initial.snapshot?.version;
    const scheduledStatus = initial.sourceById[id]?.status;
    async function check() {
      const store = useWorkbenchStore.getState();
      if (retained === undefined && attempt.targetVersion !== undefined && attempt.targetVersion > (store.snapshot?.version ?? -1)) {
        await store.refreshSnapshot(true, { targetVersion: attempt.targetVersion });
      }
      if (controller.signal.aborted) return;
      const current = useWorkbenchStore.getState();
      const version = current.snapshot?.version;
      const status = current.sourceById[id]?.status;
      if (retained !== undefined && (version !== scheduledVersion || status !== scheduledStatus)) return;
      const result = { attempt, version, status, retained };
      try {
        const preview = version === undefined ? null
          : await (retained === undefined
            ? current.previewSourceDeletion(caseId, id, version, controller.signal)
            : current.previewSourceDeletion(caseId, id, version, controller.signal, retained));
        if (!controller.signal.aborted) setChecked({ ...result, preview });
      } catch {
        if (!controller.signal.aborted) setChecked({ ...result, preview: null });
      }
    }
    const timer = retained === undefined ? undefined : window.setTimeout(() => void check(), PREVIEW_DEBOUNCE_MS);
    if (timer === undefined) void check();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [attempt, caseId, id, retained]);

  const current = checked?.attempt === attempt;
  const preview = current ? checked.preview : null;
  const updating = current && checked.retained !== retained;
  const stale = current && (checked.version !== version || checked.status !== status ||
    (preview?.can_delete && preview.version !== version));
  const confirmedVersion = !updating && !stale && !failure && preview?.can_delete && !preview.blocked_reason &&
    preview.version !== null && Number.isSafeInteger(preview.version) && preview.version >= 0 ? preview.version : null;
  const message = failure ?? (stale ? copy.staleConfirmation : current ? (
    preview?.blocked_reason === 'source_busy' ? copy.busy
      : preview?.blocked_reason === 'unsafe_source_deletion' ? copy.unsafe : copy.previewFailed
  ) : undefined);

  function dismiss() {
    if (!pending.current) onClose();
  }

  async function confirm() {
    const state = useWorkbenchStore.getState();
    if (pending.current || !preview || confirmedVersion === null || !canEditCase(state, caseId) ||
      state.snapshot?.version !== confirmedVersion || state.sourceById[id]?.status !== status) return;
    pending.current = true;
    setDeleting(true);
    let serverStale = false;
    try {
      const deleted = await state.deleteSource(caseId, id, confirmedVersion, retained ?? [], () => { serverStale = true; });
      if (deleted) onClose();
      else setFailure(serverStale ? copy.staleConfirmation : useWorkbenchStore.getState().error ?? zhCN.errors.unknown);
    } finally {
      pending.current = false;
      setDeleting(false);
    }
  }

  const relationLabel = (relationId: string) => {
    const relation = relationsById[relationId];
    return relation?.statement || relation?.predicate || relationId;
  };
  const entityLabel = (entityId: string) => {
    const entity = entityById[entityId];
    return entity ? getEntityDisplayName(entity) : entityId;
  };

  return (
    <CaseDialog title={copy.title(source.title)} describedBy={descriptionId} onClose={dismiss} closeDisabled={deleting}>
      <div className="vt-dialog-body space-y-4">
        <p id={descriptionId} className="text-sm">{copy.explanation}</p>
        {preview && !stale && !failure && (confirmedVersion !== null || updating) ? (
          <section aria-label={copy.effects} className="vt-insp-surface space-y-2 text-xs">
            <h3 className="font-semibold">{copy.effects} · #{preview.version}</h3>
            <div aria-live="polite">
              {updating ? <p role="status">{copy.checking}</p> : <ul className="space-y-1 text-[var(--vt-text-secondary)]">
                <ImpactRow label={copy.deletedRelations} ids={preview.deleted_relation_ids} display={relationLabel} />
                <ImpactRow label={copy.retainedRelations} ids={preview.retained_relation_ids} display={relationLabel} />
                <ImpactRow label={copy.deletedEntities} ids={preview.deleted_entity_ids} display={entityLabel} />
                <li>{copy.affectedReviews(preview.affected_review_ids.length)}</li>
                <li>{copy.affectedMerges(preview.affected_merge_ids.length)}</li>
              </ul>}
            </div>
            {preview.retainable_relation_ids.length > 0 && (
              <fieldset disabled={deleting} className="space-y-2">
                <legend className="mb-1 font-semibold">{copy.retainAsUnsourced}</legend>
                {preview.retainable_relation_ids.map(relationId => (
                  <label className="flex items-start gap-2 break-words" key={relationId}>
                    <input type="checkbox" className="mt-0.5" checked={retained?.includes(relationId) ?? false}
                      onChange={event => {
                        const checked = event.target.checked;
                        setRetained(previous => checked
                          ? [...(previous ?? []), relationId] : (previous ?? []).filter(id => id !== relationId));
                      }} />
                    {relationLabel(relationId)}
                  </label>
                ))}
              </fieldset>
            )}
          </section>
        ) : message ? (
          <div className="space-y-2">
            <p role="alert" className="text-xs text-[var(--vt-danger-text)]">{message}</p>
            <Button type="button" disabled={deleting} onClick={() => {
              setFailure(undefined);
              setRetained(undefined);
              setAttempt({ targetVersion: preview?.version ?? undefined });
            }}>{copy.previewRetry}</Button>
          </div>
        ) : <p role="status">{copy.checking}</p>}
        <footer className="flex justify-end gap-2">
          <Button type="button" autoFocus disabled={deleting} onClick={dismiss}>{zhCN.actions.cancel}</Button>
          <Button type="button" variant="danger" disabled={deleting || confirmedVersion === null}
            onClick={() => void confirm()}>{copy.confirm}</Button>
        </footer>
      </div>
    </CaseDialog>
  );
}

function ImpactRow({ label, ids, display }: {
  label: (count: number) => string;
  ids: string[];
  display: (id: string) => string;
}) {
  return (
    <li>
      {label(ids.length)}
      {ids.length > 0 && (
        <ul className="list-inside list-disc break-words text-[var(--vt-text-muted)]">
          {ids.slice(0, SAMPLE_LIMIT).map(id => <li key={id}>{display(id)}</li>)}
        </ul>
      )}
    </li>
  );
}
