import { AskAnalysisButton } from './AnalysisPanel';
import { useId, useMemo, useState, type KeyboardEvent } from 'react';
import { ArrowLeftRight, ArrowRight, X } from 'lucide-react';
import { getEntityDisplayName, type Entity, type Snapshot } from '../api/types';
import { resolveWorkbenchPath, type PathQuery } from '../engine/pathfinder';
import { formatCaseTime } from '../engine/time/format';
import { computeTimeSpan } from '../engine/temporal';
import { zhCN } from '../i18n/zh-CN';
import { useWorkbenchStore } from '../store/workbenchStore';
import { selectSettledAsOfTs } from '../store/selectors/timeline';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { matches } from '../panels/objectBrowser/useObjectSearch';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { EvidenceImage } from './EvidenceImage';
import { InspectorCard } from './InspectorCard';
import { formatRelationInterval, isUnsourcedManualVerified, relationLabel, relationTypeLabel, VerificationBadges } from './relationDisplay';

function PathEndpoint({ label, entities, value, onChange }: {
  label: string;
  entities: Entity[];
  value: string;
  onChange: (id: string) => void;
}) {
  const id = useId();
  const listId = id + '-options';
  const [query, setQuery] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const current = entities.find(entity => entity.id === value);
  const entityLabel = (entity: Entity) => {
    const name = getEntityDisplayName(entity);
    return entity.hidden ? copy.markHidden(name) : name;
  };
  const currentLabel = current ? entityLabel(current) : '';
  const results = query === null ? [] : entities.filter(entity =>
    matches(query.trim().toLowerCase(), getEntityDisplayName(entity), entity.name, ...entity.aliases));
  const highlighted = Math.min(cursor, results.length - 1);
  const optionId = (index: number) => listId + '-' + index;

  function open() {
    if (query !== null) return;
    setQuery('');
    setCursor(0);
  }

  function select(entity: Entity) {
    onChange(entity.id);
    setQuery(null);
  }

  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape' && query !== null) {
      event.preventDefault();
      event.stopPropagation();
      setQuery(null);
    } else if (event.key === 'Enter' && results[highlighted]) {
      event.preventDefault();
      select(results[highlighted]);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (query === null) open();
      else if (results.length) {
        const next = (highlighted + (event.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length;
        setCursor(next);
        document.getElementById(optionId(next))?.scrollIntoView?.({ block: 'nearest' });
      }
    }
  }

  return <div className="relative min-w-0">
    <label htmlFor={id} className="mb-1 block text-vt-xs text-[var(--vt-text-muted)]">{label}</label>
    <input
      id={id}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={query !== null}
      aria-controls={query !== null ? listId : undefined}
      aria-activedescendant={highlighted >= 0 ? optionId(highlighted) : undefined}
      className="vt-input !py-1 text-vt-sm"
      placeholder={currentLabel || copy.pathSearchEntity}
      title={currentLabel || undefined}
      value={query ?? currentLabel}
      data-entity-id={value || undefined}
      onFocus={open}
      onClick={open}
      onBlur={() => setQuery(null)}
      onKeyDown={handleKey}
      onChange={event => {
        setQuery(event.target.value);
        setCursor(0);
      }}
    />
    {query !== null && (
      <div className="absolute inset-x-0 top-full z-20 mt-1 max-h-48 overflow-auto rounded-md border border-[var(--vt-border)] bg-[var(--vt-surface-elevated)] p-1 shadow-lg">
        <ul id={listId} role="listbox" aria-label={label}>
          {results.map((entity, index) => <li
            key={entity.id}
            id={optionId(index)}
            role="option"
            aria-selected={index === highlighted}
            className={`cursor-pointer break-words rounded px-2 py-1 text-vt-sm text-[var(--vt-text-primary)] ${index === highlighted ? 'bg-[var(--vt-accent-soft)]' : 'hover:bg-[var(--vt-surface-hover)]'}`}
            onMouseDown={event => event.preventDefault()}
            onClick={() => select(entity)}
          >{entityLabel(entity)}</li>)}
        </ul>
        {!results.length && <p role="status" className="px-2 py-1 text-vt-sm text-[var(--vt-text-muted)]">{objectBrowser.noResults}</p>}
      </div>
    )}
  </div>;
}

export interface PathDetailViewProps {
  pathQuery: PathQuery;
  snapshot: Snapshot;
}

export function PathDetailView({ pathQuery, snapshot }: PathDetailViewProps) {
  const [{ caseId, revealedImageIds }, setImageReveal] = useState(() => ({
    caseId: snapshot.case.id,
    revealedImageIds: new Set<string>(),
  }));
  if (caseId !== snapshot.case.id) {
    setImageReveal({ caseId: snapshot.case.id, revealedImageIds: new Set() });
  }
  const timelineTs = useWorkbenchStore(selectSettledAsOfTs);
  const timelineMoving = useWorkbenchStore(s => s.isScrubbing || s.isPlaying);
  const entityTypes = useWorkbenchStore((s) => s.filters.entityTypes);
  const setPathOptions = useWorkbenchStore((s) => s.setPathOptions);
  const clearPath = useWorkbenchStore((s) => s.clearPath);
  const navigate = useWorkbenchStore(s => s.navigateInspector);
  const selectedRelationIds = useWorkbenchStore((s) => s.selectedRelationIds);

  const sortedEntities = useMemo(
    () =>
      [...snapshot.entities].sort((a, b) =>
        getEntityDisplayName(a).localeCompare(getEntityDisplayName(b), 'zh-CN'),
      ),
    [snapshot.entities],
  );

  const entityNameById = useMemo(
    () => new Map(snapshot.entities.map((e) => [e.id, getEntityDisplayName(e)])),
    [snapshot.entities],
  );
  const latestTs = useMemo(() => computeTimeSpan(snapshot).maxTs, [snapshot]);
  const formatTime = (ts: number) => formatCaseTime(ts, snapshot.case.timezone);

  const result = resolveWorkbenchPath(snapshot, pathQuery, timelineTs, entityTypes);
  const earliestConnectedTs = result?.earliestConnectedTs;
  const currentPathImageIds = (result?.found ? result.hops : []).flatMap(({ relation }) => {
    const imageId = relation.evidences[0]?.image_id;
    return imageId ? [imageId] : [];
  });
  const allCurrentImagesRevealed = currentPathImageIds.length > 0
    && currentPathImageIds.every(id => revealedImageIds.has(id));

  const hintLabel = useMemo(() => {
    if (!result?.unlockHint) return '';
    const { enableHistory, enableHypotheses, enableHidden, enableRefuted } = result.unlockHint;
    return [enableHistory && copy.pathHistory, enableHypotheses && copy.pathHypothesis, enableHidden && copy.hidden, enableRefuted && copy.pathRefuted].filter(Boolean).join('/');
  }, [result]);

  return (
    <InspectorCard
      title={zhCN.actions.shortestPath}
      collapsible
      defaultOpen
      action={(
        <button
          type="button"
          aria-label={zhCN.actions.close}
          onClick={clearPath}
          className="vt-insp-btn-ghost !px-1"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    >
      <div className="space-y-2.5">
        <AskAnalysisButton ids={result?.found ? result.entityIds : [pathQuery.fromId, pathQuery.toId]} />
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-1.5">
          <PathEndpoint label={zhCN.relation.from} entities={sortedEntities} value={pathQuery.fromId}
            onChange={fromId => setPathOptions({ fromId })} />

          <button
            type="button"
            aria-label={copy.pathSwap}
            title={copy.pathSwap}
            onClick={() =>
              setPathOptions({
                fromId: pathQuery.toId,
                toId: pathQuery.fromId,
              })
            }
            className="vt-insp-btn-subtle mb-0.5 !px-1.5"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <PathEndpoint label={zhCN.relation.to} entities={sortedEntities} value={pathQuery.toId}
            onChange={toId => setPathOptions({ toId })} />
        </div>

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            aria-pressed={pathQuery.includeHistory}
            onClick={() =>
              setPathOptions({ includeHistory: !pathQuery.includeHistory })
            }
            className="vt-insp-pill"
          >
            {copy.pathIncludeHistory}
          </button>
          <button
            type="button"
            aria-pressed={pathQuery.includeHypotheses}
            onClick={() =>
              setPathOptions({ includeHypotheses: !pathQuery.includeHypotheses })
            }
            className="vt-insp-pill"
          >
            {copy.includeHypotheses}
          </button>
          <button type="button" className="vt-insp-pill" aria-pressed={Boolean(pathQuery.includeRefuted)}
            onClick={() => setPathOptions({ includeRefuted: !pathQuery.includeRefuted })}>{copy.includeRefuted}</button>
          <button
            type="button"
            className="vt-insp-pill"
            aria-pressed={Boolean(pathQuery.includeHidden)}
            onClick={() => setPathOptions({ includeHidden: !pathQuery.includeHidden })}
          >
            {copy.includeHidden}
          </button>
        </div>
      </div>

      {(result || timelineMoving) && <p className="text-vt-sm text-[var(--vt-text-secondary)]">
        {result && copy.pathAsOf(formatTime(timelineTs ?? latestTs))}
        {result?.found && result.hops.length > 0 && ` · ${copy.pathEvidencePreference}`}
        {timelineMoving && <>{result && ' · '}<span role="status">{copy.pathTimePending}</span></>}
      </p>}

      {!result ? (
        <p className="vt-insp-surface py-5 text-center text-vt-sm text-[var(--vt-text-muted)]">
          {objectBrowser.inspector.noPath}
        </p>
      ) : result.found ? (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between text-vt-sm text-[var(--vt-text-secondary)]">
            <span className="font-medium text-[var(--vt-text-primary)]">
              {result.hops.length === 0
                ? copy.samePathEntity
                : copy.pathHops(result.hops.length)}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="vt-insp-pill"
                aria-pressed={allCurrentImagesRevealed}
                onClick={() => {
                  const next = new Set(revealedImageIds);
                  for (const id of currentPathImageIds) {
                    if (allCurrentImagesRevealed) next.delete(id);
                    else next.add(id);
                  }
                  setImageReveal({ caseId, revealedImageIds: next });
                }}
              >
                {copy.pathImages}
              </button>
            </div>
          </div>

          {result.hops.length > 0 && <div role="group" aria-label={copy.pathChain} className="vt-insp-surface break-words p-2 text-vt-sm text-[var(--vt-text-primary)]">
            {result.entityIds.map(id => entityNameById.get(id) ?? id).join(' → ')}
          </div>}

          <ol className="space-y-2">
            {result.hops.map((hop, idx) => {
              const origFromName =
                entityNameById.get(hop.relation.from_entity) ?? hop.relation.from_entity;
              const origToName =
                entityNameById.get(hop.relation.to_entity) ?? hop.relation.to_entity;
              const interval = formatRelationInterval(hop.relation, snapshot);
              const primarySupport = hop.relation.evidences[0];
              const isSelected = selectedRelationIds.includes(hop.relation.id);
              const { confidence } = hop.relation;
              const typeLabel = relationTypeLabel(hop.relation);
              const predicate = hop.relation.predicate === hop.relation.relation_type
                ? typeLabel : hop.relation.predicate;
              const synthetic = hop.relation.has_synthetic_evidence
                ?? hop.relation.evidences.some(evidence => evidence.synthetic);

              return (
                <li key={hop.relation.id}>
                  <button
                    type="button"
                    onClick={() => navigate({ kind: 'relation', id: hop.relation.id })}
                    className={`w-full rounded-lg p-2.5 text-left transition-colors ${
                      isSelected
                        ? 'border border-[var(--vt-accent)] bg-[var(--vt-accent-soft)]'
                        : 'vt-insp-path-hop'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="vt-insp-mono whitespace-nowrap text-vt-xs font-semibold text-[var(--vt-text-muted)]">
                        {copy.pathHop(idx + 1)}
                      </span>
                      <div className="flex flex-wrap items-center gap-1">
                        <VerificationBadges relation={hop.relation} temporalStatus={hop.isHistorical ? 'expired' : 'active'} showSyntheticBadge={false} />
                        {predicate !== typeLabel && <span className="text-vt-xs text-[var(--vt-text-secondary)]">{typeLabel}</span>}
                        {synthetic && <span className="text-vt-xs text-[var(--vt-text-secondary)]">{zhCN.relationFlags.synthetic}</span>}
                        {hop.relation.best_source_tier !== null && <span className="text-vt-xs text-[var(--vt-text-secondary)]">
                          {copy.pathTier(hop.relation.best_source_tier)}
                        </span>}
                        <span className="text-vt-xs text-[var(--vt-text-secondary)]">
                          {zhCN.relation.modality} · {zhCN.modalities[hop.relation.modality]}
                        </span>
                        {confidence !== null && (
                          <span className="text-vt-xs text-[var(--vt-text-secondary)]">{zhCN.relation.confidence} · {zhCN.confidence[confidence]}</span>
                        )}
                        {isUnsourcedManualVerified(hop.relation) && (
                          <span className="text-vt-xs text-[var(--vt-text-secondary)]">{zhCN.relation.unsourcedManualVerification}</span>
                        )}
                        {hop.extraRelationCount > 0 ? (
                          <span className="vt-insp-mono rounded-full bg-[var(--vt-surface-elevated)] px-1.5 py-0.5 text-vt-xs text-[var(--vt-text-secondary)]">
                            {copy.pathAlternatives(hop.extraRelationCount)}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="mt-1 flex flex-wrap items-center gap-1 text-vt-sm font-medium text-[var(--vt-text-primary)]">
                      <span>{origFromName}</span>
                      <ArrowRight className="h-3 w-3 text-[var(--vt-text-muted)]" aria-hidden="true" />
                      <span className="text-vt-xs text-[var(--vt-accent)]">
                        {predicate}
                      </span>
                      <ArrowRight className="h-3 w-3 text-[var(--vt-text-muted)]" aria-hidden="true" />
                      <span>{origToName}</span>
                      {hop.reversed && (
                        <span title={copy.pathReversedHelp} className="rounded-full bg-[var(--vt-surface-elevated)] px-1.5 py-0.5 text-vt-xs text-[var(--vt-text-secondary)]">
                          {copy.pathReversed}
                        </span>
                      )}
                    </div>

                    <p className="mt-1 text-vt-sm font-medium leading-snug text-[var(--vt-text-primary)]">
                      {relationLabel(hop.relation)}
                    </p>

                    <div className="vt-insp-mono mt-1 text-vt-xs text-[var(--vt-text-muted)]">
                      {hop.relation.valid_at_inferred
                        ? `${zhCN.relationFlags.inferredDatePrefix} `
                        : ''}
                      {interval.start} → {interval.end}
                    </div>

                    {primarySupport ? (
                      <div className="mt-2 rounded-md bg-[color-mix(in_srgb,var(--vt-surface-bg)_75%,transparent)] p-2 text-vt-xs">
                        <div className="font-medium text-[var(--vt-text-secondary)]">
                          {primarySupport.title}
                        </div>
                        <blockquote className="vt-insp-excerpt mt-0.5">
                          {primarySupport.excerpt}
                        </blockquote>
                      </div>
                    ) : null}
                  </button>
                  {!timelineMoving && primarySupport?.image_id && revealedImageIds.has(primarySupport.image_id) && (
                    <EvidenceImage
                      caseId={snapshot.case.id}
                      imageId={primarySupport.image_id}
                      alt={primarySupport.title}
                      className="mt-1.5 max-h-36 rounded-md object-contain"
                      expandable
                    />
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      ) : result.reason === 'disconnected_under_filters' ? (
        <section data-tone="warning" className="vt-insp-callout-inline space-y-2 text-center">
          <p className="text-vt-sm text-[var(--vt-text-secondary)]">
            {copy.pathFiltered}
          </p>
          {result.unlockHint ? <button
            type="button"
            onClick={() =>
              setPathOptions({
                ...(result.unlockHint?.enableRefuted ? { includeRefuted: true } : {}),
                ...(result.unlockHint?.enableHidden ? { includeHidden: true } : {}),
                ...(result.unlockHint?.enableHistory
                  ? { includeHistory: true }
                  : {}),
                ...(result.unlockHint?.enableHypotheses
                  ? { includeHypotheses: true }
                  : {}),
              })
            }
            className="vt-insp-btn-subtle w-full justify-center !text-[var(--vt-warning-text)]"
          >
            {copy.unlockPath(hintLabel, result.unlockHint.hopCount)}
          </button> : <p className="text-vt-sm text-[var(--vt-text-secondary)]">{copy.pathEntityTypeFiltered}</p>}
        </section>
      ) : result.reason === 'not_yet_connected' && earliestConnectedTs !== undefined ? (
        <section data-tone="warning" className="vt-insp-callout-inline space-y-2 text-center">
          <p className="text-vt-sm text-[var(--vt-text-secondary)]">
            {copy.pathNotYetConnected(formatTime(earliestConnectedTs))}
          </p>
          <button type="button" className="vt-insp-btn-subtle w-full justify-center"
            onClick={() => useWorkbenchStore.getState().jumpToAsOfTs(earliestConnectedTs)}>
            {copy.pathJumpToConnection}
          </button>
        </section>
      ) : result.reason === 'disconnected' ? (
        <p className="vt-insp-surface p-4 text-center text-vt-sm font-medium text-[var(--vt-text-secondary)]">
          {copy.pathDisconnected}
        </p>
      ) : (
        <p className="vt-insp-surface p-4 text-center text-vt-sm font-medium text-[var(--vt-text-secondary)]">
          {copy.pathNoSixHops}
        </p>
      )}
    </InspectorCard>
  );
}
