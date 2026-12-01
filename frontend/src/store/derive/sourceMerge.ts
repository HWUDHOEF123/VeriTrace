import type { Source, SourceStatus, SSESourceProgressPayload } from '../../api/types';

const TERMINAL_SOURCE_STATUSES = new Set<SourceStatus>([
  'committed',
  'failed',
  'partial',
]);

export type SourceProgress = { seq: number; payload: SSESourceProgressPayload };

export function applySourceProgress(source: Source, payload: SSESourceProgressPayload): Source {
  const error = payload.error !== undefined
    ? payload.error
    : payload.status === 'failed' || payload.status === 'partial' ? source.error : null;
  return {
    ...source,
    status: payload.status,
    stage: TERMINAL_SOURCE_STATUSES.has(payload.status)
      ? null
      : payload.stage ?? source.stage ?? (payload.status === 'queued' ? 'queued' : null),
    current_chunk: payload.current_chunk,
    chunk_count: payload.chunk_count,
    error: error ?? undefined,
    ...(payload.reliability_tier != null ? { reliability_tier: payload.reliability_tier } : {}),
    ...(payload.tier_origin != null ? { tier_origin: payload.tier_origin } : {}),
    ...(payload.tier_reason !== undefined ? { tier_reason: payload.tier_reason ?? undefined } : {}),
    ...(payload.title != null ? { title: payload.title } : {}),
    ...(payload.reference_time_ts != null ? { reference_time_ts: payload.reference_time_ts } : {}),
    ...(payload.reference_time_origin != null ? { reference_time_origin: payload.reference_time_origin } : {}),
    ...(payload.reference_time_reason !== undefined ? { reference_time_reason: payload.reference_time_reason ?? undefined } : {}),
  };
}

/**
 * A newer case revision can change display titles. Keep intake progress from
 * the source list and SSE because it can advance independently of the revision.
 */
export function mergeSnapshotSources(
  currentSources: Source[],
  incomingSources: Source[],
  revisionAdvanced: boolean,
): Source[] {
  const incomingById = new Map(incomingSources.map(source => [source.id, source]));
  const existing = currentSources.map(source => {
    const title = incomingById.get(source.id)?.title;
    incomingById.delete(source.id);
    return revisionAdvanced && title !== undefined && title !== source.title ? { ...source, title } : source;
  });
  return [...existing, ...incomingById.values()];
}

/**
 * Merge authoritative uncached `listSources` results while preserving newer
 * in-flight SSE `source.progress` updates or pending `resumeSource` transitions.
 */
export function mergeAuthoritativeSources(
  currentSources: Source[],
  listedSources: Source[],
  fetchStartSeq: number,
  resumedSeqById: Map<string, number>,
  progressById: ReadonlyMap<string, SourceProgress>,
): Source[] {
  const currentById = new Map(currentSources.map((src) => [src.id, src]));
  const seenIds = new Set<string>();
  const merged = listedSources.map((src) => {
    seenIds.add(src.id);
    const existing = currentById.get(src.id);
    const progress = progressById.get(src.id);
    if (progress && progress.seq > fetchStartSeq) {
      // A new source can emit progress before its first list response arrives.
      return existing ?? applySourceProgress(src, progress.payload);
    }
    if (existing) {
      const resumedSeq = resumedSeqById.get(src.id);
      if (resumedSeq !== undefined && fetchStartSeq < resumedSeq) {
        return existing;
      }
    }
    if (TERMINAL_SOURCE_STATUSES.has(src.status)) {
      resumedSeqById.delete(src.id);
    }
    return src;
  });

  // Preserve any in-memory source omitted from `listedSources` if a newer SSE
  // or resume update arrived after `fetchStartSeq`.
  for (const existing of currentSources) {
    if (seenIds.has(existing.id)) {
      continue;
    }
    const progressSeq = progressById.get(existing.id)?.seq ?? 0;
    const resumedSeq = resumedSeqById.get(existing.id);
    if (
      progressSeq > fetchStartSeq ||
      (resumedSeq !== undefined && fetchStartSeq < resumedSeq)
    ) {
      merged.push(existing);
    }
  }
  return merged;
}
