import { useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Folder, Pencil, Scissors } from 'lucide-react';
import { getEntityDisplayName, type DecisionRecord, type Snapshot } from '../api/types';
import { Badge, IconButton, Section } from '../components/ui';
import { formatCaseTime } from '../engine/time/format';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { decisionActionLabel, reviewCopy } from '../i18n/zh-CN/review';
import { workspace } from '../i18n/zh-CN/workspace';
import { zhCN } from '../i18n/zh-CN';
import {
  canEditCase,
  inspectorEntryExists,
  useWorkbenchStore,
  type InspectorNavEntry,
  type WorkbenchStore,
} from '../store/workbenchStore';
import { selectSettledAsOfTs } from '../store/selectors/timeline';
import { InspectorCard, InspectorLink } from './InspectorCard';
import { DetailTitle, relationLabel } from './relationDisplay';
import { reviewRelationIds } from './ReviewDetailView';
import { HiddenObjectsCard } from './VisibilityControls';
import { DetailHeader } from './shell/DetailHeader';
import { KeyFacts } from './shell/KeyFacts';

const HIDDEN_AUDIT_ACTIONS = new Set(['undo', 'relayout', 'image_draft_skip_review']);

function decisionTarget(decision: DecisionRecord, state: WorkbenchStore): InspectorNavEntry | null {
  const id = decision.object_id;
  const relationId = decision.inputs.relation_id;
  const entry: InspectorNavEntry | null = decision.object_type === 'review' ? { kind: 'review', id }
    : decision.object_type === 'merge' && typeof decision.inputs.canonical_id === 'string'
      ? { kind: 'entity', id: decision.inputs.canonical_id }
    : ['entity_overlay', 'entity', 'manual_entity', 'entity_visibility'].includes(decision.object_type) ? { kind: 'entity', id }
    : decision.object_type === 'source' ? { kind: 'source', id }
    : decision.object_type === 'relation' ? { kind: 'relation', id }
    : typeof relationId === 'string' ? { kind: 'relation', id: relationId }
    : ['case', 'brief', 'case_visibility'].includes(decision.object_type) ? { kind: 'case' } : null;
  return entry && inspectorEntryExists(state, entry) ? entry : null;
}

function knownIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function booleanEntries(value: unknown): [string, boolean][] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean');
}

type AuditIndexes = Pick<
  WorkbenchStore,
  'entityById' | 'relationsById' | 'sourceById' | 'reviewsById'
>;

function entityLabel(id: unknown, indexes: AuditIndexes, fallback?: unknown): string | undefined {
  if (typeof id === 'string' && Object.hasOwn(indexes.entityById, id)) {
    return getEntityDisplayName(indexes.entityById[id]);
  }
  return asString(fallback);
}

function relationText(id: unknown, indexes: AuditIndexes, fallback?: unknown): string | undefined {
  if (typeof id === 'string' && Object.hasOwn(indexes.relationsById, id)) {
    return relationLabel(indexes.relationsById[id]);
  }
  return asString(fallback);
}

function resolveMergedMemberName(canonicalId: unknown, aliasId: unknown, indexes: AuditIndexes): string | undefined {
  if (typeof canonicalId === 'string' && typeof aliasId === 'string' && Object.hasOwn(indexes.entityById, canonicalId)) {
    return indexes.entityById[canonicalId].merged_members?.find(member => member.id === aliasId)?.name;
  }
  return undefined;
}

function describeDecision(
  decision: DecisionRecord,
  indexes: AuditIndexes,
): { title: string; summary?: string } {
  const { action, object_id, inputs, before, after, note } = decision;
  const defaultTitle = decisionActionLabel(decision);

  switch (action) {
    case 'set_entity_hidden':
      return {
        title: after?.hidden === true ? copy.hideEntityAction : copy.restoreEntityAction,
        summary: entityLabel(object_id, indexes, asString(inputs.name) ?? asString(after?.name) ?? asString(before?.name)),
      };
    case 'set_relation_hidden':
      return {
        title: after?.hidden === true ? copy.hideRelationAction : copy.restoreRelationAction,
        summary: relationText(object_id, indexes, asString(inputs.text)),
      };
    case 'batch_set_visibility': {
      const entityEntries = booleanEntries(after?.entities);
      const relationEntries = booleanEntries(after?.relations);
      const values = [...entityEntries, ...relationEntries].map(([, hidden]) => hidden);
      const title = values.length > 0 && values.every(Boolean)
        ? copy.batchHideAction
        : values.length > 0 && values.every(hidden => !hidden)
          ? copy.batchRestoreAction
          : copy.batchVisibilityAction;
      const total = entityEntries.length + relationEntries.length;
      let summary: string | undefined;
      if (total === 1) {
        summary = entityEntries.length === 1
          ? entityLabel(entityEntries[0][0], indexes)
          : relationText(relationEntries[0][0], indexes);
      } else if (entityEntries.length === 2 && relationEntries.length === 0) {
        const names = entityEntries.map(([id]) => entityLabel(id, indexes)).filter((name): name is string => Boolean(name));
        summary = names.length === 2 ? names.join('、') : copy.batchSummary(entityEntries.length, 0);
      } else if (total > 0) {
        summary = copy.batchSummary(entityEntries.length, relationEntries.length);
      }
      return { title, summary: summary || undefined };
    }
    case 'rename_entity': {
      const entity = Object.hasOwn(indexes.entityById, object_id) ? indexes.entityById[object_id] : undefined;
      const beforeName = asString(before?.display_name) ?? entity?.name;
      const afterName = asString(after?.display_name) ?? entity?.name;
      const summary = beforeName && afterName && beforeName !== afterName
        ? `${beforeName} → ${afterName}`
        : entity ? getEntityDisplayName(entity) : (afterName ?? beforeName);
      return { title: defaultTitle, summary };
    }
    case 'merge_entities': {
      const canonical = entityLabel(inputs.canonical_id, indexes, inputs.canonical_name);
      const aliasIds = knownIds(inputs.alias_ids);
      if (aliasIds.length) {
        const aliases = aliasIds.map(id => entityLabel(id, indexes, resolveMergedMemberName(inputs.canonical_id, id, indexes)));
        const members = aliases.every(Boolean) ? aliases.join('、') : copy.batchSummary(aliasIds.length, 0);
        return { title: defaultTitle, summary: copy.mergeSummary(canonical, members) };
      }
      const alias = entityLabel(inputs.alias_id, indexes,
        asString(inputs.alias_name) ?? resolveMergedMemberName(inputs.canonical_id, inputs.alias_id, indexes));
      const summary = alias ? copy.mergeSummary(canonical, alias) : canonical;
      return { title: defaultTitle, summary };
    }
    case 'split_entity_member': {
      const alias = entityLabel(inputs.alias_id, indexes, inputs.alias_name);
      const canonical = entityLabel(inputs.canonical_id, indexes, inputs.canonical_name);
      return {
        title: defaultTitle,
        summary: alias ? copy.splitSummary(alias) : canonical,
      };
    }
    case 'patch_relation_times':
    case 'edit_time': {
      const firstRelationId = knownIds(inputs.affected_relation_ids)[0] ?? inputs.relation_id;
      const firstEntityId = knownIds(inputs.affected_entity_ids)[0];
      const summary = (decision.object_type === 'entity'
        ? entityLabel(object_id, indexes) ?? relationText(firstRelationId, indexes)
        : relationText(object_id, indexes) ?? relationText(firstRelationId, indexes) ?? entityLabel(firstEntityId, indexes));
      return { title: defaultTitle, summary };
    }
    case 'adjudicate':
    case 'approve':
    case 'convert_to_conflict':
    case 'dismiss':
    case 'hold': {
      const conflict = Object.hasOwn(indexes.reviewsById, object_id) ? indexes.reviewsById[object_id] : undefined;
      const pairIds = conflict ? reviewRelationIds(conflict) : knownIds(inputs.relation_ids);
      const texts = pairIds.map(id => relationText(id, indexes)).filter((text): text is string => Boolean(text));
      const summary = texts.length > 0
        ? texts.join(' / ')
        : asString(note) ?? asString(after?.outcome);
      return { title: defaultTitle, summary };
    }
    case 'create_manual_entity':
    case 'update_manual_entity':
      return {
        title: defaultTitle,
        summary: entityLabel(object_id, indexes, asString(after?.name) ?? asString(inputs.name)),
      };
    case 'create_relation':
    case 'patch_relation':
      return { title: defaultTitle, summary: relationText(object_id, indexes, asString(after?.statement) ?? asString(before?.statement)) };
    case 'delete_objects':
      return {
        title: defaultTitle,
        summary: copy.deletedObjectsSummary(
          Array.isArray(after?.entities) ? after.entities.length : 0,
          Array.isArray(after?.relations) ? after.relations.length : 0,
        ),
      };
    case 'settings_change':
      if (Array.isArray(after?.known_aliases)) {
        return {
          title: copy.updateKnownAliases,
          summary: copy.aliasRuleCount(after.known_aliases.length),
        };
      }
      return { title: defaultTitle };
    case 'brief_update': {
      const text = typeof after?.text === 'string' ? after.text.replace(/\s+/g, ' ').trim() : '';
      return { title: defaultTitle, summary: text || undefined };
    }
    case 'delete_source':
    case 'source_deletion_reconcile':
      return {
        title: defaultTitle,
        summary: asString(inputs.title) ?? asString(before?.title) ?? asString(inputs.source_id),
      };
    case 'rename_case': {
      const beforeName = asString(before?.name);
      const afterName = asString(after?.name) ?? asString(inputs.name);
      const summary = beforeName && afterName ? `${beforeName} → ${afterName}` : (afterName ?? beforeName);
      return { title: defaultTitle, summary };
    }
    case 'relation_tags':
      return {
        title: defaultTitle,
        summary: relationText(object_id, indexes) ?? relationText(inputs.relation_id, indexes),
      };
    default:
      return { title: defaultTitle, summary: asString(note) };
  }
}

function resolveRowLink(
  decision: DecisionRecord,
  target: InspectorNavEntry | null,
  state: WorkbenchStore,
): InspectorNavEntry | null {
  if (decision.action === 'batch_set_visibility') {
    const entityEntries = booleanEntries(decision.after?.entities);
    const relationEntries = booleanEntries(decision.after?.relations);
    if (entityEntries.length + relationEntries.length === 1) {
      if (entityEntries.length === 1 && Object.hasOwn(state.entityById, entityEntries[0][0])) {
        return { kind: 'entity', id: entityEntries[0][0] };
      }
      if (relationEntries.length === 1 && Object.hasOwn(state.relationsById, relationEntries[0][0])) {
        return { kind: 'relation', id: relationEntries[0][0] };
      }
    }
  }
  return target && target.kind !== 'case' ? target : null;
}

function DecisionHistory({ snapshot }: { snapshot: Snapshot }) {
  const {
    decisions,
    entityById,
    relationsById,
    sourceById,
    reviewsById,
  } = useWorkbenchStore(useShallow(s => ({
    decisions: s.decisions,
    entityById: s.entityById,
    relationsById: s.relationsById,
    sourceById: s.sourceById,
    reviewsById: s.reviewsById,
  })));
  const state = useWorkbenchStore.getState();
  const indexes: AuditIndexes = { entityById, relationsById, sourceById, reviewsById };
  const recent = decisions
    .filter(decision => decision.actor === 'analyst' && !HIDDEN_AUDIT_ACTIONS.has(decision.action))
    .sort((a, b) => b.created_at_ts - a.created_at_ts)
    .slice(0, 30);

  const items = recent.map(decision => ({
    decision,
    info: describeDecision(decision, indexes),
    linkTarget: resolveRowLink(decision, decisionTarget(decision, state), state),
  }));

  const renderSummary = (info: { title: string; summary?: string }, linkTarget: InspectorNavEntry | null) => {
    if (linkTarget) {
      return (
        <InspectorLink entry={linkTarget} className="block max-w-full truncate text-[11.5px]">
          {info.summary || info.title}
        </InspectorLink>
      );
    }
    if (info.summary) {
      return <p className="truncate text-[11.5px] text-[var(--vt-text-secondary)]">{info.summary}</p>;
    }
    return null;
  };

  return (
    <InspectorCard title={copy.audit} collapsible defaultOpen badge={items.length > 0 ? copy.recordCount(items.length) : undefined}>
      {items.length > 0 ? (
        <ul className="vt-insp-list">
          {items.map(({ decision, info, linkTarget }) => (
            <li key={decision.id} className="space-y-0.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate font-medium text-[var(--vt-text-primary)]">{info.title}</span>
                <div className="flex shrink-0 items-baseline gap-1.5">
                  {decision.undone && (
                    <span className="rounded-full bg-[color-mix(in_srgb,var(--vt-surface-hover)_72%,transparent)] px-1.5 py-0.5 text-[11px] text-[var(--vt-text-muted)]">
                      {copy.undone}
                    </span>
                  )}
                  <span className="vt-insp-mono text-[10.5px] text-[var(--vt-text-muted)]">
                    {formatCaseTime(decision.created_at_ts, snapshot.case.timezone)}
                  </span>
                </div>
              </div>
              {renderSummary(info, linkTarget)}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[var(--vt-text-muted)]">{copy.emptyContext}</p>
      )}
    </InspectorCard>
  );
}

function MergedEntitiesCard({ snapshot, editing }: { snapshot: Snapshot; editing: boolean }) {
  const [splitting, setSplitting] = useState(false);
  const splitLock = useRef(false);
  const mergedGroups = snapshot.entities.filter(entity => Boolean(entity.merged_members?.length));
  const totalMembers = mergedGroups.reduce((sum, entity) => sum + (entity.merged_members?.length ?? 0), 0);

  return (
    <InspectorCard title={copy.merged} collapsible defaultOpen badge={totalMembers > 0 ? copy.recordCount(totalMembers) : undefined}>
      {mergedGroups.length === 0 ? (
        <p className="text-[var(--vt-text-muted)]">{copy.emptyMerged}</p>
      ) : (
        <ul className="space-y-1.5">
          {mergedGroups.map(entity => (
            <li key={entity.id} className="vt-alias-rule space-y-1">
              <InspectorLink entry={{ kind: 'entity', id: entity.id }} inspectOnly className="font-medium">
                {getEntityDisplayName(entity)}
              </InspectorLink>
              <ul className="vt-insp-list">
                {entity.merged_members!.map(member => (
                  <li key={member.merge_id} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 break-words text-[var(--vt-text-secondary)]">← {member.name}</span>
                    {editing && (
                      <button
                        type="button"
                        className="vt-insp-btn-ghost shrink-0"
                        disabled={splitting}
                        aria-label={copy.splitMember(member.name)}
                        title={copy.splitMember(member.name)}
                        onClick={async () => {
                          const current = useWorkbenchStore.getState();
                          if (splitLock.current || !canEditCase(current, snapshot.case.id)) return;
                          splitLock.current = true;
                          setSplitting(true);
                          try { await current.splitMerge(member.merge_id); }
                          finally { splitLock.current = false; setSplitting(false); }
                        }}
                      >
                        <Scissors size={11} aria-hidden="true" />
                        <span>{copy.split}</span>
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </InspectorCard>
  );
}

export function CaseOverview({ snapshot, reviewQueue, readOnly = false, onEditCase }: {
  snapshot: Snapshot; reviewQueue: ReactNode;
  readOnly?: boolean; onEditCase?: () => void;
}) {
  const time = useWorkbenchStore(selectSettledAsOfTs);
  const info = snapshot.case;
  const brief = useWorkbenchStore(s => s.brief);
  const latestImport = useWorkbenchStore(s => s.sourceImports.reduce<number | null>((latest, batch) =>
    latest === null ? batch.created_at_ts : Math.max(latest, batch.created_at_ts), null));
  const [briefExpanded, setBriefExpanded] = useState(false);
  const templateLabel = useWorkbenchStore(s =>
    s.templates.find(template => template.id === info.template && template.version === info.template_version)?.name,
  );
  const knownAliases = info.settings.known_aliases ?? [];
  const pending = snapshot.reviews.filter(review => review.status === 'open');
  const conflicts = pending.filter(review => review.kind === 'conflict').length;
  const hidden = snapshot.entities.filter(entity => entity.hidden).length
    + snapshot.relations.filter(relation => relation.hidden).length;

  return (
    <div className="vt-insp-stack vt-detail">
      <DetailHeader title={<DetailTitle title={info.name} />} icon={<Folder size={15} />}
        kicker={<span className="vt-detail-type">{copy.caseBadge}</span>}
        action={!readOnly && onEditCase && <IconButton label={copy.editCase} variant="ghost" size="sm" onClick={onEditCase}>
          <Pencil size={14} aria-hidden="true" />
        </IconButton>} />
      <div className="vt-insp-section flex flex-wrap items-center gap-1">
        <Badge variant={pending.length ? 'warning' : 'neutral'}>{reviewCopy.queue.pendingCount(pending.length)}</Badge>
        <Badge variant={conflicts ? 'danger' : 'neutral'}>{reviewCopy.queue.openConflicts(conflicts)}</Badge>
        <Badge>{copy.hiddenCount(hidden)}</Badge>
        <span className="text-[var(--vt-text-secondary)]">
          {copy.latestImport} · {latestImport === null ? '—' : formatCaseTime(latestImport, info.timezone)}
        </span>
      </div>
      <Section headingLevel={3} className="vt-detail-facts">
        <KeyFacts items={[
          { label: copy.caseTemplate, value: templateLabel ?? info.template },
          { label: workspace.timezone, value: info.timezone },
          ...(time === null ? [] : [{ label: copy.caseTime, value: <span className="vt-insp-mono">{formatCaseTime(time, info.timezone)}</span> }]),
          { label: copy.caseCounts, value: copy.counts(snapshot.sources.length, snapshot.entities.length, snapshot.relations.length) },
        ]} />
      </Section>
      <Section headingLevel={3} title={zhCN.actions.caseBrief}>
        <p className={`whitespace-pre-wrap ${briefExpanded ? '' : 'vt-detail-clamp-three'}`}>{brief?.text.trim() || copy.briefUnset}</p>
        {brief?.text.trim() && <button type="button" className="vt-insp-btn-ghost" aria-expanded={briefExpanded}
          onClick={() => setBriefExpanded(!briefExpanded)}>{briefExpanded ? copy.hideBrief : copy.showBrief}</button>}
      </Section>

      {reviewQueue}
      <HiddenObjectsCard snapshot={snapshot} editing={!readOnly} />
      <MergedEntitiesCard snapshot={snapshot} editing={!readOnly} />
      <Section headingLevel={3} title={copy.knownAliases} collapsible defaultOpen={false} count={copy.aliasRuleCount(knownAliases.length)}>
        {knownAliases.length ? <ul className="vt-insp-list">
          {knownAliases.map(([primary, ...aliases]) => <li key={primary}>{copy.aliasRuleSummary(primary, aliases)}</li>)}
        </ul> : copy.noAliasRules}
      </Section>

      <DecisionHistory snapshot={snapshot} />
    </div>
  );
}
