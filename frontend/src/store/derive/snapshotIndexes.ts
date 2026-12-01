import type { Entity, Relation, ReviewItem, Snapshot, Source } from '../../api/types';
import type { WorkbenchState } from '../workbenchStore';
import type { InspectionTarget } from './inspectorNav';

export const EMPTY_REVEALED_ENTITIES: ReadonlySet<string> = new Set<string>();

export interface SnapshotIndexes {
  entityById: Record<string, Entity>;
  relationsById: Record<string, Relation>;
  sourceById: Record<string, Source>;
  reviewsById: Record<string, ReviewItem>;
  relationsByEntityId: Record<string, Relation[]>;
}

export function buildSnapshotIndexes(
  snapshot: Snapshot | null,
  prevState?: Pick<
    WorkbenchState,
    | 'snapshot'
    | 'entityById'
    | 'relationsById'

    | 'sourceById'
    | 'reviewsById'
    | 'relationsByEntityId'
  >,
): SnapshotIndexes {
  if (!snapshot) {
    return {
      entityById: {},
      relationsById: {},
      sourceById: {},
      reviewsById: {},
      relationsByEntityId: {},
    };
  }
  const prevSnap = prevState?.snapshot ?? null;

  let entityById = prevState?.entityById;
  if (!prevSnap || !entityById || prevSnap.entities !== snapshot.entities) {
    entityById = {};
    for (const entity of snapshot.entities) {
      entityById[entity.id] = entity;
    }
  }

  let relationsById = prevState?.relationsById;
  let relationsByEntityId = prevState?.relationsByEntityId;
  if (
    !prevSnap ||
    !relationsById ||
    !relationsByEntityId ||
    prevSnap.relations !== snapshot.relations
  ) {
    relationsById = {};
    relationsByEntityId = {};
    for (const relation of snapshot.relations) {
      relationsById[relation.id] = relation;
      (relationsByEntityId[relation.from_entity] ??= []).push(relation);
      if (relation.to_entity !== relation.from_entity) {
        (relationsByEntityId[relation.to_entity] ??= []).push(relation);
      }
    }
  }

  let sourceById = prevState?.sourceById;
  if (!prevSnap || !sourceById || prevSnap.sources !== snapshot.sources) {
    sourceById = {};
    for (const source of snapshot.sources) {
      sourceById[source.id] = source;
    }
  }

  let reviewsById = prevState?.reviewsById;
  if (!prevSnap || !reviewsById || prevSnap.reviews !== snapshot.reviews) {
    reviewsById = {};
    for (const review of snapshot.reviews) {
      reviewsById[review.id] = review;
    }
  }

  return {
    entityById,
    relationsById,

    sourceById,
    reviewsById,
    relationsByEntityId,
  };
}

export function indexForInspection(indexes: SnapshotIndexes, kind: InspectionTarget['kind']) {
  switch (kind) {
    case 'entity': return indexes.entityById;
    case 'relation': return indexes.relationsById;

  }
}

export function keepIndexedIds(ids: string[], index: Record<string, unknown>): string[] {
  return ids.every(id => Object.hasOwn(index, id)) ? ids : ids.filter(id => Object.hasOwn(index, id));
}

export function keepExistingReveals(
  ids: ReadonlySet<string>,
  entities: Record<string, Entity>,
): ReadonlySet<string> {
  if (ids.size === 0) return EMPTY_REVEALED_ENTITIES;
  const kept = new Set([...ids].filter((id) => Object.hasOwn(entities, id)));
  return kept.size === ids.size ? ids : kept.size ? kept : EMPTY_REVEALED_ENTITIES;
}
