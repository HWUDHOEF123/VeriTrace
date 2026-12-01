import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ChevronRight, FileText, Image as ImageIcon } from 'lucide-react';
import { getRelationEvidenceBatch } from '../api/client';
import type { EvidenceDetail, EvidenceSummary, Relation, RelationEvidenceResponse, Snapshot } from '../api/types';
import { Badge, Section } from '../components/ui';
import { formatCaseTime } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { InspectorLink } from './InspectorCard';
import { useWorkbenchStore } from '../store/workbenchStore';
import { EvidenceImage } from './EvidenceImage';
import { RatingBadge } from './SourceTierBadge';

export function EvidenceSupportCard({
  caseId,
  support,
  snapshot,
  showTitle = true,
  showImage = true,
  showSyntheticBadge = true,
}: {
  caseId: string;
  support: EvidenceSummary | EvidenceDetail;
  snapshot: Snapshot;
  showTitle?: boolean;
  showImage?: boolean;
  showSyntheticBadge?: boolean;
}) {
  const speaker = useWorkbenchStore(s => s.sourceById[support.source_id]?.speaker);
  const attribution = ('asserted_by' in support ? support.asserted_by : null) ?? speaker;
  const refTimeText = formatCaseTime(
    support.reference_time_ts,
    snapshot.case.timezone,
  );

  return (
    <article className="vt-insp-surface space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          {showTitle && (
            <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--vt-text-primary)]">
              {support.image_id ? (
                <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--vt-accent)]" aria-hidden="true" />
              ) : (
                <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--vt-text-muted)]" aria-hidden="true" />
              )}
              <InspectorLink entry={{ kind: 'source', id: support.source_id }}>{support.title}</InspectorLink>
            </div>
          )}
          <div className="vt-insp-mono flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--vt-text-muted)]">
            {!showTitle && (support.image_id
              ? <ImageIcon className="h-3 w-3 shrink-0 text-[var(--vt-accent)]" aria-hidden="true" />
              : <FileText className="h-3 w-3 shrink-0 text-[var(--vt-text-muted)]" aria-hidden="true" />)}
            <span>{refTimeText}</span>
            <span title={'chunk' in support ? copy.evidenceOffsets(support.chunk.start, support.chunk.end) : undefined}>
              {copy.chunk(support.chunk_index)}
            </span>
          </div>
        </div>
        {showTitle && <RatingBadge tier={support.reliability_tier} />}
      </div>

      <div className="flex flex-wrap items-center gap-1">
        <Badge variant={support.located === 'auto' ? 'neutral' : 'warning'}>
          {support.located === 'auto'
            ? zhCN.badges.locatedAuto
            : zhCN.badges.locatedNone}
        </Badge>
        {showSyntheticBadge && support.synthetic ? (
          <Badge variant="info">
            {zhCN.relationFlags.synthetic}
          </Badge>
        ) : null}
        {attribution ? (
          <Badge>
            {copy.assertedBy} · {attribution}
          </Badge>
        ) : null}
        {support.transcription_origin ? (
          <Badge>
            {support.transcription_origin === 'reviewed' ? copy.locatedReviewed : copy.locatedMachine}
          </Badge>
        ) : null}
      </div>

      <blockquote className="vt-insp-excerpt">
        {support.excerpt}
      </blockquote>

      {showImage && support.image_id ? (
        <EvidenceImage
          caseId={caseId}
          imageId={support.image_id}
          alt={support.title}
          expandable
          className="max-h-36 w-full rounded-md bg-[var(--vt-surface-bg)] object-contain"
        />
      ) : null}
    </article>
  );
}

const pendingEvidence = new Map<string, Promise<void>>();

function loadRelationEvidence(id: string, key: string) {
  const pending = pendingEvidence.get(key);
  if (pending) return pending;
  const request = useWorkbenchStore.getState().loadEvidenceForRelation(id).finally(() => pendingEvidence.delete(key));
  pendingEvidence.set(key, request);
  return request;
}

export function useRelationEvidence(id?: string) {
  const { caseId, version, cacheVersion, moving, evidence } = useWorkbenchStore(useShallow(s => ({
    caseId: s.activeCaseId, version: s.snapshot?.version, cacheVersion: s.evidenceCacheVersion,
    moving: s.isScrubbing || s.isPlaying, evidence: id ? s.evidenceByRelationId[id] : undefined,
  })));
  const key = JSON.stringify([caseId, version, cacheVersion, id]);
  const [settledKey, setSettledKey] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!id || !caseId || version === undefined || evidence || moving) return;
    let current = true;
    setSettledKey(undefined);
    const settle = () => { if (current) setSettledKey(key); };
    // The store commits only a response pinned to the active case and graph revision.
    void loadRelationEvidence(id, key).then(settle, settle);
    return () => { current = false; };
  }, [id, caseId, version, key, evidence, moving, attempt]);
  const status = !id || evidence ? null : moving ? 'paused' : settledKey === key ? 'failed' : 'loading';
  return { evidence, status, retry: () => setAttempt(value => value + 1) } as const;
}

export function EvidenceLoadNotice({ status, retry }: Pick<ReturnType<typeof useRelationEvidence>, 'status' | 'retry'>) {
  if (!status) return null;
  if (status === 'failed') return <div role="status">
    {copy.evidenceLoadFailed}
    <button type="button" className="vt-insp-btn-subtle" onClick={retry}>{copy.retrySourceRelations}</button>
  </div>;
  return <p role="status" className="text-[var(--vt-text-muted)]">
    {status === 'paused' ? copy.evidenceTimePending : copy.loadingEvidence}
  </p>;
}

const BATCH_LIMIT = 200;
const EMPTY_BATCH = new Map<string, RelationEvidenceResponse>();

export function EntityEvidence({ relations, snapshot }: { relations: Relation[]; snapshot: Snapshot }) {
  const count = relations.reduce((sum, relation) => sum + relation.evidence_count, 0);
  return (
    <Section headingLevel={3} title={copy.evidence} count={count} collapsible defaultOpen={false} lazy>
      <GroupedEvidence key={JSON.stringify([snapshot.case.id, snapshot.version])} relations={relations} snapshot={snapshot} />
    </Section>
  );
}

function GroupedEvidence({ relations, snapshot }: { relations: Relation[]; snapshot: Snapshot }) {
  const { id: caseId } = snapshot.case;
  const version = snapshot.version;
  const moving = useWorkbenchStore(s => s.isScrubbing || s.isPlaying);
  const evidence = useWorkbenchStore(useShallow(s => Object.fromEntries(relations.map(({ id }) => [id, s.evidenceByRelationId[id]]))));
  const [batch, setBatch] = useState(EMPTY_BATCH);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const missing = JSON.stringify(relations.filter(relation => relation.evidence_count > 0 && !evidence[relation.id]).map(({ id }) => id));

  useEffect(() => {
    const ids: string[] = JSON.parse(missing);
    if (moving || !ids.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    setFailed(false);

    async function load() {
      for (let offset = 0; offset < ids.length; offset += BATCH_LIMIT) {
        if (signal.aborted || useWorkbenchStore.getState().isScrubbing || useWorkbenchStore.getState().isPlaying) return;
        const relation_ids = ids.slice(offset, offset + BATCH_LIMIT);
        const result = await getRelationEvidenceBatch(caseId, { relation_ids }, signal);
        if (signal.aborted) return;
        if (result.version !== version) {
          setFailed(true);
          return;
        }
        setBatch(previous => new Map([...previous, ...result.relations.map(row => [row.relation_id, row] as const)]));
        if (result.relations.length !== relation_ids.length) setFailed(true);
      }
    }
    void load().catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [caseId, version, missing, moving, retry]);

  const groups = useMemo(() => {
    const bySource = new Map<string, { relationId: string; support: EvidenceSummary }[]>();
    for (const relation of relations) {
      const { id } = relation;
      for (const support of evidence[id]?.evidences ?? batch.get(id)?.evidences ?? relation.evidences) {
        const row = { relationId: id, support };
        const group = bySource.get(support.source_id);
        if (group) group.push(row);
        else bySource.set(support.source_id, [row]);
      }
    }
    return bySource;
  }, [batch, evidence, relations]);
  const incomplete = relations.some(({ id, evidence_count }) => evidence_count > 0 && !evidence[id] && !batch.has(id));

  return (
    <div className="divide-y divide-[color-mix(in_srgb,var(--vt-border)_55%,transparent)]">
      {failed && incomplete && <div role="status">
        {copy.evidenceLoadFailed}
        <button type="button" className="vt-insp-btn-subtle" disabled={moving} onClick={() => setRetry(value => value + 1)}>
          {copy.retrySourceRelations}
        </button>
      </div>}
      {!failed && incomplete && <p role="status">{moving ? copy.evidenceTimePending : copy.loadingEvidence}</p>}
      {!incomplete && !groups.size && (
        <p className="text-xs text-[var(--vt-text-muted)]">
          {copy.noEvidence}
        </p>
      )}
      {[...groups].map(([sourceId, supportRows]) => {
        const [{ support }] = supportRows;
        return (
          <div key={sourceId} className="space-y-1.5 py-2.5 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <InspectorLink entry={{ kind: 'source', id: sourceId }} className="font-medium">
                {support.title}
              </InspectorLink>
              <RatingBadge tier={support.reliability_tier} />
              <span className="vt-insp-mono text-[10.5px] text-[var(--vt-text-muted)]">
                {formatCaseTime(support.reference_time_ts, snapshot.case.timezone)}
              </span>
            </div>
            <details open={relations.length === 1} className="vt-insp-disclosure">
              <summary>
                <ChevronRight size={11} className="vt-insp-chevron" aria-hidden="true" />
                <span>{copy.relationCount(new Set(supportRows.map(row => row.relationId)).size)}</span>
              </summary>
              <div className="mt-1.5 space-y-2">
                {supportRows.map(({ relationId, support: item }, index) => (
                  <EvidenceSupportCard key={`${relationId}-${index}`} caseId={snapshot.case.id} support={item} snapshot={snapshot} showTitle={false} />
                ))}
              </div>
            </details>
          </div>
        );
      })}
    </div>
  );
}
