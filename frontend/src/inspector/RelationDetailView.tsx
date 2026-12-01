import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Clock, Pencil } from 'lucide-react';
import { type Relation, type Snapshot } from '../api/types';
import { IconButton, Section } from '../components/ui';
import { relationColor } from '../engine/relationColors';
import { computeTimeSpan, getRelationTemporalStatus } from '../engine/temporal';
import { formatCaseTime } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { useWorkbenchStore } from '../store/workbenchStore';
import { selectSettledAsOfTs } from '../store/selectors/timeline';
import { useShallow } from 'zustand/react/shallow';
import { AskAnalysisButton } from './AnalysisPanel';
import { EvidenceLoadNotice, EvidenceSupportCard, useRelationEvidence } from './EvidenceSupportCard';
import { RelationTags } from './FactTags';
import { useEntity, useEntityName, useRelation, useSourceTitle } from './hooks/useInspectorData';
import { InspectorLink } from './InspectorCard';
import { latestUndoableDecision } from './policyUndo';
import { DetailTitle, formatRelationInterval, relationLabel, relationTypeLabel, VerificationBadges } from './relationDisplay';
import { AlertStrip } from './shell/AlertStrip';
import { DetailHeader } from './shell/DetailHeader';
import { KeyFacts } from './shell/KeyFacts';
import { RelationVisibilityNotice } from './VisibilityControls';

function evidenceStrengthReason({ confidence, confidence_origin, best_source_tier, modality }: Relation) {
  const reason = zhCN.relation.evidenceStrengthReason;
  if (confidence === null) return reason.noSource;
  if (confidence_origin === 'manual') return reason.manual;
  if (best_source_tier === null) return reason.automatic;
  const downgraded = modality === 'planned' || modality === 'suspected';
  return reason.sourceTier(best_source_tier, downgraded ? zhCN.modalities[modality] : undefined);
}

function Endpoint({ id, original }: { id: string; original: string }) {
  const entity = useEntity(id);
  const name = useEntityName(id);
  const originalName = useEntityName(original);
  const merged = entity?.merged_members.find(member => member.id === original);
  return <span>
    {entity ? <InspectorLink entry={{ kind: 'entity', id }}>{name}</InspectorLink> : name}
    {id !== original && <span title={copy.originalEndpoints}> （{merged?.name ?? originalName}）</span>}
  </span>;
}

function RelationReference({ id }: { id: string }) {
  const relation = useRelation(id);
  return relation ? <InspectorLink entry={{ kind: 'relation', id }}>{relationLabel(relation)}</InspectorLink>
    : zhCN.relation.missingReference;
}

function SourceReference({ id }: { id: string }) {
  const title = useSourceTitle(id);
  const exists = useWorkbenchStore(s => Object.hasOwn(s.sourceById, id));
  return exists ? <InspectorLink entry={{ kind: 'source', id }}>{title}</InspectorLink> : zhCN.relation.missingReference;
}

interface Props {
  relation: Relation;
  snapshot: Snapshot;
  readOnly: boolean;
  onEditRelation?: (relation: Relation) => void;
  focusedEvidenceId?: string | null;
}

export function RelationDetailView({ relation, snapshot, readOnly, onEditRelation, focusedEvidenceId }: Props) {
  const asOf = useWorkbenchStore(selectSettledAsOfTs);
  const openReviews = useWorkbenchStore(useShallow(s => relation.open_review_ids
    .map(id => s.reviewsById[id]).filter(review => review?.status === 'open')));
  const hiddenEndpoint = useWorkbenchStore(s =>
    Boolean(s.entityById[relation.from_entity]?.hidden || s.entityById[relation.to_entity]?.hidden));
  const undo = useWorkbenchStore(s => readOnly ? undefined : latestUndoableDecision(
    s.decisions.filter(decision => decision.actor === 'analyst' && decision.action === 'patch_relation' && !decision.undone),
    'relation', relation.id,
  ));
  const undoLock = useRef(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoneId, setUndoneId] = useState<string>();
  const evidenceRef = useRef<HTMLLIElement>(null);
  const evidenceLoad = useRelationEvidence(relation.evidence_count > 0 ? relation.id : undefined);
  const evidence = evidenceLoad.evidence?.evidences ?? relation.evidences;
  const analystRecord = relation.analyst_record;
  const recordCount = relation.evidence_count + (analystRecord ? 1 : 0);
  const interval = formatRelationInterval(relation, snapshot);
  const temporal = getRelationTemporalStatus(relation, asOf ?? computeTimeSpan(snapshot).maxTs);
  const peers = useWorkbenchStore(useShallow(s => (s.relationsByEntityId[relation.from_entity] ?? [])
    .filter(other => other.id !== relation.id && other.from_entity === relation.from_entity && other.to_entity === relation.to_entity)
    .sort((a, b) => a.display_valid_at_ts - b.display_valid_at_ts)));

  useEffect(() => { evidenceRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [focusedEvidenceId, evidence]);

  async function undoEdit(id: string) {
    if (undoLock.current || undoneId === id) return;
    undoLock.current = true;
    setUndoBusy(true);
    try {
      if (await useWorkbenchStore.getState().undoDecision(id)) setUndoneId(id);
    } finally {
      setUndoBusy(false);
      undoLock.current = false;
    }
  }

  const primaryEvidence = evidence.slice(0, 2);
  const extraEvidence = evidence.slice(2);
  const focusedExtra = extraEvidence.find(item => item.id === focusedEvidenceId);
  if (focusedExtra) primaryEvidence.push(focusedExtra);
  const review = openReviews[0];
  const alerts = [
    ...(review ? [<Section key="reviews" headingLevel={3} title={copy.linkedReviews} collapsible
      tone={relation.has_open_conflict ? 'danger' : 'warning'} count={openReviews.length}
      action={<InspectorLink entry={{ kind: 'review', id: review.id }} className="vt-insp-btn-subtle">{copy.goToReview}</InspectorLink>}>
        <ul className="vt-insp-list">{openReviews.map(item => <li key={item.id}>
          <InspectorLink entry={{ kind: 'review', id: item.id }}>
            {zhCN.review.kinds[item.kind]}{item.reason && ` · ${item.reason}`}
          </InspectorLink>
        </li>)}</ul>
    </Section>] : []),
    ...(relation.possible_duplicate_of.length ? [<AlertStrip key="duplicates">
      <strong>{copy.possibleDuplicates}</strong>
      <ul className="vt-insp-list">{relation.possible_duplicate_of.map(id => <li key={id}><RelationReference id={id} /></li>)}</ul>
    </AlertStrip>] : []),
    ...(relation.evidence_deleted && relation.evidence_count === 0
      ? [<AlertStrip key="evidence-deleted">{zhCN.relation.evidenceDeleted}</AlertStrip>] : []),
    ...(relation.hidden || hiddenEndpoint
      ? [<RelationVisibilityNotice key="visibility" relation={relation} snapshot={snapshot} readOnly={readOnly} />] : []),
    ...(relation.is_unsourced_hypothesis
      ? [<AlertStrip key="hypothesis">{copy.hypothesisAlert}</AlertStrip>] : []),
  ];

  function excerpt(item: typeof evidence[number]) {
    return <li key={item.id} ref={item.id === focusedEvidenceId ? evidenceRef : undefined}
      className={item.id === focusedEvidenceId ? 'rounded outline outline-2 outline-[var(--vt-accent)]' : undefined}>
      <EvidenceSupportCard caseId={snapshot.case.id} support={item} snapshot={snapshot} />
    </li>;
  }

  return <div className="vt-insp-stack vt-detail">
    <DetailHeader title={<DetailTitle title={relationLabel(relation)} />}
      kicker={<div className="vt-detail-type truncate">
        <span className="mr-1.5 inline-block h-2 w-2 rounded-full" style={{ backgroundColor: relationColor(relation.relation_type) }} aria-hidden="true" />
        {relationTypeLabel(relation)}
      </div>}
      subtitle={<div aria-label={copy.relationEndpoints} className="flex flex-wrap items-baseline gap-1">
        <Endpoint id={relation.from_entity} original={relation.raw_from_entity} />
        <span>→ {relation.predicate} →</span>
        <Endpoint id={relation.to_entity} original={relation.raw_to_entity} />
      </div>} badges={
      <VerificationBadges relation={relation} temporalStatus={temporal} showDetails />
    } action={<div className="vt-detail-actions">
      <AskAnalysisButton ids={[relation.from_entity, relation.to_entity]} />
      {!readOnly && onEditRelation && <IconButton label={copy.editRelation} variant="ghost" size="sm"
        onClick={() => onEditRelation(relation)}><Pencil size={14} aria-hidden="true" /></IconButton>}
      {undo && undo.id !== undoneId && <button type="button" className="vt-insp-btn-subtle"
        disabled={undoBusy} onClick={() => void undoEdit(undo.id)}>{copy.undoRelationEdit}</button>}
    </div>} />

    {alerts.slice(0, 2)}
    {alerts.length > 2 && <details className="vt-insp-section vt-insp-disclosure">
      <summary><ChevronRight size={12} className="vt-insp-chevron" aria-hidden="true" />{copy.additionalAlerts(alerts.length - 2)}</summary>
      {alerts.slice(2)}
    </details>}
    <Section headingLevel={3} className="vt-detail-facts">
      <KeyFacts items={[
        { label: objectBrowser.relationDetail.effectiveInterval, value: <div className="vt-detail-time">
          <span className="vt-insp-mono">
            {relation.valid_at_inferred && <abbr title={objectBrowser.relationDetail.inferred}>{zhCN.relationFlags.inferredDatePrefix}</abbr>}
            {' '}{interval.start}
          </span>
          <IconButton label={objectBrowser.relationDetail.jumpToStart} variant="ghost" size="sm"
            onClick={() => useWorkbenchStore.getState().jumpToAsOfTs(relation.display_valid_at_ts)}><Clock size={12} aria-hidden="true" /></IconButton>
          <span className="vt-insp-mono">{' '}→ {interval.end}</span>
          {relation.invalid_at_ts !== null && <IconButton label={copy.jumpToEnd} variant="ghost" size="sm"
            onClick={() => useWorkbenchStore.getState().jumpToAsOfTs(relation.invalid_at_ts!)}><Clock size={12} aria-hidden="true" /></IconButton>}
        </div> },
        { label: copy.assertedBy, value: relation.asserted_by ?? '—' },
      ]} />
    </Section>

    <Section headingLevel={3} title={zhCN.relation.sourceRecords} collapsible count={recordCount || undefined}>
      <div className="vt-detail-facts"><KeyFacts items={[{ label: zhCN.relation.confidence, value: <>
        <strong>{relation.confidence ? zhCN.confidence[relation.confidence] : copy.emptyConfidence}</strong>
        <div className="text-[var(--vt-text-secondary)]">{evidenceStrengthReason(relation)}</div>
      </> }]} /></div>
      <h4 className="vt-insp-subsection-title">{zhCN.relation.sourceExcerpt}</h4>
      {primaryEvidence.length > 0 && <ul className="space-y-2">{primaryEvidence.map(excerpt)}</ul>}
      <EvidenceLoadNotice {...evidenceLoad} />
      {!evidence.length && !evidenceLoad.status && <p>{copy.noEvidence}</p>}
      {extraEvidence.length > Number(Boolean(focusedExtra)) && <details className="vt-insp-disclosure">
        <summary><ChevronRight size={12} className="vt-insp-chevron" aria-hidden="true" />
          {copy.remainingExcerpts} · {extraEvidence.length - Number(Boolean(focusedExtra))}
        </summary>
        <ul className="mt-2 space-y-2">{extraEvidence.filter(item => item !== focusedExtra).map(excerpt)}</ul>
      </details>}
      {analystRecord && <div className="space-y-1">
        <h4 className="vt-insp-subsection-title">{zhCN.relation.analystRecord}</h4>
        <p>{analystRecord.statement}</p>
        <p className="text-[var(--vt-text-secondary)]">{zhCN.relation.modality} · {zhCN.modalities[analystRecord.modality]}</p>
        {analystRecord.note && <p className="whitespace-pre-wrap">{analystRecord.note}</p>}
        {analystRecord.created_at_ts !== null && <p className="vt-insp-mono text-[var(--vt-text-secondary)]">
          {formatCaseTime(analystRecord.created_at_ts, snapshot.case.timezone)}
        </p>}
      </div>}
    </Section>

    {relation.tags.length > 0 && <Section headingLevel={3} title={zhCN.relationTags.label}
      count={relation.tags.length} collapsible defaultOpen={false}>
      <RelationTags tags={relation.tags} />
    </Section>}
    {relation.derived_from.length > 0 && <Section headingLevel={3} title={zhCN.relation.derivedFrom}
      collapsible defaultOpen={false} count={relation.derived_from.length}>
      <ul className="vt-insp-list">{relation.derived_from.map(ref => <li key={`${ref.kind}:${ref.id}`}>
        {ref.kind === 'source' ? <SourceReference id={ref.id} /> : <RelationReference id={ref.id} />}
      </li>)}</ul>
    </Section>}
    {peers.length > 0 && <Section headingLevel={3} title={copy.parallels} collapsible defaultOpen={false} count={peers.length}>
      <ul className="vt-insp-list">{peers.map(peer => <li key={peer.id} className="flex justify-between gap-2">
        <InspectorLink entry={{ kind: 'relation', id: peer.id }}>{relationLabel(peer)}</InspectorLink>
        <time className="vt-insp-mono">{peer.valid_at_inferred && '≈ '}{formatRelationInterval(peer, snapshot).start}</time>
      </li>)}</ul>
    </Section>}
  </div>;
}
