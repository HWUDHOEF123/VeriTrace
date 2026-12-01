import { useLayoutEffect, useRef, useState } from 'react';
import { ApiError, checkRelationConflicts } from '../../api/client';
import type { Entity, ObjectDeleteTargets } from '../../api/types';
import { matchesMergeSelection, mergeRoots } from '../../engine/entities';
import { zhCN } from '../../i18n/zh-CN';
import { canvasTools as t } from '../../i18n/zh-CN/canvas-tools';
import { manualEntities } from '../../i18n/zh-CN/manual-entities';
import { selectVisibleGraph } from '../../store/selectors/visibleGraph';
import { canEditCase, useWorkbenchStore, type WorkbenchState } from '../../store/workbenchStore';
import type { CanvasCommand } from './command';
import { invalidSelection } from './selection';
import { useVisibilityCommand } from './visibility';

export interface CanvasObjectCommands {
  visibility: CanvasCommand & { restoring: boolean };
  merge: CanvasCommand;
  conflict: CanvasCommand;
  status?: string | null;
  remove: CanvasCommand;
}

export function useCanvasObjectCommands({
  caseId, entityIds, relationIds, entities, canWrite, hasPositions,
  onOpenMergeModal, onOpenDeleteObjects,
}: {
  caseId: string | null;
  entityIds: string[];
  relationIds: string[];
  entities: ReadonlyMap<string, Entity>;
  canWrite: boolean;
  hasPositions: boolean;
  onOpenMergeModal: (ids: string[]) => void;
  onOpenDeleteObjects?: (targets: ObjectDeleteTargets) => void;
}): CanvasObjectCommands | undefined {
  const relations = useWorkbenchStore(state => state.relationsById);
  function selectionOnCanvas(state: WorkbenchState) {
    if (!hasPositions) return false;
    if (!entityIds.length && !relationIds.length) return true;
    // The visibility layer updates at the live cursor while React Flow retains its elements. [F3]
    const graph = selectVisibleGraph(state);
    return entityIds.every(id => graph?.entityVisible.get(id)) &&
      relationIds.every(id => graph?.relationState.get(id)?.visible);
  }
  const onCanvas = useWorkbenchStore(state => !canWrite || selectionOnCanvas(state));
  const { busy: changingVisibility, change: changeVisibility, status: visibilityStatus } = useVisibilityCommand();
  const selectionIssue = canWrite ? (invalidSelection(entityIds, id => entities.has(id)) ??
    invalidSelection(relationIds, id => Object.hasOwn(relations, id)) ??
    (onCanvas ? undefined : t.selectionOffCanvas)) : undefined;
  const singleRelationId = !selectionIssue && relationIds.length === 1 && entityIds.length === 0 ? relationIds[0] : undefined;
  const conflictCheckPending = useRef<{ selectionChanged: boolean } | null>(null);
  const [checkingConflicts, setCheckingConflicts] = useState(false);
  const [conflictStatus, setConflictStatus] = useState<string | null>(null);
  useLayoutEffect(() => {
    setConflictStatus(null);
    return () => {
      if (conflictCheckPending.current) conflictCheckPending.current.selectionChanged = true;
    };
  }, [singleRelationId, caseId, canWrite]);
  if (!canWrite) return undefined;

  const hasSelection = entityIds.length + relationIds.length > 0;
  const restoring = !selectionIssue && hasSelection && entityIds.every(id => entities.get(id)?.hidden === true) &&
    relationIds.every(id => relations[id]?.hidden === true);
  const mergeIssue = selectionIssue ?? (entityIds.length && relationIds.length ? t.mergeDeselectRelations
    : entityIds.length < 2 ? t.mergeHint : !mergeRoots(entityIds, id => entities.get(id)) ? manualEntities.sameTypeOnly : undefined);
  const canMarkConflict = relationIds.length >= 2;

  const selectionIsCurrent = (state: WorkbenchState) =>
    state.selectedEntityIds === entityIds && state.selectedRelationIds === relationIds;

  function currentWrite() {
    const state = useWorkbenchStore.getState();
    const { snapshot } = state;
    if (!snapshot || !canEditCase(state, caseId) || !selectionIsCurrent(state) || !selectionOnCanvas(state) ||
        !entityIds.every(id => state.entityById[id] === entities.get(id)) ||
        !relationIds.every(id => state.relationsById[id] === relations[id])) return;
    return { state, snapshot };
  }

  async function checkConflicts(relationId: string) {
    const current = currentWrite();
    if (!current || conflictCheckPending.current) return;
    const { snapshot } = current;
    const caseId = snapshot.case.id;
    const request = { selectionChanged: false };
    conflictCheckPending.current = request;
    setCheckingConflicts(true);
    setConflictStatus(zhCN.relation.checkingConflicts);
    const report = (message: string) => {
      const state = useWorkbenchStore.getState();
      if (!request.selectionChanged && canEditCase(state, caseId) && selectionIsCurrent(state)) setConflictStatus(message);
    };

    try {
      const result = await checkRelationConflicts(caseId, relationId, { version: snapshot.version });
      const current = useWorkbenchStore.getState();
      const created = result.created_review_ids.length;
      const existing = result.existing_review_ids.length;
      if (created && current.activeCaseId === caseId) {
        await current.refreshSnapshot(true, { targetVersion: result.version });
      }
      const messages = [];
      if (created) messages.push(zhCN.relation.conflictsCreated(created));
      if (existing) messages.push(zhCN.relation.conflictsExisting(existing));
      report(messages.join(' ') || zhCN.relation.noConflictsFound);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'stale_version')) {
        report(zhCN.relation.conflictCheckFailed);
        return;
      }
      const current = useWorkbenchStore.getState();
      if (current.activeCaseId !== caseId) return;
      const version = err.details?.version;
      await current.refreshSnapshot(true, {
        targetVersion: typeof version === 'number' && Number.isSafeInteger(version) ? version : undefined,
      });
      report(zhCN.relation.conflictCheckStale);
    } finally {
      conflictCheckPending.current = null;
      setCheckingConflicts(false);
    }
  }

  return {
    visibility: {
      restoring,
      disabledReason: changingVisibility ? t.visibilitySaving : selectionIssue ?? (hasSelection ? undefined : t.hideHint),
      title: restoring ? t.restoreSelection : t.hideSelection,
      run: async () => {
        const current = currentWrite();
        if (!current) return;
        const { state, snapshot } = current;
        await changeVisibility(snapshot,
          entityIds.filter(id => restoring || !state.entityById[id].hidden),
          relationIds.filter(id => restoring || !state.relationsById[id].hidden),
          !restoring);
      },
    },
    merge: {
      disabledReason: mergeIssue,
      title: t.mergeSelection,
      run: () => {
        const state = currentWrite()?.state;
        if (state && matchesMergeSelection(entityIds, state.selectedEntityIds, state.selectedRelationIds) &&
          mergeRoots(entityIds, id => state.entityById[id])) onOpenMergeModal(entityIds);
      },
    },
    conflict: {
      disabledReason: checkingConflicts ? zhCN.relation.checkingConflicts : selectionIssue ??
        (relationIds.length === 0 ? t.conflictHint : entityIds.length ? t.conflictDeselectEntities : undefined),
      title: canMarkConflict ? t.conflictSelection : t.conflictCheck,
      run: () => {
        if (conflictCheckPending.current) return;
        if (canMarkConflict) {
          currentWrite()?.state.navigateInspector({ kind: 'multi_relation', ids: relationIds });
        } else if (singleRelationId) {
          void checkConflicts(singleRelationId);
        }
      },
    },
    status: conflictStatus ?? (visibilityStatus || null),
    remove: {
      disabledReason: selectionIssue ?? (!onOpenDeleteObjects ? t.deleteUnavailable : hasSelection ? undefined : t.deleteHint),
      title: t.deleteSelection,
      run: () => {
        if (currentWrite()) onOpenDeleteObjects?.({ entity_ids: entityIds, relation_ids: relationIds });
      },
    },
  };
}
