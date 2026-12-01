import { useLayoutEffect, useRef, useState } from 'react';
import { FileText, Sparkles } from 'lucide-react';
import type { FocusedCitation, InspectCitation } from '../analysis/CitationChip';
import { Button } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';
import { analysis } from '../i18n/zh-CN/analysis';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { reviewCopy } from '../i18n/zh-CN/review';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { workspace } from '../i18n/zh-CN/workspace';
import { WorkbenchSidebar } from '../panels/WorkbenchSidebar';
import { RIGHT_RAIL_WIDTH, type SidebarSizing } from '../panels/useSidebarWidths';
import { currentInspectorEntry, entryKey } from '../store/derive/inspectorNav';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { useWorkbenchStore } from '../store/workbenchStore';
import { AnalysisPanel } from './AnalysisPanel';
import { RightInspector, type RightInspectorProps } from './RightInspector';

export function RightToolDock({ caseId, sizing, detailFocusRequest = 0, inspectorProps }: {
  caseId: string;
  sizing?: SidebarSizing;
  detailFocusRequest?: number;
  inspectorProps?: Omit<RightInspectorProps, 'detailRef' | 'focusedCitation' | 'headerAccessory' | 'onClose'>;
}) {
  const mode = useWorkbenchStore(selectWorkspaceMode);
  const isPreview = mode.kind === 'preview';
  const qaAvailable = useWorkbenchStore(s => s.snapshot?.case.id === caseId) && mode.canAsk;
  const currentEntry = useWorkbenchStore(s => entryKey(currentInspectorEntry(s)));
  const detailOpen = useWorkbenchStore(s => s.rightPanelOpen);
  const analysisOpen = useWorkbenchStore(s => s.analysisPanelOpen) && qaAvailable;
  const pendingReviews = useWorkbenchStore(s => s.snapshot?.reviews.filter(review => review.status === 'open').length ?? 0);
  const expanded = detailOpen || analysisOpen;
  const detailTool = useRef<HTMLButtonElement>(null);
  const analysisTool = useRef<HTMLButtonElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const [inspection, setInspection] = useState<{ caseId: string; citation: FocusedCitation; entry: string; trigger?: HTMLButtonElement | null }>();
  const { toggleDetailTool, toggleAnalysisTool } = useWorkbenchStore.getState();

  useLayoutEffect(() => {
    if (inspection && (inspection.caseId !== caseId || !detailOpen || inspection.entry !== currentEntry)) setInspection(undefined);
  }, [inspection, caseId, detailOpen, currentEntry]);

  useLayoutEffect(() => {
    if (inspection?.caseId === caseId && !('sourceTag' in inspection.citation)) detailRef.current?.focus({ preventScroll: true });
  }, [inspection, caseId]);

  useLayoutEffect(() => {
    if (detailFocusRequest) detailRef.current?.focus({ preventScroll: true });
  }, [detailFocusRequest]);

  const inspectFromAnalysis: InspectCitation = (entry, citation, trigger) => {
    const state = useWorkbenchStore.getState();
    if (state.activeCaseId !== caseId || !selectWorkspaceMode(state).canAsk) return;
    state.navigateInspector(entry);
    setInspection({ caseId, citation, trigger, entry: entryKey(entry) });
  };

  function returnToAnalysis() {
    useWorkbenchStore.getState().openAnalysis(undefined, true);
    setInspection(undefined);
    requestAnimationFrame(() => (inspection?.trigger?.isConnected ? inspection.trigger : analysisTool.current)?.focus({ preventScroll: true }));
  }

  return (
    <div className="vt-right-dock" hidden={isPreview}>
      <WorkbenchSidebar side="right" label={objectBrowser.inspector.panel} expanded={expanded} sizing={sizing}
        hidden={!expanded}>
        <AnalysisPanel
          inspect={inspectFromAnalysis}
          close={() => {
            toggleAnalysisTool();
            analysisTool.current?.focus({ preventScroll: true });
          }}
        />
        <RightInspector
          {...inspectorProps}
          detailRef={detailRef}
          focusedCitation={inspection?.caseId === caseId ? inspection.citation : undefined}
          headerAccessory={detailOpen && qaAvailable && inspection?.caseId === caseId &&
            <div className="vt-analysis-return">
              <Button size="sm" variant="ghost" onClick={returnToAnalysis}>{analysis.returnToAnalysis}</Button>
            </div>}
          onClose={() => {
            toggleDetailTool();
            detailTool.current?.focus({ preventScroll: true });
          }}
        />
      </WorkbenchSidebar>
      {!isPreview && (
        <div className="vt-right-rail" style={{ width: RIGHT_RAIL_WIDTH }} role="toolbar"
          aria-orientation="vertical" aria-label={copy.rightToolRail} data-testid="right-tool-rail">
          <button ref={detailTool} type="button" className="vt-right-rail-btn" data-testid="rail-detail-toggle"
            data-guide-target="detail"
            aria-label={zhCN.inspector.tabs.detail} title={zhCN.inspector.tabs.detail} aria-pressed={detailOpen}
            aria-description={pendingReviews ? reviewCopy.queue.pendingCount(pendingReviews) : undefined} onClick={toggleDetailTool}>
            <FileText size={17} aria-hidden="true" />
            {pendingReviews > 0 && <span className="vt-insp-amber-dot" aria-hidden="true" />}
          </button>
          {qaAvailable && (
            <button ref={analysisTool} type="button" className="vt-right-rail-btn" data-testid="rail-analysis-toggle"
              data-guide-target="detail"
              aria-label={workspace.analysis} title={workspace.analysis} aria-pressed={analysisOpen}
              aria-keyshortcuts="Q" onClick={detailOpen && inspection?.caseId === caseId ? returnToAnalysis : toggleAnalysisTool}>
              <Sparkles size={17} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
