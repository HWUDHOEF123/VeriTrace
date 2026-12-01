import { AskAnalysisButton } from './AnalysisPanel';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { listDecisions } from '../api/client';
import { getEntityDisplayName, type DecisionRecord, type Relation, type ReviewItem, type ReviewResolveRequest, type Snapshot, type DecisionResult } from '../api/types';
import { formatCaseLocalDateTimeInput, hiddenInGraph, parseCaseLocalDateTime } from '../engine/temporal';
import { formatCaseTime } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { timeEdits } from '../i18n/zh-CN/time-edits';
import { useWorkbenchStore } from '../store/workbenchStore';
import { EvidenceLoadNotice, EvidenceSupportCard, useRelationEvidence } from './EvidenceSupportCard';
import { InspectorCard, InspectorLink } from './InspectorCard';
import { RatingBadge } from './SourceTierBadge';
import { Badge, SegmentedControl } from '../components/ui';
import { RelationPicker } from '../components/pickers/RelationPicker';
import { reviewCopy as detailCopy } from '../i18n/zh-CN/review';
import { IntervalStrip } from '../review/IntervalStrip';
import { ReviewCompare, reviewAttribution } from '../review/ReviewCompare';
import { ReviewHistory } from '../review/ReviewHistory';
import { sameAdjudicationTarget, type ReviewDiff } from '../review/reviewDiff';
import { formatRelationInterval, isUnsourcedManualVerified, relationLabel, VerificationBadges } from './relationDisplay';
import { DetailHeader } from './shell/DetailHeader';
import { analyzeConflictSuccession } from './reviewSuccession';

export function reviewRelationIds(review: ReviewItem) {
  return review.kind === 'conflict' ? review.conflict_relation_ids
    : [review.target_relation_id, review.trigger_relation_id].filter((id): id is string => id !== null);
}

type ReviewStance = 'verified' | 'refuted';
type SuccessionEndDraft = { value: string; edited: boolean };
type SuccessionEnd = { draft: SuccessionEndDraft; ts: number | null; error: string | null };

function ReviewRelation({ id, snapshot, label, suggested = false, expandEvidence, stance,
  stanceDisabled, onStanceChange, succession, diff, showEqual }: {
  id: string; snapshot: Snapshot; label?: string; suggested?: boolean; expandEvidence?: boolean;
  diff?: ReviewDiff; showEqual?: boolean;
  stance?: ReviewStance; stanceDisabled?: boolean; onStanceChange?: (value: ReviewStance) => void;
  succession?: { latest: Relation; end?: SuccessionEnd; onSelect: () => void; onEdit: (value: string) => void };
}) {
  const relation = useWorkbenchStore(s => s.relationsById[id]);
  const entities = useWorkbenchStore(s => s.entityById);
  const evidenceLoad = useRelationEvidence(relation && relation.evidence_count > 0 ? id : undefined);
  const endDescriptionId = useId();
  if (!relation) return <p>{detailCopy.missingRelation}</p>;
  const displayName = (id: string) => entities[id] ? getEntityDisplayName(entities[id]) : id;
  const interval = formatRelationInterval(relation, snapshot);
  const hidden = hiddenInGraph(relation, entities[relation.from_entity], entities[relation.to_entity]);
  const statement = relationLabel(relation);
  const supports = evidenceLoad.evidence?.evidences ?? relation.evidences;
  const evidenceCount = evidenceLoad.evidence ? supports.length : relation.evidence_count;
  const successionEnd = stance === 'verified' ? succession?.end : undefined;
  const latestLabel = succession ? relationLabel(succession.latest) : '';
  const endTs = successionEnd?.ts ?? null;
  const oldEnd = relation.invalid_at_ts;
  const overlaps = succession !== undefined && endTs !== null && endTs > succession.latest.display_valid_at_ts;
  const replaces = endTs !== null && oldEnd !== null && oldEnd !== endTs;
  const { timezone } = snapshot.case;
  const sourceDates = [...new Map(supports.map(item => [`${item.reliability_tier}:${item.reference_time_ts}`, item])).entries()]
    .sort(([, left], [, right]) => left.reference_time_ts - right.reference_time_ts);
  const attribution = reviewAttribution(relation, snapshot, supports.map(item => item.source_id));
  const suggestedEvidence = detailCopy.suggestedEvidence(
    relation.confidence ? zhCN.confidence[relation.confidence] : '',
    relation.best_source_tier === null ? '' : detailCopy.queue.tier(relation.best_source_tier),
  );
  const cell = (field: keyof ReviewDiff, content: ReactNode) => (!diff || diff[field] || showEqual) && (
    <div className="vt-review-cell" data-field={field} data-different={diff?.[field] || undefined}>{content}</div>
  );
  return <article className="vt-insp-surface vt-review-relation space-y-1" data-stance={stance}>
    <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[11px] text-[var(--vt-text-secondary)]">
      {label && <h4 className="font-semibold">{label}</h4>}
      <p>{displayName(relation.from_entity)} → {displayName(relation.to_entity)}</p>
      {suggested && <div className="ml-auto flex flex-wrap items-center gap-1">
        <span className="vt-review-suggestion">{detailCopy.suggestedWinner}</span>
        {suggestedEvidence && <span>{suggestedEvidence}</span>}
      </div>}
    </header>
    {cell('statement', <InspectorLink entry={{ kind: 'relation', id }} className="font-medium">
      {hidden ? copy.markHidden(statement) : statement}
    </InspectorLink>)}
    {cell('modality', <p>{zhCN.relation.modality} · {zhCN.modalities[relation.modality]}</p>)}
    {cell('attribution', <p>{copy.assertedBy} · {attribution ?? detailCopy.noValue}</p>)}
    {cell('source', <div className="flex flex-wrap items-center gap-1 text-[11px]">
      <span>{detailCopy.source}</span>
      {relation.best_source_tier !== null ? <RatingBadge tier={relation.best_source_tier} /> : <span>{detailCopy.noValue}</span>}
      {sourceDates.map(([key, item]) => <span key={key} className="whitespace-nowrap">
        {detailCopy.queue.tier(item.reliability_tier)} · {formatCaseTime(item.reference_time_ts, timezone)}
      </span>)}
    </div>)}
    {cell('interval', <div className="flex flex-wrap items-center gap-x-1.5">
      <p className="vt-insp-mono text-[11px]">
        {detailCopy.interval} · {relation.valid_at_inferred ? zhCN.relationFlags.inferredDatePrefix + ' ' : ''}
        {interval.start} → {interval.end}
      </p>
    </div>)}
    {cell('evidence', evidenceCount > 0 ? <details className="vt-insp-disclosure" open={expandEvidence}>
      <summary>
        <ChevronRight size={12} className="vt-insp-chevron" aria-hidden="true" />
        {detailCopy.viewEvidence(evidenceCount)}
      </summary>
      <div className="space-y-2">
        {supports.map(item => <EvidenceSupportCard key={item.id} caseId={snapshot.case.id} support={item} snapshot={snapshot} />)}
        <EvidenceLoadNotice {...evidenceLoad} />
      </div>
    </details> : <p className="text-[11px] text-[var(--vt-text-muted)]">{copy.noEvidence}</p>)}
    <div className="flex flex-wrap items-center gap-1 px-1 text-[11px] text-[var(--vt-text-secondary)]">
      <VerificationBadges relation={relation} />
      <span>{copy.origin[relation.verification_origin]}</span>
      {relation.confidence && <span>{zhCN.relation.confidence} · {zhCN.confidence[relation.confidence]}</span>}
      {isUnsourcedManualVerified(relation) && <span>{zhCN.relation.unsourcedManualVerification}</span>}
      <button type="button" className="vt-insp-btn-ghost" onClick={() => {
        const store = useWorkbenchStore.getState();
        store.jumpToAsOfTs(relation.display_valid_at_ts);
        if (store.activeReviewId) store.selectReview(store.activeReviewId);
        else store.navigateInspector({ kind: 'relation', id });
      }}>{detailCopy.jumpToStart}</button>
    </div>
    <div>{onStanceChange && <SegmentedControl
      label={detailCopy.stanceLabel(statement)}
      value={successionEnd ? 'accept_and_end' : stance ?? ''}
      disabled={stanceDisabled}
      options={[
        { value: 'verified', label: detailCopy.accept },
        ...(succession ? [{ value: 'accept_and_end' as const, label: detailCopy.succession.acceptAndEnd }] : []),
        { value: 'refuted', label: detailCopy.refute },
      ]}
      onChange={value => {
        if (value === 'accept_and_end') succession?.onSelect();
        else if (value) onStanceChange(value);
      }}
    />}
    {succession && successionEnd && <div className="space-y-1 [overflow-wrap:anywhere] text-[11px]">
      <label className="vt-field">{timeEdits.dateLabel(timeEdits.end, timezone)}
        <input type="datetime-local" className="vt-input" value={successionEnd.draft.value} disabled={stanceDisabled}
          aria-invalid={Boolean(successionEnd.error)} aria-describedby={endDescriptionId}
          onChange={event => succession.onEdit(event.target.value)} />
      </label>
      <div id={endDescriptionId}>
        <p className="text-[var(--vt-text-muted)]">
          {succession.latest.valid_at_inferred ? zhCN.relationFlags.inferredDatePrefix + ' ' : ''}
          {detailCopy.succession.prefillHint(latestLabel)} · {detailCopy.succession.scopeNote}
        </p>
        {successionEnd.error && <p role="alert" className="text-[var(--vt-danger-text)]">{successionEnd.error}</p>}
        {(overlaps || replaces) && <div role="status" className="text-[var(--vt-warning-text)]">
          {overlaps && <p>{detailCopy.succession.stillOverlaps(latestLabel)}</p>}
          {replaces && <p>{detailCopy.succession.replacesEnd(formatCaseTime(oldEnd, timezone), formatCaseTime(endTs, timezone))}</p>}
        </div>}
      </div>
    </div>}
    </div>
  </article>;
}

export function RelationComparison({ ids, snapshot }: { ids: readonly string[]; snapshot: Snapshot }) {
  const relations = useWorkbenchStore(s => s.relationsById);
  return <ReviewCompare ids={ids} relations={relations} snapshot={snapshot}
    renderMember={(id, diff, showEqual) => <ReviewRelation key={id} id={id} snapshot={snapshot} diff={diff} showEqual={showEqual} />} />;
}

export type ReviewSubmit = (action: () => Promise<boolean>) => Promise<boolean>;
type ReviewAction = Omit<Extract<ReviewResolveRequest, { action: 'adjudicate' }>, 'note' | 'version'>
  | Omit<Extract<ReviewResolveRequest, { action: 'approve' }>, 'note' | 'version'>
  | Omit<Extract<ReviewResolveRequest, { action: 'convert_to_conflict' }>, 'note' | 'version'>
  | { action: 'dismiss' | 'hold' };

export function ReviewDetailView({ review, snapshot, readOnly, submitReview, busy, undoReview, notifyAdjudication, completedUndo }: {
  review: ReviewItem; snapshot: Snapshot; readOnly: boolean; submitReview: ReviewSubmit; busy: boolean;
  undoReview: (id: string) => Promise<boolean>;
  notifyAdjudication: (result: DecisionResult, priorToasts: ReadonlySet<string>) => void;
  completedUndo: string | null;
}) {
  const relations = useWorkbenchStore(s => s.relationsById);
  const ids = reviewRelationIds(review);
  const captureBaseline = () => ({
    review: review.version,
    targets: Object.fromEntries(ids.flatMap(id => relations[id] ? [[id, relations[id]] as const] : [])),
  });
  const decisions = useWorkbenchStore(s => s.decisions);
  const [archivedHistory, setArchivedHistory] = useState<{ version: number; records: DecisionRecord[] }>();
  const [baseline, setBaseline] = useState(captureBaseline);
  const [note, setNote] = useState('');
  const [stances, setStances] = useState<Record<string, ReviewStance>>({});
  const [successionEnds, setSuccessionEnds] = useState<Record<string, SuccessionEndDraft>>({});
  const [moreOpen, setMoreOpen] = useState(false);
  const [counterpart, setCounterpart] = useState<Relation | null>(null);
  const [useOverride, setUseOverride] = useState(false);
  const [end, setEnd] = useState<string | null>(null);
  const { id: caseId, timezone } = snapshot.case;
  const recentHistory = decisions.filter(decision => decision.object_type === 'review' && decision.object_id === review.id);
  const shouldLoadHistory = decisions.length >= 30;
  const history = archivedHistory?.version === snapshot.version
    ? [...new Map([...archivedHistory.records, ...recentHistory].map(record => [record.id, record])).values()]
      .sort((a, b) => b.created_at_ts - a.created_at_ts)
    : recentHistory;
  useEffect(() => {
    if (!shouldLoadHistory) return;
    let current = true;
    void listDecisions(caseId, { object_type: 'review', object_id: review.id })
      .then(records => { if (current) setArchivedHistory({ version: snapshot.version, records }); })
      .catch(() => {});
    return () => { current = false; };
  }, [caseId, review.id, snapshot.version, shouldLoadHistory]);
  const canAct = !readOnly && review.status === 'open';
  const conflict = review.kind === 'conflict';
  const compareDisplayStarts = (a: string, b: string) => {
    const aStart = relations[a]?.display_valid_at_ts ?? Infinity;
    const bStart = relations[b]?.display_valid_at_ts ?? Infinity;
    return aStart === bStart ? 0 : aStart - bStart;
  };
  // Conflict chronology is presentation-only. [F4]
  const displayIds = conflict ? [...ids].sort(compareDisplayStarts) : ids;
  const missing = ids.some(id => !Object.hasOwn(relations, id));
  const target: Relation | undefined = review.target_relation_id ? relations[review.target_relation_id] : undefined;
  const proposedEnd = review.proposed_invalid_at_ts;
  const needsCorrection = review.stale || proposedEnd === null || Boolean(target && proposedEnd <= target.display_valid_at_ts);
  const requiresExplicitEnd = needsCorrection || target?.invalid_at_ts != null;
  const effectiveOverride = useOverride || requiresExplicitEnd;
  const originalEnd = needsCorrection ? '' : formatCaseLocalDateTimeInput(proposedEnd, timezone);
  const overrideEdited = effectiveOverride && end !== null && end !== originalEnd;
  // Keep the proposal's exact timestamp while its minute-precision prefill is unchanged. [F4]
  const approvedEnd = overrideEdited ? parseCaseLocalDateTime(end, timezone) : needsCorrection ? null : proposedEnd;
  const drift = baseline.review !== review.version || Object.keys(baseline.targets).length !== ids.length ||
    ids.some(id => !Object.hasOwn(baseline.targets, id) || !Object.hasOwn(relations, id) ||
      !sameAdjudicationTarget(baseline.targets[id], relations[id])) ||
    (counterpart !== null && (!Object.hasOwn(relations, counterpart.id) ||
      !sameAdjudicationTarget(counterpart, relations[counterpart.id])));
  const evidenceAdded = drift ? 0 : ids.reduce((count, id) =>
    count + Math.max(0, relations[id].evidence_count - baseline.targets[id].evidence_count), 0);
  const disabled = busy || drift;
  const staleReason = review.stale_reason === 'relation_time_changed' ? detailCopy.relationTimeChanged : review.stale_reason;
  const verifiedCount = ids.filter(id => stances[id] === 'verified').length;
  const refutedCount = ids.filter(id => stances[id] === 'refuted').length;
  const allStancesChosen = ids.length > 0 && verifiedCount + refutedCount === ids.length;
  const succession = canAct && conflict && !review.stale && !missing
    ? analyzeConflictSuccession(ids, relations) : { eligible: false } as const;
  const activeEnds = succession.eligible ? succession.earlier.flatMap(relation => {
    const draft = successionEnds[relation.id];
    if (stances[relation.id] !== 'verified' || !draft) return [];
    // The minute displayed in the input can be less precise than the effective start. [F4]
    const ts = draft.edited ? parseCaseLocalDateTime(draft.value, timezone) : succession.latest.display_valid_at_ts;
    const error = ts === null ? detailCopy.succession.endInvalid : ts <= relation.display_valid_at_ts
      ? detailCopy.succession.endBeforeStart(formatCaseTime(relation.display_valid_at_ts, timezone)) : null;
    return [{ relation, draft, ts, error }];
  }) : [];
  const validEnds = activeEnds.flatMap(({ relation, ts, error }) => ts !== null && !error ? [[relation, ts] as const] : []);
  const showEndPreview = allStancesChosen && validEnds.length > 0;
  let stanceOutcome = !allStancesChosen ? detailCopy.stanceHint : verifiedCount === ids.length ? detailCopy.coexistOutcome
    : refutedCount === ids.length ? detailCopy.refuteAllOutcome : detailCopy.mixedOutcome(verifiedCount, refutedCount);
  if (showEndPreview) {
    const summary = [...validEnds].sort(([a], [b]) => compareDisplayStarts(a.id, b.id))
      .map(([relation, ts]) => detailCopy.succession.outcomeItem(relationLabel(relation), formatCaseTime(ts, timezone)))
      .join(detailCopy.successionSeparator);
    stanceOutcome = verifiedCount === ids.length
      ? detailCopy.succession.outcome(ids.length, summary) : `${stanceOutcome} · ${summary}`;
  }
  const trigger = review.trigger_relation_id ? relations[review.trigger_relation_id] : undefined;
  const sharesTargetEndpoint = (relation: Relation) => [relation.from_entity, relation.to_entity]
    .some(id => id === target?.from_entity || id === target?.to_entity);
  const triggerLoad = useRelationEvidence(review.trigger_evidence_id ? target?.id : undefined);
  const triggerEvidence = (triggerLoad.evidence?.evidences ?? target?.evidences)
    ?.find(item => item.id === review.trigger_evidence_id);

  function resolve(action: ReviewAction) {
    if (!canAct || disabled || missing) return;
    const trimmedNote = note.trim();
    void submitReview(async () => {
      const store = useWorkbenchStore.getState();
      const priorToasts = new Set(store.toasts.map(toast => toast.id));
      const targetIds = action.action === 'convert_to_conflict' && action.counterpart_relation_id
        ? [...ids, action.counterpart_relation_id] : ids;
      // The rendered snapshot is the basis of the comparison. Keep CAS protection if another update races this click.
      const result = await store.resolveReview(review.id, {
        ...action, version: review.version, ...(trimmedNote ? { note: trimmedNote } : {}),
        expected_target_versions: Object.fromEntries(targetIds.map(id => [id, relations[id].version])),
      });
      if (result) {
        setNote('');
        setSuccessionEnds({});
        if (action.action === 'adjudicate') {
          setStances({});
          notifyAdjudication(result, priorToasts);
        }
      }
      return Boolean(result);
    });
  }

  function chooseStance(id: string, stance: ReviewStance) {
    setSuccessionEnds(current => {
      if (!Object.hasOwn(current, id)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setStances(current => {
      const next = { ...current, [id]: stance };
      if (stance === 'verified' && ids.length === 2) {
        for (const otherId of ids) {
          if (!Object.hasOwn(next, otherId)) next[otherId] = 'refuted';
        }
      }
      return next;
    });
  }

  function acceptAndEnd(id: string, latest: Relation) {
    setStances(current => ({ ...current, [id]: 'verified', [latest.id]: 'verified' }));
    setSuccessionEnds(current => {
      if (Object.hasOwn(current, id)) return current;
      return { ...current, [id]: { value: formatCaseLocalDateTimeInput(latest.display_valid_at_ts, timezone), edited: false } };
    });
  }

  return <div className="vt-insp-stack vt-review-detail" onFocus={event => {
    const bar = event.currentTarget.querySelector('.vt-review-sticky-bar');
    const panel = event.currentTarget.parentElement;
    if (!bar || !panel || bar.contains(event.target)) return;
    // Keep focused controls above the footer, which overlays the scrolling panel.
    const overlap = event.target.getBoundingClientRect().bottom - bar.getBoundingClientRect().top;
    if (overlap >= 0) panel.scrollTop += overlap + 8;
  }}>
    <section className="vt-detail" aria-label={detailCopy.kinds[review.kind]}>
      <DetailHeader title={detailCopy.kinds[review.kind]} badges={<Badge>{detailCopy.statuses[review.status]}</Badge>}
        action={<div className="vt-detail-actions"><AskAnalysisButton ids={ids.flatMap(id => {
          const relation = relations[id];
          return relation ? [relation.from_entity, relation.to_entity] : [];
        })} /></div>} />
      <InspectorCard>
        {review.reason && <p>{review.reason}</p>}
        {review.stale && <p role="status" className="text-[var(--vt-warning-text)]">{detailCopy.stale}{staleReason && ` · ${staleReason}`}</p>}
        {review.resolution_note && <p>{detailCopy.note} · {review.resolution_note}</p>}
        {conflict && review.suggested_winner_id && ids.includes(review.suggested_winner_id) &&
          <p className="text-[11px] text-[var(--vt-text-secondary)]">{detailCopy.suggestionBasis}</p>}
        {evidenceAdded > 0 && <p role="status">{detailCopy.evidenceAdded(evidenceAdded)}</p>}
        {conflict ? <ReviewCompare ids={displayIds} relations={relations} snapshot={snapshot} renderMember={(id, diff, showEqual) => {
          const latest = succession.eligible && succession.earlier.some(relation => relation.id === id) ? succession.latest : undefined;
          return <ReviewRelation key={id} id={id} snapshot={snapshot} suggested={id === review.suggested_winner_id}
            diff={diff} showEqual={showEqual}
            stance={canAct ? stances[id] : undefined} stanceDisabled={disabled || missing || review.stale || readOnly}
            onStanceChange={review.status === 'open' ? stance => chooseStance(id, stance) : undefined}
            succession={latest && {
              latest, end: activeEnds.find(row => row.relation.id === id),
              onSelect: () => acceptAndEnd(id, latest),
              onEdit: value => setSuccessionEnds(current => ({ ...current, [id]: { value, edited: true } })),
            }} />;
        }} /> : <>
          {target && <IntervalStrip target={target} proposed={review.proposed_invalid_at_ts} trigger={trigger}
            evidenceTime={triggerEvidence?.reference_time_ts} timezone={timezone}>
            {triggerEvidence && <article>
              <h4 className="font-semibold">{detailCopy.triggerEvidence}</h4>
              <EvidenceSupportCard caseId={caseId} support={triggerEvidence} snapshot={snapshot} />
            </article>}
            {trigger && <ReviewRelation id={trigger.id} snapshot={snapshot} label={detailCopy.triggerRelation} expandEvidence />}
          </IntervalStrip>}
          {target && <ReviewRelation id={target.id} snapshot={snapshot} label={detailCopy.target} />}
          {!target && <p>{detailCopy.missingRelation}</p>}
          {review.trigger_relation_id && (!target || !trigger) &&
            <ReviewRelation id={review.trigger_relation_id} snapshot={snapshot} label={detailCopy.triggerRelation} expandEvidence />}
          {target && review.trigger_evidence_id && !triggerEvidence && (triggerLoad.status
            ? <EvidenceLoadNotice {...triggerLoad} />
            : <p className="text-[var(--vt-text-muted)]">{copy.citationEvidenceUnavailable}</p>)}
        </>}
      </InspectorCard>
    </section>
    <ReviewHistory records={history} reviewId={review.id} kind={review.kind} timezone={timezone} readOnly={readOnly} busy={busy}
      completedUndo={completedUndo} undo={id => submitReview(() => undoReview(id))} />
    {canAct && <InspectorCard className="vt-review-adjudication">
      {drift && <div className="vt-insp-callout-inline space-y-1" data-tone="warning" role="status">
        <p>{detailCopy.drift}</p>
        <button type="button" className="vt-insp-btn-subtle" disabled={busy || missing} onClick={() => {
          setBaseline(captureBaseline());
          setSuccessionEnds({});
          setStances(current => Object.fromEntries(Object.entries(current).filter(([id]) => ids.includes(id))));
          if (counterpart) {
            const current = relations[counterpart.id];
            setCounterpart(current && !ids.includes(current.id) ? current : null);
          }
        }}>{detailCopy.refresh}</button>
      </div>}
      <fieldset disabled={busy || drift || missing} className="min-w-0 space-y-2">
        {conflict ? <div aria-live="polite" className={allStancesChosen ? 'vt-review-consequences space-y-1' : 'text-[var(--vt-text-muted)]'}>
          <p tabIndex={showEndPreview ? 0 : undefined} className={showEndPreview
            ? 'max-h-16 overflow-y-auto [overflow-wrap:anywhere]' : undefined}>{stanceOutcome}</p>
          {allStancesChosen && <><ul tabIndex={0} className="max-h-14 overflow-y-auto [overflow-wrap:anywhere]">
            {displayIds.map(id => <li key={id}>{detailCopy.consequences(relations[id] ? relationLabel(relations[id]) : id,
              stances[id] === 'verified' ? detailCopy.manualVerified : detailCopy.manualRefuted)}</li>)}
          </ul><p>{detailCopy.manualAndUndo}</p></>}
        </div> : <>
          {!requiresExplicitEnd && <label className="inline-flex items-center gap-1 text-vt-xs text-[var(--vt-fg-secondary)]">
            <input type="checkbox" checked={useOverride} onChange={e => setUseOverride(e.target.checked)} />{detailCopy.overrideEnd}
          </label>}
          {effectiveOverride && <label className="vt-field">{timeEdits.dateLabel(detailCopy.overrideEnd, timezone)}
            <input type="datetime-local" className="vt-input" value={end ?? originalEnd} onChange={e => setEnd(e.target.value)} />
          </label>}
          <p className="text-[11px] text-[var(--vt-text-secondary)]">{detailCopy.approveOutcome}</p>
        </>}
      </fieldset>
    </InspectorCard>}
    {canAct && <InspectorCard className="vt-review-sticky-bar">
      <label className="vt-field vt-review-note">{detailCopy.optionalNote}
        <input type="text" className="vt-input" disabled={busy} value={note} onChange={event => setNote(event.target.value)} />
      </label>
      <fieldset disabled={busy || drift || missing} className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {conflict
            ? <button type="button" className="vt-insp-btn-primary"
              disabled={disabled || !allStancesChosen || review.stale || validEnds.length !== activeEnds.length}
              onClick={() => resolve({ action: 'adjudicate', verification_states: stances,
                ...(activeEnds.length ? { invalid_at_ts_by_relation: Object.fromEntries(validEnds.map(([relation, ts]) => [relation.id, ts])) } : {}),
              })}>{activeEnds.length ? detailCopy.succession.confirm : detailCopy.confirmAdjudication}</button>
            : <button type="button" className="vt-insp-btn-primary" disabled={disabled || !target || approvedEnd === null || approvedEnd <= target.display_valid_at_ts}
              onClick={() => resolve({ action: 'approve',
                ...((requiresExplicitEnd || overrideEdited) && approvedEnd !== null ? { approved_invalid_at_ts: approvedEnd } : {}),
              })}>
              {detailCopy.actions.approve}
            </button>}
          <button type="button" className="vt-insp-btn-subtle" disabled={disabled || missing} onClick={() => resolve({ action: 'dismiss' })}>
            {conflict ? detailCopy.dismissConflict : detailCopy.reject}
          </button>
          <button type="button" className="vt-insp-btn-ghost" aria-expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}>
            {detailCopy.more}
            <ChevronDown size={12} aria-hidden="true" />
          </button>
        </div>
        {moreOpen && <div className="flex flex-wrap items-center gap-1.5">
          {!conflict && <>
            {!review.trigger_relation_id && <div className="vt-review-counterpart w-full">
              <RelationPicker label={detailCopy.counterpart}
                relations={snapshot.relations.filter(relation => relation.id !== target?.id)
                  .sort((a, b) => Number(sharesTargetEndpoint(b)) - Number(sharesTargetEndpoint(a)))}
                entities={snapshot.entities} value={counterpart?.id ?? ''}
                onChange={id => setCounterpart(relations[id] ?? null)} />
            </div>}
            <button type="button" className="vt-insp-btn-subtle" disabled={disabled || !target || (!review.trigger_relation_id && !counterpart)}
              onClick={() => resolve({ action: 'convert_to_conflict',
                ...(!review.trigger_relation_id && counterpart ? { counterpart_relation_id: counterpart.id } : {}) })}>
              {detailCopy.actions.convert_to_conflict}
            </button>
          </>}
          <button type="button" className="vt-insp-btn-subtle" disabled={disabled || missing} onClick={() => resolve({ action: 'hold' })}>
            {detailCopy.actions.hold}
          </button>
        </div>}
      </fieldset>
    </InspectorCard>}
  </div>;
}
