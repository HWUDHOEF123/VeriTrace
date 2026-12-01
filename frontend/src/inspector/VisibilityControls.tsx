import { relationLabel } from './relationDisplay';
import { EyeOff } from 'lucide-react';
import { getEntityDisplayName, type Entity, type Relation, type Snapshot } from '../api/types';
import { useVisibilityCommand } from '../canvas/commands/visibility';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { useWorkbenchStore } from '../store/workbenchStore';
import { InspectorCard, InspectorLink } from './InspectorCard';

export function useVisibilityChange(snapshot: Snapshot) {
  const { change, busy, status } = useVisibilityCommand();
  return { busy, status, change: (entities: readonly Entity[], relations: readonly Relation[], hidden: boolean) =>
    change(snapshot, entities.map(({ id }) => id), relations.map(({ id }) => id), hidden) };
}

export function VisibilityNotice({ text }: { text: string }) {
  return (
    <p className="flex items-start gap-1.5 text-xs leading-relaxed text-[var(--vt-text-secondary)]">
      <EyeOff size={13} className="mt-0.5 shrink-0 text-[var(--vt-warning-text)]" aria-hidden="true" />
      <span>{text}</span>
    </p>
  );
}

export function RelationVisibilityNotice({ relation, snapshot, readOnly }: {
  relation: Relation; snapshot: Snapshot; readOnly: boolean;
}) {
  const { change, busy, status } = useVisibilityChange(snapshot);
  const from = useWorkbenchStore(s => s.entityById[relation.from_entity]);
  const to = useWorkbenchStore(s => s.entityById[relation.to_entity]);
  const hiddenEndpoints = [...new Set([from, to])].filter(entity => entity?.hidden);
  if (!relation.hidden && !hiddenEndpoints.length) return null;

  return (
    <InspectorCard tone="warning">
      {relation.hidden && <VisibilityNotice text={copy.hiddenRelation} />}
      {relation.hidden && !readOnly && (
        <button type="button" className="vt-insp-btn-subtle" disabled={busy} onClick={() => void change([], [relation], false)}>
          {copy.restore}
        </button>
      )}
      {hiddenEndpoints.length > 0 && (
        <>
          <VisibilityNotice text={copy.hiddenEndpoint} />
          <ul className="flex flex-wrap gap-1.5 pt-0.5">
            {hiddenEndpoints.map(entity => (
              <li key={entity.id}>
                {!readOnly ? (
                  <button
                    type="button"
                    className="vt-insp-btn-subtle"
                    onClick={() => useWorkbenchStore.getState().navigateInspector({ kind: 'entity', id: entity.id })}
                  >
                    {copy.restoreObject(getEntityDisplayName(entity))}
                  </button>
                ) : (
                  <InspectorLink entry={{ kind: 'entity', id: entity.id }}>
                    {getEntityDisplayName(entity)}
                  </InspectorLink>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {status && <p role="status" className="text-[11px] text-[var(--vt-warning-text)]">{status}</p>}
    </InspectorCard>
  );
}

export function HiddenObjectsCard({ snapshot, editing = false }: { snapshot: Snapshot; editing?: boolean }) {
  const { change, busy, status } = useVisibilityChange(snapshot);
  const entities = snapshot.entities.filter(entity => entity.hidden);
  const relations = snapshot.relations.filter(relation => relation.hidden);
  const count = entities.length + relations.length;
  const hasHidden = count > 0;

  return (
    <InspectorCard
      title={copy.hiddenObjects}
      collapsible
      defaultOpen
      badge={hasHidden ? copy.recordCount(count) : undefined}
      action={editing && hasHidden ? (
        <button
          type="button"
          className="vt-insp-btn-primary !min-h-[var(--vt-control-sm)]"
          disabled={busy}
          onClick={() => void change(entities, relations, false)}
        >
          {copy.restoreAll}
        </button>
      ) : undefined}
    >
      {hasHidden ? (
        <ul className="vt-insp-list">
          {entities.map(entity => (
            <li key={`ent:${entity.id}`} className="flex items-center justify-between gap-2">
              <InspectorLink entry={{ kind: 'entity', id: entity.id }} inspectOnly>
                {getEntityDisplayName(entity)}
              </InspectorLink>
              {editing && (
                <button
                  type="button"
                  className="vt-insp-btn-ghost shrink-0"
                  disabled={busy}
                  aria-label={copy.restoreObject(getEntityDisplayName(entity))}
                  onClick={() => void change([entity], [], false)}
                >
                  {copy.restore}
                </button>
              )}
            </li>
          ))}
          {relations.map(relation => (
            <li key={`relation:${relation.id}`} className="flex items-center justify-between gap-2">
              <InspectorLink entry={{ kind: 'relation', id: relation.id }} inspectOnly>
                {relationLabel(relation)}
              </InspectorLink>
              {editing && (
                <button
                  type="button"
                  className="vt-insp-btn-ghost shrink-0"
                  disabled={busy}
                  aria-label={copy.restoreObject(relationLabel(relation))}
                  onClick={() => void change([], [relation], false)}
                >
                  {copy.restore}
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[var(--vt-text-muted)]">{copy.emptyRecycle}</p>
      )}
      {editing && status && <p role="status" className="text-[11px] text-[var(--vt-warning-text)]">{status}</p>}
    </InspectorCard>
  );
}
