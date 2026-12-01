import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import type { Entity, PatchEntityOverlayRequest } from '../api/types';
import { CaseDialog } from '../cases/CaseDialog';
import { Button } from '../components/ui';
import { isManualEntity } from '../engine/entities';
import { formatCaseLocalDateTimeInput, parseCaseLocalDateTime } from '../engine/temporal';
import { zhCN, timeEdits } from '../i18n/zh-CN';
import { inlineName } from '../i18n/zh-CN/inline-name';
import { manualEntities as copy } from '../i18n/zh-CN/manual-entities';
import { canEditCase, useWorkbenchStore } from '../store/workbenchStore';
import { EntityTypePicker, parseManualEntityFields } from './ManualEntityDialog';

function entityFields(entity: Entity, timezone: string) {
  const manual = isManualEntity(entity);
  const metadata = manual ? entity.manual_metadata : null;
  return {
    name: metadata?.name ?? entity.name,
    type: metadata?.type ?? entity.type,
    aliasText: (metadata?.aliases ?? entity.aliases).join('\n'),
    notes: (metadata ? metadata.notes : manual ? entity.manual_notes : null) ?? '',
    displayName: entity.display_name ?? '',
    firstSeen: formatCaseLocalDateTimeInput(entity.first_seen_override_ts ?? entity.first_seen_ts, timezone),
  };
}

export function EntityEditDialog({ caseId, entity, onClose }: { caseId: string; entity: Entity; onClose: () => void }) {
  const snapshot = useWorkbenchStore(s => s.snapshot?.case.id === caseId ? s.snapshot : null);
  const currentEntity = useWorkbenchStore(s => s.entityById[entity.id]);
  const editable = useWorkbenchStore(s => canEditCase(s, caseId));
  const timezone = snapshot?.case.timezone ?? 'UTC';
  const [baseline, setBaseline] = useState({ version: snapshot?.version, entity });
  const [draft, setDraft] = useState(() => entityFields(entity, timezone));
  const [automatic, setAutomatic] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const displayNameInput = useRef<HTMLInputElement>(null);
  const aliasesId = useId();
  const aliasesHintId = useId();
  const notesId = useId();
  const summaryId = useId();
  useEffect(() => { displayNameInput.current?.focus(); }, []);

  if (!snapshot || !editable) return null;
  const original = baseline.entity;
  const initial = entityFields(original, timezone);
  const currentVersion = snapshot.version;
  const manual = isManualEntity(original) && original.manual_metadata;
  const typeLocked = Boolean(original.merged_ids.length || original.merged_members.length);
  const timeEditable = original.origin !== 'manual';
  const stale = currentVersion !== baseline.version || conflicted;
  const { name, aliases, notes, nameTooLong, aliasesInvalid, notesTooLong } = parseManualEntityFields(draft);
  const type = typeLocked ? initial.type : draft.type;
  const validManual = !manual || (name && !nameTooLong && !aliasesInvalid && !notesTooLong);
  const displayName = draft.displayName.trim() || null;
  const matchingName = manual && original.name === manual.name ? name : original.name;
  const overlayName = displayName === matchingName ? null : displayName;
  const manualChanged = manual && (
    name !== manual.name || type !== manual.type || notes !== manual.notes ||
    aliases.length !== manual.aliases.length || aliases.some((alias, index) => alias !== manual.aliases[index])
  );

  function change<K extends keyof typeof draft>(field: K, value: typeof draft[K]) {
    setDraft(previous => ({ ...previous, [field]: value }));
  }

  async function acceptVersion() {
    const store = useWorkbenchStore.getState();
    if (conflicted && store.snapshot?.version === baseline.version) await store.refreshSnapshot(true);
    const { snapshot: latest, entityById } = useWorkbenchStore.getState();
    const updated = entityById[entity.id];
    if (!latest || latest.case.id !== caseId || !updated || latest.version === baseline.version) return;
    const fields = entityFields(updated, timezone);
    setDraft(previous => ({
      name: previous.name === initial.name ? fields.name : previous.name,
      type: updated.merged_ids.length || updated.merged_members.length || previous.type === initial.type ? fields.type : previous.type,
      aliasText: previous.aliasText === initial.aliasText ? fields.aliasText : previous.aliasText,
      notes: previous.notes === initial.notes ? fields.notes : previous.notes,
      displayName: previous.displayName === initial.displayName ? fields.displayName : previous.displayName,
      firstSeen: previous.firstSeen === initial.firstSeen ? fields.firstSeen : previous.firstSeen,
    }));
    if (updated.first_seen_override_ts === null) setAutomatic(false);
    setBaseline({ version: latest.version, entity: updated });
    setConflicted(false);
    setError('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const store = useWorkbenchStore.getState();
    if (pending.current || stale || !canEditCase(store, caseId) || !validManual ||
      store.snapshot?.version !== baseline.version || !store.entityById[entity.id]) return;
    const overlay: Omit<PatchEntityOverlayRequest, 'version'> = {};
    if (overlayName !== original.display_name) overlay.display_name = overlayName;
    if (timeEditable && automatic && original.first_seen_override_ts !== null) {
      overlay.first_seen_override_ts = null;
    } else if (timeEditable && draft.firstSeen !== initial.firstSeen) {
      const firstSeen = parseCaseLocalDateTime(draft.firstSeen, timezone);
      if (firstSeen === null) return setError(timeEdits.invalid);
      if (firstSeen !== original.first_seen_override_ts) overlay.first_seen_override_ts = firstSeen;
    }
    const overlayChanged = Object.keys(overlay).length > 0;
    if (!manualChanged && !overlayChanged) return onClose();

    pending.current = true;
    setSaving(true);
    setError('');
    let version = currentVersion;
    try {
      if (manualChanged) {
        const fields = { name, type, aliases, notes };
        if (!await store.updateManualEntity(caseId, entity.id, { ...fields, version })) return setError(copy.editFailed);
        const saved = useWorkbenchStore.getState();
        if (!canEditCase(saved, caseId)) return;
        version = saved.snapshot?.version ?? version + 1;
        setBaseline({ version, entity: { ...original, manual_metadata: fields } });
        setDraft(previous => ({ ...previous, name, type, aliasText: aliases.join('\n'), notes: notes ?? '' }));
      }
      if (overlayChanged) {
        if (!await store.patchEntityOverlay(caseId, entity.id, { ...overlay, version })) return setError(copy.editFailed);
        if (overlay.display_name !== undefined) store.pushToast({ level: 'success', text: inlineName.entityRenamed });
        if (overlay.first_seen_override_ts !== undefined) store.pushToast({ level: 'success', text: timeEdits.saved });
      }
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'stale_version') setConflicted(true);
      else setError(err instanceof ApiError && err.status === 422 && overlay.first_seen_override_ts !== undefined
        ? timeEdits.interval : copy.editFailed);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  function dismiss() {
    if (!pending.current) onClose();
  }

  return (
    <CaseDialog title={copy.edit} onClose={dismiss} closeDisabled={saving}>
      <form className="vt-dialog-body vt-object-edit space-y-4 text-xs" onSubmit={event => void submit(event)}>
        <p className="text-[var(--vt-text-secondary)]">{copy.immutableHint}</p>
        <fieldset disabled={saving} className="space-y-3">
          <label className="vt-field">
            {copy.origin}
            <input className="vt-input" disabled value={copy.origins[original.origin]} />
          </label>
          <label className="vt-field">
            {copy.name}
            <input className="vt-input" required disabled={!manual} value={manual ? draft.name : initial.name}
              aria-invalid={Boolean(manual && nameTooLong)} onChange={event => change('name', event.target.value)} />
          </label>
          {manual && nameTooLong && <p role="alert" className="text-[var(--vt-danger-text)]">{copy.nameLimit}</p>}
          <label className="vt-field">
            {inlineName.entityName}
            <input className="vt-input" ref={displayNameInput} value={draft.displayName} placeholder={copy.displayNameHint}
              onChange={event => change('displayName', event.target.value)} />
          </label>
          {overlayName && <Button type="button" onClick={() => change('displayName', '')}>{copy.restoreName}</Button>}
          <EntityTypePicker value={type} disabled={!manual || typeLocked} onChange={value => change('type', value)} />
          {typeLocked && <p className="text-[var(--vt-text-secondary)]">{copy.typeLocked}</p>}
          <label className="vt-field">
            {copy.subtype}
            <input className="vt-input" disabled value={original.subtype || '—'} />
          </label>
          <div className="vt-field">
            <label htmlFor={aliasesId}>{copy.aliases}</label>
            <textarea id={aliasesId} className="vt-input" rows={2} disabled={!manual} value={manual ? draft.aliasText : initial.aliasText || copy.empty}
              aria-describedby={manual ? aliasesHintId : undefined} aria-invalid={Boolean(manual && aliasesInvalid)}
              onChange={event => change('aliasText', event.target.value)} />
          </div>
          {manual && <p id={aliasesHintId} className={aliasesInvalid ? 'text-[var(--vt-danger-text)]' : 'text-[var(--vt-text-secondary)]'}>{copy.aliasesHint}</p>}
          <div className="vt-field">
            <label htmlFor={summaryId}>{copy.summary}</label>
            <textarea id={summaryId} className="vt-input" rows={2} disabled value={original.summary || copy.empty} />
          </div>
          <div className="vt-field">
            <label htmlFor={notesId}>{copy.notes}</label>
            <textarea id={notesId} className="vt-input" rows={3} disabled={!manual} value={manual ? draft.notes : initial.notes || copy.empty}
              aria-invalid={Boolean(manual && notesTooLong)} onChange={event => change('notes', event.target.value)} />
          </div>
          {manual && notesTooLong && <p role="alert" className="text-[var(--vt-danger-text)]">{copy.notesLimit}</p>}
          <label className="vt-field">
            {timeEdits.dateLabel(timeEdits.firstSeen, timezone)}
            <input className="vt-input" type="datetime-local" required disabled={!timeEditable || automatic}
              value={timeEditable ? draft.firstSeen : initial.firstSeen} onChange={event => change('firstSeen', event.target.value)} />
          </label>
          {timeEditable && original.first_seen_override_ts !== null && <label className="flex items-center gap-2">
            <input type="checkbox" checked={automatic} onChange={event => setAutomatic(event.target.checked)} />
            {timeEdits.auto}
          </label>}
        </fieldset>
        {stale && <div role="status" className="space-y-1 text-[var(--vt-warning-text)]">
          <p>{copy.stale}</p>
          <Button type="button" disabled={saving || !currentEntity}
            onClick={() => void acceptVersion()}>{copy.acceptVersion}</Button>
        </div>}
        {!stale && error && <p role="alert" className="text-[var(--vt-danger-text)]">{error}</p>}
        <footer className="flex justify-end gap-2">
          <Button type="button" disabled={saving} onClick={dismiss}>{zhCN.actions.cancel}</Button>
          <Button type="submit" variant="primary"
            disabled={saving || !validManual || stale || !currentEntity}>{zhCN.actions.save}</Button>
        </footer>
      </form>
    </CaseDialog>
  );
}
