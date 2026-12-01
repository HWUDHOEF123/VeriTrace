import { useState, type CSSProperties, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Relation, Snapshot } from '../api/types';
import { reviewCopy as copy } from '../i18n/zh-CN/review';
import { useWorkbenchStore } from '../store/workbenchStore';
import { compareReviewMembers, type ReviewDiff } from './reviewDiff';
import './review.css';

export function reviewAttribution(relation: Relation, snapshot: Snapshot, sourceIds: readonly string[]) {
  if (relation.asserted_by) return relation.asserted_by;
  const speakers = [...new Set(sourceIds.flatMap(id => {
    const speaker = snapshot.sources.find(source => source.id === id)?.speaker;
    return speaker ? [speaker] : [];
  }))].sort();
  return speakers.length ? speakers.join(' · ') : null;
}

export function ReviewCompare({ ids, relations, snapshot, renderMember }: {
  ids: readonly string[];
  relations: Record<string, Relation | undefined>;
  snapshot: Snapshot;
  renderMember: (id: string, diff?: ReviewDiff, showEqual?: boolean) => ReactNode;
}) {
  const [showEqual, setShowEqual] = useState(false);
  const [left, right] = ids.map(id => relations[id]);
  const [leftDetail, rightDetail] = useWorkbenchStore(useShallow(s => [
    left && s.evidenceByRelationId[left.id], right && s.evidenceByRelationId[right.id],
  ]));
  if (ids.length !== 2 || !left || !right) {
    return <div className="grid gap-2">{ids.map(id => renderMember(id))}</div>;
  }
  const leftEvidence = leftDetail?.evidences ?? left.evidences;
  const rightEvidence = rightDetail?.evidences ?? right.evidences;
  const diff = compareReviewMembers(left, right, leftEvidence, rightEvidence,
    reviewAttribution(left, snapshot, leftEvidence.map(item => item.source_id)),
    reviewAttribution(right, snapshot, rightEvidence.map(item => item.source_id)));
  const values = Object.values(diff);
  const visible = showEqual ? values.length : values.filter(Boolean).length;
  return <>
    <div className="vt-review-comparison" style={{ '--vt-review-rows': 3 + visible } as CSSProperties}>
      {ids.map(id => renderMember(id, diff, showEqual))}
    </div>
    {visible < values.length || showEqual && values.some(value => !value) ?
      <button className="vt-insp-btn-ghost" type="button" aria-expanded={showEqual}
        onClick={() => setShowEqual(value => !value)}>{copy.sameFields}</button> : null}
  </>;
}
