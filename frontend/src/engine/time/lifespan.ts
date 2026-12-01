import type { Snapshot } from '../../api/types';
import { relationTypeLabel } from '../../inspector/relationDisplay';
import { getEntityFirstSeen } from '../entities';
import { hasFallbackReferenceStart } from './histogram';
import type { TimeSpan } from './span';

export function computeSelectedLifespan(
  snapshot: Snapshot, selection: { kind: string; id?: string } | null, fullSpan: TimeSpan,
) {
  if (selection?.kind === 'relation') {
    const relation = snapshot.relations.find(row => row.id === selection.id);
    if (!relation) return null;
    return {
      kind: 'relation' as const, label: [relationTypeLabel(relation), relation.statement].filter(Boolean).join(' · '),
      startTs: relation.display_valid_at_ts, endTs: relation.invalid_at_ts ?? fullSpan.maxTs,
      openEnded: relation.invalid_at_ts === null, inferredStart: relation.valid_at_inferred,
      fallbackReferenceStart: hasFallbackReferenceStart(relation, id =>
        snapshot.sources.some(source => source.id === id && source.reference_time_origin === 'fallback')),
    };
  }
  if (selection?.kind === 'entity') {
    const entity = snapshot.entities.find(row => row.id === selection.id);
    if (!entity) return null;
    const startTs = getEntityFirstSeen(entity);
    let endTs = startTs;
    let openEnded = false;
    const markers = new Set<number>();
    for (const relation of snapshot.relations) {
      if (relation.from_entity === entity.id || relation.to_entity === entity.id) {
        markers.add(relation.display_valid_at_ts);
        openEnded ||= relation.invalid_at_ts === null;
        endTs = Math.max(endTs, relation.invalid_at_ts ?? fullSpan.maxTs);
      }
    }
    return {
      kind: 'entity' as const, label: entity.display_name || entity.name,
      startTs, endTs, openEnded, inferredStart: false,
      markers: [...markers].sort((a, b) => a - b),
    };
  }
  return null;
}
