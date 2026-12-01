import type { Entity } from '../api/types';

export function getEntityFirstSeen(entity: Entity): number {
  return entity.first_seen_ts;
}

export function isManualEntity(entity: Entity): boolean {
  return entity.origin === 'manual' || entity.origin === 'manual_linked';
}

export function mergeRoots(
  ids: readonly string[],
  lookup: (id: string) => Entity | undefined,
): Entity[] | null {
  if (ids.length < 2 || new Set(ids).size !== ids.length) return null;
  const roots = ids.map(lookup);
  const type = roots[0]?.type;
  return roots.every((root): root is Entity => root !== undefined && root.type === type)
    ? roots : null;
}

export function mergePrimaryOptions(roots: Entity[]): Entity[] {
  const manual = roots.filter(isManualEntity);
  return manual.length ? manual : roots;
}

export function matchesMergeSelection(
  ids: readonly string[],
  selectedEntityIds: readonly string[],
  selectedRelationIds: readonly string[],
): boolean {
  if (selectedRelationIds.length || ids.length !== selectedEntityIds.length) return false;
  const selected = new Set(selectedEntityIds);
  return ids.every(id => selected.delete(id));
}
