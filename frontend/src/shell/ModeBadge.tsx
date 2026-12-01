import { Badge } from '../components/ui';
import { workspace } from '../i18n/zh-CN/workspace';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { useWorkbenchStore } from '../store/workbenchStore';

export const modeLabels = {
  live: null,
  live_sample: workspace.officialSampleReadOnly,
  fixture: workspace.fixture,
  preview: workspace.previewing,
} as const;

export function ModeBadge() {
  const { kind } = useWorkbenchStore(selectWorkspaceMode);
  const label = modeLabels[kind];
  return label && <Badge role="status" aria-label={label} title={label} className="vt-mode-badge">{label}</Badge>;
}
