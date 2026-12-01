import { Sparkles } from 'lucide-react';
import { AgentPanel } from '../analysis/AgentPanel';
import type { InspectCitation } from '../analysis/CitationChip';
import { zhCN } from '../i18n/zh-CN';
import { selectWorkspaceMode, useWorkbenchStore } from '../store/workbenchStore';
import './inspector.css';

export function AnalysisPanel({ inspect, close }: { inspect: InspectCitation; close: () => void }) {
  const snapshot = useWorkbenchStore(s => s.snapshot);
  const mode = useWorkbenchStore(selectWorkspaceMode);
  const open = useWorkbenchStore(s => s.analysisPanelOpen);
  const visited = useWorkbenchStore(s => s.analysisVisited);
  if (!snapshot || mode.kind === 'fixture' || (!(mode.canAsk && open) && !visited)) return null;
  return <AgentPanel key={snapshot.case.id} snapshot={snapshot} open={mode.canAsk && open} inspect={inspect} close={close} />;
}

export function AskAnalysisButton({ ids }: { ids: string[] }) {
  const available = useWorkbenchStore(s => Boolean(s.snapshot) && selectWorkspaceMode(s).canAsk);
  if (!available || !ids.some(Boolean)) return null;
  return (
    <button type="button" className="vt-insp-btn-subtle" onClick={() => useWorkbenchStore.getState().openAnalysis(ids)}>
      <Sparkles size={13} aria-hidden="true" />
      {zhCN.actions.askQuestion}
    </button>
  );
}
