import type { Entity, Relation, Snapshot, TemporalStatus } from '../api/types';
import { formatCaseTime } from '../engine/time/format';
import { hasFallbackReferenceStart } from '../engine/time/histogram';
import { zhCN } from '../i18n/zh-CN';
import { inspector } from '../i18n/zh-CN/inspector';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { Badge } from '../components/ui/Badge';
import { useLayoutEffect, useRef, useState } from 'react';

export function DetailTitle({ title }: { title: string }) {
  const textRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text || expanded || typeof ResizeObserver === 'undefined') return;
    const measure = () => setClipped(text.scrollHeight > text.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [title, expanded, clipped]);

  const text = <span ref={textRef} className={expanded ? undefined : 'vt-detail-clamp-three'}>{title}</span>;
  return clipped ? <button type="button" className="vt-detail-title-toggle" aria-expanded={expanded}
    onClick={() => setExpanded(value => !value)}>{text}</button> : text;
}

export function relationTypeLabel({ relation_type }: Pick<Relation, 'relation_type'>): string {
  const types = objectBrowser.relationTypes;
  return Object.hasOwn(types, relation_type)
    ? types[relation_type as keyof typeof types]
    : objectBrowser.otherRelationTypes;
}

export function relationLabel(relation: Relation) {
  return relation.statement ?? relation.predicate;
}

export function rawEndpointName(id: string, projected?: Entity): string {
  if (projected?.id === id) return projected.name;
  return projected?.merged_members?.find(member => member.id === id)?.name ?? id;
}

export function isUnsourcedManualVerified(relation: Relation) {
  return relation.verification_state === 'verified' && relation.evidence_count === 0;
}

export function formatRelationInterval(relation: Relation, snapshot: Snapshot) {
  const { timezone } = snapshot.case;
  return {
    start: formatCaseTime(relation.display_valid_at_ts, timezone, {
      fallbackReferenceStart: hasFallbackReferenceStart(relation, id =>
        snapshot.sources.some(source => source.id === id && source.reference_time_origin === 'fallback')),
    }),
    end: relation.invalid_at_ts === null ? zhCN.relation.ongoing : formatCaseTime(relation.invalid_at_ts, timezone),
  };
}

export const temporalLabel: Record<TemporalStatus, string> = {
  active: inspector.active, expired: inspector.historical, future: inspector.future,
};

export function VerificationBadges({ relation, temporalStatus, showSyntheticBadge = true, showDetails = false }: {
  relation: Relation;
  temporalStatus?: TemporalStatus;
  showSyntheticBadge?: boolean;
  showDetails?: boolean;
}) {
  const variant = { verified: 'success', unverified: 'neutral', refuted: 'danger' } as const;
  const verdict = <>
    <Badge variant={variant[relation.verification_state]}>{zhCN.verificationStates[relation.verification_state]}</Badge>
    {relation.has_open_conflict && <Badge variant="danger">{zhCN.review.kinds.conflict}</Badge>}
    {relation.has_open_timeline_proposal && <Badge variant="warning">{zhCN.review.kinds.timeline_proposal}</Badge>}
    {relation.is_unsourced_hypothesis && <Badge variant="warning">{zhCN.relation.unsourcedHypothesis}</Badge>}
  </>;
  if (showDetails) return <div className="space-y-1">
    <div className="flex flex-wrap gap-1">{verdict}</div>
    <div className="vt-detail-metadata">
      <span>{inspector.origin[relation.verification_origin]}</span>
      <span>{zhCN.modalities[relation.modality]}</span>
      {temporalStatus && <span>{temporalStatus === 'future' ? inspector.relationNotYetActive : temporalLabel[temporalStatus]}</span>}
      {relation.valid_at_inferred && <span>{objectBrowser.relationDetail.inferred}</span>}
      {showSyntheticBadge && relation.has_synthetic_evidence && <span>{zhCN.relationFlags.synthetic}</span>}
      {isUnsourcedManualVerified(relation) && <span>{zhCN.relation.unsourcedManualVerification}</span>}
    </div>
  </div>;
  return <span className="flex flex-wrap gap-1">
    {verdict}
    {temporalStatus && <Badge>{temporalLabel[temporalStatus]}</Badge>}
    {showSyntheticBadge && relation.has_synthetic_evidence && <Badge variant="info">{zhCN.relationFlags.synthetic}</Badge>}
  </span>;
}
