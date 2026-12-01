import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import type { Source } from '../api/types';
import { CaseDialog } from '../cases/CaseDialog';
import { Badge, Button } from '../components/ui';
import { formatCaseTime } from '../engine/time/format';
import { timeEdits, zhCN } from '../i18n/zh-CN';
import { inspector } from '../i18n/zh-CN/inspector';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { intake, referenceTimeOrigins } from '../i18n/zh-CN/source-import';
import { intakeReason } from '../intake/errors';
import { getAssessedSourceTier } from '../inspector/SourceTierBadge';
import { canEditCase, useWorkbenchStore } from '../store/workbenchStore';
import { SourceDeletionDialog } from './SourceDeletionDialog';

const { sourceEdit: copy, sourceDetail, sourceTier } = objectBrowser;

export function SourceEditDialog({ caseId, sourceId, onClose }: {
  caseId: string;
  sourceId: string;
  onClose: () => void;
}) {
  const snapshot = useWorkbenchStore(s => s.snapshot?.case.id === caseId ? s.snapshot : null);
  const source = useWorkbenchStore(s => Object.hasOwn(s.sourceById, sourceId) ? s.sourceById[sourceId] : undefined);
  const editable = useWorkbenchStore(s => canEditCase(s, caseId));
  const sourceTypeLabel = useWorkbenchStore(s =>
    s.templates.find(template => template.id === snapshot?.case.template &&
      template.version === snapshot.case.template_version)
      ?.source_types.find(type => type.id === source?.source_type)?.label,
  );
  const [baseline, setBaseline] = useState({ version: snapshot?.version, title: source?.title ?? '' });
  const [draft, setDraft] = useState(baseline.title);
  const [saving, setSaving] = useState(false);
  const [conflictVersion, setConflictVersion] = useState<number>();
  const [error, setError] = useState(false);
  const [deletionSource, setDeletionSource] = useState<Source>();
  const pending = useRef(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const fieldId = useId();
  useEffect(() => { titleInput.current?.focus(); }, []);

  if (!snapshot || !editable) return null;
  const { version, case: { timezone } } = snapshot;
  const stale = version !== baseline.version || conflictVersion !== undefined;
  const needsRefresh = conflictVersion !== undefined && version < conflictVersion;
  const title = draft.trim();
  const validTitle = Boolean(title) && Array.from(title).length <= 255;
  const changed = title !== baseline.title.trim();
  const tier = source && getAssessedSourceTier(source);
  const fields = source ? [
    [sourceDetail.kind, zhCN.sourceKinds[source.kind]],
    ...(sourceTypeLabel ? [[sourceDetail.type, sourceTypeLabel]] : []),
    [sourceTier.label, tier === undefined ? inspector.tierPending : sourceTier.options[tier]],
    [sourceTier.origin, source.tier_origin && sourceTier.origins[source.tier_origin]],
    [sourceDetail.speaker, source.speaker],
    [sourceDetail.link, source.url],
    [zhCN.relationFlags.synthetic, source.synthetic ? copy.synthetic.yes : copy.synthetic.no],
    [sourceDetail.status, [
      zhCN.sourceStatuses[source.status],
      source.status !== 'committed' && source.status !== 'queued' && source.chunk_count > 0 &&
        objectBrowser.chunkProgress(source.current_chunk, source.chunk_count),
    ].filter(Boolean).join(' · ')],
  ] : [];

  function acceptVersion() {
    const state = useWorkbenchStore.getState();
    if (pending.current || !source || needsRefresh || !canEditCase(state, caseId) ||
      state.snapshot?.version !== version || state.sourceById[sourceId]?.title !== source.title) return;
    if (!changed) setDraft(source.title);
    setBaseline({ version, title: source.title });
    setConflictVersion(undefined);
    setError(false);
    titleInput.current?.focus();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const state = useWorkbenchStore.getState();
    if (pending.current || stale || !validTitle || !changed || !canEditCase(state, caseId) ||
      state.snapshot?.version !== version || !Object.hasOwn(state.sourceById, sourceId)) return;
    pending.current = true;
    setSaving(true);
    setError(false);
    try {
      if (await state.patchSourceTitle(caseId, sourceId, { version, title })) onClose();
      else setError(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'stale_version') {
        const latest = err.details?.version;
        setConflictVersion(typeof latest === 'number' && Number.isSafeInteger(latest)
          ? Math.max(version + 1, latest) : version + 1);
      } else {
        setError(true);
      }
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  function dismiss() {
    if (!pending.current && !deletionSource) onClose();
  }

  function closeDeletion() {
    setDeletionSource(undefined);
    if (!Object.hasOwn(useWorkbenchStore.getState().sourceById, sourceId)) onClose();
    else requestAnimationFrame(() => deleteButton.current?.focus({ preventScroll: true }));
  }

  return (
    <CaseDialog title={copy.action} onClose={dismiss} closeDisabled={saving || Boolean(deletionSource)}>
      <form className="vt-dialog-body vt-object-edit space-y-4 text-xs" onSubmit={event => void submit(event)}>
        <fieldset disabled={saving} className="space-y-3">
          <label className="vt-field">
            {copy.title}
            <input ref={titleInput} className="vt-input" required value={draft} aria-invalid={!validTitle}
              onChange={event => setDraft(event.target.value)} />
          </label>
          {!validTitle && <p role="alert" className="text-[var(--vt-danger-text)]">{copy.titleLimit}</p>}
          {source && <>
            <p className="text-[var(--vt-text-secondary)]">{copy.hint}</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {fields.map(([label, value]) => (
                <label key={label} className="vt-field">
                  {label}
                  <input className="vt-input" disabled value={value || copy.empty} />
                </label>
              ))}
              <div className="vt-field">
                <span className="flex flex-wrap items-center gap-1.5">
                  <label htmlFor={`${fieldId}-time`}>{timeEdits.dateLabel(sourceDetail.referenceTime, timezone)}</label>
                  {source.reference_time_origin && <Badge id={`${fieldId}-time-origin`}>
                    {referenceTimeOrigins[source.reference_time_origin]}
                  </Badge>}
                </span>
                <input id={`${fieldId}-time`} className="vt-input" disabled value={formatCaseTime(source.reference_time_ts, timezone)}
                  aria-describedby={source.reference_time_origin ? `${fieldId}-time-origin` : undefined} />
              </div>
            </div>
            {source.reference_time_reason && <div className="vt-field">
              <label htmlFor={`${fieldId}-time-reason`}>{intake.referenceTimeReason}</label>
              <textarea id={`${fieldId}-time-reason`} className="vt-input" rows={2} disabled value={source.reference_time_reason} />
            </div>}
            {source.tier_reason && <div className="vt-field">
              <label htmlFor={`${fieldId}-reason`}>{sourceTier.reason}</label>
              <textarea id={`${fieldId}-reason`} className="vt-input" rows={2} disabled value={source.tier_reason} />
            </div>}
            <div className="vt-field">
              <label htmlFor={`${fieldId}-notes`}>{sourceDetail.notes}</label>
              <textarea id={`${fieldId}-notes`} className="vt-input" rows={2} disabled value={source.notes || copy.empty} />
            </div>
            {source.error && <div className="vt-field">
              <label htmlFor={`${fieldId}-error`}>{copy.error}</label>
              <textarea id={`${fieldId}-error`} className="vt-input" rows={2} disabled value={intakeReason(source.error)} />
            </div>}
          </>}
        </fieldset>
        {!saving && (stale || !source) && <div role="status" className="space-y-1 text-[var(--vt-warning-text)]">
          <p>{source ? copy.stale : copy.missing}</p>
          {needsRefresh ? (
            <Button type="button" onClick={() => {
              void useWorkbenchStore.getState().refreshSnapshot(true, { targetVersion: conflictVersion });
            }}>{copy.refresh}</Button>
          ) : source && <>
            <p className="break-words">{copy.currentTitle(source.title)}</p>
            <Button type="button" onClick={acceptVersion}>{copy.acceptVersion}</Button>
          </>}
        </div>}
        {!stale && error && <p role="alert" className="text-[var(--vt-danger-text)]">{copy.failed}</p>}
        <footer className="flex items-center justify-between gap-2">
          <Button type="button" ref={deleteButton} variant="danger"
            disabled={saving || !source} onClick={() => setDeletionSource(source)}>{inspector.deleteSource}</Button>
          <div className="flex items-center gap-2">
            <Button type="button" disabled={saving} onClick={dismiss}>{zhCN.actions.cancel}</Button>
            <Button type="submit" variant="primary"
              disabled={saving || stale || !source || !validTitle || !changed}>{zhCN.actions.save}</Button>
          </div>
        </footer>
      </form>
      {deletionSource && <SourceDeletionDialog caseId={caseId} source={source ?? deletionSource} onClose={closeDeletion} />}
    </CaseDialog>
  );
}
