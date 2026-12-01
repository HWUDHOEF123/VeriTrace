import type { DecisionRecord, ReviewKind } from '../api/types';
import { formatCaseTime } from '../engine/time/format';
import { inspector } from '../i18n/zh-CN/inspector';
import { decisionActionLabel, reviewCopy as copy } from '../i18n/zh-CN/review';
import { InspectorCard } from '../inspector/InspectorCard';
import { latestUndoableDecision } from '../inspector/policyUndo';

export function ReviewHistory({ records, reviewId, kind, timezone, readOnly, busy, completedUndo, undo }: {
  records: DecisionRecord[];
  reviewId: string;
  kind: ReviewKind;
  timezone: string;
  readOnly: boolean;
  busy: boolean;
  completedUndo: string | null;
  undo: (id: string) => Promise<boolean>;
}) {
  if (!records.length) return null;
  const latest = latestUndoableDecision(records, 'review', reviewId);
  return <InspectorCard title={copy.queue.history} collapsible defaultOpen badge={inspector.recordCount(records.length)}>
    <ul className="vt-insp-list">{records.map(record => {
      const reason = record.undo.reason ?? (record.id === completedUndo ? 'already_undone' : null);
      const label = record.action === 'dismiss' ? (kind === 'conflict' ? copy.dismissConflict : copy.reject) : decisionActionLabel(record);
      return <li key={record.id}>
        {label} · {formatCaseTime(record.created_at_ts, timezone)}
        {record.note && <p>{record.note}</p>}
        <p className="text-[var(--vt-text-secondary)]">
          {record.undo.eligible && record.id !== completedUndo ? copy.undoEligible : copy.undoIneligible}
          {reason && <> · <span>{copy.undoReasons[reason]}</span></>}
        </p>
        {!readOnly && latest?.id === record.id && completedUndo !== record.id &&
          <button type="button" className="vt-insp-btn-subtle" disabled={busy}
            onClick={() => void undo(record.id)}>{copy.undoReview}</button>}
      </li>;
    })}</ul>
  </InspectorCard>;
}
