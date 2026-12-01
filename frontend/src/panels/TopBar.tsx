import { useMemo } from 'react';
import { ArrowLeft, Presentation, Settings, Shrink } from 'lucide-react';
import type { AuthAccount } from '../auth/AuthGate';
import { WorkspaceAccount } from '../cases/WorkspaceAccount';
import { Badge, Button, IconButton } from '../components/ui';
import { InlineNameEditor } from '../components/InlineNameEditor';
import { zhCN } from '../i18n/zh-CN';
import { workspace } from '../i18n/zh-CN/workspace';
import { IntakeEntry } from '../intake/IntakeEntry';
import { reviewEntries } from '../inspector/ReviewQueue';
import { CaseSwitcher } from '../shell/CaseSwitcher';
import { ModeBadge } from '../shell/ModeBadge';
import { SyncIndicator } from '../shell/SyncIndicator';
import { selectWorkspaceMode } from '../store/selectors/workspaceMode';
import { MAX_CASE_NAME_LENGTH, useWorkbenchStore } from '../store/workbenchStore';

export interface TopBarProps {
  navigate: (path: string) => void;
  onOpenSettings: () => void;
  onTogglePreview: () => void;
  account?: AuthAccount;
  onReviewOpened?: () => void;
}

export function TopBar({ navigate, onOpenSettings, onTogglePreview, account, onReviewOpened }: TopBarProps) {
  const activeCaseId = useWorkbenchStore((s) => s.activeCaseId);
  const caseInfo = useWorkbenchStore((s) => s.snapshot?.case);
  const reviews = useWorkbenchStore(s => s.snapshot?.reviews);
  const pendingReviews = useMemo(() => reviewEntries(reviews ?? []).pending, [reviews]);
  const mode = useWorkbenchStore(selectWorkspaceMode);
  const isPreview = mode.kind === 'preview';
  const renameCase = useWorkbenchStore(s => s.renameCase);
  const editable = mode.canWrite;

  const previewLabel = isPreview ? workspace.exitPreview : workspace.preview;
  const PreviewIcon = isPreview ? Shrink : Presentation;
  const directoryTitle = account?.user ? workspace.privateDirectory : workspace.directory;

  return (
    <header className="vt-topbar vt-shell-topbar">
      <div className="vt-topbar-context">
        {!isPreview && <a href="/cases" className="vt-btn" data-variant="ghost" aria-label={directoryTitle}
          onClick={event => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            navigate('/cases');
          }}>
          <ArrowLeft size={15} aria-hidden="true" />
          <span className="vt-topbar-action-text">{directoryTitle}</span>
        </a>}
        {isPreview ? <span className="vt-preview-case-name" title={caseInfo?.name}>{caseInfo?.name}</span> :
          <InlineNameEditor
            key={activeCaseId}
            className="vt-inline-name-case"
            value={caseInfo?.name ?? ''}
            editLabel={workspace.renameCase}
            inputLabel={workspace.caseName}
            maxLength={MAX_CASE_NAME_LENGTH}
            onSave={editable && activeCaseId ? name => renameCase(activeCaseId, name) : undefined}
          >
            <CaseSwitcher name={caseInfo?.name ?? ''} navigate={navigate} />
          </InlineNameEditor>}
        <ModeBadge />
        {!isPreview && <SyncIndicator />}
      </div>
      <div className="vt-topbar-actions">
        <IntakeEntry />
        {!isPreview && pendingReviews.length > 0 && <Button className="vt-topbar-reviews" onClick={() => {
          useWorkbenchStore.getState().selectReview(pendingReviews[0].id);
          onReviewOpened?.();
        }}>
          {zhCN.review.title} <Badge variant="warning">{pendingReviews.length}</Badge>
        </Button>}
        <Button aria-label={previewLabel} title={previewLabel}
          aria-pressed={isPreview} onClick={event => {
            onTogglePreview();
            event.currentTarget.focus({ preventScroll: true });
          }}>
          <PreviewIcon size={16} aria-hidden="true" />
          <span className="vt-topbar-action-text">{previewLabel}</span>
        </Button>
        <IconButton label={zhCN.actions.caseSettings} aria-haspopup="dialog" onClick={event => {
          event.currentTarget.focus({ preventScroll: true });
          onOpenSettings();
        }}>
          <Settings size={16} aria-hidden="true" />
        </IconButton>
        {!isPreview && <WorkspaceAccount account={account} />}
      </div>
    </header>
  );
}
