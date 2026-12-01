import type {
  AuthQuota,
  AuthSession,
  ChangePasswordRequest,
  CheckRelationConflictsRequest,
  CheckRelationConflictsResponse,
  ConflictCreateRequest,
  CreatedObject,
  CreateRelationRequest,
  DecisionResult,
  UndoDecisionRequest,
  ObjectDeleteTargets,
  PatchCaseRequest,
  PatchCaseResponse,
  PatchEntityOverlayRequest,
  PatchSourceTitleRequest,
  RelationPatchBody,
  PatchRelationTimesRequest,
  RelationEvidenceResponse,
  RelationEvidenceBatch,
  RelationEvidenceBatchRequest,
  ReviewResolveRequest,
  SourceDeletionRequest,
  SourceDeletePreviewRequest,
  CaseBrief,
  CaseInfo,
  CaseSummary,
  CaseEventStreamHandlers,
  CaseLayoutState,
  CaseSSEEvent,
  ConfirmImageDraftRequest,
  CreateCaseRequest,
  CreateMergeRequest,
  CreateDocumentSourceRequest,
  CreateImageDraftResponse,
  CreateSourceImportRequest,
  CreateSourceRequest,
  CreateSourceResponse,
  CreateUrlSourceRequest,
  Credentials,
  DecisionRecord,
  SourceDeletionPreview,
  UpdateManualEntityRequest,
  UpdateVisibilityRequest,
  ErrorResponse,
  HealthInfo,
  ImageDraft,
  ManualEntityInput,
  ObjectDeletionPreview,
  ObjectDeletionRequest,
  PatchLayoutRequest,
  ProviderLLMInfo,
  QuotaExhaustionReason,
  RedeemQuotaRequest,
  ReimportSourceRequest,
  ReimportSourceResponse,
  RegisterRequest,
  RenameCaseRequest,
  Snapshot,
  SnapshotResult,
  Source,
  SourceContentResponse,
  SourceImport,
  SourceImportItem,
  SplitMergeRequest,
  TemplateConfig,
  UndoLayoutRequest,
  UpdateBriefRequest,
  UpdateCaseSettingsRequest,
  UpdateImageDraftRequest,
  VersionResponse,
} from './types';
import { objectBrowser as copy } from '../i18n/zh-CN/object-browser';
import { intake } from '../i18n/zh-CN/source-import';
import { readBlobHeadBuffer, sanitizeImageFile } from '../intake/imageSanitize';

export { extractExifCaptureTime, sanitizeImageFile, type SanitizedImageResult } from '../intake/imageSanitize';

const API_BASE = '/api/v1';
const publicPaths = new Set(['/health', '/auth/session', '/auth/login', '/auth/register', '/auth/logout']);
const unauthorizedListeners = new Set<() => void>();
const authGenerationListeners = new Set<(generation: number) => void>();
const quotaExhaustionListeners = new Set<() => void>();
let authGeneration = 0;

export function advanceAuthGeneration(): void {
  authGeneration += 1;
  for (const listener of authGenerationListeners) listener(authGeneration);
}

export function onAuthGenerationChange(listener: (generation: number) => void): () => void {
  authGenerationListeners.add(listener);
  return () => { authGenerationListeners.delete(listener); };
}

export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => { unauthorizedListeners.delete(listener); };
}

export function currentAuthGeneration(): number {
  return authGeneration;
}

export function onQuotaExhaustion(listener: () => void): () => void {
  quotaExhaustionListeners.add(listener);
  return () => { quotaExhaustionListeners.delete(listener); };
}

export function isQuotaExhaustion(reason: unknown): reason is QuotaExhaustionReason {
  return reason === 'deepseek_quota_exhausted' || reason === 'embedding_quota_exhausted';
}

export function notifyQuotaExhaustion(reason: unknown, generation: number | null): void {
  if (generation === authGeneration && isQuotaExhaustion(reason)) {
    for (const listener of quotaExhaustionListeners) listener();
  }
}

function notifyUnauthorized(generation: number | null): void {
  if (generation === authGeneration) {
    for (const listener of unauthorizedListeners) listener();
  }
}

export const MAX_SANITIZED_IMAGE_BYTES = Math.floor(1.5 * 1024 * 1024);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES_PER_DRAFT = 10;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown> | null;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown> | null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `vt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function parseApiError(res: Response, generation: number | null, signal?: AbortSignal | null): Promise<ApiError> {
  const fallbackMessage = res.statusText || `HTTP ${res.status}`;
  let body: Partial<ErrorResponse> | null = null;
  try {
    body = (await res.json()) as Partial<ErrorResponse> | null;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    if (signal?.aborted) throw new DOMException(undefined, 'AbortError');
  }

  if (typeof body?.code === 'string' && body.code) {
    const unauthorized = res.status === 401 && body.code === 'unauthorized';
    if (!signal?.aborted && unauthorized) notifyUnauthorized(generation);
    // A decoded 401 still reaches its caller after abort, without expiring the session.
    if (signal?.aborted && !unauthorized) throw new DOMException(undefined, 'AbortError');
    const message = typeof body.message === 'string' && body.message ? body.message : fallbackMessage;
    const details = body.details && typeof body.details === 'object' && !Array.isArray(body.details)
      ? body.details : undefined;
    if (res.status === 429) notifyQuotaExhaustion(details?.reason, generation);
    return new ApiError(res.status, body.code, message, details);
  }

  if (signal?.aborted) throw new DOMException(undefined, 'AbortError');
  const code = [500, 502, 503, 504].includes(res.status) ? 'network_error' : 'unknown';
  return new ApiError(res.status, code, fallbackMessage);
}

async function fetchResponse(path: string, init?: RequestInit): Promise<Response> {
  try {
    const res = await fetch(`${API_BASE}${path}`, init);
    if (init?.signal?.aborted) throw new DOMException(undefined, 'AbortError');
    return res;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    if (init?.signal?.aborted) throw new DOMException(undefined, 'AbortError');
    throw new ApiError(0, 'network_error', err instanceof Error ? err.message : 'Fetch failed');
  }
}

export async function request(path: string, init?: RequestInit): Promise<Response> {
  const generation = publicPaths.has(path) ? null : authGeneration;
  const res = await fetchResponse(path, init);
  if (!res.ok) {
    throw await parseApiError(res, generation, init?.signal);
  }
  return res;
}

export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await request(path, init);
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// SSE Parsing Helpers
// ---------------------------------------------------------------------------

export interface ParsedSSEFrame {
  id?: string;
  event?: string;
  data: string;
}

export function parseSSEBlock(rawBlock: string): ParsedSSEFrame | null {
  const normalized = rawBlock.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  let id: string | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'id') {
      id = value;
    } else if (field === 'event') {
      event = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (id === undefined && event === undefined && dataLines.length === 0) {
    return null;
  }

  return {
    id,
    event,
    data: dataLines.join('\n'),
  };
}

export async function readSSEStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: ParsedSSEFrame) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let carryCR = false;

  const appendNormalizedChunk = (rawChunk: string, flushTailCR: boolean) => {
    if (!rawChunk && !flushTailCR) {
      return;
    }
    let chunk = rawChunk;
    if (carryCR) {
      if (chunk.startsWith('\n')) {
        buffer += '\n';
        chunk = chunk.slice(1);
      } else {
        buffer += '\n';
      }
      carryCR = false;
    }
    if (!flushTailCR && chunk.endsWith('\r')) {
      carryCR = true;
      chunk = chunk.slice(0, -1);
    }
    buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  };

  const drainFrames = () => {
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const rawBlock = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const frame = parseSSEBlock(rawBlock);
      if (frame) {
        onFrame(frame);
      }
      boundary = buffer.indexOf('\n\n');
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      appendNormalizedChunk(decoder.decode(value, { stream: true }), false);
      drainFrames();
    }

    appendNormalizedChunk(decoder.decode(), true);
    drainFrames();
  } finally {
    reader.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// Case Event Stream (GET /api/v1/cases/{id}/events)
// ---------------------------------------------------------------------------

export type { CaseEventStreamHandlers } from './types';

export class CaseEventStream {
  private readonly caseId: string;
  private readonly handlers: CaseEventStreamHandlers;
  private readonly layoutEvents: boolean;
  private lastEventId: string | null = null;
  private closed = true;
  private paused = false;
  private controller: AbortController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;

  constructor(
    caseId: string,
    handlers: CaseEventStreamHandlers,
    initialLastEventId?: string | null,
    options?: { layoutEvents?: boolean },
  ) {
    this.caseId = caseId;
    this.handlers = handlers;
    this.lastEventId = initialLastEventId ?? null;
    this.layoutEvents = options?.layoutEvents === true;
  }

  get cursor(): string | null {
    return this.lastEventId;
  }

  start(): void {
    if (!this.closed) return;
    this.closed = false;
    this.paused = false;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.onVisibilityChange();
    }
    void this.connect();
  }

  close(): void {
    this.closed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.clearHiddenTimer();
    this.disconnect();
  }

  private clearHiddenTimer(): void {
    if (this.hiddenTimer !== null) {
      clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
  }

  private readonly onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      if (this.hiddenTimer === null && !this.paused) {
        this.hiddenTimer = setTimeout(() => {
          this.hiddenTimer = null;
          this.paused = true;
          this.disconnect();
        }, 60_000);
      }
    } else {
      this.clearHiddenTimer();
      if (this.paused) {
        this.paused = false;
        this.attempt = 0;
        void this.connect();
      }
    }
  };

  private disconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.paused) {
      return;
    }
    const baseMs = Math.min(15_000, 500 * 2 ** this.attempt);
    const jitterMs = Math.floor(Math.random() * 250);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, baseMs + jitterMs);
  }

  private async connect(): Promise<void> {
    if (this.closed || this.paused) {
      return;
    }

    const controller = new AbortController();
    this.controller = controller;
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
    };
    if (this.lastEventId) {
      headers['Last-Event-ID'] = this.lastEventId;
    }

    try {
      const generation = authGeneration;
      const res = await fetchResponse(
        `/cases/${encodeURIComponent(this.caseId)}/events${this.layoutEvents ? '?layout_events=true' : ''}`,
        {
          method: 'GET',
          headers,
          signal: controller.signal,
        },
      );

      if (controller.signal.aborted) return;
      if (res.status === 401 || res.status === 404) {
        const code = res.status === 401 ? 'unauthorized' : 'not_found';
        this.close();
        if (generation === authGeneration) this.handlers.onTerminal?.(code);
        if (code === 'unauthorized') notifyUnauthorized(generation);
        if (!this.handlers.onTerminal) {
          this.handlers.onError?.(new ApiError(res.status, code, res.statusText || `HTTP ${res.status}`));
        }
        return;
      }
      if (!res.ok) {
        throw await parseApiError(res, generation, controller.signal);
      }
      if (!res.body) {
        throw new Error('SSE response has no body');
      }

      this.attempt = 0;
      this.handlers.onConnect?.();

      await readSSEStream(res.body, (frame) => {
        if (controller.signal.aborted || !frame.event || !frame.data) {
          return;
        }
        try {
          const parsedData = JSON.parse(frame.data) as unknown;
          const event = {
            id: frame.id,
            event: frame.event,
            data: parsedData,
          } as CaseSSEEvent;
          if (event.event === 'source.progress') notifyQuotaExhaustion(event.data?.error, generation);
          this.handlers.onEvent(event);
          if (frame.id && (frame.event !== 'hello' || this.lastEventId === null)) {
            this.lastEventId = frame.id;
          }
        } catch (err) {
          this.handlers.onError?.(err);
        }
      });

      if (!controller.signal.aborted) throw new Error('SSE connection ended');
    } catch (err) {
      if (this.closed || controller.signal.aborted) {
        return;
      }
      this.handlers.onError?.(err);
      this.scheduleReconnect();
    }
  }
}

// ---------------------------------------------------------------------------
// Typed /api/v1 Client Methods
// ---------------------------------------------------------------------------

export function getHealth(): Promise<HealthInfo> {
  return requestJson<HealthInfo>('/health', { cache: 'no-store' });
}

export function getAuthSession(): Promise<AuthSession> {
  return requestJson<AuthSession>('/auth/session', { cache: 'no-store' });
}

export function getAuthQuota(signal?: AbortSignal): Promise<AuthQuota> {
  return requestJson<AuthQuota>('/auth/quota', { cache: 'no-store', signal });
}

export function redeemQuota(body: RedeemQuotaRequest, signal?: AbortSignal): Promise<AuthQuota> {
  return requestJson<AuthQuota>('/auth/quota/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

function submitCredentials(path: '/auth/register' | '/auth/login', body: RegisterRequest) {
  return requestJson<AuthSession>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function register(body: RegisterRequest): Promise<AuthSession> {
  return submitCredentials('/auth/register', body);
}

export function login(body: Credentials): Promise<AuthSession> {
  return submitCredentials('/auth/login', body);
}

export async function logout(): Promise<void> {
  await request('/auth/logout', { method: 'POST' });
}

export async function changePassword(body: ChangePasswordRequest): Promise<void> {
  await request('/auth/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function getTemplates(): Promise<TemplateConfig[]> {
  return requestJson<TemplateConfig[]>('/templates');
}

export function getProviderLLM(): Promise<ProviderLLMInfo> {
  return requestJson<ProviderLLMInfo>('/providers/llm');
}

export function listCases(signal?: AbortSignal): Promise<CaseSummary[]> {
  return requestJson<CaseSummary[]>('/cases', signal ? { signal } : undefined);
}

export function createCase(body: CreateCaseRequest, idempotencyKey?: string): Promise<CaseInfo> {
  return requestJson<CaseInfo>('/cases', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(idempotencyKey !== undefined && { 'Idempotency-Key': idempotencyKey }) },
    body: JSON.stringify(body),
  });
}

export async function deleteCase(caseId: string): Promise<void> {
  await request(`/cases/${encodeURIComponent(caseId)}`, { method: 'DELETE' });
}

export function renameCase(caseId: string, body: RenameCaseRequest): Promise<VersionResponse> {
  return requestJson<VersionResponse>(`/cases/${encodeURIComponent(caseId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function patchCase(caseId: string, body: PatchCaseRequest): Promise<PatchCaseResponse> {
  return requestJson<PatchCaseResponse>(`/cases/${encodeURIComponent(caseId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function updateCaseSettings(
  caseId: string,
  body: UpdateCaseSettingsRequest,
): Promise<VersionResponse> {
  return requestJson<VersionResponse>(`/cases/${encodeURIComponent(caseId)}/settings`, {
    method: body.version === undefined ? 'PUT' : 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function getCaseBrief(caseId: string, signal?: AbortSignal): Promise<CaseBrief> {
  return requestJson<CaseBrief>(`/cases/${encodeURIComponent(caseId)}/brief`, signal ? { signal } : undefined);
}

export function updateCaseBrief(
  caseId: string,
  body: UpdateBriefRequest,
): Promise<CaseBrief> {
  return requestJson<CaseBrief>(`/cases/${encodeURIComponent(caseId)}/brief`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function getLayout(caseId: string, signal?: AbortSignal): Promise<CaseLayoutState> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/layout`, { signal });
}

export function patchLayout(
  caseId: string,
  body: PatchLayoutRequest,
  signal?: AbortSignal,
): Promise<CaseLayoutState> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/layout`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

export function undoLayout(
  caseId: string,
  body: UndoLayoutRequest,
  signal?: AbortSignal,
): Promise<CaseLayoutState> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/layout/undo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

export function previewSourceDeletion(
  caseId: string, sourceId: string, signal?: AbortSignal, body?: SourceDeletePreviewRequest,
): Promise<SourceDeletionPreview> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/sources/${encodeURIComponent(sourceId)}/delete-preview`, {
    method: 'POST', signal, cache: 'no-store',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
}

export function previewObjectDeletion(caseId: string, body: ObjectDeleteTargets, signal?: AbortSignal): Promise<ObjectDeletionPreview> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/objects/delete-preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

export function deleteObjects(caseId: string, body: ObjectDeletionRequest): Promise<VersionResponse> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/objects/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function updateVisibility(caseId: string, body: UpdateVisibilityRequest): Promise<VersionResponse> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/visibility`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function updateManualEntity(caseId: string, entityId: string, body: UpdateManualEntityRequest): Promise<VersionResponse> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/manual-entities/${encodeURIComponent(entityId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function deleteSource(
  caseId: string, sourceId: string, expectedVersion: number, retainRelationIds?: string[],
): Promise<VersionResponse> {
  const path = `/cases/${encodeURIComponent(caseId)}/sources/${encodeURIComponent(sourceId)}?expected_version=${expectedVersion}`;
  if (retainRelationIds === undefined) return requestJson(path, { method: 'DELETE' });
  const body: SourceDeletionRequest = { retain_relation_ids: retainRelationIds };
  return requestJson(path, jsonMutation('DELETE', body));
}

export function patchSourceTitle(caseId: string, sourceId: string, body: PatchSourceTitleRequest): Promise<VersionResponse> {
  return requestJson(
    `/cases/${encodeURIComponent(caseId)}/sources/${encodeURIComponent(sourceId)}/title`,
    jsonMutation('PATCH', body),
  );
}

function jsonMutation(method: 'POST' | 'PATCH' | 'DELETE', body: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function relationPath(caseId: string, relationId: string): string {
  return `/cases/${encodeURIComponent(caseId)}/relations/${encodeURIComponent(relationId)}`;
}

export function createRelation(caseId: string, body: CreateRelationRequest): Promise<CreatedObject> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/relations`, jsonMutation('POST', body));
}

export function patchRelation(
  caseId: string, relationId: string, body: RelationPatchBody,
): Promise<DecisionResult> {
  return requestJson(relationPath(caseId, relationId), jsonMutation('PATCH', body));
}

export function checkRelationConflicts(
  caseId: string, relationId: string, body: CheckRelationConflictsRequest,
): Promise<CheckRelationConflictsResponse> {
  return requestJson(`${relationPath(caseId, relationId)}/check-conflicts`, jsonMutation('POST', body));
}

export function patchRelationTimes(
  caseId: string, relationId: string, body: PatchRelationTimesRequest,
): Promise<DecisionResult> {
  return requestJson(`${relationPath(caseId, relationId)}/times`, jsonMutation('PATCH', body));
}

export function getRelationEvidence(
  caseId: string, relationId: string, snapshotVersion?: number, signal?: AbortSignal,
): Promise<RelationEvidenceResponse> {
  const query = snapshotVersion === undefined ? '' : `?snapshot_version=${snapshotVersion}`;
  return requestJson(`${relationPath(caseId, relationId)}/evidence${query}`, { signal });
}

export function getRelationEvidenceBatch(
  caseId: string, body: RelationEvidenceBatchRequest, signal?: AbortSignal,
): Promise<RelationEvidenceBatch> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/relations/evidence-batch`, {
    ...jsonMutation('POST', body), signal,
  });
}

export function putManualEntity(caseId: string, entityId: string, body: ManualEntityInput): Promise<VersionResponse> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/manual-entities/${encodeURIComponent(entityId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function getSnapshot(
  caseId: string,
  etag?: string | null,
  version?: number,
  signal?: AbortSignal,
): Promise<SnapshotResult> {
  const headers: Record<string, string> = {};
  if (etag) {
    headers['If-None-Match'] = etag;
  }
  const query = version !== undefined ? `?version=${encodeURIComponent(String(version))}` : '';
  const generation = authGeneration;
  const res = await fetchResponse(
    `/cases/${encodeURIComponent(caseId)}/snapshot${query}`,
    {
      method: 'GET',
      headers,
      ...(signal && { signal }),
    },
  );

  const responseEtag = res.headers.get('ETag');
  if (res.status === 304) {
    return { notModified: true, etag: responseEtag ?? etag ?? null };
  }
  if (!res.ok) {
    throw await parseApiError(res, generation, signal);
  }
  const snapshot = (await res.json()) as Snapshot;
  return { notModified: false, snapshot, etag: responseEtag };
}

export function listSources(caseId: string, signal?: AbortSignal): Promise<Source[]> {
  return requestJson<Source[]>(`/cases/${encodeURIComponent(caseId)}/sources`, signal ? { signal } : undefined);
}

export function getSourceContent(caseId: string, sourceId: string, signal?: AbortSignal): Promise<SourceContentResponse> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/sources/${encodeURIComponent(sourceId)}/content`, {
    cache: 'no-store', signal,
  });
}

function importPath(caseId: string, importId?: string) {
  const base = `/cases/${encodeURIComponent(caseId)}/source-imports`;
  return importId === undefined ? base : `${base}/${encodeURIComponent(importId)}`;
}

export function listSourceImports(caseId: string, signal?: AbortSignal): Promise<SourceImport[]> {
  return requestJson(importPath(caseId), { cache: 'no-store', ...(signal && { signal }) });
}

export function getSourceImport(caseId: string, importId: string): Promise<SourceImport> {
  return requestJson(importPath(caseId, importId), { cache: 'no-store' });
}

export function createSourceImport(
  caseId: string,
  body: CreateSourceImportRequest,
  idempotencyKey: string,
): Promise<SourceImport> {
  return requestJson(importPath(caseId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify(body),
  });
}

async function validateDocumentUpload(file: File): Promise<void> {
  if (/\.doc$/i.test(file.name)) throw new Error(intake.errors.legacy_doc_unsupported);
  if (!/\.(txt|md|markdown|pdf|docx)$/i.test(file.name) || file.type.startsWith('image/')) {
    throw new Error(copy.imports.documentType);
  }
  if (file.size > 20 * 1024 * 1024) throw new Error(copy.imports.documentSize);
  const head = new Uint8Array(await readBlobHeadBuffer(file.slice(0, 12)));
  const signature = String.fromCharCode(...head);
  if ((head[0] === 0xff && head[1] === 0xd8) ||
      signature.startsWith('\x89PNG\r\n\x1a\n') ||
      signature.startsWith('GIF87a') || signature.startsWith('GIF89a') ||
      (signature.startsWith('RIFF') && signature.slice(8) === 'WEBP')) {
    throw new Error(copy.imports.documentType);
  }
}

export async function uploadSourceImportItem(
  caseId: string, importId: string, itemId: string, files: File[], kind: SourceImportItem['kind'],
  signal?: AbortSignal,
): Promise<SourceImportItem> {
  if (signal?.aborted) throw new DOMException(undefined, 'AbortError');
  const generation = authGeneration;
  let form: FormData;
  if (kind === 'image') {
    form = await sanitizedImageForm(files);
  } else {
    const file = files[0];
    if (files.length !== 1) throw new Error(copy.imports.documentType);
    await validateDocumentUpload(file);
    form = new FormData();
    form.append('files', file);
  }
  if (generation !== authGeneration || signal?.aborted) throw new DOMException(undefined, 'AbortError');
  try {
    const item = await requestJson<SourceImportItem>(`${importPath(caseId, importId)}/items/${encodeURIComponent(itemId)}/files`, {
      method: 'PUT', body: form, ...(signal && { signal }),
    });
    if (!signal?.aborted) return item;
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
  throw new DOMException(undefined, 'AbortError');
}

export function retrySourceImportItem(caseId: string, importId: string, itemId: string): Promise<SourceImportItem> {
  return requestJson(`${importPath(caseId, importId)}/items/${encodeURIComponent(itemId)}/retry`, { method: 'POST' });
}

export async function createSource(
  caseId: string,
  body: CreateSourceRequest | CreateDocumentSourceRequest,
  idempotencyKey?: string,
): Promise<CreateSourceResponse> {
  const path = `/cases/${encodeURIComponent(caseId)}/sources`;
  const headers = { 'Idempotency-Key': idempotencyKey ?? createIdempotencyKey() };
  if ('file' in body) {
    const generation = authGeneration;
    const { file, ...metadata } = body;
    await validateDocumentUpload(file);
    if (generation !== authGeneration) throw new DOMException(undefined, 'AbortError');
    const form = new FormData();
    form.append('file', file);
    for (const [field, value] of Object.entries(metadata)) {
      if (value != null) form.append(field, String(value));
    }
    return requestJson(path, { method: 'POST', headers, body: form });
  }
  return requestJson(path, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function createSourceFromUrl(
  caseId: string,
  body: CreateUrlSourceRequest,
  idempotencyKey?: string,
): Promise<CreateSourceResponse> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/sources/url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey ?? createIdempotencyKey() },
    body: JSON.stringify(body),
  });
}

export function resumeSource(sourceId: string): Promise<CreateSourceResponse> {
  return requestJson<CreateSourceResponse>(
    `/sources/${encodeURIComponent(sourceId)}/resume`,
    {
      method: 'POST',
    },
  );
}

export function cancelSource(caseId: string, sourceId: string): Promise<VersionResponse> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/sources/${encodeURIComponent(sourceId)}/cancel`, {
    method: 'POST',
  });
}

export function reimportSource(
  caseId: string, sourceId: string, body: ReimportSourceRequest, idempotencyKey?: string,
): Promise<ReimportSourceResponse> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/sources/${encodeURIComponent(sourceId)}/reimport`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey ?? createIdempotencyKey() },
    body: JSON.stringify(body),
  });
}

export function listImageDrafts(caseId: string, signal?: AbortSignal): Promise<ImageDraft[]> {
  return requestJson<ImageDraft[]>(
    `/cases/${encodeURIComponent(caseId)}/image-drafts`,
    signal ? { signal } : undefined,
  );
}

export function retryImageDraft(caseId: string, draftId: string): Promise<ImageDraft> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/image-drafts/${encodeURIComponent(draftId)}/retry`, {
    method: 'POST',
  });
}

async function sanitizedImageForm(files: File[]): Promise<FormData> {
  if (files.length < 1) {
    throw new Error(intake.imageUpload.required);
  }
  if (files.length > MAX_IMAGES_PER_DRAFT) {
    throw new Error(intake.imageUpload.countLimit(MAX_IMAGES_PER_DRAFT));
  }

  const totalLimitMb = MAX_IMAGE_BYTES / (1024 * 1024);
  let rawTotalBytes = 0;
  for (const file of files) {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error(intake.imageUpload.fileLimit(file.name, totalLimitMb));
    }
    rawTotalBytes += file.size;
    if (rawTotalBytes > MAX_IMAGE_BYTES) {
      throw new Error(intake.imageUpload.totalLimit(totalLimitMb));
    }
  }

  const form = new FormData();
  let sanitizedTotalBytes = 0;
  for (const file of files) {
    const sanitized = await sanitizeImageFile(file);
    if (sanitized.file.size > MAX_SANITIZED_IMAGE_BYTES) {
      throw new Error(
        intake.imageUpload.sanitizedFileLimit(sanitized.file.name, MAX_SANITIZED_IMAGE_BYTES / (1024 * 1024)),
      );
    }
    sanitizedTotalBytes += sanitized.file.size;
    if (sanitizedTotalBytes > MAX_IMAGE_BYTES) {
      throw new Error(intake.imageUpload.sanitizedTotalLimit(totalLimitMb));
    }
    form.append('files', sanitized.file);
  }

  return form;
}

export async function createImageDraft(caseId: string, files: File[]): Promise<CreateImageDraftResponse> {
  const generation = authGeneration;
  const body = await sanitizedImageForm(files);
  if (generation !== authGeneration) throw new DOMException(undefined, 'AbortError');
  return requestJson(`/cases/${encodeURIComponent(caseId)}/image-drafts`, { method: 'POST', body });
}

export function updateImageDraft(
  draftId: string,
  body: UpdateImageDraftRequest,
): Promise<ImageDraft> {
  return requestJson<ImageDraft>(`/image-drafts/${encodeURIComponent(draftId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function confirmImageDraft(
  draftId: string,
  body: ConfirmImageDraftRequest,
  idempotencyKey?: string,
): Promise<CreateSourceResponse> {
  return requestJson<CreateSourceResponse>(
    `/image-drafts/${encodeURIComponent(draftId)}/confirm`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey ?? createIdempotencyKey(),
      },
      body: JSON.stringify(body),
    },
  );
}

export function getImageUrl(caseId: string, imageId: string): string {
  return `${API_BASE}/cases/${encodeURIComponent(caseId)}/images/${encodeURIComponent(imageId)}`;
}

export function createManualConflict(caseId: string, body: ConflictCreateRequest): Promise<CreatedObject> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/reviews/conflicts`, jsonMutation('POST', body));
}

export function resolveReview(caseId: string, reviewId: string, body: ReviewResolveRequest): Promise<DecisionResult> {
  return requestJson(
    `/cases/${encodeURIComponent(caseId)}/reviews/${encodeURIComponent(reviewId)}/resolve`,
    jsonMutation('POST', body),
  );
}

export function mergeEntities(
  caseId: string,
  body: CreateMergeRequest,
): Promise<VersionResponse> {
  return requestJson(`/cases/${encodeURIComponent(caseId)}/merges`, jsonMutation('POST', body));
}

export function patchEntityOverlay(
  caseId: string,
  entityId: string,
  body: PatchEntityOverlayRequest,
): Promise<VersionResponse> {
  return requestJson<VersionResponse>(
    `/cases/${encodeURIComponent(caseId)}/entities/${encodeURIComponent(entityId)}/overlay`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

export function splitMerge(
  caseId: string,
  mergeId: string,
  body: SplitMergeRequest,
): Promise<VersionResponse> {
  return requestJson<VersionResponse>(
    `/cases/${encodeURIComponent(caseId)}/merges/${encodeURIComponent(mergeId)}/split`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

export function undoDecision(caseId: string, decisionId: string, body?: UndoDecisionRequest, signal?: AbortSignal): Promise<VersionResponse> {
  return requestJson(
    `/cases/${encodeURIComponent(caseId)}/decisions/${encodeURIComponent(decisionId)}/undo`,
    { ...(body ? jsonMutation('POST', body) : { method: 'POST' }), signal },
  );
}

export function listDecisions(
  caseId: string,
  filtersOrSignal?: AbortSignal | {
    object_type?: string;
    object_id?: string;
    action?: string;
    include_layout?: boolean;
  },
  signal?: AbortSignal,
): Promise<DecisionRecord[]> {
  const isSignal = filtersOrSignal && 'aborted' in filtersOrSignal;
  const filters = isSignal ? undefined : filtersOrSignal;
  const requestSignal = isSignal ? filtersOrSignal : signal;
  const params = new URLSearchParams();
  if (filters?.object_type) params.set('object_type', filters.object_type);
  if (filters?.object_id) params.set('object_id', filters.object_id);
  if (filters?.action) params.set('action', filters.action);
  if (filters?.include_layout !== undefined) params.set('include_layout', String(filters.include_layout));
  const qs = params.toString();
  const suffix = qs ? `?${qs}` : '';
  return requestJson<DecisionRecord[]>(
    `/cases/${encodeURIComponent(caseId)}/decisions${suffix}`,
    requestSignal ? { signal: requestSignal } : undefined,
  );
}
