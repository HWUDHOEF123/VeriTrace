import { getEntityDisplayName, type Entity, type Relation } from '../../api/types';
import { useWorkbenchStore } from '../../store/workbenchStore';

export function useEntity(id: string): Entity | undefined {
  return useWorkbenchStore(s => Object.hasOwn(s.entityById, id) ? s.entityById[id] : undefined);
}

export function useRelation(id: string): Relation | undefined {
  return useWorkbenchStore(s => Object.hasOwn(s.relationsById, id) ? s.relationsById[id] : undefined);
}

export function useEntityName(id: string) {
  const entity = useEntity(id);
  return entity ? getEntityDisplayName(entity) : id;
}

export function useSourceTitle(id: string) {
  return useWorkbenchStore(s => s.sourceById[id]?.title ?? id);
}
