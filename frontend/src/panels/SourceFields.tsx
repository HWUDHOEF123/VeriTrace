import { useCallback, useId, useLayoutEffect, useRef } from 'react';
import type { CaseInfo, Tier } from '../api/types';
import { CaseDate } from '../components/CaseDate';
import { inspector } from '../i18n/zh-CN/inspector';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { intake } from '../i18n/zh-CN/source-import';
import { useWorkbenchStore } from '../store/workbenchStore';

export function useIntakeSession(caseId: string) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback(() => {
    const state = useWorkbenchStore.getState();
    return mounted.current && state.activeCaseId === caseId && state.snapshot?.case.id === caseId
      && state.appMode === 'live' && !state.isPreview;
  }, [caseId]);
}

export function SourceTier({ value, change }: { value?: Tier | null; change: (tier: Tier | null) => void }) {
  const id = useId();
  return <label><span id={id}>{intake.tier}</span>
    <select aria-labelledby={id} value={value ?? ''} onChange={e => change(e.target.value ? Number(e.target.value) as Tier : null)}>
      <option value="">{inspector.origin.auto}</option>
      {Object.entries(objectBrowser.sourceTier.options).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
    </select>
  </label>;
}

export function SourceReferenceTime({ info, manual, setManual, value, change }: {
  info: CaseInfo; manual: boolean; setManual: (manual: boolean) => void;
  value: string; change: (value: string) => void;
}) {
  return <div className="si-stack">
    <div className="si-line">
      <span>{intake.referenceTime}</span>
      <div role="group" aria-label={intake.referenceTime} className="vt-ui-segments">
        <button type="button" aria-pressed={!manual} onClick={() => setManual(false)}>
          {inspector.origin.auto}
        </button>
        <button type="button" aria-pressed={manual} onClick={() => setManual(true)}>
          {inspector.origin.manual}
        </button>
      </div>
    </div>
    {manual && <CaseDate help info={info} value={value} change={change} />}
  </div>;
}
