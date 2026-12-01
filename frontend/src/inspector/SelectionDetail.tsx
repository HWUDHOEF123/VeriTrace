import { useMemo } from 'react';
import { getEntityDisplayName, type Snapshot } from '../api/types';
import { matchesMergeSelection, mergeRoots } from '../engine/entities';
import { canvasTools } from '../i18n/zh-CN/canvas-tools';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { zhCN } from '../i18n/zh-CN';
import { AskAnalysisButton } from './AnalysisPanel';
import { useWorkbenchStore } from '../store/workbenchStore';
import { InspectorCard, InspectorLink } from './InspectorCard';
import { relationLabel } from './relationDisplay';
import { PathDetailView } from './PathDetailView';
import type { PathQuery } from '../engine/pathfinder';

export function SelectionDetail({ ids, snapshot, query, canWrite, qaAvailable }: {
  ids: string[]; snapshot: Snapshot; query?: PathQuery; canWrite: boolean; qaAvailable: boolean;
}) {
  const entities = useWorkbenchStore(s => s.entityById);
  const mergeSelected = useWorkbenchStore(s => matchesMergeSelection(ids, s.selectedEntityIds, s.selectedRelationIds));
  const sources = useWorkbenchStore(s => s.sourceById);
  const relationsByEntityId = useWorkbenchStore(s => s.relationsByEntityId);
  const context = useMemo(() => {
    const selected = new Set(ids);
    const internal = new Map<string, NonNullable<typeof relationsByEntityId[string]>[number]>();
    const neighbors = new Map<string, number>();
    const sourceCoverage = new Map<string, number>();
    for (const id of selected) {
      const neighborsOfEntity = new Set<string>();
      const sourcesOfEntity = new Set<string>();
      for (const relation of relationsByEntityId[id] ?? []) {
        const other = relation.from_entity === id ? relation.to_entity : relation.from_entity;
        if (selected.has(other)) internal.set(relation.id, relation);
        else neighborsOfEntity.add(other);
        for (const { source_id } of relation.evidences) sourcesOfEntity.add(source_id);
      }
      for (const other of neighborsOfEntity) neighbors.set(other, (neighbors.get(other) ?? 0) + 1);
      for (const source of sourcesOfEntity) sourceCoverage.set(source, (sourceCoverage.get(source) ?? 0) + 1);
    }
    return {
      internal: [...internal.values()],
      neighbors: [...neighbors].filter(([, count]) => count === 2).map(([id]) => id),
      sources: [...sourceCoverage].filter(([, count]) => count >= 2).sort(([, a], [, b]) => b - a),
    };
  }, [ids, relationsByEntityId]);
  const pair = ids.length === 2;
  const [first, second] = ids;

  return (
    <div className="vt-insp-stack">
      {query && <PathDetailView pathQuery={query} snapshot={snapshot} />}

      <InspectorCard title={copy.context.multi_entity} badge={copy.recordCount(ids.length)}>
        <ul className="flex flex-wrap gap-1.5">
          {ids.map(id => {
            const entity = entities[id];
            if (!entity) return null;
            const name = getEntityDisplayName(entity);
            return (
              <li
                key={id}
                className="vt-insp-entity-pill"
              >
                <InspectorLink entry={{ kind: 'entity', id }}>
                  {entity.hidden ? copy.markHidden(name) : name}
                </InspectorLink>
                {!query && (
                  <button
                    type="button"
                    aria-label={copy.removeSelection(name)}
                    className="ml-0.5 rounded-full px-1 text-[var(--vt-text-muted)] hover:bg-[var(--vt-surface-hover)] hover:text-[var(--vt-text-primary)]"
                    onClick={() => useWorkbenchStore.getState().setSelection(ids.filter(other => other !== id), [], true)}
                  >
                    ×
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {canWrite && mergeSelected && mergeRoots(ids, id => entities[id]) && (
          <p className="text-vt-sm text-[var(--vt-text-muted)]">{pair ? copy.pairReady : canvasTools.mergeInToolbar}</p>
        )}
        {!query && qaAvailable && <AskAnalysisButton ids={ids} />}
      </InspectorCard>

      <InspectorCard title={pair ? copy.directRelations : copy.internalRelations} collapsible defaultOpen badge={copy.recordCount(context.internal.length)}>
        {!context.internal.length && (
          <p className="text-[var(--vt-text-muted)]">{copy.emptyContext}</p>
        )}
        <ul className="vt-insp-list">
          {context.internal.map(relation => (
            <li key={relation.id}>
              <InspectorLink entry={{ kind: 'relation', id: relation.id }}>
                {relation.hidden ? copy.markHidden(relationLabel(relation)) : relationLabel(relation)}
              </InspectorLink>
            </li>
          ))}
        </ul>
      </InspectorCard>

      {!query && pair && (
        <InspectorCard>
          <button
            type="button"
            className="vt-insp-btn-subtle"
            onClick={() => useWorkbenchStore.getState().startPath(first, second)}
          >
            {zhCN.actions.shortestPath}
          </button>
        </InspectorCard>
      )}

      {pair && (
        <InspectorCard title={copy.commonEntities} collapsible defaultOpen badge={copy.recordCount(context.neighbors.length)}>
          {!context.neighbors.length && <p className="text-[var(--vt-text-muted)]">{copy.emptyContext}</p>}
          <ul className="flex flex-wrap gap-1.5">
            {context.neighbors.map(id => {
              const entity = entities[id];
              if (!entity) return null;
              const name = getEntityDisplayName(entity);
              return (
                <li
                  key={id}
                  className="vt-insp-entity-pill"
                >
                  <InspectorLink entry={{ kind: 'entity', id }}>
                    {entity.hidden ? copy.markHidden(name) : name}
                  </InspectorLink>
                </li>
              );
            })}
          </ul>
        </InspectorCard>
      )}

      <InspectorCard title={copy.commonSources} collapsible defaultOpen badge={copy.recordCount(context.sources.length)}>
        {!context.sources.length && <p className="text-[var(--vt-text-muted)]">{copy.emptyContext}</p>}
        <ul className="vt-insp-list">
          {context.sources.map(([id, count]) => sources[id] && (
            <li key={id} className="flex items-baseline justify-between gap-2">
              <InspectorLink entry={{ kind: 'source', id }}>{sources[id].title}</InspectorLink>
              <span className="vt-insp-mono shrink-0 text-vt-xs text-[var(--vt-text-muted)]">{copy.coverage(count)}</span>
            </li>
          ))}
        </ul>
      </InspectorCard>
    </div>
  );
}
