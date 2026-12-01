import { useMemo, useRef, useState } from 'react';
import { ChevronRight, Clock, Pencil, Scissors } from 'lucide-react';
import { getEntityDisplayName, type Entity, type Relation, type Snapshot } from '../api/types';
import { EntityTypeIcon } from '../components/EntityTypeIcon';
import { Badge, IconButton, Section, SegmentedControl } from '../components/ui';
import { getEntityFirstSeen, isManualEntity } from '../engine/entities';
import { getRelationTemporalStatus, hiddenInGraph, isMergeInternalRelation } from '../engine/temporal';
import { formatCaseTime } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { inlineName } from '../i18n/zh-CN/inline-name';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { manualEntities } from '../i18n/zh-CN/manual-entities';
import { useWorkbenchStore } from '../store/workbenchStore';
import { selectSettledAsOfTs } from '../store/selectors/timeline';
import { useShallow } from 'zustand/react/shallow';
import { AskAnalysisButton } from './AnalysisPanel';
import { EntityEvidence } from './EvidenceSupportCard';
import { InspectorLink } from './InspectorCard';
import { latestUndoableMerge } from './policyUndo';
import { DetailTitle, formatRelationInterval, rawEndpointName, relationLabel, relationTypeLabel, VerificationBadges } from './relationDisplay';
import { AlertStrip } from './shell/AlertStrip';
import { DetailHeader } from './shell/DetailHeader';
import { KeyFacts } from './shell/KeyFacts';
import { useVisibilityChange } from './VisibilityControls';

const emptyRelations: Relation[] = [];
const groupLabels = {
  active: copy.active,
  historical: copy.historical,
  future: copy.future,
  hidden: copy.hiddenRelations,
  mergedInternalRelations: copy.mergedInternalRelations,
};
type Group = keyof typeof groupLabels;
const groupKeys = Object.keys(groupLabels) as Group[];

export function EntityDetailView({ entity, snapshot, readOnly = false, onEditEntity }: {
  entity: Entity; snapshot: Snapshot; readOnly?: boolean; onEditEntity?: (entity: Entity) => void;
}) {
  const timeline = useWorkbenchStore(selectSettledAsOfTs);
  const relations = useWorkbenchStore(s => s.relationsByEntityId[entity.id] ?? emptyRelations);
  const oppositeEntities = useWorkbenchStore(useShallow(s => relations.map(relation =>
    s.entityById[relation.from_entity === entity.id ? relation.to_entity : relation.from_entity])));
  const undo = useWorkbenchStore(s => !readOnly && entity.merged_members.length
    ? latestUndoableMerge(s.decisions, entity) : undefined);
  const [mergeBusy, setMergeBusy] = useState(false);
  const mergeLock = useRef(false);
  const [group, setGroup] = useState<Group>('active');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const { change, busy, status } = useVisibilityChange(snapshot);
  const firstSeen = getEntityFirstSeen(entity);
  const manual = isManualEntity(entity);
  const issues = relations.filter(relation => relation.has_open_conflict || relation.has_open_timeline_proposal);
  const sourceTiers = useMemo(() => new Map(relations.flatMap(relation =>
    relation.evidences.map(evidence => [evidence.source_id, evidence.reliability_tier] as const))), [relations]);
  const tiers = [...sourceTiers.values()];
  const neighbors = new Set(relations.map(relation =>
    relation.from_entity === entity.id ? relation.to_entity : relation.from_entity));
  neighbors.delete(entity.id);
  const rows = relations.map((relation, index) => {
    const other = oppositeEntities[index];
    const outgoing = relation.from_entity === entity.id;
    const opposite = outgoing ? relation.to_entity : relation.from_entity;
    const temporal = timeline === null ? 'active' : getRelationTemporalStatus(relation, timeline);
    const hidden = hiddenInGraph(relation, entity, other);
    const internal = isMergeInternalRelation(relation);
    const category: Group = internal ? 'mergedInternalRelations' : hidden ? 'hidden'
      : temporal === 'expired' ? 'historical' : temporal;
    const name = internal ? `${rawEndpointName(relation.raw_from_entity, entity)} → ${rawEndpointName(relation.raw_to_entity, entity)}`
      : other ? getEntityDisplayName(other) : opposite;
    return { relation, other, opposite, outgoing, temporal, hidden, internal, category, name };
  });
  const counts = { active: 0, historical: 0, future: 0, hidden: 0, mergedInternalRelations: 0 };
  const temporalCounts = { active: 0, expired: 0, future: 0 };
  for (const row of rows) {
    counts[row.category]++;
    temporalCounts[row.temporal]++;
  }
  const term = query.trim().toLocaleLowerCase();
  const selectedGroup = counts[group] ? group : groupKeys.find(key => counts[key]) ?? group;
  const shown = rows.filter(({ relation, category, name, other }) => term
    ? [relationLabel(relation), relationTypeLabel(relation), relation.relation_type, name, ...relation.tags, ...(other?.aliases ?? [])]
      .some(value => value.toLocaleLowerCase().includes(term))
    : category === selectedGroup)
    .sort((a, b) => b.relation.display_valid_at_ts - a.relation.display_valid_at_ts);

  async function runMergeAction(action: () => Promise<boolean>) {
    if (mergeLock.current) return;
    mergeLock.current = true;
    setMergeBusy(true);
    try { await action(); }
    finally { mergeLock.current = false; setMergeBusy(false); }
  }

  return <div className="vt-insp-stack vt-detail">
    <DetailHeader title={<DetailTitle title={getEntityDisplayName(entity)} />}
      icon={<EntityTypeIcon type={entity.type} className="h-4 w-4" />}
      kicker={<span className="vt-detail-type">{zhCN.entityTypes[entity.type]}{entity.subtype && ` · ${entity.subtype}`}</span>}
      subtitle={<>
        {entity.display_name && entity.display_name !== entity.name && <div>{inlineName.originalName(entity.name)}</div>}
        {!!entity.aliases.length && <div className="flex min-w-0 items-center gap-1" title={entity.aliases.join('、')}>
          <span className="truncate">{copy.aliases} · {entity.aliases[0]}</span>
          {entity.aliases.length > 1 && <Badge>+{entity.aliases.length - 1}</Badge>}
        </div>}
      </>}
      badges={<>
        {entity.unclassified && <Badge variant="warning">{zhCN.entityTypes.unclassified}</Badge>}
        {manual && <Badge>{entity.origin === 'manual_linked' ? manualEntities.linkedMarker : manualEntities.marker}</Badge>}
      </>}
      action={<div className="vt-detail-actions">
        <AskAnalysisButton ids={[entity.id]} />
        {!readOnly && onEditEntity && <IconButton label={manualEntities.edit} variant="ghost" size="sm"
          onClick={() => onEditEntity(entity)}><Pencil size={14} aria-hidden="true" /></IconButton>}
      </div>} />
    {issues.length > 0 && <AlertStrip><details className="vt-insp-disclosure">
      <summary><ChevronRight size={12} className="vt-insp-chevron" aria-hidden="true" />{copy.incidentIssues} · {issues.length}</summary>
      <ul className="vt-insp-list">
        {issues.slice(0, 3).map(relation => <li key={relation.id}>
          <InspectorLink entry={{ kind: 'relation', id: relation.id }}>{relationLabel(relation)}</InspectorLink>
        </li>)}
      </ul>
    </details></AlertStrip>}
    {entity.hidden && <AlertStrip action={!readOnly && <button type="button" className="vt-insp-btn-subtle"
      disabled={busy} onClick={() => void change([entity], [], false)}>{copy.restore}</button>}>
      {copy.hiddenEntity}{status && <p>{status}</p>}
    </AlertStrip>}

    <Section headingLevel={3} className="vt-detail-facts">
      <KeyFacts items={[
        ...(firstSeen === null ? [] : [{ label: copy.firstSeen, value: <div className="vt-detail-time">
          <span className="vt-insp-mono">{formatCaseTime(firstSeen, snapshot.case.timezone)}</span>
          {entity.first_seen_override_ts != null && <Badge variant="warning">{copy.override}</Badge>}
          <IconButton label={copy.earliest} variant="ghost" size="sm"
            onClick={() => useWorkbenchStore.getState().jumpToAsOfTs(firstSeen)}><Clock size={12} aria-hidden="true" /></IconButton>
        </div> }]),
        { label: copy.entityRelations, value: <>
          {relations.length} · {neighbors.size} {copy.statNeighbors}
          <div className="text-[var(--vt-text-secondary)]">
            {copy.active} {temporalCounts.active} / {copy.entityHistorical} {temporalCounts.expired} / {copy.entityFuture} {temporalCounts.future}
          </div>
        </> },
        { label: relations.some(relation => relation.evidence_count > relation.evidences.length) ? copy.previewSources : copy.entitySources,
          value: <>{tiers.length}{([1, 2, 3] as const).map(tier => (
          <span key={tier}> · T{tier} {tiers.filter(value => value === tier).length}</span>
        ))}</> },
      ]} />
    </Section>

    {entity.summary && <Section headingLevel={3} title={copy.entitySummary}>
      <p className={`whitespace-pre-wrap ${expanded ? '' : 'vt-detail-clamp-four'}`}>{entity.summary}</p>
      <button type="button" className="vt-insp-btn-ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? copy.hideSummary : copy.showSummary}
      </button>
    </Section>}

    <Section headingLevel={3} title={copy.incident} collapsible count={copy.recordCount(relations.length)}>
      {relations.length > 12 && <input type="search" className="vt-input w-full"
        aria-label={copy.relationSearch} placeholder={copy.relationSearch} value={query} onChange={event => setQuery(event.target.value)} />}
      {!term && relations.length > 0 && <SegmentedControl label={copy.incident} value={selectedGroup} onChange={setGroup}
        options={groupKeys.map(value => ({ value, label: `${groupLabels[value]} ${counts[value]}`, disabled: !counts[value] }))} />}
      {!shown.length && <p className="text-[var(--vt-text-muted)]">{copy.emptyContext}</p>}
      <ul aria-label={term ? copy.relationSearch : groupLabels[selectedGroup]} className="vt-insp-list">
        {shown.map(({ relation, name, internal, other, outgoing, opposite, temporal, hidden }) => (
          <li key={relation.id} className="vt-detail-relation-row">
            <div className="flex min-w-0 flex-wrap items-baseline gap-1">
              {!internal && <span aria-hidden="true">{outgoing ? '→' : '←'}</span>}
              {!internal && other ? <InspectorLink entry={{ kind: 'entity', id: opposite }}>{name}</InspectorLink> : <span>{name}</span>}
              <Badge>{relationTypeLabel(relation)}</Badge>
              {internal && hidden && <Badge>{copy.hidden}</Badge>}
            </div>
            <time className="vt-insp-mono text-[var(--vt-text-muted)]">
              {relation.valid_at_inferred && '≈ '}{formatRelationInterval(relation, snapshot).start}
            </time>
            <InspectorLink entry={{ kind: 'relation', id: relation.id }} className="vt-detail-relation-statement truncate">
              {relationLabel(relation)}
            </InspectorLink>
            <div className="vt-detail-row-badges"><VerificationBadges relation={relation} temporalStatus={temporal} /></div>
          </li>
        ))}
      </ul>
    </Section>

    <EntityEvidence relations={relations} snapshot={snapshot} />
    {manual && entity.manual_notes && <Section headingLevel={3} title={copy.entityNotes} collapsible defaultOpen={false}>
      <p className="whitespace-pre-wrap">{entity.manual_notes}</p>
    </Section>}
    {!!entity.merged_members.length && <Section headingLevel={3} title={copy.merged} count={entity.merged_members.length}
      collapsible defaultOpen={false}>
      <ul className="vt-insp-list">
        {entity.merged_members.map(member => <li key={member.merge_id} className="flex items-center justify-between gap-2">
          <span>{member.name}</span>
          {!readOnly && <button type="button" className="vt-insp-btn-ghost shrink-0" disabled={mergeBusy}
            onClick={() => void runMergeAction(() => useWorkbenchStore.getState().splitMerge(member.merge_id))}>
            <Scissors size={11} aria-hidden="true" />{copy.split}
          </button>}
        </li>)}
      </ul>
      {undo && <button type="button" className="vt-insp-btn-subtle" disabled={mergeBusy}
        onClick={() => void runMergeAction(() => useWorkbenchStore.getState().undoDecision(undo.id))}>{copy.undoMerge}</button>}
    </Section>}
  </div>;
}
