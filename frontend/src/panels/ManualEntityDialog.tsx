import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { EntityType } from '../api/types';
import { CaseDialog } from '../cases/CaseDialog';
import { Button } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';
import { manualEntities as copy } from '../i18n/zh-CN/manual-entities';
import { useWorkbenchStore } from '../store/workbenchStore';

const manualEntityTypes = ['Person', 'Organization', 'Location', 'Object', 'Event', 'Concept'] as const satisfies readonly EntityType[];

export function EntityTypePicker({ value, onChange, disabled }: {
  value: EntityType; onChange: (value: EntityType) => void; disabled?: boolean;
}) {
  const label = useId();
  return <div className="vt-field">
    <span id={label}>{copy.type}</span>
    <div role="group" aria-labelledby={label} className="vt-ui-segments w-full grid-cols-3" style={{ display: 'grid' }}>
      {manualEntityTypes.map(type => <button key={type} type="button"
        aria-pressed={type === value} disabled={disabled} onClick={() => onChange(type)}>
        {type === 'Organization' ? copy.organizationType : zhCN.entityTypes[type]}
      </button>)}
    </div>
  </div>;
}

export function parseManualEntityFields({ name, aliasText, notes }: { name: string; aliasText: string; notes: string }) {
  const aliases = aliasText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return {
    name: name.trim(),
    aliases,
    notes: notes.trim() || null,
    nameTooLong: [...name.trim()].length > 120,
    aliasesInvalid: aliases.length > 32 || aliases.some(alias => [...alias].length > 120),
    notesTooLong: [...notes.trim()].length > 4000,
  };
}

export function ManualEntityDialog({ caseId, id, onClose }: {
  caseId: string;
  id: string;
  onClose: () => void;
}) {
  const saveManualEntity = useWorkbenchStore((state) => state.saveManualEntity);
  const snapshot = useWorkbenchStore(state => state.snapshot?.case.id === caseId ? state.snapshot : null);
  const pending = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [name, setName] = useState('');
  const [type, setType] = useState<EntityType>('Person');
  const [aliasText, setAliasText] = useState('');
  const [notes, setNotes] = useState('');
  const aliasesField = useId();
  const aliasesHint = useId();
  const nameLimit = useId();
  const notesField = useId();
  const notesLimit = useId();

  useEffect(() => { nameInput.current?.focus(); }, []);

  const { name: trimmedName, aliases, notes: trimmedNotes, nameTooLong, aliasesInvalid, notesTooLong } =
    parseManualEntityFields({ name, aliasText, notes });
  const valid = Boolean(trimmedName) && !nameTooLong && !aliasesInvalid && !notesTooLong;
  const duplicate = trimmedName ? snapshot?.entities.find(entity => entity.id !== id &&
    [entity.name, entity.display_name, ...entity.aliases]
      .some(value => value?.trim().toLocaleLowerCase() === trimmedName.toLocaleLowerCase())) : undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || pending.current) return;
    pending.current = true;
    setSaving(true);
    setFailed(false);
    try {
      const saved = await saveManualEntity(caseId, id, { name: trimmedName, type, aliases, notes: trimmedNotes });
      if (saved) onClose();
      else setFailed(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  return (
    <CaseDialog title={copy.create} closeDisabled={saving} onClose={() => { if (!pending.current) onClose(); }}>
      <form className="vt-dialog-body vt-object-edit space-y-4 text-xs" onSubmit={(event) => void submit(event)}>
        <fieldset disabled={saving} className="space-y-3">
          <label className="vt-field">
            {copy.name}
            <input className="vt-input" ref={nameInput} required value={name} aria-invalid={nameTooLong}
              aria-describedby={nameTooLong ? nameLimit : undefined} onChange={(event) => setName(event.target.value)} />
          </label>
          {nameTooLong && <p id={nameLimit} className="text-xs text-[var(--vt-danger-text)]">{copy.nameLimit}</p>}
          {duplicate && <p role="status">{copy.duplicate(duplicate.name, zhCN.entityTypes[duplicate.type])}</p>}
          <EntityTypePicker value={type} onChange={setType} />
          <details>
            <summary className="cursor-pointer">{copy.moreOptions}</summary>
            <div className="mt-2 space-y-2">
              <div className="vt-field">
                <label htmlFor={aliasesField}>{copy.aliases}</label>
                <textarea id={aliasesField} className="vt-input" rows={2} value={aliasText} aria-describedby={aliasesHint}
                  aria-invalid={aliasesInvalid} onChange={(event) => setAliasText(event.target.value)} />
              </div>
              <p id={aliasesHint} className={aliasesInvalid ? 'text-[var(--vt-danger-text)]' : 'text-[var(--vt-text-secondary)]'}>
                {copy.aliasesHint}
              </p>
              <div className="vt-field">
                <label htmlFor={notesField}>{copy.notes}</label>
                <textarea id={notesField} className="vt-input" rows={3} value={notes} aria-invalid={notesTooLong}
                  aria-describedby={notesTooLong ? notesLimit : undefined} onChange={(event) => setNotes(event.target.value)} />
              </div>
              {notesTooLong && <p id={notesLimit} className="text-[var(--vt-danger-text)]">{copy.notesLimit}</p>}
            </div>
          </details>
        </fieldset>
        {failed && <p role="alert" className="text-xs text-[var(--vt-danger-text)]">{copy.failed}</p>}
        <footer className="flex justify-end gap-2">
          <Button type="button" disabled={saving} onClick={onClose}>{zhCN.actions.cancel}</Button>
          <Button type="submit" variant="primary" disabled={saving || !valid}>{zhCN.actions.save}</Button>
        </footer>
      </form>
    </CaseDialog>
  );
}
