import { ChevronLeft, ChevronRight, Crosshair } from 'lucide-react';
import { getEntityDisplayName, type Snapshot } from '../../api/types';
import { inspector as copy } from '../../i18n/zh-CN/inspector';
import { offCanvasReason } from '../../store/derive/inspectorNav';
import { canFocusEntity, selectVisibleGraph } from '../../store/selectors/visibleGraph';
import {
  findInspectorStepIndex, useWorkbenchStore,
  type InspectionTarget, type InspectorNavEntry, type WorkbenchState,
} from '../../store/workbenchStore';
import { relationLabel } from '../relationDisplay';
import { useVisibilityChange } from '../VisibilityControls';
import { AlertStrip } from './AlertStrip';

function entryName(s: WorkbenchState, entry: InspectorNavEntry) {
  const entityName = (id: string) => s.entityById[id] ? getEntityDisplayName(s.entityById[id]) : id;
  const relationName = (id: string) => s.relationsById[id] ? relationLabel(s.relationsById[id]) : id;
  switch (entry.kind) {
    case 'case': return s.snapshot?.case.name ?? copy.context.case;
    case 'entity': return entityName(entry.id);
    case 'relation': return relationName(entry.id);
    case 'source': return s.sourceById[entry.id]?.title ?? entry.id;
    case 'review': return s.reviewsById[entry.id]?.reason || copy.context.review;
    case 'path': return [entry.query.fromId, entry.query.toId].filter(Boolean).map(entityName).join(' → ') || copy.context.path;
    case 'multi_entity': return entry.ids.map(entityName).join('、');
    case 'multi_relation': return entry.ids.map(relationName).join('、');
    case 'mixed_selection': return [...entry.entityIds.map(entityName), ...entry.relationIds.map(relationName)].join('、');
  }
}

function historyTitle(s: WorkbenchState, direction: 'back' | 'forward') {
  const stack = direction === 'back' ? s.inspectorHistoryBack : s.inspectorHistoryForward;
  const entry = stack[findInspectorStepIndex(s, direction)];
  return entry && entryName(s, entry);
}

export function InspectorNavStrip({ entry, busy }: { entry: InspectorNavEntry; busy: boolean }) {
  const back = useWorkbenchStore(s => historyTitle(s, 'back'));
  const forward = useWorkbenchStore(s => historyTitle(s, 'forward'));
  const target = entry.kind === 'entity' || entry.kind === 'relation' ? entry : null;
  const canLocate = useWorkbenchStore(s => {
    if (!target) return false;
    const graph = selectVisibleGraph(s);
    if (target.kind === 'entity') return canFocusEntity(graph, target.id);
    const relation = graph?.relationState.get(target.id);
    return relation?.visible === true && !relation.faded;
  });
  const { stepInspector, navigateInspector } = useWorkbenchStore.getState();
  return <div className="vt-insp-header-nav" role="group" aria-label={copy.navigation}>
    {back !== undefined && <button type="button" className="vt-insp-btn-ghost" disabled={busy}
      aria-label={copy.back} title={back} onClick={() => stepInspector('back')}>
      <ChevronLeft size={12} aria-hidden="true" /><span>{copy.back}</span>
    </button>}
    {forward !== undefined && <button type="button" className="vt-insp-btn-ghost" disabled={busy}
      aria-label={copy.forward} title={forward} onClick={() => stepInspector('forward')}>
      <span>{copy.forward}</span><ChevronRight size={12} aria-hidden="true" />
    </button>}
    {target && canLocate && <button type="button" className="vt-insp-btn-ghost" aria-label={copy.focusShort}
      title={copy.focus} onClick={() => navigateInspector(target)}>
      <Crosshair size={12} aria-hidden="true" /><span>{copy.focusShort}</span>
    </button>}
  </div>;
}

export function OffCanvasNotice({ target, snapshot, readOnly }: {
  target: InspectionTarget; snapshot: Snapshot; readOnly: boolean;
}) {
  const graph = useWorkbenchStore(selectVisibleGraph);
  const { change, busy, status } = useVisibilityChange(snapshot);
  const state = useWorkbenchStore.getState();
  const reason = offCanvasReason(state, target, graph);
  if (!reason) return null;
  let action;
  if (reason.kind === 'time') {
    action = <button className="vt-insp-btn-subtle" type="button" onClick={() => state.jumpToAsOfTs(reason.start)}>
      {copy.offCanvas.jump}</button>;
  } else if (reason.kind === 'filtered' && reason.entityIds.length) {
    action = <button className="vt-insp-btn-subtle" type="button" onClick={() =>
      state.setManuallyRevealedEntityIds(new Set([...state.manuallyRevealedEntityIds, ...reason.entityIds]))}>
      {copy.offCanvas.reveal}</button>;
  } else if (reason.kind === 'hidden' && !readOnly) {
    action = <button className="vt-insp-btn-subtle" type="button" disabled={busy}
      onClick={() => void change(reason.entities, reason.relations, false)}>{copy.offCanvas.restore}</button>;
  }
  return <AlertStrip action={action}>{copy.offCanvas[reason.kind]}{status && <p>{status}</p>}</AlertStrip>;
}
