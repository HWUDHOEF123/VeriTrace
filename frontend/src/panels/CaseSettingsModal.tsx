import { useRef, useState, type FormEvent } from 'react';
import type { CaseInfo, ThinkingLevel, WorkbenchStyle } from '../api/types';
import { CaseDialog } from '../cases/CaseDialog';
import { Button, SegmentedControl } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';
import { intake } from '../i18n/zh-CN/source-import';
import { workspace } from '../i18n/zh-CN/workspace';
import { modeLabels } from "../shell/ModeBadge";
import { selectWorkspaceMode } from "../store/selectors/workspaceMode";
import { canEditCase, useWorkbenchStore } from '../store/workbenchStore';

export interface CaseSettingsModalProps {
  open: boolean;
  onClose: () => void;
}

const thinkingLevels: ThinkingLevel[] = ['off', 'low', 'medium', 'high'];
const thinkingFields = {
  extraction: zhCN.thinking.extractionLabel,
  classification: zhCN.thinking.classificationLabel,
  qa_default: zhCN.thinking.qaDefaultLabel,
} as const;
const thinkingKeys = Object.keys(thinkingFields) as Array<keyof typeof thinkingFields>;
const themes = (['light', 'dark', 'system'] as const).map(value => ({ value, label: workspace[value] }));
const skins = (Object.keys(zhCN.styles) as WorkbenchStyle[]).map(value => ({ value, label: zhCN.styles[value] }));

export function CaseSettingsModal({ open, onClose }: CaseSettingsModalProps) {
  const snapshot = useWorkbenchStore((s) => s.snapshot);
  if (!open || !snapshot) return null;
  return <CaseSettings key={snapshot.case.id} activeCase={snapshot.case} version={snapshot.version} onClose={onClose} />;
}

function CaseSettings({ activeCase, version, onClose }: { activeCase: CaseInfo; version: number; onClose: () => void }) {
  const mode = useWorkbenchStore(selectWorkspaceMode);
  const isPreview = mode.kind === 'preview';
  const isReadOnly = !mode.canEditCaseSettings;
  const themeMode = useWorkbenchStore(s => s.themeMode);
  const style = useWorkbenchStore(s => s.workbenchStyle);
  const setThemeMode = useWorkbenchStore(s => s.setThemeMode);
  const setStyle = useWorkbenchStore(s => s.setWorkbenchStyle);
  const provider = useWorkbenchStore((s) => s.providerLLM);
  const updateSettings = useWorkbenchStore((s) => s.updateSettings);
  const supportedLevels = provider?.thinking_levels ?? [];
  const thinkingOptions = thinkingLevels.map(value => ({
    value, label: zhCN.thinking.levels[value], disabled: !supportedLevels.includes(value),
  }));

  const [thinkingPatch, setThinkingPatch] = useState<Partial<CaseInfo['settings']['thinking']>>({});
  const [expectedVersion, setExpectedVersion] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const thinking = { ...activeCase.settings.thinking, ...thinkingPatch };
  const thinkingChanged = supportedLevels.length > 0 &&
    thinkingKeys.some((key) => thinking[key] !== activeCase.settings.thinking[key]);
  const stale = expectedVersion !== undefined &&
    (expectedVersion !== version || error === zhCN.errors.stale_version);

  const chooseThinkingLevel = (key: keyof typeof thinkingFields, level: ThinkingLevel) => {
    if (thinking[key] === level) return;
    const patch = { ...thinkingPatch };
    if (level === activeCase.settings.thinking[key]) delete patch[key];
    else patch[key] = level;
    setThinkingPatch(patch);
    setExpectedVersion(Object.keys(patch).length ? expectedVersion ?? version : undefined);
    setError(undefined);
  };

  const refresh = async () => {
    if (expectedVersion === undefined || pending.current) return;
    pending.current = true;
    setSaving(true);
    try {
      if (version === expectedVersion) await useWorkbenchStore.getState().refreshSnapshot(true);
      const latest = useWorkbenchStore.getState().snapshot;
      if (latest?.case.id === activeCase.id && latest.version > expectedVersion) {
        setExpectedVersion(latest.version);
        setError(undefined);
      }
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const dismiss = () => {
    if (!pending.current) onClose();
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending.current || stale || !canEditCase(useWorkbenchStore.getState(), activeCase.id)) return;
    pending.current = true;
    setSaving(true);
    setError(undefined);
    try {
      if (thinkingChanged && !(await updateSettings({ version: expectedVersion ?? version, thinking }))) {
        setError(useWorkbenchStore.getState().error ?? zhCN.errors.unknown);
        return;
      }
      onClose();
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  return (
    <CaseDialog title={zhCN.actions.caseSettings} onClose={dismiss} closeDisabled={saving}>
      <form className="vt-case-settings" onSubmit={(event) => void save(event)}>
        <section className="vt-case-settings-section">
          <h3>{workspace.appearance}</h3>
          <div className="vt-case-settings-row">
            <span>{workspace.theme}</span>
            <SegmentedControl label={workspace.theme} value={themeMode} options={themes} onChange={setThemeMode} />
          </div>
          <div className="vt-case-settings-row">
            <span>{workspace.graphStyle}</span>
            <SegmentedControl label={workspace.graphStyle} value={style} options={skins} onChange={setStyle} />
          </div>
        </section>
        {!isPreview && <>
          {supportedLevels.length > 0 && <section className="vt-case-settings-section vt-case-settings-thinking">
            <h3>{workspace.thinking}</h3>
            {thinkingKeys.map(key => (
              <div key={key} className="vt-case-settings-row">
                <span>{key === 'qa_default' ? workspace.qaDefault : thinkingFields[key]}</span>
                <SegmentedControl label={thinkingFields[key]} value={thinking[key]} options={thinkingOptions}
                  disabled={isReadOnly || saving || stale} onChange={level => chooseThinkingLevel(key, level)} />
              </div>
            ))}
            {!isReadOnly && <p className="text-vt-xs text-fg-secondary">{workspace.futureThinkingOnly}</p>}
          </section>}
          {isReadOnly && <p className="text-vt-xs text-fg-secondary">{modeLabels[mode.kind]}</p>}
          <details className="vt-case-settings-reference">
            <summary>{workspace.timezoneAndModels}</summary>
            <dl>
              <dt>{workspace.timezone}</dt><dd>{activeCase.timezone}</dd>
              {!isReadOnly && <>
                <dt>{workspace.llmModel}</dt><dd>{provider?.model || workspace.noModel}</dd>
                <dt>{workspace.embeddingModel}</dt><dd>{provider?.embedding_model || workspace.noModel}</dd>
              </>}
              <dt>{workspace.visionThinking}</dt><dd>{workspace.visionAlwaysOff}</dd>
            </dl>
          </details>
          {(stale || error) && <p role="alert" className="text-xs text-[var(--vt-danger-text)]">
            {stale ? zhCN.errors.stale_version : error}
          </p>}
        </>}
        {!isReadOnly && (thinkingChanged || stale || saving) && (
          <footer className="flex flex-wrap justify-end gap-2">
            <Button type="button" onClick={dismiss} disabled={saving}>{zhCN.actions.cancel}</Button>
            {stale && <Button type="button" disabled={saving}
              onClick={() => void refresh()}>{intake.refreshReview}</Button>}
            <Button type="submit" variant="primary" disabled={saving || stale}>
              {saving ? workspace.saving : zhCN.actions.save}
            </Button>
          </footer>
        )}
      </form>
    </CaseDialog>
  );
}
