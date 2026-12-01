import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Pencil, Plus, X } from 'lucide-react';
import { ApiError } from '../api/client';
import type { PatchCaseRequest, Snapshot } from '../api/types';
import { CaseDialog } from '../cases/CaseDialog';
import { Button, IconButton } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { workspace } from '../i18n/zh-CN/workspace';
import { modeLabels } from '../shell/ModeBadge';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { canEditCase, MAX_CASE_NAME_LENGTH, useWorkbenchStore } from '../store/workbenchStore';

interface AliasEdit {
  originalPrimary: string | null;
  group: string[] | null;
}
type AliasRule = AliasEdit & { group: string[] };

interface AliasRuleEditorState {
  rule: AliasRule | null;
  primary: string;
  chips: string[];
  pendingInput: string;
}

interface TextDraft {
  original: string;
  text: string;
}

function collectAliases(items: string[], primaryTrimmed: string): string[] {
  return [...new Set(items.map(item => item.trim()))].filter(item => item && item !== primaryTrimmed);
}

function hasRule(groups: string[][], primary: string | null) {
  return groups.some(group => group[0] === primary);
}

function sameGroup(a: string[] | null, b: string[] | null) {
  return a === b || (a !== null && b !== null && a.length === b.length && a.every((item, i) => item === b[i]));
}

function projectAliasRules(groups: string[][], edits: AliasEdit[]): AliasRule[] {
  // Replay local rule edits over the latest snapshot so unrelated groups keep their current values.
  return [
    ...groups.map(group => edits.find(edit => edit.originalPrimary === group[0]) ?? { originalPrimary: group[0], group }),
    ...edits.filter(edit => !hasRule(groups, edit.originalPrimary)),
  ].filter((rule): rule is AliasRule => rule.group !== null);
}

function stageAliasRule(groups: string[][], edits: AliasEdit[], rule: AliasRule | null, group: string[] | null, asNew = false) {
  const previousPrimary = rule?.originalPrimary ?? null;
  const originalPrimary = asNew ? null : previousPrimary;
  const originalGroup = groups.find(items => items[0] === originalPrimary) ?? null;
  const next = sameGroup(originalGroup, group) ? [] : [{ originalPrimary, group }];
  const index = edits.findIndex(edit => edit === rule || (previousPrimary !== null && edit.originalPrimary === previousPrimary));
  return index < 0 ? [...edits, ...next] : [...edits.slice(0, index), ...next, ...edits.slice(index + 1)];
}

const primaryKey = (primary: string) => primary.trim().toLowerCase();

export function CaseEditDialog({ snapshot, onClose }: { snapshot: Snapshot; onClose: () => void }) {
  const info = snapshot.case;
  const templateLabel = useWorkbenchStore(s =>
    s.templates.find(template => template.id === info.template && template.version === info.template_version)?.name,
  );
  const mode = useWorkbenchStore(s => modeLabels[selectWorkspaceMode(s).kind]) ?? copy.caseNormal;
  const brief = useWorkbenchStore(s => s.brief);
  const [version, setVersion] = useState(snapshot.version);
  const [nameDraft, setNameDraft] = useState<TextDraft | null>(null);
  const [briefDraft, setBriefDraft] = useState<(TextDraft & { version: number }) | null>(null);
  const [aliasEdits, setAliasEdits] = useState<AliasEdit[]>([]);
  const [editing, setEditing] = useState<AliasRuleEditorState | null>(null);
  const [conflict, setConflict] = useState<{ version: number; briefVersion: number } | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const saveLock = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const datalistId = useId();
  const aliasInputId = useId();

  const briefText = brief?.text ?? '';
  const briefVersion = brief?.version ?? 0;
  const name = (nameDraft?.text ?? info.name).trim();
  const validName = Boolean(name) && [...name].length <= MAX_CASE_NAME_LENGTH;
  const nameEdited = nameDraft !== null && name !== nameDraft.original;
  const briefEdited = briefDraft !== null && briefDraft.text !== briefDraft.original;
  const currentAliases = info.settings.known_aliases ?? [];
  const rules = projectAliasRules(currentAliases, aliasEdits);
  const openRuleDraft = editing?.rule;
  const editIndex = openRuleDraft == null ? -1 : rules.findIndex(rule => openRuleDraft.originalPrimary === null
    ? rule === openRuleDraft : rule.originalPrimary === openRuleDraft.originalPrimary);
  const missingRule = openRuleDraft?.originalPrimary != null && !hasRule(currentAliases, openRuleDraft.originalPrimary);
  const primary = editing?.primary.trim() ?? '';
  const aliases = editing ? collectAliases([...editing.chips, editing.pendingInput], primary) : [];
  const duplicatePrimary = Boolean(primary) && rules.some((rule, index) =>
    index !== editIndex && primaryKey(rule.group[0]) === primaryKey(primary));
  const validRule = Boolean(primary) && aliases.length > 0 && !duplicatePrimary;
  const nextRule = [primary, ...aliases];
  const pendingEdit = editing !== null && validRule && !sameGroup(openRuleDraft?.group ?? null, nextRule);
  const proposedRules = pendingEdit && !missingRule
    ? projectAliasRules(currentAliases, stageAliasRule(currentAliases, aliasEdits, openRuleDraft ?? null, nextRule))
    : rules;
  const proposedAliases = proposedRules.map(rule => rule.group);
  const aliasesChanged = proposedAliases.length !== currentAliases.length ||
    proposedAliases.some((group, index) => !sameGroup(currentAliases[index] ?? null, group));
  const duplicateRules = aliasesChanged && new Set(proposedAliases.map(group => primaryKey(group[0]))).size !== proposedAliases.length;
  const orphanRule = proposedRules.some(rule => rule.originalPrimary !== null && !hasRule(currentAliases, rule.originalPrimary));

  const caseEdited = nameEdited || aliasEdits.length > 0 || editing !== null;
  const stale = conflict !== null || (caseEdited && version !== snapshot.version) ||
    (briefEdited && briefDraft.version !== briefVersion);
  const reloadNeeded = conflict !== null && (snapshot.version < conflict.version || briefVersion < conflict.briefVersion);
  const body: PatchCaseRequest = { version: caseEdited ? version : snapshot.version };
  if (nameEdited && name !== info.name) body.name = name;
  if (briefEdited && briefDraft.text !== briefText) body.brief = { text: briefDraft.text, expected_version: briefDraft.version };
  if (aliasesChanged) body.known_aliases = proposedAliases;
  const changed = body.name !== undefined || body.brief !== undefined || body.known_aliases !== undefined;
  const canSave = changed && validName && !stale && !orphanRule && !duplicateRules &&
    (!editing || (validRule && !missingRule));
  useEffect(() => { nameInput.current?.focus(); }, []);

  async function runLocked(action: () => Promise<void>) {
    if (saveLock.current || !canEditCase(useWorkbenchStore.getState(), info.id)) return;
    saveLock.current = true;
    setSaving(true);
    setError('');
    try {
      await action();
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    await runLocked(async () => {
      try {
        if (await useWorkbenchStore.getState().patchCase(info.id, body)) onClose();
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.code === 'stale_version') {
          setConflict({
            version: typeof err.details?.version === 'number' ? err.details.version : snapshot.version,
            briefVersion: typeof err.details?.brief_version === 'number' ? err.details.brief_version : briefVersion,
          });
        } else {
          setError(copy.caseSaveFailed);
        }
      }
    });
  }

  async function reload() {
    if (!conflict) return;
    await runLocked(async () => {
      await useWorkbenchStore.getState().refreshCaseEdit(info.id, conflict.version);
      const latest = useWorkbenchStore.getState();
      if (canEditCase(latest, info.id) && ((latest.snapshot?.version ?? -1) < conflict.version ||
        (latest.brief?.version ?? 0) < conflict.briefVersion)) {
        setError(copy.caseRefreshFailed);
      }
    });
  }

  function acceptVersion() {
    setVersion(snapshot.version);
    setNameDraft(nameEdited ? { text: nameDraft.text, original: info.name } : null);
    setBriefDraft(briefEdited ? { text: briefDraft.text, original: briefText, version: briefVersion } : null);
    setConflict(null);
    setError('');
    nameInput.current?.focus();
  }

  function dismiss() {
    if (!saveLock.current) onClose();
  }

  function openRule(rule: AliasRule | null) {
    const [primary = '', ...aliases] = rule?.group ?? [];
    setEditing({ rule, primary, chips: collectAliases(aliases, primary.trim()), pendingInput: '' });
  }

  function finishRule(asNew: boolean) {
    if (asNew || pendingEdit) setAliasEdits(stageAliasRule(currentAliases, aliasEdits, openRuleDraft ?? null, nextRule, asNew));
    setEditing(null);
  }

  const entitySuggestions = useMemo(() => {
    const byName = new Map<string, string | undefined>();
    for (const entity of snapshot.entities) {
      const name = entity.name.trim();
      if (!name) continue;
      const displayName = entity.display_name && entity.display_name !== entity.name ? entity.display_name : undefined;
      if (!byName.has(name) || (!byName.get(name) && displayName)) {
        byName.set(name, displayName);
      }
    }
    return [...byName.entries()]
      .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
      .map(([name, displayName]) => ({ name, displayName }));
  }, [snapshot.entities]);

  const commitPendingChip = () => {
    setEditing(current => {
      if (!current) return current;
      const candidate = current.pendingInput.trim();
      const currentPrimary = current.primary.trim();
      if (!candidate || candidate === currentPrimary || current.chips.includes(candidate)) {
        return { ...current, pendingInput: '' };
      }
      return {
        ...current,
        chips: [...current.chips, candidate],
        pendingInput: '',
      };
    });
  };

  const handleAliasInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      commitPendingChip();
      return;
    }
    if (event.key === 'Backspace' && editing && editing.pendingInput === '' && editing.chips.length > 0) {
      event.preventDefault();
      setEditing(current => current ? { ...current, chips: current.chips.slice(0, -1) } : current);
    }
  };

  const renderInlineEditor = () => {
    if (!editing) return null;
    return (
      <div className="vt-insp-inline-editor space-y-2">
        <label className="vt-field">
          {copy.aliasPrimary}
          <input
            type="text"
            list={datalistId}
            className="vt-input text-xs"
            placeholder={copy.aliasPrimaryPlaceholder}
            value={editing.primary}
            onChange={(event) => {
              const primary = event.target.value;
              setEditing(current => current ? { ...current, primary } : current);
            }}
          />
        </label>
        <datalist id={datalistId}>
          {entitySuggestions.map(({ name, displayName }) => (
            <option
              key={name}
              value={name}
              label={displayName ? `${name}（${displayName}）` : undefined}
            />
          ))}
        </datalist>

        <div className="vt-field">
          <label htmlFor={aliasInputId}>{copy.aliasValue}</label>
          {editing.chips.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {editing.chips.map((chip) => (
                <span key={chip} className="vt-alias-chip">
                  <span>{chip}</span>
                  <IconButton
                    type="button"
                    size="sm"
                    variant="ghost"
                    label={copy.aliasRemoveChipLabel(chip)}
                    onClick={() => setEditing(current => current
                      ? { ...current, chips: current.chips.filter(item => item !== chip) }
                      : current)}
                  >
                    <X size={10} aria-hidden="true" />
                  </IconButton>
                </span>
              ))}
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <input
              id={aliasInputId}
              type="text"
              aria-label={copy.aliasValue}
              className="vt-input min-w-0 flex-1 text-xs"
              placeholder={copy.aliasInputPlaceholder}
              value={editing.pendingInput}
              onChange={(event) => {
                const pendingInput = event.target.value;
                setEditing(current => current ? { ...current, pendingInput } : current);
              }}
              onKeyDown={handleAliasInputKeyDown}
            />
            <Button
              type="button"
              size="sm"
              className="shrink-0"
              disabled={!editing.pendingInput.trim()}
              onClick={commitPendingChip}
            >
              {copy.aliasAddChip}
            </Button>
          </div>
        </div>

        {duplicatePrimary ? (
          <p className="text-[11px] text-[var(--vt-danger-text)]">{copy.aliasValidationDuplicatePrimary}</p>
        ) : primary && aliases.length === 0 ? (
          <p className="text-[11px] text-[var(--vt-text-muted)]">{copy.aliasValidationNeedAlias}</p>
        ) : null}

        {missingRule && (
          <p role="status" data-tone="warning" className="vt-insp-callout-inline text-[11px] text-[var(--vt-warning-text)]">
            {copy.aliasRuleMissing}
          </p>
        )}

        <div className="flex items-center justify-end gap-1.5">
          <Button type="button" size="sm" onClick={() => setEditing(null)}>
            {zhCN.actions.cancel}
          </Button>
          <Button type="button" size="sm" variant="primary" disabled={!validRule}
            onClick={() => finishRule(missingRule)}>
            {missingRule ? copy.stageAliasAsNew : copy.finishAliasRule}
          </Button>
        </div>
      </div>
    );
  };

  const aliasSection = (
    <section aria-label={copy.aliasRules} className="space-y-2">
      <h3 className="font-semibold">{copy.aliasRules}</h3>
      <p className="text-[11px] leading-relaxed text-[var(--vt-text-secondary)]">{copy.aliasesHint}</p>

      {rules.length > 0 && (
        <ul className="space-y-1.5">
          {rules.map((rule, index) => {
            if (index === editIndex) return <li key={index}>{renderInlineEditor()}</li>;
            const [primary = '', ...aliases] = rule.group;
            return (
              <li key={index} className="vt-alias-rule vt-insp-editable space-y-1">
                <div className="flex items-start gap-1">
                  <span className="min-w-0 flex-1 font-medium text-[var(--vt-text-primary)] break-words">
                    {primary}
                  </span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <IconButton
                      type="button"
                      size="sm"
                      variant="ghost"
                      label={copy.aliasEditRuleLabel(primary)}
                      disabled={editing !== null}
                      onClick={() => openRule(rule)}
                    >
                      <Pencil size={12} aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      type="button"
                      size="sm"
                      variant="ghost"
                      label={copy.aliasDeleteRuleLabel(primary)}
                      disabled={editing !== null}
                      onClick={() => setAliasEdits(stageAliasRule(currentAliases, aliasEdits, rule, null))}
                    >
                      <X size={12} aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>
                {rule.originalPrimary !== null && !hasRule(currentAliases, rule.originalPrimary) &&
                  <p className="text-[var(--vt-warning-text)]">{copy.aliasRuleMissing}</p>}
                {aliases.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span aria-hidden="true" className="text-[11px] text-[var(--vt-text-muted)]">←</span>
                    {aliases.map((alias, j) => (
                      <span key={`${j}-${alias}`} className="vt-alias-chip">{alias}</span>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {editing !== null && editIndex === -1 && renderInlineEditor()}

      {duplicateRules && !duplicatePrimary &&
        <p className="text-[11px] text-[var(--vt-danger-text)]">{copy.aliasValidationDuplicatePrimary}</p>}
      {editing === null && (
        <Button type="button" size="sm" onClick={() => openRule(null)}>
          <Plus size={12} aria-hidden="true" />
          <span>{copy.aliasAddRule}</span>
        </Button>
      )}
    </section>
  );

  return (
    <CaseDialog title={copy.editCase} onClose={dismiss} closeDisabled={saving}>
      <form className="vt-dialog-body vt-object-edit space-y-4 text-xs" onSubmit={event => void submit(event)}>
        <fieldset disabled={saving} className="space-y-4">
          <label className="vt-field">
            {workspace.caseName}
            <input ref={nameInput} className="vt-input" required maxLength={MAX_CASE_NAME_LENGTH} value={nameDraft?.text ?? info.name}
              aria-invalid={!validName} onChange={event => setNameDraft({
                text: event.target.value, original: nameDraft?.original ?? info.name,
              })} />
          </label>
          <label className="vt-field">
            {zhCN.actions.caseBrief}
            <textarea className="vt-input w-full resize-y" rows={3} value={briefDraft?.text ?? briefText}
              placeholder={workspace.briefPlaceholder} onChange={event => setBriefDraft({
                text: event.target.value, original: briefDraft?.original ?? briefText,
                version: briefDraft?.version ?? briefVersion,
              })} />
          </label>
          {aliasSection}
          <div className="grid gap-2 sm:grid-cols-2">
            {[
              [workspace.timezone, info.timezone],
              [copy.caseTemplateVersion, `${templateLabel ?? info.template} · ${info.template_version}`],
              [copy.caseMode, mode],
            ].map(([label, value]) => (
              <label key={label} className="vt-field">
                {label}
                <input className="vt-input" disabled value={value} />
              </label>
            ))}
          </div>
        </fieldset>
        {stale && (
          <div role="status" data-tone="warning" className="vt-insp-callout-inline space-y-1.5">
            <p>{copy.caseEditStale}</p>
            {reloadNeeded ? (
              <Button type="button" disabled={saving} onClick={() => void reload()}>{copy.refreshCase}</Button>
            ) : <>
              {nameEdited && <p><strong>{copy.currentCaseName}</strong> {info.name}</p>}
              {briefEdited && <>
                <strong>{copy.currentBrief}</strong>
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{briefText || workspace.emptyBrief}</p>
              </>}
              {(aliasEdits.length > 0 || editing) && <>
                <strong>{copy.currentAliasRules}</strong>
                <p className="whitespace-pre-line [overflow-wrap:anywhere]">
                  {currentAliases.map(([primary, ...aliases]) => copy.aliasRuleSummary(primary, aliases)).join('\n') || copy.noAliasRules}
                </p>
              </>}
              <Button type="button" disabled={saving} onClick={acceptVersion}>{copy.acceptCaseVersion}</Button>
            </>}
          </div>
        )}
        {error && <p role="alert" className="text-[var(--vt-danger-text)]">{error}</p>}
        <footer className="flex justify-end gap-2">
          <Button type="button" disabled={saving} onClick={dismiss}>{zhCN.actions.cancel}</Button>
          <Button type="submit" variant="primary" disabled={saving || !canSave}>
            {saving ? workspace.saving : zhCN.actions.save}
          </Button>
        </footer>
      </form>
    </CaseDialog>
  );
}
