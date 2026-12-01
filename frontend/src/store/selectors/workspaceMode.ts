import type { WorkbenchState } from '../workbenchStore';

type ModeState = Pick<WorkbenchState, 'appMode' | 'isPreview' | 'snapshot'> &
  Partial<Pick<WorkbenchState, 'activeCaseId'>>;

const readOnly = {
  canWrite: false, canAsk: false, canImport: false, canEditCaseSettings: false,
  canEditLayout: false, layoutDraftOnly: false,
} as const;
const preview = { ...readOnly, kind: 'preview' } as const;
const fixture = { ...readOnly, kind: 'fixture' } as const;
const liveSample = { ...readOnly, kind: 'live_sample', canAsk: true } as const;
const sampleLayout = { ...liveSample, canEditLayout: true, layoutDraftOnly: true } as const;
const liveLoading = { ...readOnly, kind: 'live', canAsk: true } as const;
const live = {
  ...liveLoading, canWrite: true, canImport: true, canEditCaseSettings: true, canEditLayout: true,
} as const;

/** [09] Capabilities for the active case view. Writes require its current snapshot. */
export function selectWorkspaceMode(state: ModeState) {
  if (state.isPreview) return preview;
  if (state.appMode === 'fixture') return fixture;
  const info = state.snapshot?.case;
  if (info?.is_sample) return sampleLayout;
  if (info?.read_only) return liveSample;
  return info && (state.activeCaseId === undefined || info.id === state.activeCaseId) ? live : liveLoading;
}
