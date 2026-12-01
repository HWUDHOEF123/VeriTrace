import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Loader2, Pencil } from 'lucide-react';
import { ApiError, cancelSource, getRelationEvidenceBatch, retrySourceImportItem } from '../api/client';
import { getEntityDisplayName, type Snapshot, type Source } from '../api/types';
import { Badge, IconButton } from '../components/ui';
import { SourceKindIcon } from '../components/SourceKindIcon';
import { formatCaseTime } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { formatActiveSourceStage, objectBrowser as copy } from '../i18n/zh-CN/object-browser';
import { intake, referenceTimeOrigins } from '../i18n/zh-CN/source-import';
import { importError, intakeReason } from '../intake/errors';
import { canEditCase, useWorkbenchStore } from '../store/workbenchStore';
import { InspectorCard, InspectorLink } from './InspectorCard';
import { EvidenceSupportCard } from './EvidenceSupportCard';
import { EvidenceImage } from './EvidenceImage';
import { DetailTitle, relationLabel, VerificationBadges } from './relationDisplay';
import { inspector as panel } from '../i18n/zh-CN/inspector';
import { getAssessedSourceTier } from './SourceTierBadge';
import type { SourceCitation } from '../analysis/CitationChip';
import { CitationQuote } from '../analysis/CitationQuote';
import { analysis } from '../i18n/zh-CN/analysis';
import { SourceDeletionDialog } from '../panels/SourceDeletionDialog';
import { SourceContentDialog } from './SourceContentDialog';
import { DetailHeader } from './shell/DetailHeader';
import { KeyFacts } from './shell/KeyFacts';

function safeSourceLink(value: string | null | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

type SourceViewProps = { source: Source; snapshot: Snapshot };
const EVIDENCE_BATCH_LIMIT = 200;

function useRelatedImports(sourceId: string) {
  const imports = useWorkbenchStore(s => s.sourceImports);
  return useMemo(() => imports.filter(entry => entry.items.some(item => item.source_id === sourceId)), [imports, sourceId]);
}

export function SourceDetailView({ source, snapshot, citation, onOpenImport, onEditSource, onReimportSource, readOnly = false }: SourceViewProps & {
  citation?: SourceCitation;
  onOpenImport?: (importId: string) => void; onEditSource?: (sourceId: string) => void; readOnly?: boolean;
  onReimportSource?: (source: Source) => void;
}) {
  const original = useWorkbenchStore(s => source.replaces_source_id ? s.sourceById[source.replaces_source_id] : undefined);
  const [previewOriginalDeletion, setPreviewOriginalDeletion] = useState(false);
  const readerScope = JSON.stringify([snapshot.case.id, source.id]);
  const [reader, setReader] = useState<{
    scope: string; trigger: HTMLButtonElement; highlightText?: string; citation?: SourceCitation['sourceTag'];
  }>();
  const canReadSource = source.status === 'committed' || source.chunk_count > 0;
  const canPreviewOriginalDeletion = !readOnly && source.status === 'committed' && original;
  const sourceTypeLabel = useWorkbenchStore((s) =>
    s.templates.find((template) => template.id === snapshot.case.template &&
      template.version === snapshot.case.template_version)
      ?.source_types.find((type) => type.id === source.source_type)?.label,
  );
  const relatedImports = useRelatedImports(source.id);
  const passage = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!citation) return;
    passage.current?.focus({ preventScroll: true });
    passage.current?.scrollIntoView?.({ block: 'nearest' });
  }, [citation]);
  const batch = relatedImports.find((entry) =>
    entry.items.some((item) => item.status !== 'duplicate' && item.source_id === source.id),
  );
  const importItem = batch?.items.find((item) => item.status !== 'duplicate' && item.source_id === source.id);
  const currentTier = getAssessedSourceTier(source);
  const tierOriginLabel = source.tier_origin && source.tier_origin !== 'pending'
    ? copy.sourceTier.origins[source.tier_origin] : undefined;
  const isSynthetic = source.synthetic === true;
  const link = safeSourceLink(source.url);
  const stage = formatActiveSourceStage(source, true);
  const referenceTime = formatCaseTime(
    source.reference_time_ts,
    snapshot.case.timezone,
  );

  const evidence = useWorkbenchStore(s => s.evidenceByRelationId);
  const evidenceVersion = useWorkbenchStore(s => s.evidenceCacheVersion);
  const timelineMoving = useWorkbenchStore(s => s.isScrubbing || s.isPlaying);
  function openReader(trigger: HTMLButtonElement, highlightText?: string) {
    setReader({ scope: readerScope, trigger, highlightText, citation: citation?.sourceTag });
  }

  const evidenceScope = JSON.stringify([snapshot.case.id, snapshot.version, evidenceVersion, source.id]);
  const [loadingScope, setLoadingScope] = useState<string>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, [evidenceScope]);
  const loadingMore = loadingScope === evidenceScope;
  const [attempted, setAttempted] = useState<{ scope: string; ids: Set<string> }>();
  const attemptedIds = attempted?.scope === evidenceScope ? attempted.ids : undefined;
  const { relatedRelations, imageIds } = useMemo(() => {
    const images = new Set(source.image_ids);
    const relatedRelations = [];
    for (const relation of snapshot.relations) {
      const supports = (evidence[relation.id]?.evidences ?? relation.evidences)
        .filter(support => support.source_id === source.id);
      if (!supports.length) continue;
      relatedRelations.push({ relation, supports });
      for (const { image_id } of supports) {
        if (image_id) images.add(image_id);
      }
    }
    return { relatedRelations, imageIds: [...images] };
  }, [snapshot.relations, source.id, source.image_ids, evidence]);
  const partialRelations = useMemo(() => snapshot.relations.filter(relation =>
    relation.evidence_count > relation.evidences.length && !Object.hasOwn(evidence, relation.id),
  ), [snapshot.relations, evidence]);
  const unattempted = partialRelations.filter(relation => !attemptedIds?.has(relation.id));

  async function loadMoreEvidence() {
    const state = useWorkbenchStore.getState();
    if (request.current || state.isScrubbing || state.isPlaying) return;
    const ids = (unattempted.length ? unattempted : partialRelations)
      .slice(0, EVIDENCE_BATCH_LIMIT).map(relation => relation.id);
    if (!ids.length) return;
    const controller = new AbortController();
    request.current = controller;
    setLoadingScope(evidenceScope);
    const caseId = snapshot.case.id;
    const isCurrent = () => {
      const current = useWorkbenchStore.getState();
      return !controller.signal.aborted && current.activeCaseId === caseId &&
        current.snapshot?.version === snapshot.version && current.evidenceCacheVersion === evidenceVersion;
    };
    try {
      const result = await getRelationEvidenceBatch(caseId, { relation_ids: ids }, controller.signal);
      if (!isCurrent()) return;
      if (result.version === snapshot.version) {
        const entries = result.relations.filter(relation => ids.includes(relation.relation_id));
        useWorkbenchStore.setState(current => ({
          evidenceByRelationId: {
            ...current.evidenceByRelationId,
            ...Object.fromEntries(entries.map(relation => [relation.relation_id, relation])),
          },
        }));
      } else if (result.version > snapshot.version) {
        const current = useWorkbenchStore.getState();
        if (!current.isScrubbing && !current.isPlaying) {
          await current.refreshSnapshot(true, { targetVersion: result.version });
        }
      }
    } catch {
      // Keep failed IDs available for retry without holding up the other batches.
    } finally {
      if (isCurrent()) setAttempted({
        scope: evidenceScope,
        ids: new Set([...(unattempted.length ? (attemptedIds ?? []) : []), ...ids]),
      });
      if (request.current === controller) {
        request.current = null;
        setLoadingScope(undefined);
      }
    }
  }

  const [actionPending, setActionPending] = useState(false);
  const pendingAction = useRef(false);
  const needsResume = isInterrupted(source);
  const canCancel = isQueued(source);
  const showChunkProgress = (source.status === 'extracting' || needsResume) && source.chunk_count > 0 &&
    (!stage || !source.stage || source.stage === 'assessing_metadata' || source.stage === 'queued');

  async function actOnSource(action: 'resume' | 'cancel') {
    const caseId = snapshot.case.id;
    const state = useWorkbenchStore.getState();
    const current = state.sourceById[source.id];
    if (pendingAction.current || readOnly || !canEditCase(state, caseId) || !current ||
      !(action === 'cancel' ? isQueued(current) : isInterrupted(current))) return;
    pendingAction.current = true;
    setActionPending(true);
    try {
      if (action === 'cancel') {
        const { version } = await cancelSource(caseId, source.id);
        const latest = useWorkbenchStore.getState();
        if (latest.activeCaseId !== caseId) return;
        latest.pushToast({ level: 'success', text: copy.sourceDetail.canceled });
        await Promise.all([
          latest.refreshSnapshot(true, { targetVersion: version }),
          latest.refreshSources(), latest.refreshSourceImports(), latest.refreshDrafts(),
        ]);
      } else if (batch && importItem) {
        await retrySourceImportItem(caseId, batch.id, importItem.id);
        if (useWorkbenchStore.getState().activeCaseId === caseId) {
          await Promise.all([state.refreshSources(), state.refreshSourceImports(), state.refreshDrafts()]);
        }
      } else {
        await state.resumeSource(source.id);
      }
    } catch (error) {
      const latest = useWorkbenchStore.getState();
      if (latest.activeCaseId !== caseId) return;
      latest.pushToast({ level: 'error', text: importError(error) });
      if (error instanceof ApiError && error.details?.reason === 'source_started') {
        await Promise.all([latest.refreshSources(), latest.refreshSourceImports()]);
      }
    } finally {
      pendingAction.current = false;
      setActionPending(false);
    }
  }
  const entityById = useWorkbenchStore(s => s.entityById);
  const entityIds = useMemo(() => [...new Set(relatedRelations.flatMap(({ relation }) => [relation.from_entity, relation.to_entity]))]
    .filter(id => Object.hasOwn(entityById, id)), [relatedRelations, entityById]);

  return (
    <div className="vt-insp-stack">
      <section className="vt-detail">
        <DetailHeader title={<DetailTitle title={source.title} />} icon={<SourceKindIcon kind={source.kind} />}
          kicker={<span className="vt-detail-type">{zhCN.sourceKinds[source.kind]}</span>}
          action={<div className="vt-detail-actions">
            {canReadSource && <button type="button" className="vt-insp-btn-subtle" disabled={timelineMoving}
              onClick={event => openReader(event.currentTarget)}>
              <BookOpen size={13} aria-hidden="true" />{panel.sourceContent.open}
            </button>}
            {!readOnly && onEditSource && (
              <IconButton label={copy.sourceEdit.action} variant="ghost" size="sm" onClick={() => onEditSource(source.id)}>
                <Pencil size={14} aria-hidden="true" />
              </IconButton>
            )}
          </div>} />

        <InspectorCard className="vt-detail-facts">
          <KeyFacts items={[
            ...(source.replaces_source_id ? [{ label: intake.replacesSource, value:
              <div className="vt-detail-time">
                {original ? <InspectorLink entry={{ kind: 'source', id: original.id }}>
                  {intake.replacedSourceTitle(original.title)}
                </InspectorLink> : intake.replacedSourceMissing}
                {canPreviewOriginalDeletion && <button type="button" className="vt-insp-btn-subtle"
                  onClick={() => setPreviewOriginalDeletion(true)}>{intake.previewOriginalDeletion}</button>}
              </div>,
            }] : []),
            ...(batch && importItem ? [
              { label: copy.imports.batch, value: `${batch.name} · ${copy.imports.statuses[importItem.status]} · ${panel.recordCount(batch.items.length)}` },
              { label: copy.imports.paths, value: <ul className="vt-insp-mono text-vt-xs text-[var(--vt-fg-secondary)]">
                {importItem.paths.map(path => <li key={path}>{path}</li>)}
              </ul> },
            ] : []),
            ...(sourceTypeLabel ? [{ label: copy.sourceDetail.type, value: sourceTypeLabel }] : []),
            ...(isSynthetic ? [{ label: copy.sourceDetail.materialNature, value: copy.sourceDetail.syntheticMaterial }] : []),
            { label: copy.sourceDetail.referenceTime, value: <>
              <div className="vt-detail-time">
                <span className="vt-insp-mono">{referenceTime}</span>
                {source.reference_time_origin && <Badge>{referenceTimeOrigins[source.reference_time_origin]}</Badge>}
              </div>
              {source.reference_time_reason && <p className="whitespace-pre-wrap text-[var(--vt-fg-secondary)]">
                {source.reference_time_reason}
              </p>}
            </> },
            ...(source.notes ? [{ label: copy.sourceDetail.notes, value:
              <span className="whitespace-pre-wrap text-[var(--vt-fg-secondary)]">{source.notes}</span>,
            }] : []),
            ...(source.speaker ? [{ label: copy.sourceDetail.speaker, value: source.speaker }] : []),
            { label: copy.sourceDetail.status, value: <div className="vt-detail-time">
              <Badge variant={needsResume ? 'danger' : 'neutral'} className="gap-1">
                {stage && <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                {stage || zhCN.sourceStatuses[source.status]}
              </Badge>
              {showChunkProgress && <span className="vt-insp-mono text-[var(--vt-fg-muted)]">
                {copy.chunkProgress(source.current_chunk, source.chunk_count)}
              </span>}
            </div> },
            { label: copy.sourceTier.label, value: currentTier === undefined ? panel.tierPending : copy.sourceTier.options[currentTier] },
            ...(tierOriginLabel ? [{ label: copy.sourceTier.origin, value: tierOriginLabel }] : []),
            ...(source.tier_reason ? [{ label: copy.sourceTier.reason, value: source.tier_reason }] : []),
            ...(link ? [{ label: copy.sourceDetail.link, value:
              <a href={link} target="_blank" rel="noreferrer" className="block truncate text-[var(--vt-fg-link)] hover:underline" title={link}>
                {link}
              </a>,
            }] : []),
          ]} />

          {!readOnly && canCancel && (
            <button type="button" className="vt-insp-btn-subtle" disabled={actionPending}
              onClick={() => void actOnSource('cancel')}>{intake.cancelQueued}</button>
          )}
          {!readOnly && onReimportSource && (source.status === 'committed' || needsResume) && (
            <button type="button" className="vt-insp-btn-subtle" disabled={actionPending}
              onClick={() => onReimportSource(source)}>{intake.reimportTitle}</button>
          )}
          {!readOnly && onOpenImport && relatedImports.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {relatedImports.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className="vt-insp-btn-subtle"
                  onClick={() => onOpenImport(entry.id)}
                >
                  {relatedImports.length === 1 ? panel.openImportBatch : panel.openNamedImportBatch(entry.name)}
                </button>
              ))}
            </div>
          )}
        </InspectorCard>
      </section>

      {previewOriginalDeletion && canPreviewOriginalDeletion &&
        <SourceDeletionDialog caseId={snapshot.case.id} source={original} onClose={() => setPreviewOriginalDeletion(false)} />}

      {reader?.scope === readerScope && canReadSource &&
        <SourceContentDialog caseId={snapshot.case.id} sourceId={source.id} title={source.title}
          highlightText={reader.highlightText} citation={reader.citation} onClose={() => {
            setReader(undefined);
            requestAnimationFrame(() => reader.trigger.focus({ preventScroll: true }));
          }} />}

      {citation && <section ref={passage} tabIndex={-1} aria-label={analysis.citation(citation.sourceTag.tag)}
        className="vt-insp-callout space-y-2" data-tone="accent">
        <h3 className="vt-insp-section-title">{analysis.citation(citation.sourceTag.tag)}</h3>
        <p className="vt-insp-mono">
          {analysis.chunk(citation.sourceTag.chunk_index)} · {analysis.location(...citation.sourceTag.char_range)}
        </p>
        <CitationQuote key={`${snapshot.version}:${citation.stepId}:${citation.sourceTag.tag}`}
          caseId={snapshot.case.id} stepId={citation.stepId} tag={citation.sourceTag.tag} range={citation.sourceTag.char_range} />
        {canReadSource && <button type="button" className="vt-insp-btn-subtle" disabled={timelineMoving}
          onClick={event => openReader(event.currentTarget)}>{panel.sourceContent.locate}</button>}
      </section>}

      {needsResume && (
        <InspectorCard title={copy.sourceDetail.intakeError} tone="danger">
          <p>{source.error ? intakeReason(source.error) : intake.unknownReason}</p>
          {!readOnly && <button type="button" className="vt-insp-btn-primary" disabled={actionPending}
            onClick={() => void actOnSource('resume')}>{copy.resumeSource}</button>}
        </InspectorCard>
      )}
      {!!source.warnings?.length && (
        <InspectorCard title={copy.sourceDetail.intakeWarnings} tone="warning">
          <ul className="list-inside list-disc space-y-1">
            {source.warnings.map(({ reason, pages }, index) => (
              <li key={index}>{intakeReason(reason, pages)}</li>
            ))}
          </ul>
        </InspectorCard>
      )}

      {imageIds.length > 0 && (
        <InspectorCard title={panel.images} collapsible defaultOpen badge={panel.recordCount(imageIds.length)}>
          <div className="grid grid-cols-2 gap-2">
            {imageIds.map(id => (
              <EvidenceImage
                key={id}
                caseId={snapshot.case.id}
                imageId={id}
                alt={source.title}
                className="max-h-36 w-full rounded-md object-contain"
                expandable
              />
            ))}
          </div>
        </InspectorCard>
      )}

      <InspectorCard title={panel.incident} collapsible defaultOpen badge={panel.recordCount(relatedRelations.length)}>
        <div className="divide-y divide-[color-mix(in_srgb,var(--vt-border)_55%,transparent)]">
          {!relatedRelations.length && !partialRelations.length && <p className="py-1 text-[var(--vt-text-muted)]">{copy.sourceDetail.emptyEvidence}</p>}
          {relatedRelations.map(({ relation, supports }) => (
            <section key={relation.id} className="space-y-1.5 py-2.5 first:pt-1 last:pb-0">
              <InspectorLink entry={{ kind: 'relation', id: relation.id }} className="block text-[12px] font-medium leading-snug">
                {relationLabel(relation)}
              </InspectorLink>
              <VerificationBadges relation={relation} showSyntheticBadge={!isSynthetic} />
              {supports.map(support => (
                <div key={support.id}>
                  <EvidenceSupportCard support={support} snapshot={snapshot} caseId={snapshot.case.id}
                    showTitle={false} showImage={false} showSyntheticBadge={!isSynthetic} />
                  {canReadSource && support.excerpt && support.located !== 'none' &&
                    <button type="button" className="vt-insp-btn-subtle" disabled={timelineMoving}
                      onClick={event => openReader(event.currentTarget, support.excerpt)}>{panel.sourceContent.locate}</button>}
                </div>
              ))}
            </section>
          ))}
        </div>
        {partialRelations.length > 0 && <p role="status" className="text-xs text-[var(--vt-text-secondary)]">
          {copy.sourceDetail.incompleteEvidence}
        </p>}
        {partialRelations.length > 0 && <button type="button" className="vt-insp-btn-subtle"
          disabled={loadingMore || timelineMoving} onClick={() => void loadMoreEvidence()}>
          {loadingMore ? panel.loadingEvidence : unattempted.length ? panel.searchMoreSourceRelations : panel.retrySourceRelations}
        </button>}
      </InspectorCard>

      <InspectorCard title={copy.sourceDetail.relatedEntities} collapsible defaultOpen badge={copy.sourceDetail.entityCount(entityIds.length)}>
        {entityIds.length > 0 ? (
          <ul className="flex flex-wrap gap-1.5 pt-1">
            {entityIds.map(id => (
              <li
                key={id}
                className="vt-insp-entity-pill"
              >
                <InspectorLink entry={{ kind: 'entity', id }}>{getEntityDisplayName(entityById[id])}</InspectorLink>
              </li>
            ))}
          </ul>
        ) : <p className="text-[var(--vt-text-muted)]">{copy.noEntities}</p>}
      </InspectorCard>
    </div>
  );
}

function isInterrupted(source: Source) {
  return source.status === 'partial' || source.status === 'failed';
}

function isQueued(source: Source) {
  return source.status === 'queued' && source.current_chunk === 0 &&
    (!source.stage || source.stage === 'queued' || source.stage === 'assessing_metadata');
}
