import type { Entity, ObjectDeleteTargets, Relation, Source } from './api/types';
import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Loader2 } from 'lucide-react';
import { AuthGate, type AuthAccount } from './auth/AuthGate';
import { GraphCanvas } from './canvas/GraphCanvas';
import { readCaseRoute } from './cases/caseRoutes';
import { Toast } from './components/ui';
import { zhCN } from './i18n/zh-CN';
import { objectBrowser } from './i18n/zh-CN/object-browser';
import { workspace } from './i18n/zh-CN/workspace';
import { LeftPanel } from './panels/LeftPanel';
import type { RelationCreateOptions } from './panels/RelationCreateDialog';
import { useSidebarWidths } from './panels/useSidebarWidths';
import { ShortcutHelp } from './shell/ShortcutHelp';
import { useShellShortcuts, type ShellShortcutActions } from './shell/shortcuts';
import { useWorkbenchViewport } from './shell/useWorkbenchViewport';
import { selectWorkspaceMode } from './store/selectors/workspaceMode';
import { canEditCase, type InspectionTarget, useWorkbenchStore } from './store/workbenchStore';
import { TimelineSpine } from './timeline/TimelineSpine';

const loadRightToolDock = () => import('./inspector/RightToolDock');
const loadTopBar = () => import('./panels/TopBar');
const RightToolDock = lazy(() => loadRightToolDock().then(module => ({ default: module.RightToolDock })));
const TopBar = lazy(() => loadTopBar().then(module => ({ default: module.TopBar })));
const CaseDirectory = lazy(() => import('./cases/CaseDirectory').then(module => ({ default: module.CaseDirectory })));
const CaseGuide = lazy(() => import('./shell/CaseGuide'));
const AddSourceModal = lazy(() => import('./panels/AddSourceModal').then(module => ({ default: module.AddSourceModal })));
const CaseEditDialog = lazy(() => import('./panels/CaseEditDialog').then(module => ({ default: module.CaseEditDialog })));
const CaseSettingsModal = lazy(() => import('./panels/CaseSettingsModal').then(module => ({ default: module.CaseSettingsModal })));
const EntityEditDialog = lazy(() => import('./panels/EntityEditDialog').then(module => ({ default: module.EntityEditDialog })));
const MergeEntityModal = lazy(() => import('./panels/MergeEntityModal').then(module => ({ default: module.MergeEntityModal })));
const ManualEntityDialog = lazy(() => import('./panels/ManualEntityDialog').then(module => ({ default: module.ManualEntityDialog })));
const RelationCreateDialog = lazy(() => import('./panels/RelationCreateDialog').then(module => ({ default: module.RelationCreateDialog })));
const ObjectDeletionDialog = lazy(() => import('./panels/ObjectDeletionDialog').then(module => ({ default: module.ObjectDeletionDialog })));
const SourceEditDialog = lazy(() => import('./panels/SourceEditDialog').then(module => ({ default: module.SourceEditDialog })));

type EditDialog =
  | { kind: 'settings' }
  | { kind: 'editCase' }
  | { kind: 'merge'; caseId: string; ids: string[] }
  | { kind: 'source'; draftId?: string; importId?: string; reimport?: Source }
  | { kind: 'editSource'; sourceId: string }
  | { kind: 'manualEntity'; id: string }
  | { kind: 'editEntity'; entity: Entity }
  | { kind: 'deleteObjects'; targets: ObjectDeleteTargets }
  | { kind: 'relation'; options?: RelationCreateOptions; editing?: Relation };

function CaseWorkbench({ caseId, navigate, account, shortcutActions }: {
  caseId: string;
  navigate: (path: string) => void;
  account: AuthAccount;
  shortcutActions: RefObject<ShellShortcutActions | null>;
}) {
  const mode = useWorkbenchStore(selectWorkspaceMode);
  const isPreview = mode.kind === 'preview';
  const readOnly = !mode.canWrite;
  const drawer = useWorkbenchViewport();
  const leftPanelOpen = useWorkbenchStore(s => s.leftPanelOpen);
  const rightDockOpen = useWorkbenchStore(s => s.rightPanelOpen || (s.analysisPanelOpen && mode.canAsk));
  const inspectionTarget = useWorkbenchStore(s => s.inspectionTarget);
  const inspectorFocus = useWorkbenchStore(s => s.inspectorFocus);
  const { containerRef, leftSizing, rightSizing } = useSidebarWidths(leftPanelOpen, rightDockOpen, drawer);
  const drawerOpen = drawer && leftPanelOpen && !isPreview;
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const guideEnabled = useWorkbenchStore(s => s.caseGuideEnabled);
  const [guideOpen, setGuideOpen] = useState<boolean | null>(null);
  const guideDismiss = useRef<(() => void) | null>(null);
  const closeGuide = useCallback(() => setGuideOpen(false), []);
  useLayoutEffect(() => {
    // Wait for the workbench container ref before mounting the first tip.
    setGuideOpen(open => !isPreview && (open ?? guideEnabled));
  }, [guideEnabled, isPreview]);
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const toggleTimeline = useCallback(() => setTimelineExpanded(expanded => !expanded), []);
  const collapseTimeline = useCallback(() => setTimelineExpanded(false), []);
  const [reviewFocus, setReviewFocus] = useState(0);
  const [dialog, setDialog] = useState<(EditDialog & { instance: number }) | null>(null);
  const snapshot = useWorkbenchStore(s => dialog?.kind === 'editCase' && s.snapshot?.case.id === caseId ? s.snapshot : null);
  const dialogSequence = useRef(0);
  const editTrigger = useRef<HTMLElement | null>(null);
  const openDialog = useCallback((next: EditDialog) => {
    if (next.kind === 'source') closeGuide();
    const restoreFocus = next.kind === 'settings' || next.kind === 'editCase' || next.kind === 'editEntity' || next.kind === 'editSource' ||
      (next.kind === 'source' && next.reimport) ||
      (next.kind === 'relation' && next.editing);
    editTrigger.current = restoreFocus && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDialog({ ...next, instance: ++dialogSequence.current });
  }, [closeGuide]);
  useLayoutEffect(() => {
    if (dialog?.kind === 'merge' && dialog.caseId !== caseId) {
      setDialog(null);
      return;
    }
    if (dialog) return;
    editTrigger.current?.focus();
    editTrigger.current = null;
  }, [caseId, dialog]);
  const [pendingFocus, setPendingFocus] = useState<InspectionTarget | null>(null);
  // F2: a second inspection replaces the request even when it has the same ID.
  const requestedFocus = pendingFocus ?? inspectorFocus;
  const [handledFocus, setHandledFocus] = useState<InspectionTarget | null>(null);
  const focusTarget = (requestedFocus === inspectionTarget || requestedFocus === inspectorFocus) &&
    handledFocus !== requestedFocus ? requestedFocus : null;
  const browserRef = useRef<HTMLDivElement>(null);
  const pendingSearchFocus = useRef(false);

  const editIsAllowed = useCallback(() => canEditCase(useWorkbenchStore.getState(), caseId), [caseId]);

  const openAddSource = useCallback(() => {
    if (editIsAllowed()) openDialog({ kind: 'source' });
  }, [editIsAllowed, openDialog]);

  const openAddEntity = useCallback(() => {
    if (canEditCase(useWorkbenchStore.getState(), caseId)) {
      openDialog({ kind: 'manualEntity', id: crypto.randomUUID() });
    }
  }, [caseId, openDialog]);

  const openImport = useCallback((importId: string) => {
    if (editIsAllowed()) openDialog({ kind: 'source', importId });
  }, [editIsAllowed, openDialog]);

  const openDraft = useCallback((draftId: string) => {
    if (editIsAllowed()) openDialog({ kind: 'source', draftId });
  }, [editIsAllowed, openDialog]);

  const openMerge = useCallback((ids: string[]) => {
    if (editIsAllowed()) openDialog({ kind: 'merge', caseId, ids });
  }, [caseId, editIsAllowed, openDialog]);

  const openAddRelation = useCallback((options?: RelationCreateOptions) => {
    if (editIsAllowed()) openDialog({ kind: 'relation', options });
  }, [editIsAllowed, openDialog]);

  const editCase = useCallback(() => {
    if (editIsAllowed()) openDialog({ kind: 'editCase' });
  }, [editIsAllowed, openDialog]);

  const editEntity = useCallback((entity: Entity) => {
    if (editIsAllowed()) openDialog({ kind: 'editEntity', entity });
  }, [editIsAllowed, openDialog]);

  const editRelation = useCallback((relation: Relation) => {
    if (editIsAllowed()) openDialog({ kind: 'relation', editing: relation });
  }, [editIsAllowed, openDialog]);

  const editSource = useCallback((sourceId: string) => {
    if (editIsAllowed()) openDialog({ kind: 'editSource', sourceId });
  }, [editIsAllowed, openDialog]);

  const openReimport = useCallback((source: Source) => {
    if (editIsAllowed()) openDialog({ kind: 'source', reimport: source });
  }, [editIsAllowed, openDialog]);

  const openDeleteObjects = useCallback((targets: ObjectDeleteTargets) => {
    if (editIsAllowed()) openDialog({ kind: 'deleteObjects', targets });
  }, [editIsAllowed, openDialog]);

  const queueInspectionFocus = useCallback((id: string) => {
    const target = useWorkbenchStore.getState().inspectionTarget;
    if (target?.id === id) setPendingFocus(target);
  }, []);

  const clearFocus = useCallback(() => {
    setHandledFocus(focusTarget);
    setPendingFocus((current) => current === focusTarget ? null : current);
  }, [focusTarget]);

  useEffect(() => {
    if (pendingFocus && !focusTarget) {
      setPendingFocus((current) => current === pendingFocus ? null : current);
    }
  }, [pendingFocus, focusTarget]);

  const focusBrowser = useCallback(() => {
    const input = browserRef.current?.querySelector<HTMLInputElement>('input[type="search"]');
    if (input) {
      input.focus();
      input.select();
    }
  }, []);

  useLayoutEffect(() => {
    if (!isPreview && leftPanelOpen && pendingSearchFocus.current) {
      pendingSearchFocus.current = false;
      focusBrowser();
    }
  }, [isPreview, leftPanelOpen, focusBrowser]);

  const drawerWasOpen = useRef(false);
  useLayoutEffect(() => {
    const open = drawerOpen && useWorkbenchStore.getState().leftPanelOpen;
    if (open && !drawerWasOpen.current) focusBrowser();
    if (!open && drawerWasOpen.current && drawer && !isPreview) {
      browserRef.current?.querySelector<HTMLButtonElement>('.vt-sidebar-toggle')?.focus({ preventScroll: true });
    }
    drawerWasOpen.current = open;
  }, [drawerOpen, drawer, isPreview, focusBrowser]);

  const dismissDrawer = useCallback(() => {
    if (!drawerOpen || dialog) return false;
    useWorkbenchStore.getState().toggleLeftPanel();
    return true;
  }, [drawerOpen, dialog]);

  useEffect(() => {
    if (!drawerOpen) return;
    function dismissOutside(event: PointerEvent) {
      if (!(event.target instanceof Node) || browserRef.current?.contains(event.target) ||
          (event.target instanceof Element && event.target.closest('[data-case-guide]')) ||
          document.querySelector('dialog[open]')) return;
      if (dismissDrawer() && event.target instanceof Element &&
          event.target.matches('.vt-sidebar-drawer-backdrop')) event.preventDefault();
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [drawerOpen, dismissDrawer]);

  useLayoutEffect(() => {
    shortcutActions.current = {
      caseId,
      showHelp: () => setShortcutHelpOpen(true),
      toggleTimeline,
      focusSearch: () => {
        const state = useWorkbenchStore.getState();
        if (state.leftPanelOpen) focusBrowser();
        else {
          pendingSearchFocus.current = true;
          state.toggleLeftPanel();
        }
      },
      dismissDrawer,
      dismissGuide: () => {
        if (!guideDismiss.current) return false;
        const guideHasFocus = Boolean(document.activeElement?.closest('[data-case-guide]'));
        guideDismiss.current();
        return guideHasFocus;
      },
    };
    return () => { shortcutActions.current = null; };
  }, [caseId, shortcutActions, dismissDrawer, focusBrowser, toggleTimeline]);

  const togglePreview = () => {
    const state = useWorkbenchStore.getState();
    if (state.activeCaseId !== caseId) return;
    editTrigger.current = null;
    setDialog(null);
    state.setPreview(selectWorkspaceMode(state).kind !== 'preview');
  };

  const openSettings = () => {
    const state = useWorkbenchStore.getState();
    if (state.activeCaseId === caseId) openDialog({ kind: 'settings' });
  };

  const closeDialog = useCallback(() => setDialog(current => current === dialog ? null : current), [dialog]);
  const editDialog = readOnly ? null : dialog;
  const sourceDialog = editDialog?.kind === 'source' ? editDialog : null;

  return (
    <>
      <TopBar navigate={navigate} account={account}
        onOpenSettings={openSettings} onTogglePreview={togglePreview}
        onReviewOpened={() => setReviewFocus(value => value + 1)} />
      <main ref={containerRef} className="relative flex min-h-0 flex-1 overflow-hidden"
        onClickCapture={guideOpen ? (event) => {
          if (event.target instanceof Element && event.target.closest('[data-guide-target="add"]')) closeGuide();
        } : undefined}>
        {drawerOpen && <div className="vt-sidebar-drawer-backdrop" aria-hidden="true" />}
        <div ref={browserRef} data-drawer={drawer} data-open={drawerOpen} hidden={isPreview}
          className="vt-sidebar-frame">
          <LeftPanel
            onOpenImport={openImport}
            onOpenDraft={openDraft}
            onJumpToEntity={queueInspectionFocus}
            onJumpToRelation={queueInspectionFocus}
            readOnly={readOnly}
            sizing={leftSizing}
          />
        </div>
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <GraphCanvas
            stageRef={stageRef}
            onOpenMergeModal={openMerge}
            onOpenAddSource={openAddSource}
            onOpenAddEntity={openAddEntity}
            onOpenAddRelation={openAddRelation}
            onOpenDeleteObjects={openDeleteObjects}
            focusInspection={focusTarget}
            onFocusHandled={clearFocus}
            onFocusRelationHandled={clearFocus}
            readOnly={readOnly}
          />
          <TimelineSpine stageRef={stageRef} inPreview={isPreview} expanded={timelineExpanded}
            onToggle={toggleTimeline} onCollapse={collapseTimeline} />
        </div>
        <RightToolDock caseId={caseId} sizing={rightSizing} detailFocusRequest={reviewFocus}
          inspectorProps={{
            onOpenImport: openImport,
            onEditCase: editCase,
            onEditEntity: editEntity,
            onEditRelation: editRelation,
            onEditSource: editSource,
            onReimportSource: openReimport,
            readOnly,
          }}
        />
        {guideOpen && !isPreview && (
          <Suspense fallback={null}>
            <CaseGuide ref={guideDismiss} containerRef={containerRef} onClose={closeGuide}
              canImport={mode.canImport} canEditLayout={mode.canEditLayout} canAsk={mode.canAsk} />
          </Suspense>
        )}
      </main>
      <ShortcutHelp open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} />
      {dialog && (
        <Suspense key={dialog.instance} fallback={null}>
          {sourceDialog && <AddSourceModal open onClose={closeDialog}
            initialImportId={sourceDialog.importId} initialDraftId={sourceDialog.draftId} reimport={sourceDialog.reimport} />}
          {dialog.kind === 'settings' && <CaseSettingsModal open onClose={closeDialog} />}
          {editDialog?.kind === 'merge' && editDialog.caseId === caseId &&
            <MergeEntityModal caseId={caseId} entityIds={editDialog.ids} onClose={closeDialog} />}
          {editDialog?.kind === 'manualEntity' && <ManualEntityDialog caseId={caseId} id={editDialog.id} onClose={closeDialog} />}
          {editDialog?.kind === 'editCase' && snapshot && <CaseEditDialog snapshot={snapshot} onClose={closeDialog} />}
          {editDialog?.kind === 'editEntity' && <EntityEditDialog caseId={caseId} entity={editDialog.entity} onClose={closeDialog} />}
          {editDialog?.kind === 'editSource' && <SourceEditDialog caseId={caseId} sourceId={editDialog.sourceId} onClose={closeDialog} />}
          {editDialog?.kind === 'relation' && <RelationCreateDialog caseId={caseId}
            options={editDialog.options} editing={editDialog.editing} onClose={closeDialog} />}
          {editDialog?.kind === 'deleteObjects' && <ObjectDeletionDialog caseId={caseId} targets={editDialog.targets} onClose={closeDialog} />}
        </Suspense>
      )}
    </>
  );
}

function RouteState({
  message,
  navigate,
  directoryTitle,
  onRetry,
  loading = false,
  children,
}: {
  message: string;
  navigate: (path: string) => void;
  directoryTitle: string;
  onRetry?: () => void;
  loading?: boolean;
  children?: ReactNode;
}) {
  return (
    <main className="vt-route-state" data-testid={loading ? 'workbench-loading' : undefined}>
      <div className="vt-route-message">
        <div className="grid justify-items-center gap-2" role={loading ? 'status' : 'alert'}>
          {loading && <Loader2 size={20} className="motion-safe:animate-spin text-[var(--vt-accent)]" aria-hidden="true" />}
          <h1 className="text-base font-semibold">{message}</h1>
        </div>
        {children}
        {!loading && (
          <div className="flex justify-center gap-2">
            <a href="/cases" className="vt-button" onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              navigate('/cases');
            }}>{directoryTitle}</a>
            {onRetry && <button className="vt-button vt-button-primary" type="button" onClick={onRetry}>{workspace.retry}</button>}
          </div>
        )}
      </div>
    </main>
  );
}

class CaseErrorBoundary extends Component<{
  navigate: (path: string) => void;
  directoryTitle: string;
  children: ReactNode;
}> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { children, navigate, directoryTitle } = this.props;
    return this.state.failed ? (
      <RouteState message={workspace.caseLoadError} navigate={navigate} directoryTitle={directoryTitle}
        onRetry={() => this.setState({ failed: false })} />
    ) : children;
  }
}

function SnapshotRecoverySources({ sources }: { sources: Source[] }) {
  const resumeSource = useWorkbenchStore(s => s.resumeSource);
  const [resuming, setResuming] = useState(false);
  const resumable = sources.filter(source => source.status === 'failed' || source.status === 'partial');
  if (!resumable.length) return null;
  return (
    <ul className="max-h-[50dvh] space-y-2 overflow-auto" aria-label={workspace.snapshotRecoverySources}>
      {resumable.map(source => (
        <li key={source.id} className="flex items-center justify-between gap-3">
          <span className="min-w-0 break-words">{source.title}</span>
          <button type="button" className="vt-button shrink-0" disabled={resuming}
            onClick={async () => {
              setResuming(true);
              try { await resumeSource(source.id); }
              finally { setResuming(false); }
            }}>{objectBrowser.resumeSource}</button>
        </li>
      ))}
    </ul>
  );
}

function WorkspaceApp({ account }: { account: AuthAccount }) {
  const workbenchStyle = useWorkbenchStore((s) => s.workbenchStyle);
  const workbenchTheme = useWorkbenchStore((s) => s.workbenchTheme);
  useLayoutEffect(() => {
    const html = document.documentElement;
    html.dataset.workbenchStyle = workbenchStyle;
    html.dataset.workbenchTheme = workbenchTheme;
    html.style.colorScheme = workbenchTheme;
    return () => {
      delete html.dataset.workbenchStyle;
      delete html.dataset.workbenchTheme;
      html.style.removeProperty('color-scheme');
    };
  }, [workbenchStyle, workbenchTheme]);
  const cases = useWorkbenchStore((s) => s.cases);
  const snapshotCaseId = useWorkbenchStore((s) => s.snapshot?.case.id);
  const activeCaseId = useWorkbenchStore((s) => s.activeCaseId);
  const metadataStatus = useWorkbenchStore((s) => s.metadataStatus);
  const caseNotFound = useWorkbenchStore((s) => s.caseNotFound);
  const caseError = useWorkbenchStore((s) => s.error);
  const recoverySources = useWorkbenchStore((s) => s.snapshotRecoverySources);
  const modeKind = useWorkbenchStore(s => selectWorkspaceMode(s).kind);
  const toasts = useWorkbenchStore((s) => s.toasts);
  const dismissToast = useWorkbenchStore((s) => s.dismissToast);
  const bootstrap = useWorkbenchStore((s) => s.bootstrap);
  const selectCase = useWorkbenchStore((s) => s.selectCase);
  const refreshSnapshot = useWorkbenchStore((s) => s.refreshSnapshot);
  const refreshSources = useWorkbenchStore((s) => s.refreshSources);
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const route = readCaseRoute(pathname);
  const requestedCaseId = route.kind === 'case' ? route.caseId : null;
  const requestedCase = cases.find(entry => entry.id === requestedCaseId);
  const requestedCaseExists = Boolean(requestedCase);
  const canOpenRequestedCase = requestedCaseExists && !requestedCase?.deletion_pending;
  const directoryTitle = account.user ? workspace.privateDirectory : workspace.directory;

  const navigate = useCallback((path: string) => {
    if (path !== window.location.pathname) window.history.pushState(null, '', path);
    setPathname(path);
  }, []);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    void bootstrap({ health: account.health });
    return () => window.removeEventListener('popstate', onPopState);
  }, [account.health, bootstrap]);

  useLayoutEffect(() => {
    if (metadataStatus !== 'ready') return;
    const target = canOpenRequestedCase ? requestedCaseId : null;
    if (target !== null) {
      // Start loading the tools alongside the snapshot so the canvas and review controls mount together.
      void loadRightToolDock().catch(() => {});
      void loadTopBar().catch(() => {});
    }
    if (target !== useWorkbenchStore.getState().activeCaseId) void selectCase(target);
  }, [metadataStatus, canOpenRequestedCase, requestedCaseId, selectCase]);

  const shortcutActions = useRef<ShellShortcutActions>(null);
  useShellShortcuts(shortcutActions, route.kind === 'directory');

  const routeStateProps = { navigate, directoryTitle };
  const routeLoading = <RouteState {...routeStateProps} message={zhCN.app.loading} loading />;
  let content;
  if (route.kind === 'invalid') {
    content = <RouteState {...routeStateProps} message={workspace.pageNotFound} />;
  } else if (metadataStatus === 'error') {
    content = <RouteState {...routeStateProps} message={workspace.directoryError} onRetry={() => void bootstrap({ health: account.health })} />;
  } else if (metadataStatus !== 'ready') {
    content = routeLoading;
  } else if (route.kind === 'directory') {
    content = <Suspense fallback={routeLoading}><CaseDirectory navigate={navigate} account={account} /></Suspense>;
  } else if (requestedCase?.deletion_pending) {
    content = <RouteState {...routeStateProps} message={workspace.caseDeletionPending} />;
  } else if (!requestedCaseExists || (activeCaseId === route.caseId && caseNotFound)) {
    content = <RouteState {...routeStateProps} message={workspace.caseNotFound} />;
  } else if (snapshotCaseId === route.caseId) {
    content = (
      <CaseErrorBoundary key={route.caseId} {...routeStateProps}>
        <Suspense fallback={routeLoading}>
          <CaseWorkbench caseId={route.caseId} navigate={navigate} account={account} shortcutActions={shortcutActions} />
        </Suspense>
      </CaseErrorBoundary>
    );
  } else if (activeCaseId === route.caseId && recoverySources !== null) {
    content = (
      <RouteState {...routeStateProps} message={workspace.snapshotBusy} onRetry={() => {
        void refreshSnapshot(true);
        void refreshSources({ coalesce: true });
      }}>
        {modeKind === 'live' && requestedCase && !requestedCase.read_only && !requestedCase.is_sample &&
          <SnapshotRecoverySources key={route.caseId} sources={recoverySources} />}
      </RouteState>
    );
  } else if (activeCaseId === route.caseId && caseError) {
    content = <RouteState {...routeStateProps} message={workspace.caseLoadError} onRetry={() => void selectCase(route.caseId)} />;
  } else {
    content = routeLoading;
  }

  return (
    <div
      data-testid="workbench-root"
      data-workbench-style={workbenchStyle}
      data-workbench-theme={workbenchTheme}
      className="vt-workspace flex h-dvh w-full flex-col overflow-hidden"
    >
      {content}
      {toasts.length > 0 && <Toast toasts={toasts} onDismiss={dismissToast} />}
    </div>
  );
}

function AccountWorkspace({ user, signOut, health }: AuthAccount) {
  const resetSession = useWorkbenchStore((s) => s.resetSession);
  const accountId = user?.id ?? null;
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    resetSession(accountId);
    setReady(true);
    return () => resetSession();
  }, [accountId, resetSession]);

  const handleSignOut = useCallback(async () => {
    if (!signOut) return;
    resetSession();
    await signOut();
  }, [resetSession, signOut]);

  if (!ready) return null;
  return <WorkspaceApp account={{ user, signOut: signOut ? handleSignOut : null, health }} />;
}

export function App() {
  return (
    <AuthGate>
      {(account) => <AccountWorkspace key={account.user?.id ?? 'open'} {...account} />}
    </AuthGate>
  );
}

export default App;
