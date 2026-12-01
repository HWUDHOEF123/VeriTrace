import { Network, Route } from 'lucide-react';
import { EmptyState } from '../../components/ui';
import type { resolveWorkbenchPath } from '../../engine/pathfinder';
import { zhCN } from '../../i18n/zh-CN';
import { canvasTools as t } from '../../i18n/zh-CN/canvas-tools';
import { useWorkbenchStore } from '../../store/workbenchStore';

const card = 'rounded-vt-md border border-border bg-raised text-vt-sm text-fg shadow-[var(--vt-shadow-1)]';
const action = 'cursor-pointer rounded-vt-xs px-1.5 py-0.5 text-vt-xs text-fg-link hover:bg-hover';

export function CanvasEmptyState({ readOnly }: { readOnly: boolean }) {
  return (
    <div data-testid="graph-empty-state"
      className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-center">
      <div className={`vt-fade-in max-w-sm ${card}`}>
        <EmptyState title={zhCN.leftPanel.emptySources} icon={<Network size={22} />}
          description={readOnly ? t.emptyPreview : undefined} />
      </div>
    </div>
  );
}

export function CanvasNotices({ showPath, path, filteredEmpty, firstView, fitAll }: {
  showPath: boolean;
  path: ReturnType<typeof resolveWorkbenchPath>;
  filteredEmpty: boolean;
  firstView: { visible: number; total: number } | null;
  fitAll: () => void;
}) {
  return (
    <div className="vt-canvas-head" style={firstView && !showPath ? { zIndex: 17 } : undefined}>
      <div className="pointer-events-none flex flex-col items-start gap-2">
        {firstView && !filteredEmpty && <div data-testid="canvas-first-view"
          className={`pointer-events-auto flex items-center gap-1 px-3 py-1.5 ${card}`}>
          <span>{t.firstViewCount(firstView.visible, firstView.total)} ·</span>
          <button type="button" onClick={fitAll} className={action}>
            {t.fitAll}
          </button>
        </div>}
        {showPath && <div data-testid="path-active-banner"
          className={`pointer-events-auto flex items-center gap-2 px-3 py-1.5 ${card}`}>
          <Route size={14} className="text-fg-link" aria-hidden="true" />
          <span>{path?.found ? t.pathFound(path.hops.length) : t.pathMissing}</span>
          <button type="button" onClick={() => useWorkbenchStore.getState().clearPath()} className={action}>
            {t.exitPath}
          </button>
        </div>}
        {filteredEmpty && <div data-testid="filtered-empty-hint"
          className={`pointer-events-auto px-3 py-1.5 ${card}`}>
          {t.filteredEmpty}
        </div>}
      </div>
    </div>
  );
}
