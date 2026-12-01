import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { zhCN } from '../i18n/zh-CN';
import { workspace } from '../i18n/zh-CN/workspace';
import { intake } from '../i18n/zh-CN/source-import';
import { createIdempotencyKey } from '../api/client';
import { useWorkbenchStore } from '../store/workbenchStore';
import { CaseDialog } from './CaseDialog';
import { Button } from '../components/ui';

const timezones = Object.entries(workspace.timezones);
const briefLimit = 4000;

function browserTimezone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timezones.some(([id]) => id === zone)) return zone;
  } catch {
    // Some browsers cannot resolve the local timezone.
  }
  return 'Asia/Shanghai';
}

export function CaseCreate({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const createNewCase = useWorkbenchStore((s) => s.createNewCase);
  const appMode = useWorkbenchStore((s) => s.appMode);
  const isPreview = useWorkbenchStore((s) => s.isPreview);
  const [name, setName] = useState('');
  const [timezone, setTimezone] = useState(browserTimezone);
  const [brief, setBrief] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const attempt = useRef<{ intent: string; key: string } | null>(null);
  const mounted = useRef(false);
  const id = useId();
  const readOnly = isPreview || appMode === 'fixture';

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  if (readOnly) return null;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (pending.current || !trimmedName) return;

    const text = brief.trim();
    const body = { name: trimmedName, timezone, ...(text && { brief: text }) };
    const intent = JSON.stringify(body);
    if (attempt.current?.intent !== intent) {
      attempt.current = { intent, key: createIdempotencyKey() };
    }
    pending.current = true;
    setError('');
    setCreating(true);
    try {
      const created = await createNewCase(body, attempt.current.key);
      if (!mounted.current) return;
      if (created) {
        onCreated(created.id);
      } else {
        setError(workspace.createError);
      }
    } finally {
      pending.current = false;
      if (mounted.current) setCreating(false);
    }
  };

  return (
    <CaseDialog title={zhCN.actions.createCase} onClose={onClose} closeDisabled={creating}>
      <form className="vt-dialog-body space-y-4" onSubmit={(event) => void submit(event)}>
        <label className="vt-field">
          {workspace.caseName}
          <input className="vt-input" autoFocus required disabled={creating} value={name} placeholder={workspace.caseNameHint}
            onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="vt-field">
          {workspace.timezone}
          <select className="vt-input" value={timezone} disabled={creating}
            onChange={(event) => setTimezone(event.target.value)}
            aria-describedby={error ? `${id}-error` : undefined}>
            {timezones.map(([zone, city]) => <option key={zone} value={zone}>{workspace.timezoneOption(city, zone)}</option>)}
          </select>
        </label>
        <label className="vt-field">
          <span id={`${id}-brief-title`}>{intake.caseBrief}</span>
          <textarea className="vt-input" rows={4} value={brief} disabled={creating}
            aria-labelledby={`${id}-brief-title`} aria-describedby={`${id}-brief-help`}
            onChange={event => setBrief(Array.from(event.target.value).slice(0, briefLimit).join(''))} />
          <small id={`${id}-brief-help`}>{intake.caseBriefHelp} {intake.caseBriefCount(Array.from(brief).length)}</small>
        </label>
        {error && <p id={`${id}-error`} role="alert" className="text-xs text-[var(--vt-danger-text)]">{error}</p>}
        <footer className="flex justify-end gap-2">
          <Button type="button" onClick={onClose} disabled={creating}>
            {zhCN.actions.cancel}
          </Button>
          <Button variant="primary" type="submit" disabled={creating || !name.trim()}>
            {creating ? workspace.creating : zhCN.actions.createCase}
          </Button>
        </footer>
      </form>
    </CaseDialog>
  );
}
