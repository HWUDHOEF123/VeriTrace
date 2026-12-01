import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowRightLeft, X } from 'lucide-react';
import { ApiError } from '../api/client';
import {
  type CreateRelationRequest,
  type DerivedFromRef,
  type Modality,
  type PatchRelationRequest,
  type PatchRelationTimesRequest,
  type Relation,
  type VerificationState,
} from '../api/types';
import { CaseDialog } from '../cases/CaseDialog';
import { Button, IconButton } from '../components/ui';
import { formatCaseLocalDateTimeInput, isValidRelationInterval, parseCaseLocalDateTime } from '../engine/temporal';
import { formatCaseTime } from '../engine/time/format';
import { objectBrowser, timeEdits, zhCN } from '../i18n/zh-CN';
import { inspector } from '../i18n/zh-CN/inspector';
import { latestUndoableDecision } from '../inspector/policyUndo';
import { relationLabel } from '../inspector/relationDisplay';
import { canEditCase, computeLatestEventTs, useWorkbenchStore } from '../store/workbenchStore';
import { EntityPicker } from '../components/pickers/EntityPicker';

export interface RelationCreateOptions {
  initialEndpoints?: [string, string];
  defaultState?: VerificationState;
}

const copy = zhCN.relation;
const tagCopy = zhCN.relationTags;
const categories = new Map<string, string>(Object.entries(objectBrowser.relationTypes));
const CUSTOM_CATEGORY = '__custom__';
const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 24;

function normalizeTag(value: string) {
  return value.normalize('NFC').replace(/\p{White_Space}+/gu, ' ').replace(/^ | $/g, '');
}

function tagKey(value: string) {
  // Fold each code point so expansions (ß → ss) match and the Turkish dotless ı stays distinct.
  return Array.from(normalizeTag(value), char =>
    char === 'ı' ? char : char.toLowerCase().toUpperCase().toLowerCase()).join('');
}

function sameTags(left: string[], right: string[]) {
  return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

export function RelationCreateDialog({ caseId, options, draft, editing, onClose }: {
  caseId: string;
  options?: RelationCreateOptions;
  draft?: Partial<CreateRelationRequest>;
  editing?: Relation;
  onClose: () => void;
}) {
  const snapshot = useWorkbenchStore(s => s.snapshot?.case.id === caseId ? s.snapshot : null);
  const editable = useWorkbenchStore(s => canEditCase(s, caseId));
  const asOfTs = useWorkbenchStore(s => s.asOfTs);
  const currentRelation = useWorkbenchStore(s => editing ? s.relationsById[editing.id] : undefined);
  const decisions = useWorkbenchStore(s => s.decisions);
  const [baseline, setBaseline] = useState(editing);
  const [autoComplete, setAutoComplete] = useState(true);
  const automatic = !editing && autoComplete;
  const [from, setFrom] = useState(editing?.from_entity ?? draft?.from_entity ?? options?.initialEndpoints?.[0] ?? '');
  const [to, setTo] = useState(editing?.to_entity ?? draft?.to_entity ?? options?.initialEndpoints?.[1] ?? '');
  const initialType = editing?.relation_type ?? draft?.relation_type ?? 'RELATED_TO';
  const [category, setCategory] = useState(categories.has(initialType) ? initialType : CUSTOM_CATEGORY);
  const [customCategory, setCustomCategory] = useState(categories.has(initialType) ? '' : initialType);
  const [predicate, setPredicate] = useState(editing?.predicate ?? draft?.predicate ?? '');
  const [statement, setStatement] = useState(editing?.statement ?? draft?.statement ?? '');
  const [note, setNote] = useState(draft?.note ?? '');
  const [modality, setModality] = useState<Modality>(editing?.modality ?? draft?.modality ?? 'stated');
  const [assertedBy, setAssertedBy] = useState(editing?.asserted_by ?? draft?.asserted_by ?? '');
  const [verificationDraft, setVerificationDraft] = useState<{ auto: boolean; value: VerificationState }>();
  // Untouched verification follows the accepted baseline; the draft keeps mode and value together.
  const verificationAuto = verificationDraft?.auto ?? (baseline?.verification_origin === 'auto');
  const verification = verificationDraft?.value ?? baseline?.verification_state ??
    draft?.verification_state ?? options?.defaultState ?? 'unverified';
  const verificationId = useId();
  const [createStart] = useState(() => draft?.valid_at_ts ??
    asOfTs ?? (snapshot && computeLatestEventTs(snapshot)) ?? Date.now());
  const start = baseline?.display_valid_at_ts ?? createStart;
  const end = baseline ? baseline.invalid_at_ts : draft?.invalid_at_ts ?? null;
  const [startDraft, setStartDraft] = useState<string>();
  const [endDraft, setEndDraft] = useState<string>();
  const endTimeId = useId();
  const [ongoingDraft, setOngoingDraft] = useState<boolean>();
  const [explicit, setExplicit] = useState(false);
  const [tags, setTags] = useState(editing?.tags ?? draft?.tags ?? []);
  const [tagDraft, setTagDraft] = useState('');
  const tagErrorId = useId();
  const [refs, setRefs] = useState(editing?.derived_from ?? draft?.derived_from ?? []);
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [conflictedVersion, setConflictedVersion] = useState<number>();
  const [decisionId, setDecisionId] = useState<string>();
  const pending = useRef(false);
  const composing = useRef(false);
  const statementInput = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { statementInput.current?.focus(); }, []);

  if (!snapshot || !editable) return null;
  const { timezone } = snapshot.case;
  const stale = baseline && (currentRelation?.version !== baseline.version || conflictedVersion !== undefined);
  const latest = baseline && latestUndoableDecision(decisions, 'relation', baseline.id);
  const undo = latest && (!decisionId || latest.id === decisionId) ? latest : undefined;
  const tag = normalizeTag(tagDraft);
  const key = tagKey(tag);
  const tagError = /[\p{Cc}\p{Cs}]/u.test(tagDraft) ? zhCN.errors.invalid_state
    : !tag ? undefined
      : Array.from(tag).length > MAX_TAG_LENGTH ? tagCopy.tooLong(MAX_TAG_LENGTH)
        : tags.some(value => tagKey(value) === key) ? tagCopy.duplicate
          : tags.length >= MAX_TAGS ? tagCopy.full(MAX_TAGS) : undefined;
  const formatDate = (value: number | null) => value === null ? '' : formatCaseLocalDateTimeInput(value, timezone);
  const parseDate = (value: string | undefined, original: number | null) =>
    value === undefined || value === formatDate(original) ? original : parseCaseLocalDateTime(value, timezone);
  const ongoing = ongoingDraft ?? (end === null);
  const refKey = ({ kind, id }: DerivedFromRef) => `${kind}:${id}`;
  const references = new Map<string, { ref: DerivedFromRef; label: string }>();
  for (const relation of snapshot.relations) {
    references.set(`relation:${relation.id}`, {
      ref: { kind: 'relation', id: relation.id },
      label: relation.statement || relation.predicate || relation.id,
    });
  }
  for (const source of snapshot.sources) {
    references.set(`source:${source.id}`, { ref: { kind: 'source', id: source.id }, label: source.title });
  }
  const query = search.trim().toLowerCase();
  const selectedRefs = new Set(refs.map(refKey));
  const relationMatches = query ? Array.from(references).filter(([key, { ref, label }]) =>
    ref.kind === 'relation' && !selectedRefs.has(key) && `${key} ${label}`.toLowerCase().includes(query)).slice(0, 20) : [];
  const sourceMatches = query ? Array.from(references).filter(([key, { ref, label }]) =>
    ref.kind === 'source' && !selectedRefs.has(key) && `${key} ${label}`.toLowerCase().includes(query)).slice(0, 20) : [];

  function appendTag() {
    if (!tag || tagError || composing.current) return;
    setTags([...tags, tag]);
    setTagDraft('');
  }

  function acceptVersion() {
    if (!baseline || !currentRelation || currentRelation.version === baseline.version) return;
    if (statement === (baseline.statement ?? '')) setStatement(currentRelation.statement ?? '');
    if (!tagDraft && sameTags(tags, baseline.tags)) setTags(currentRelation.tags);
    if (startDraft === formatDate(start)) setStartDraft(undefined);
    const endEdited = endDraft !== undefined && endDraft !== formatDate(end);
    if (!endEdited) setEndDraft(undefined);
    if (endEdited && !ongoing) setOngoingDraft(false);
    else if (ongoingDraft === (end === null)) setOngoingDraft(undefined);
    if (!currentRelation.valid_at_inferred) setExplicit(false);
    setBaseline(currentRelation);
    setConflictedVersion(undefined);
    setError(undefined);
  }

  async function saveEdit() {
    if (!baseline) return;
    const store = useWorkbenchStore.getState();
    const id = baseline.id;
    if (store.relationsById[id]?.version !== baseline.version) return;
    const patch: PatchRelationRequest = { version: baseline.version };
    if (statement !== (baseline.statement ?? '')) {
      if (!statement.trim()) return setError(copy.requiredStatement);
      patch.statement = statement.trim();
    }
    const nextTags = tag ? [...tags, tag] : tags;
    if (!sameTags(nextTags, baseline.tags)) patch.tags = nextTags;
    if (verificationAuto) {
      if (baseline.verification_origin === 'manual') patch.verification_state = null;
    } else if (baseline.verification_origin === 'auto' || verification !== baseline.verification_state) {
      patch.verification_state = verification;
    }

    const validAt = parseDate(startDraft, start);
    const invalidAt = ongoing ? null : parseDate(endDraft, end);
    if (validAt === null || (!ongoing && invalidAt === null)) return setError(timeEdits.invalid);
    if (!isValidRelationInterval(validAt, invalidAt)) return setError(timeEdits.interval);
    const times: Omit<PatchRelationTimesRequest, 'version'> = {};
    if (validAt !== start || explicit) times.valid_at_ts = validAt;
    if (invalidAt !== end) times.invalid_at_ts = invalidAt;
    const hasPatch = Object.keys(patch).length > 1;
    const hasTimes = Object.keys(times).length > 0;
    if (!hasPatch && !hasTimes) return onClose();

    pending.current = true;
    setSaving(true);
    setError(undefined);
    let version = baseline.version;
    let savingTimes = false;
    let savedDecisionId: string | null = null;
    try {
      if (hasPatch) {
        const result = await store.patchRelation(caseId, id, patch);
        if (!result) return setError(copy.saveFailed);
        savedDecisionId = result.decision_id;
        if (savedDecisionId) setDecisionId(savedDecisionId);
        const saved = useWorkbenchStore.getState();
        if (!canEditCase(saved, caseId)) return;
        const published = saved.relationsById[id];
        version = published?.version ?? baseline.version + 1;
        // Advance the baseline for committed fields so a time retry never resubmits them.
        const projection = published && published.version !== baseline.version ? published : {
          statement: patch.statement ?? baseline.statement,
          tags: nextTags,
          verification_state: patch.verification_state ?? baseline.verification_state,
          verification_origin: patch.verification_state === undefined ? baseline.verification_origin
            : patch.verification_state === null ? 'auto' as const : 'manual' as const,
        };
        const committed = {
          ...baseline, version,
          statement: projection.statement,
          tags: projection.tags,
          verification_state: projection.verification_state,
          verification_origin: projection.verification_origin,
        };
        setBaseline(committed);
        setStatement(committed.statement ?? '');
        setTags(committed.tags);
        setTagDraft('');
        setVerificationDraft(undefined);
      }
      if (hasTimes) {
        savingTimes = true;
        const result = await store.patchRelationTimes(caseId, id, { ...times, version });
        if (!result) return setError(timeEdits.unavailable);
        store.pushToast({ level: 'success', text: timeEdits.saved });
        const saved = useWorkbenchStore.getState();
        const published = saved.relationsById[id];
        if (result.decision_id && saved.decisions.some(decision => decision.id === result.decision_id)) {
          onClose();
          return;
        }
        if (result.decision_id && published) {
          setDecisionId(result.decision_id);
          setBaseline(currentRelation?.version !== published.version ? published : {
            ...published, display_valid_at_ts: validAt, invalid_at_ts: invalidAt,
            valid_at_inferred: times.valid_at_ts === undefined && published.valid_at_inferred,
          });
          setStartDraft(undefined);
          setEndDraft(undefined);
          setOngoingDraft(undefined);
          setExplicit(false);
          return;
        }
      }
      if (!savedDecisionId) onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'stale_version') setConflictedVersion(version);
      else setError(savingTimes ? (err instanceof ApiError && err.status === 422 ? timeEdits.interval : timeEdits.unavailable) : copy.saveFailed);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  async function undoEdit() {
    if (!undo || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError(undefined);
    try {
      if (await useWorkbenchStore.getState().undoDecision(undo.id)) onClose();
      else setError(timeEdits.unavailable);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const store = useWorkbenchStore.getState();
    const current = store.snapshot;
    if (pending.current || !current || !canEditCase(store, caseId) || stale || (!automatic && (composing.current || tagError))) return;
    if (editing) return saveEdit();
    const nextTags = tag ? [...tags, tag] : tags;
    const statementText = statement.trim();
    if (from === to || !current.entities.some(entity => entity.id === from) ||
      !current.entities.some(entity => entity.id === to)) return setError(copy.invalidEndpoints);
    if (!statementText) return setError(copy.requiredStatement);
    if (refs.some(ref => !Object.hasOwn(ref.kind === 'relation' ? store.relationsById : store.sourceById, ref.id))) {
      return setError(copy.missingReference);
    }
    let request: CreateRelationRequest = {
      version: current.version,
      from_entity: from,
      to_entity: to,
      statement: statementText,
      ...(note.trim() && { note: note.trim() }),
    };
    if (automatic) {
      request = {
        ...request,
        auto_complete: true,
        fallback_valid_at_ts: draft?.fallback_valid_at_ts ?? createStart,
        ...(verificationDraft || draft?.verification_state || options?.defaultState ? { verification_state: verification } : {}),
        ...(refs.length ? { derived_from: refs } : {}),
      };
    } else {
      const validAt = parseDate(startDraft, start);
      const invalidAt = ongoing ? null : parseDate(endDraft, end);
      if (validAt === null || (!ongoing && invalidAt === null)) return setError(timeEdits.invalid);
      if (!isValidRelationInterval(validAt, invalidAt)) return setError(copy.invalidInterval);
      const relationType = category === CUSTOM_CATEGORY ? customCategory.trim() : category;
      if (!relationType || !predicate.trim()) return setError(copy.saveFailed);
      request = {
        ...request,
        relation_type: relationType, predicate: predicate.trim(), modality,
        asserted_by: assertedBy.trim() || null, verification_state: verification,
        valid_at_ts: validAt, invalid_at_ts: invalidAt, tags: nextTags, derived_from: refs,
      };
    }
    pending.current = true;
    setSaving(true);
    setError(undefined);
    try {
      if (await store.createRelation(caseId, request)) onClose();
      else setError(copy.saveFailed);
    } catch {
      setError(copy.saveFailed);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  function endpoint(value: string, label: string, change: (value: string) => void) {
    return (
      <div className="min-w-0 flex-1">
        <EntityPicker label={label} entities={snapshot?.entities ?? []} value={value} onChange={change} disabled={Boolean(editing)} />
      </div>
    );
  }

  function dismiss() {
    if (!pending.current) onClose();
  }

  function referenceLabel(ref: DerivedFromRef) {
    return references.get(refKey(ref))?.label ?? `${copy.missingReference} · ${ref.id}`;
  }

  const verificationField = (
    <div className="vt-field">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={verificationId}>{copy.verification}</label>
        {editing && <div role="group" aria-label={copy.verificationMode} className="vt-ui-segments">
          <button type="button" aria-pressed={verificationAuto}
            onClick={() => setVerificationDraft({ auto: true, value: verification })}>{zhCN.relation.resetVerification}</button>
          <button type="button" aria-pressed={!verificationAuto}
            onClick={() => setVerificationDraft({ auto: false, value: verification })}>{copy.pinVerification}</button>
        </div>}
      </div>
      <select id={verificationId} className="vt-input appearance-auto" disabled={verificationAuto}
        value={verificationAuto && baseline ? baseline.verification_state : verification}
        onChange={event => setVerificationDraft({ auto: false, value: event.target.value as VerificationState })}>
        {Object.entries(zhCN.verificationStates).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {!editing && <p className="text-xs font-normal text-[var(--vt-text-muted)]">{copy.defaultVerificationHelp}</p>}
    </div>
  );
  const analystFields = <>
    {verificationField}
    <label className="vt-field">
      {copy.analystNote}
      <textarea className="vt-input" rows={2} value={note} onChange={event => setNote(event.target.value)} />
    </label>
    <fieldset className="space-y-2">
      <legend>{copy.derivationBasis}</legend>
      {refs.length > 0 && <ul className="space-y-1">
        {refs.map(ref => {
          const key = refKey(ref);
          const label = referenceLabel(ref);
          return <li key={key} className="flex items-center gap-2 break-words">
            <span>{label}</span>
            <IconButton type="button" label={tagCopy.remove(label)} size="sm" variant="ghost"
              onClick={() => setRefs(refs.filter(item => refKey(item) !== key))}><X size={12} aria-hidden="true" /></IconButton>
          </li>;
        })}
      </ul>}
      <input type="search" className="vt-input" aria-label={copy.searchDerivedFrom} placeholder={copy.searchDerivedFrom}
        value={search} onChange={event => setSearch(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault(); }} />
      {query && (relationMatches.length || sourceMatches.length ? <div className="max-h-48 space-y-2 overflow-auto">
        {([[objectBrowser.relations, relationMatches], [objectBrowser.sources, sourceMatches]] as const).map(([group, items]) => items.length > 0 && <section key={group}><h3>{group}（{items.length}）</h3><ul>{items.map(([key, { ref, label }]) => <li key={key}>
          <Button type="button" className="w-full justify-start"
            onClick={() => setRefs([...refs, ref])}>{label}</Button>
        </li>)}</ul></section>)}
      </div> : <p className="text-[var(--vt-text-secondary)]">{objectBrowser.noResults}</p>)}
    </fieldset>
  </>;

  return (
    <CaseDialog title={editing ? inspector.editRelation : copy.add} onClose={dismiss} closeDisabled={saving}>
      <form className="vt-dialog-body vt-object-edit space-y-4 text-xs" onSubmit={event => void submit(event)}>
        {editing && <p className="text-[var(--vt-text-secondary)]">{inspector.relationEditHint}</p>}
        <fieldset disabled={saving} className="space-y-3">
          {!editing && <div className="vt-field">
            <span>{copy.completion}</span>
            <div role="group" aria-label={copy.completion} className="vt-ui-segments justify-self-start">
              <button type="button" aria-pressed={automatic}
                onClick={() => { setAutoComplete(true); setError(undefined); }}>{inspector.origin.auto}</button>
              <button type="button" aria-pressed={!automatic}
                onClick={() => { setAutoComplete(false); setError(undefined); }}>{inspector.origin.manual}</button>
            </div>
          </div>}
          <fieldset disabled={Boolean(editing)} className="space-y-3">
            <div className="flex items-end gap-2">
              {endpoint(baseline?.from_entity ?? from, copy.from, setFrom)}
              <IconButton type="button" label={copy.swapEndpoints}
                onClick={() => { setFrom(to); setTo(from); }}>
                <ArrowRightLeft size={15} aria-hidden="true" />
              </IconButton>
              {endpoint(baseline?.to_entity ?? to, copy.to, setTo)}
            </div>
            {!automatic && <>
              <label className="vt-field">
                {copy.category}
                <select className="vt-input appearance-auto" value={category} onChange={event => setCategory(event.target.value)}>
                  {Array.from(categories, ([value, label]) => <option key={value} value={value}>{label}</option>)}
                  <option value={CUSTOM_CATEGORY}>{copy.customCategory}</option>
                </select>
              </label>
              {category === CUSTOM_CATEGORY && <label className="vt-field">
                {copy.customCategory}
                <input className="vt-input" required value={customCategory} onChange={event => setCustomCategory(event.target.value)} />
              </label>}
              <label className="vt-field">
                {copy.predicate}
                <input className="vt-input" required value={predicate} onChange={event => setPredicate(event.target.value)} />
              </label>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="vt-field">
                  {copy.modality}
                  <select className="vt-input appearance-auto" value={modality} onChange={event => setModality(event.target.value as Modality)}>
                    {Object.entries(zhCN.modalities).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </label>
                <label className="vt-field">
                  {copy.assertedBy}
                  <input className="vt-input" value={assertedBy} onChange={event => setAssertedBy(event.target.value)} />
                </label>
              </div>
            </>}
          </fieldset>
          {!automatic && <fieldset className="space-y-1.5">
            {editing && <legend>{timeEdits.editRelation}</legend>}
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="vt-field">
                {timeEdits.dateLabel(timeEdits.start, timezone)}
                <input className="vt-input" type="datetime-local" required title={timezone} value={startDraft ?? formatDate(start)}
                  onChange={event => setStartDraft(event.target.value)} />
              </label>
              <div className="vt-field">
                <input id={endTimeId} className="vt-input" type="datetime-local" disabled={ongoing} required={!ongoing}
                  title={timezone} value={endDraft ?? formatDate(end)} onChange={event => setEndDraft(event.target.value)} />
                {/* The header is visually first while the end input keeps its tab position. */}
                <div className="order-first flex flex-wrap items-center gap-x-2 gap-y-1">
                  <label htmlFor={endTimeId}>{timeEdits.dateLabel(timeEdits.end, timezone)}</label>
                  <label className="flex items-center gap-2 whitespace-nowrap font-normal text-[var(--vt-text-primary)]">
                    <input type="checkbox" checked={ongoing} onChange={event => setOngoingDraft(event.target.checked)} />
                    {copy.stillOngoing}
                  </label>
                </div>
              </div>
            </div>
            {editing && <>
              {baseline?.valid_at_inferred && <label className="flex items-center gap-2">
                <input type="checkbox" checked={explicit} onChange={event => setExplicit(event.target.checked)} />
                {timeEdits.explicit}
              </label>}
              {undo && <Button type="button" disabled={saving}
                onClick={() => void undoEdit()}>{undo.action === 'patch_relation_times' ? timeEdits.undo : zhCN.actions.undo}</Button>}
            </>}
          </fieldset>}
          <label className="vt-field">
            {copy.statement}
            <textarea className="vt-input" ref={statementInput} required={!editing || Boolean(baseline?.statement)} rows={3}
              value={statement} onChange={event => setStatement(event.target.value)} />
          </label>
          {automatic ? <>
            <p className="text-[var(--vt-text-secondary)]">{copy.automaticCompletionHelp}</p>
            <details>
              <summary className="cursor-pointer">{copy.extraInformation}</summary>
              <div className="mt-2 space-y-3">{analystFields}</div>
            </details>
          </> : editing ? <>
            {verificationField}
            {baseline?.analyst_record?.note && <label className="vt-field">
              {copy.analystNote}
              <textarea className="vt-input" rows={2} disabled value={baseline.analyst_record.note} />
            </label>}
            <label className="vt-field">
              {copy.derivationBasis}
              <textarea className="vt-input" rows={2} disabled value={baseline?.derived_from.map(referenceLabel).join('\n') || tagCopy.empty} />
            </label>
          </> : analystFields}
          {!automatic && <fieldset className="space-y-1">
            <legend>{tagCopy.label}</legend>
            {tags.length > 0 && <ul className="flex flex-wrap gap-1">
              {tags.map(value => <li key={value} className="inline-flex items-center gap-1 rounded border border-[var(--vt-border)] px-1.5 py-0.5">
                {value}
                <IconButton type="button" label={tagCopy.remove(value)} size="sm" variant="ghost"
                  onClick={() => setTags(tags.filter(item => item !== value))}><X size={12} aria-hidden="true" /></IconButton>
              </li>)}
            </ul>}
            <div className="flex gap-2">
              <input className="vt-input" aria-label={tagCopy.input} value={tagDraft} disabled={tags.length >= MAX_TAGS}
                aria-invalid={Boolean(tagError)} aria-describedby={tagError ? tagErrorId : undefined}
                onChange={event => setTagDraft(event.target.value)}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={() => { composing.current = false; }}
                onKeyDown={event => {
                  const isComposing = composing.current || event.nativeEvent.isComposing || event.keyCode === 229;
                  if (event.key === 'Escape' && isComposing) event.preventDefault();
                  if (event.key !== 'Enter') return;
                  event.preventDefault();
                  if (!isComposing) appendTag();
                }} />
              <Button type="button" className="shrink-0" disabled={!tag || Boolean(tagError)} onClick={appendTag}>{tagCopy.add}</Button>
            </div>
            {tagError ? <p id={tagErrorId} role="alert" className="text-[var(--vt-danger-text)]">{tagError}</p>
              : tags.length >= MAX_TAGS && <p className="text-[var(--vt-text-secondary)]">{tagCopy.full(MAX_TAGS)}</p>}
          </fieldset>}
        </fieldset>
        {stale && <div role="status" className="space-y-1 text-[var(--vt-warning-text)]">
          <p>{inspector.relationEditStale}</p>
          {currentRelation && <>
            <p>{inspector.currentStatement} · {relationLabel(currentRelation)}</p>
            <p>{tagCopy.current} · {currentRelation.tags.join('、') || tagCopy.empty}</p>
            <p>{timeEdits.current} · {formatCaseTime(currentRelation.display_valid_at_ts, timezone)} → {
              currentRelation.invalid_at_ts === null ? timeEdits.ongoing : formatCaseTime(currentRelation.invalid_at_ts, timezone)
            }</p>
          </>}
          {currentRelation && currentRelation.version !== baseline?.version
            ? <Button type="button" disabled={saving} onClick={acceptVersion}>{inspector.acceptStatementVersion}</Button>
            : <Button type="button" disabled={saving}
              onClick={() => void useWorkbenchStore.getState().refreshSnapshot(true)}>{inspector.refreshRelation}</Button>}
        </div>}
        {!stale && error && <p role="alert" className="text-[var(--vt-danger-text)]">{error}</p>}
        <footer className="flex justify-end gap-2">
          <Button type="button" disabled={saving} onClick={dismiss}>{zhCN.actions.cancel}</Button>
          <Button type="submit" variant="primary" disabled={saving || Boolean(stale || (!automatic && tagError))}>{zhCN.actions.save}</Button>
        </footer>
      </form>
    </CaseDialog>
  );
}
