import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { useShallow } from 'zustand/react/shallow';
import type { CardSizes } from '../../engine/layout';
import { canvasTools as t } from '../../i18n/zh-CN/canvas-tools';
import { useRegisterShortcutHandlers } from '../../shell/shortcuts';
import { canvasAnalysisSelectionIds, useWorkbenchStore } from '../../store/workbenchStore';
import type { CanvasMode } from '../CanvasStage';
import type { GraphCanvasProps } from '../GraphCanvas';
import { runCommand } from '../commands/command';
import { useCanvasObjectCommands } from '../commands/objects';
import { pathCommand } from '../commands/path';
import { selectionCommands } from '../commands/selection';
import type { useCanvasDrag } from '../hooks/useCanvasDrag';
import type { useCanvasModel } from '../hooks/useCanvasModel';
import type { useCanvasSelection } from '../hooks/useCanvasSelection';
import type { LayoutKind } from '../layoutRequest';
import type { useCanvasCamera } from '../useCanvasCamera';
import { useOneClickLayout } from '../useCanvasLayout';
import { motionDuration } from '../viewport';
import { useCanvasPopup } from './CanvasPopup';
import type { CanvasToolbarProps } from './CanvasToolbar';

export function useCanvasTools({
  model, drag, camera, selection, canWrite, canEditLayout, layoutDraftOnly, inPreview, qaAllowed,
  onOpenMergeModal, onOpenDeleteObjects, onOpenAddSource, onOpenAddEntity, onOpenAddRelation,
}: Pick<GraphCanvasProps, 'onOpenMergeModal' | 'onOpenDeleteObjects' | 'onOpenAddSource' | 'onOpenAddEntity' | 'onOpenAddRelation'> & {
  model: ReturnType<typeof useCanvasModel>;
  drag: ReturnType<typeof useCanvasDrag>;
  camera: ReturnType<typeof useCanvasCamera>;
  selection: ReturnType<typeof useCanvasSelection>;
  canWrite: boolean;
  canEditLayout: boolean;
  layoutDraftOnly: boolean;
  inPreview: boolean;
  qaAllowed: boolean;
}) {
  const {
    snapshot, activeCaseId, base, hasPositions, edges, committedNodes, focusAnchor, visibility,
    entityById, selectedEntityIds, selectedRelationIds, visibleEntityIds, visibleRelationIds,
  } = model;
  const { dragging, cancelDrag, dragIsActive } = drag;
  const { fit, fitSelection, cancel: cancelCamera, capture: captureCamera } = camera;
  const { clear, interaction } = selection;
  const { zoomIn, zoomOut } = useReactFlow();
  const [canvasMode, setCanvasMode] = useState<CanvasMode>('pan');
  const popup = useCanvasPopup();
  const { close: closePopup } = popup;
  const cardSizes = useRef<CardSizes>(undefined);
  const onCardSizes = useCallback((sizes: CardSizes) => { cardSizes.current = sizes; }, []);
  const layoutNodes = useMemo(() => committedNodes.filter(node => !node.data.faded), [committedNodes]);
  const layoutEdges = useMemo(() => edges.filter(edge => !edge.data?.faded), [edges]);
  const focusEntityIds = useMemo(() => visibleEntityIds.filter(id => !visibility?.hiddenEntities.has(id) ||
    visibility.pathEntityIds?.has(id)), [visibleEntityIds, visibility]);
  const { run: applyLayout, pending, status: calculation, cancel: cancelLayout } =
    useOneClickLayout({ snapshot, nodes: layoutNodes, edges: layoutEdges, base, canEditLayout, layoutDraftOnly, focusAnchor });
  const runLayout = useCallback((kind: LayoutKind) => {
    if (dragIsActive()) return;
    const cameraIsCurrent = captureCamera();
    applyLayout(kind, cardSizes.current, (isCurrent) => {
      if (cameraIsCurrent()) void fit({ duration: 0, defer: true, isCurrent });
    });
  }, [applyLayout, captureCamera, dragIsActive, fit]);

  const previousMode = useRef({ canWrite, canEditLayout, inPreview });
  useLayoutEffect(() => closePopup(false), [activeCaseId, inPreview, closePopup]);
  useLayoutEffect(() => {
    const previous = previousMode.current;
    if (previous.canWrite === canWrite && previous.canEditLayout === canEditLayout && previous.inPreview === inPreview) return;
    previousMode.current = { canWrite, canEditLayout, inPreview };
    closePopup(false);
    cancelLayout();
    cancelDrag();
    cancelCamera();
    if (inPreview && !previous.inPreview) interaction.clear();
  }, [canWrite, canEditLayout, inPreview, interaction, closePopup, cancelLayout, cancelDrag, cancelCamera]);

  const pan = useMemo(() => ({ run: () => setCanvasMode('pan') }), []);
  const select = useMemo(() => ({ run: () => setCanvasMode('select') }), []);
  const caseId = snapshot?.case.id === activeCaseId ? activeCaseId : null;
  const path = useMemo(() => pathCommand(caseId, selectedEntityIds, entityById), [caseId, selectedEntityIds, entityById]);
  const analysisSelectionIds = useWorkbenchStore(useShallow(canvasAnalysisSelectionIds));
  const commands = useMemo(() => selectionCommands({ objectIds: analysisSelectionIds, qaAllowed }), [analysisSelectionIds, qaAllowed]);
  const objects = useCanvasObjectCommands({
    caseId, entityIds: selectedEntityIds, relationIds: selectedRelationIds,
    entities: entityById, canWrite, hasPositions, onOpenMergeModal, onOpenDeleteObjects,
  });
  const [from, to] = selectedEntityIds;
  const useEndpoints = visibleEntityIds.length === 2 && selectedEntityIds.length === 2 && from !== to;
  const add = useMemo(() => canWrite && (onOpenAddSource || onOpenAddEntity || onOpenAddRelation) ? {
    source: onOpenAddSource && { run: onOpenAddSource },
    entity: onOpenAddEntity && { run: onOpenAddEntity },
    relation: onOpenAddRelation && { run: () => onOpenAddRelation(useEndpoints ? { initialEndpoints: [from, to] } : undefined) },
  } : undefined, [canWrite, onOpenAddSource, onOpenAddEntity, onOpenAddRelation, useEndpoints, from, to]);
  const [spacePan, setSpacePan] = useState(false);
  useLayoutEffect(() => { if (inPreview) setSpacePan(false); }, [inPreview]);
  useEffect(() => {
    const release = () => setSpacePan(false);
    const keyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space' || event.key === ' ') release();
    };
    window.addEventListener('keyup', keyUp);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keyup', keyUp);
      window.removeEventListener('blur', release);
    };
  }, []);
  useRegisterShortcutHandlers(snapshot?.case.id ?? null, {
    p: () => !popup.open && runCommand(path),
    q: () => {
      if (popup.open || !qaAllowed) return false;
      const state = useWorkbenchStore.getState();
      state.openAnalysis(state.analysisPanelOpen ? undefined : canvasAnalysisSelectionIds(state));
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('#analysis-panel textarea')?.focus());
      return true;
    },
    h: () => !popup.open && runCommand(pan),
    v: () => !popup.open && runCommand(select),
    ' ': () => {
      if (popup.open) return false;
      setSpacePan(true);
      return true;
    },
    dismiss: () => {
      if (!popup.open) return cancelDrag() || cancelLayout();
      closePopup();
      return true;
    },
    clear,
  });

  const layoutSaveStatus = useWorkbenchStore(s => s.layoutSaveStatus);
  const canUndoLayout = useWorkbenchStore(s => s.canUndoLayout);
  const layoutDisabled = !layoutNodes.length || !base || dragging;
  const layeredDisabled = !layoutEdges.some(({ source, target }) =>
    source !== target && visibility?.entityVisible.get(source) && visibility.entityVisible.get(target));
  const layout = useMemo<CanvasToolbarProps['layout']>(() => canEditLayout ? {
    disabled: layoutDisabled, calculation,
    grouped: { run: () => runLayout('grouped') },
    focus: { run: () => runLayout('focus'), disabled: !focusAnchor, title: focusAnchor ? t.focus : t.focusHint },
    layered: { run: () => runLayout('layered'), disabled: layeredDisabled },
    types: { run: () => runLayout('types') },
    chronological: { run: () => runLayout('chronological') },
    compact: { run: () => runLayout('compact'), disabled: layoutNodes.length < 2 },
    undo: snapshot?.entities.length && canUndoLayout ? {
      run: () => {
        cancelDrag();
        cancelLayout();
        void useWorkbenchStore.getState().undoRelayout();
      },
    } : undefined,
    retry: canWrite && (layoutSaveStatus === 'failed' || layoutSaveStatus === 'conflict')
      ? { run: () => { void useWorkbenchStore.getState().retryLayoutSave(); } } : undefined,
    status: canWrite ? layoutSaveStatus : 'idle',
  } : undefined, [canEditLayout, layoutDisabled, layoutNodes.length, calculation, runLayout, focusAnchor, layeredDisabled,
    snapshot?.entities.length, canUndoLayout, cancelDrag, cancelLayout, canWrite, layoutSaveStatus]);
  const selectionTools = useMemo<CanvasToolbarProps['selection']>(() => ({
    entities: selectedEntityIds.length, relations: selectedRelationIds.length,
    commands, clear: { run: clear },
    focus: { disabled: !focusEntityIds.length && !visibleRelationIds.length,
      run: () => { void fitSelection(focusEntityIds, visibleRelationIds); } },
  }), [selectedEntityIds.length, selectedRelationIds.length, commands, clear, focusEntityIds, visibleRelationIds, fitSelection]);
  const cameraTools = useMemo(() => ({
    fit: { run: () => { void fit(); }, disabled: layoutNodes.length === 0 },
    zoomIn: { run: () => { cancelCamera(); void zoomIn({ duration: motionDuration(160) }); } },
    zoomOut: { run: () => { cancelCamera(); void zoomOut({ duration: motionDuration(160) }); } },
  }), [fit, layoutNodes.length, cancelCamera, zoomIn, zoomOut]);
  const effectiveMode = inPreview || spacePan ? 'pan' : canvasMode;
  const toolbar: CanvasToolbarProps = {
    popup, mode: effectiveMode, pan, select, ...cameraTools, add, objects, path, layout, selection: selectionTools,
    filterRelations: caseId && snapshot ? snapshot.relations : null,
  };
  return { toolbar, onCardSizes, pending, effectiveMode,
    canDrag: (canWrite || layoutDraftOnly) && canEditLayout && !pending && (!spacePan || dragging) };
}
