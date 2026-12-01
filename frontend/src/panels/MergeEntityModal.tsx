import { useMemo, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import { getEntityDisplayName } from '../api/types';
import { CaseDialog } from '../cases/CaseDialog';
import { Button } from '../components/ui';
import { isManualEntity, matchesMergeSelection, mergePrimaryOptions, mergeRoots } from '../engine/entities';
import { inspector, zhCN } from '../i18n/zh-CN';
import { manualEntities } from '../i18n/zh-CN/manual-entities';
import { mergeEntitiesCopy as copy } from '../i18n/zh-CN/merge-entities';
import { canEditCase, useWorkbenchStore } from '../store/workbenchStore';

export function MergeEntityModal({ caseId, entityIds, onClose }: {
  caseId: string;
  entityIds: string[];
  onClose: () => void;
}) {
  const editable = useWorkbenchStore(s => canEditCase(s, caseId));
  const isFixture = useWorkbenchStore(s => s.appMode === 'fixture');
  const snapshot = useWorkbenchStore(s => s.snapshot?.case.id === caseId ? s.snapshot : null);
  const entities = useWorkbenchStore(s => s.entityById);
  const selection = useWorkbenchStore(s => s.selectedEntityIds);
  const selectedRelations = useWorkbenchStore(s => s.selectedRelationIds);
  const roots = useMemo(() => mergeRoots(entityIds, id => entities[id]), [entityIds, entities]);
  const primaryOptions = roots ? mergePrimaryOptions(roots) : [];
  const primaryIds = new Set(primaryOptions.map(({ id }) => id));
  const [choice, setChoice] = useState<{ id?: string; name?: string }>(() => ({ id: primaryOptions[0]?.id }));
  const primary = primaryOptions.find(({ id }) => id === choice.id) ?? primaryOptions[0];
  const displayName = primary ? getEntityDisplayName(primary) : '';
  const nameDraft = choice.id === primary?.id ? choice.name : undefined;

  const [openingSelection] = useState(selection);
  const [openingVersion] = useState(snapshot?.version);
  const [minimumVersion, setMinimumVersion] = useState<number>();
  const [failure, setFailure] = useState<'failed' | 'unknownResult'>();
  const [submitting, setSubmitting] = useState(false);
  const pending = useRef(false);
  const selectionValid = selection === openingSelection && matchesMergeSelection(entityIds, selection, selectedRelations);
  const waitingForVersion = minimumVersion !== undefined && (snapshot?.version ?? -1) < minimumVersion;
  const canSubmit = editable && selectionValid && primary && snapshot &&
    !submitting && !waitingForVersion && failure !== 'unknownResult';

  const impact = useMemo(() => {
    const ids = new Set(entityIds);
    const counts = new Map<string, number>();
    const externalByEntity = new Map<string, number>();
    let internal = 0;
    let external = 0;
    let duplicateGroups = 0;
    let staleConflicts = 0;
    const originalCounts = new Map<string, number>();
    const projectedGroups = new Map<string, { originalPairs: Set<string>; relationIds: Set<string> }>();
    for (const relation of snapshot?.relations ?? []) {
      const { from_entity: from, to_entity: to, relation_type, modality } = relation;
      const fromSelected = ids.has(from);
      const toSelected = ids.has(to);
      if (fromSelected) counts.set(from, (counts.get(from) ?? 0) + 1);
      if (toSelected && from !== to) counts.set(to, (counts.get(to) ?? 0) + 1);
      if (fromSelected && toSelected && from !== to) internal++;
      if (fromSelected !== toSelected) {
        const endpoint = fromSelected ? from : to;
        externalByEntity.set(endpoint, (externalByEntity.get(endpoint) ?? 0) + 1);
        external++;
      }
      const projectedFrom = ids.has(from) ? primary?.id ?? from : from;
      const projectedTo = ids.has(to) ? primary?.id ?? to : to;
      const originalKey = JSON.stringify([from, to, relation_type, modality]);
      originalCounts.set(originalKey, (originalCounts.get(originalKey) ?? 0) + 1);
      const key = JSON.stringify([projectedFrom, projectedTo, relation_type, modality]);
      const group = projectedGroups.get(key) ?? { originalPairs: new Set<string>(), relationIds: new Set<string>() };
      group.originalPairs.add(originalKey);
      group.relationIds.add(relation.id);
      projectedGroups.set(key, group);
    }
    duplicateGroups = [...projectedGroups.values()].filter(group => group.relationIds.size > 1 &&
      group.originalPairs.size > 1 && [...group.originalPairs].every(key => originalCounts.get(key) === 1)).length;
    for (const review of snapshot?.reviews ?? []) if (review.kind === 'conflict' && review.status === 'open' &&
      review.conflict_relation_ids.some(id => (snapshot?.relations ?? []).some(r => r.id === id && ids.has(r.from_entity) && ids.has(r.to_entity)))) staleConflicts++;
    return { counts, internal, external, externalByEntity, duplicateGroups, staleConflicts };
  }, [entityIds, snapshot?.relations, snapshot?.reviews, primary?.id]);

  const dismiss = () => {
    if (!pending.current) onClose();
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending.current || !canSubmit) return;
    const current = useWorkbenchStore.getState();
    if (current.selectedEntityIds !== openingSelection || current.snapshot?.version !== snapshot.version) return;
    pending.current = true;
    setSubmitting(true);
    setFailure(undefined);
    const name = nameDraft?.trim();
    try {
      const ok = await current.mergeEntities(caseId, {
        canonical_id: primary.id,
        alias_ids: entityIds.filter(id => id !== primary.id),
        ...(name && name !== displayName && { canonical_name: name }),
        version: snapshot.version,
      });
      if (ok) onClose();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'stale_version') {
        const reportedVersion = error.details?.version;
        setMinimumVersion(Math.max(snapshot.version + 1,
          typeof reportedVersion === 'number' && Number.isSafeInteger(reportedVersion) ? reportedVersion : 0));
      } else {
        setFailure(error instanceof ApiError ? 'failed' : 'unknownResult');
      }
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  };

  return (
    <CaseDialog title={zhCN.actions.mergeEntities} onClose={dismiss} closeDisabled={submitting}>
      <form onSubmit={event => void handleSubmit(event)} className="vt-dialog-body space-y-4">
        {isFixture && (
          <p className="text-xs text-[var(--vt-text-secondary)]">{zhCN.app.fixtureReadOnlyNotice}</p>
        )}

        <p className="text-xs text-[var(--vt-text-secondary)]">
          {primaryOptions.some(isManualEntity) ? copy.manualPrimary : copy.choosePrimary}
        </p>

        <div className="grid max-h-64 grid-cols-2 gap-3 overflow-auto p-0.5">
          {roots?.map(entity => {
            const selected = primary?.id === entity.id;
            const name = getEntityDisplayName(entity);
            return (
              <Button
                key={entity.id}
                type="button"
                onClick={() => { if (!selected) setChoice({ id: entity.id }); }}
                disabled={submitting || !selectionValid || !primaryIds.has(entity.id)}
                aria-pressed={selected}
                className="min-w-0 flex-col text-left"
                style={{
                  alignItems: 'flex-start',
                  padding: 'var(--vt-space-3)',
                  backgroundColor: selected ? 'var(--vt-bg-selected)' : undefined,
                  borderColor: selected ? 'var(--vt-fg-link)' : undefined,
                }}
              >
                <span className="w-full truncate text-xs font-semibold" title={name}>{name}</span>
                {name !== entity.name && (
                  <span className="w-full truncate text-[11px] text-[var(--vt-text-secondary)]" title={entity.name}>
                    {entity.name}
                  </span>
                )}
                <span className="text-[11px] text-[var(--vt-text-secondary)]">
                  {zhCN.entityTypes[entity.type]} · {inspector.relatedRelations(impact.counts.get(entity.id) ?? 0)}
                </span>
                {entity.aliases.length > 0 && (
                  <span className="w-full truncate text-[11px] text-[var(--vt-text-secondary)]">
                    {manualEntities.aliases} · {entity.aliases.join('、')}
                  </span>
                )}
                {primaryIds.has(entity.id) && (
                  <span className={`text-[11px] ${selected ? 'text-fg-link' : 'text-fg-secondary'}`}>
                    {selected ? copy.primary : copy.choose}
                  </span>
                )}
              </Button>
            );
          })}
        </div>

        {primary && (
          <>
            <div className="space-y-1 text-xs text-[var(--vt-text-secondary)]" aria-live="polite">
              <p>{copy.impact(impact.internal, impact.external - (impact.externalByEntity.get(primary.id) ?? 0))}</p>
              {impact.staleConflicts > 0 && <p className="rounded-vt-sm bg-warning-bg px-2 py-1 text-warning-fg">{copy.staleConflicts(impact.staleConflicts)}</p>}
              {impact.duplicateGroups > 0 && <p className="rounded-vt-sm bg-warning-bg px-2 py-1 text-warning-fg">{copy.duplicateGroups(impact.duplicateGroups)}</p>}
              {impact.internal > 0 && <p>{copy.internalNote}</p>}
            </div>
            <div>
              <label htmlFor="canonical-name-input" className="mb-1 block text-[11px] text-[var(--vt-text-secondary)]">
                {copy.name}
              </label>
              <input
                id="canonical-name-input"
                type="text"
                disabled={submitting || !selectionValid}
                value={nameDraft ?? displayName}
                onChange={event => setChoice({ id: primary.id, name: event.target.value })}
                className="w-full rounded-md border border-[var(--vt-border)] bg-[var(--vt-surface-bg)] px-2.5 py-1.5 text-xs"
              />
            </div>
          </>
        )}

        {(!selectionValid || !roots) ? (
          <p role="status" className="rounded-vt-sm border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-fg">{copy.selectionChanged}</p>
        ) : (minimumVersion !== undefined || snapshot?.version !== openingVersion) && (
          <p role="status" className="rounded-vt-sm border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-fg">{copy.stale}</p>
        )}
        {failure && <p role="alert" className="rounded-vt-sm border border-danger-border bg-danger-bg px-3 py-2 text-xs text-danger-fg">{copy[failure]}</p>}

        <div className="flex justify-end gap-2 pt-1">
          {waitingForVersion && selectionValid && editable && (
            <Button
              type="button"
              disabled={submitting}
              onClick={() => {
                const state = useWorkbenchStore.getState();
                if (canEditCase(state, caseId)) void state.refreshSnapshot(true, { targetVersion: minimumVersion });
              }}
            >
              {copy.refresh}
            </Button>
          )}
          <Button type="button" variant="secondary" onClick={dismiss} disabled={submitting}>
            {zhCN.actions.cancel}
          </Button>
          <Button type="submit" variant="primary" disabled={!canSubmit}>
            {submitting ? copy.submitting : zhCN.actions.confirm}
          </Button>
        </div>
      </form>
    </CaseDialog>
  );
}
