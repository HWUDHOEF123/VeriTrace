import { useEffect, useMemo, useRef, useState } from 'react';
import type { DecisionResult, Relation, Snapshot } from '../api/types';
import { zhCN } from '../i18n/zh-CN';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { inspectorEntryExists, useWorkbenchStore, type InspectorNavEntry } from '../store/workbenchStore';
import { InspectorCard, InspectorLink } from '../inspector/InspectorCard';
import { reviewCopy } from '../i18n/zh-CN/review';
import { RelationDetailView } from '../inspector/RelationDetailView';
import { RelationComparison, ReviewDetailView, type ReviewSubmit } from '../inspector/ReviewDetailView';
import { ReviewQueue, reviewEntries, type ReviewEntry } from '../inspector/ReviewQueue';

const sameReview = (a: { id: string } | null, b: { id: string } | null) => a?.id === b?.id;

export function useReviewWorkspace(snapshot: Snapshot | null, entry: InspectorNavEntry, writesDisabled: boolean) {
  const back = useWorkbenchStore(s => s.inspectorHistoryBack);
  const reviewsById = useWorkbenchStore(s => s.reviewsById);
  const store = useWorkbenchStore.getState;
  const { navigateInspector } = store();
  const [reviewBusy, setReviewBusy] = useState(false);
  const busy = useRef(false);
  const claimedUndos = useRef(new Set<string>());
  const [completedUndo, setCompletedUndo] = useState<string | null>(null);
  const [processed, setProcessed] = useState<{ caseId: string; ids: ReadonlySet<string> }>();
  const reviewCursor = useRef<{ entry: ReviewEntry; index: number; back: typeof back } | null>(null);
  const review = useMemo(() => reviewEntries(snapshot?.reviews ?? []), [snapshot?.reviews]);
  const activeReview = entry.kind === 'review' ? entry : null;
  const activeQueueEntry = activeReview ? reviewsById[activeReview.id] : undefined;
  const navigateReview = (item: ReviewEntry) => {
    navigateInspector({ kind: 'review', id: item.id });
  };

  useEffect(() => {
    const previous = reviewCursor.current;
    if (activeQueueEntry) {
      reviewCursor.current = { entry: activeQueueEntry, index: review.pending.indexOf(activeQueueEntry), back };
    } else if (previous && !busy.current) {
      reviewCursor.current = null;
      // A revision may remove the focused object. A deliberate navigation changes the history.
      const current = store();
      if (current.rightPanelOpen && previous.back === back && !inspectorEntryExists(current, { kind: 'review', id: previous.entry.id })) {
        const fallback = review.pending[Math.min(Math.max(0, previous.index), review.pending.length - 1)];
        if (fallback) navigateInspector({ kind: 'review', id: fallback.id });
      }
    }
  }, [activeQueueEntry, review.pending, back, navigateInspector, reviewBusy, store]);

  const submitReview: ReviewSubmit = async action => {
    if (busy.current || writesDisabled) return false;
    busy.current = true;
    setReviewBusy(true);
    try {
      const completed = await action();
      const current = store();
      if (!completed || !snapshot || current.snapshot?.case.id !== snapshot.case.id || !activeReview) return completed;
      const updated = reviewEntries(current.snapshot.reviews).pending;
      if (review.pending.some(item => sameReview(item, activeReview)) &&
        !updated.some(item => sameReview(item, activeReview))) {
        const caseId = snapshot.case.id;
        setProcessed(previous => ({ caseId,
          ids: new Set([...(previous?.caseId === caseId ? previous.ids : []), activeReview.id]),
        }));
        if (!current.rightPanelOpen || current.inspectorHistoryBack !== back) return completed;
        const index = review.pending.findIndex(item => sameReview(item, activeReview));
        const following = [...review.pending.slice(index + 1), ...review.pending.slice(0, index)];
        const next = following.find(item => updated.some(candidate => sameReview(candidate, item))) ?? updated[0];
        if (next) navigateReview(next);
      }
      return completed;
    } finally {
      busy.current = false;
      setReviewBusy(false);
    }
  };

  const undoReview = async (id: string) => {
    const current = store();
    if (!snapshot || current.activeCaseId !== snapshot.case.id || claimedUndos.current.has(id) ||
      current.decisions.some(decision => decision.id === id && !decision.undo.eligible)) return false;
    claimedUndos.current.add(id);
    let done = false;
    try {
      done = await current.undoDecision(id);
      if (done) setCompletedUndo(id);
      return done;
    } finally {
      if (!done) claimedUndos.current.delete(id);
    }
  };

  const notifyAdjudication = ({ decision_id }: DecisionResult, priorToasts: ReadonlySet<string>) => {
    if (!decision_id || store().activeCaseId !== snapshot?.case.id) return;
    const current = store();
    const generic = [...current.toasts].reverse().find(toast => !priorToasts.has(toast.id) &&
      toast.level === 'success' && toast.text === reviewCopy.saved && !toast.action);
    if (generic) current.dismissToast(generic.id);
    current.pushToast({ level: 'success', text: reviewCopy.saved, action: {
      label: reviewCopy.undo,
      run: () => undoReview(decision_id),
    } });
  };

  const processedCount = processed && processed.caseId === snapshot?.case.id
    ? review.history.filter(item => processed.ids.has(item.id)).length : 0;
  return { reviewBusy, submitReview, undoReview, completedUndo, notifyAdjudication,
    queue: <ReviewQueue {...review} overview={!activeReview} active={activeQueueEntry ?? null}
      select={navigateReview} busy={reviewBusy} processedCount={processedCount} />,
  };
}

export function ReviewWorkspace({ entry, snapshot, readOnly, workspace, onEditRelation }: {
  entry: Extract<InspectorNavEntry, { kind: 'review' | 'multi_relation' }>;
  snapshot: Snapshot;
  readOnly: boolean;
  workspace: ReturnType<typeof useReviewWorkspace>;
  onEditRelation?: (relation: Relation) => void;
}) {
  const { reviewBusy, submitReview, queue, undoReview, completedUndo, notifyAdjudication } = workspace;
  const relationsById = useWorkbenchStore(s => s.relationsById);
  const reviewsById = useWorkbenchStore(s => s.reviewsById);
  if (entry.kind === 'review') {
    const item = reviewsById[entry.id];
    return <>{queue}{item && <ReviewDetailView key={item.id} review={item} snapshot={snapshot}
      readOnly={readOnly} submitReview={submitReview} busy={reviewBusy}
      undoReview={undoReview} completedUndo={completedUndo} notifyAdjudication={notifyAdjudication} />}</>;
  }
  const relations = entry.ids.map(id => relationsById[id]).filter(Boolean);
  if (relations.length === 1) {
    return <RelationDetailView key={relations[0].id} relation={relations[0]} snapshot={snapshot} readOnly={readOnly}
      onEditRelation={onEditRelation} />;
  }
  const existing = snapshot.reviews.find(item => item.kind === 'conflict' && item.status === 'open' &&
    entry.ids.every(id => item.conflict_relation_ids.includes(id)));
  return <div className="vt-insp-stack">
    <InspectorCard title={copy.context.multi_relation} badge={copy.recordCount(relations.length)}>
      <RelationComparison ids={entry.ids} snapshot={snapshot} />
      {existing ? <InspectorLink entry={{ kind: 'review', id: existing.id }}>{copy.existingConflict}</InspectorLink> :
        !readOnly && relations.length >= 2 && <ManualConflictForm key={JSON.stringify(entry.ids)}
          ids={entry.ids} version={snapshot.version} busy={reviewBusy} submitReview={submitReview} />}
    </InspectorCard>
  </div>;
}

function ManualConflictForm({ ids, version, busy, submitReview }: {
  ids: string[]; version: number; busy: boolean; submitReview: ReviewSubmit;
}) {
  const [reason, setReason] = useState('');
  return <form className="vt-insp-inline-editor space-y-2" onSubmit={event => {
    event.preventDefault();
    if (!reason.trim() || busy) return;
    void submitReview(async () => Boolean(await useWorkbenchStore.getState().createManualConflict({
      version, conflict_relation_ids: ids, reason: reason.trim(),
    })));
  }}>
    <label className="vt-field">{reviewCopy.reason}<textarea className="vt-input" value={reason} required
      onChange={e => setReason(e.target.value)} disabled={busy} /></label>
    <button type="submit" className="vt-insp-btn-subtle" disabled={busy || !reason.trim()}>{zhCN.actions.markConflict}</button>
  </form>;
}
