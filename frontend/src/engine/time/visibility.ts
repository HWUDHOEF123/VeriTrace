import type { Entity, Relation, Snapshot, TemporalStatus, VerificationState } from '../../api/types';
import type { CanvasFilters } from '../canvasFilters';
import { getEntityFirstSeen } from '../entities';
import { relationCategory } from '../relationColors';
import type { TimelineRange } from './span';

export interface TemporalRelationState {
  visible: boolean;
  faded: boolean;
  temporalStatus: TemporalStatus;
  verificationState: VerificationState;
  hasOpenConflict: boolean;
}

export interface TemporalEvalResult {
  entityVisible: Map<string, boolean>;
  entityFuture: Map<string, boolean>;
  hiddenEntities: ReadonlySet<string>;
  pathEntityIds?: ReadonlySet<string>;
  relationState: Map<string, TemporalRelationState>;
}

export function isValidRelationInterval(startTs: number, endTs: number | null): boolean {
  return Number.isSafeInteger(startTs) && (endTs === null || (Number.isSafeInteger(endTs) && endTs > startTs));
}

export function getRelationTemporalStatus(relation: Relation, asOfTs: number): TemporalStatus {
  if (asOfTs < relation.display_valid_at_ts) return 'future';
  return relation.invalid_at_ts !== null && asOfTs >= relation.invalid_at_ts ? 'expired' : 'active';
}

export function relationInTimelineRange(relation: Relation, range?: TimelineRange | null): boolean {
  return !range || range.minTs >= range.maxTs || (relation.display_valid_at_ts <= range.maxTs &&
    (range.startsOnly ? relation.display_valid_at_ts >= range.minTs :
      relation.invalid_at_ts === null || relation.invalid_at_ts > range.minTs));
}

export function hiddenInGraph(item?: { hidden?: boolean }, from?: Entity, to?: Entity): boolean {
  return Boolean(item?.hidden || from?.hidden || to?.hidden);
}

export function isMergeInternalRelation(relation: Relation): boolean {
  return relation.from_entity === relation.to_entity && relation.raw_from_entity !== relation.raw_to_entity;
}

export function entityPassesCanvas(
  entity: Entity, isFuture: boolean, filters: CanvasFilters, manuallyRevealed = false, onPath = false,
): boolean {
  return onPath || ((!entity.hidden || filters.hiddenObjects !== 'omit') &&
    ((!entity.hidden && manuallyRevealed) || (!isFuture && filters.entityTypes[entity.type] === true)));
}

export function relationPassesCanvas(
  relation: Relation, status: TemporalStatus, filters: CanvasFilters, hiddenEndpoint = false,
): boolean {
  return (filters.hiddenObjects !== 'omit' || !(relation.hidden || hiddenEndpoint)) &&
    (status !== 'expired' || filters.showHistory) && status !== 'future' &&
    (relation.best_source_tier === null ? filters.includeUntiered : filters.tiers[relation.best_source_tier]) &&
    (filters.verification === 'any' || filters.verification === relation.verification_state ||
      (filters.verification === 'not_refuted' && relation.verification_state !== 'refuted')) &&
    (filters.review === 'any' ||
      ((filters.review === 'pending' || filters.review === 'conflict') && relation.has_open_conflict) ||
      ((filters.review === 'pending' || filters.review === 'timeline_proposal') && relation.has_open_timeline_proposal)) &&
    (filters.relationCategory === null || relationCategory(relation.relation_type) === filters.relationCategory) &&
    (filters.showHypotheses || !relation.is_unsourced_hypothesis) &&
    (!filters.hideSynthetic || !hasSyntheticEvidence(relation));
}

const legacySyntheticEvidence = new WeakMap<Relation['evidences'], boolean>();

function hasSyntheticEvidence(relation: Relation): boolean {
  if (relation.has_synthetic_evidence !== undefined) return relation.has_synthetic_evidence;
  // Older snapshots only include evidence previews. Scan each preview once.
  const cached = legacySyntheticEvidence.get(relation.evidences);
  if (cached !== undefined) return cached;
  const synthetic = relation.evidences.some(evidence => evidence.synthetic);
  legacySyntheticEvidence.set(relation.evidences, synthetic);
  return synthetic;
}

/** Evaluate visibility and independent visual channels in O(V + E). [F3] */
export function computeVisibleGraph(
  snapshot: Snapshot,
  asOfTs: number,
  filters: CanvasFilters,
  options?: {
    revealEntityIds?: ReadonlySet<string>;
    pathEntityIds?: ReadonlySet<string>;
    pathRelationIds?: ReadonlySet<string>;
    timeRange?: TimelineRange | null;
  },
): TemporalEvalResult {
  const entityVisible = new Map<string, boolean>();
  const entityFuture = new Map<string, boolean>();
  const relationState = new Map<string, TemporalRelationState>();
  const hiddenEntities = new Set<string>();
  const incidentEntities = filters.connectedOnly ? new Set<string>() : null;
  const timeRange = options?.timeRange;

  for (const entity of snapshot.entities) {
    const isFuture = getEntityFirstSeen(entity) > asOfTs;
    entityFuture.set(entity.id, isFuture);
    if (entity.hidden) hiddenEntities.add(entity.id);
    entityVisible.set(entity.id, entityPassesCanvas(entity, isFuture, filters,
      options?.revealEntityIds?.has(entity.id), options?.pathEntityIds?.has(entity.id)));
  }

  for (const relation of snapshot.relations) {
    const temporalStatus = getRelationTemporalStatus(relation, asOfTs);
    const onPath = options?.pathRelationIds?.has(relation.id) === true;
    const inRange = relationInTimelineRange(relation, timeRange);
    const hiddenEndpoint = hiddenEntities.has(relation.from_entity) || hiddenEntities.has(relation.to_entity);
    const faded = !onPath && (relation.hidden || hiddenEndpoint);
    const eligible = (inRange || onPath || incidentEntities !== null) && !isMergeInternalRelation(relation) &&
      entityVisible.get(relation.from_entity) === true &&
      entityVisible.get(relation.to_entity) === true &&
      isValidRelationInterval(relation.display_valid_at_ts, relation.invalid_at_ts) &&
      temporalStatus !== 'future' &&
      (onPath || relationPassesCanvas(relation, temporalStatus, filters, hiddenEndpoint));

    relationState.set(relation.id, {
      faded,
      visible: eligible && (inRange || onPath),
      temporalStatus,
      verificationState: relation.verification_state,
      hasOpenConflict: relation.has_open_conflict,
    });
    // The time range filters relations only. [F3]
    if (eligible && !faded && incidentEntities) {
      incidentEntities.add(relation.from_entity);
      incidentEntities.add(relation.to_entity);
    }
  }

  if (incidentEntities) {
    for (const [id, visible] of entityVisible) {
      if (visible && !incidentEntities.has(id) && !options?.pathEntityIds?.has(id) &&
        (!options?.revealEntityIds?.has(id) || hiddenEntities.has(id))) entityVisible.set(id, false);
    }
    // Faded links cannot keep their endpoints on the connected-only canvas.
    for (const relation of snapshot.relations) {
      const state = relationState.get(relation.id)!;
      if (state.faded && (!entityVisible.get(relation.from_entity) || !entityVisible.get(relation.to_entity))) state.visible = false;
    }
  }

  return { pathEntityIds: options?.pathEntityIds, entityVisible, entityFuture, hiddenEntities, relationState };
}

export function timelineRelations(snapshot: Snapshot, showHidden: boolean): Relation[] {
  if (showHidden) return snapshot.relations;
  const hidden = new Set(snapshot.entities.filter(entity => entity.hidden).map(entity => entity.id));
  return snapshot.relations.filter(relation =>
    !relation.hidden && !hidden.has(relation.from_entity) && !hidden.has(relation.to_entity));
}
