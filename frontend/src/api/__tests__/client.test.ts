import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  CaseEventStream,
  MAX_IMAGES_PER_DRAFT,
  MAX_IMAGE_BYTES,
  MAX_SANITIZED_IMAGE_BYTES,
  checkRelationConflicts,
  confirmImageDraft,
  createSource,
  createSourceImport,
  deleteObjects,
  deleteSource,
  previewSourceDeletion,
  createRelation,
  createManualConflict,
  resolveReview,
  undoDecision,
  mergeEntities,
  patchEntityOverlay,
  extractExifCaptureTime,
  getRelationEvidence,
  getHealth,
  getLayout,
  getSnapshot,
  listSources,
  onUnauthorized,
  parseSSEBlock,
  patchLayout,
  patchRelation,
  patchRelationTimes,
  previewObjectDeletion,
  sanitizeImageFile,
  undoLayout,
  updateCaseBrief,
  updateImageDraft,
  uploadSourceImportItem,
} from '../client';
import { makeCaseInfo } from './fixtures';
import type { CaseSSEEvent, CreateRelationRequest, Snapshot } from '../types';

function createSSEStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('API client & SSE utilities', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes v2 relations, dates and versioned object deletions [F2][F3][F4]', async () => {
    const response = { version: 6 };
    const created = { id: 'relation/1', version: 6 };
    const decision = { ...response, decision_id: 'decision-1' };
    const preview = { version: 5, can_delete: true, blocked_reason: null, deleted_entity_ids: ['a'],
      deleted_relation_ids: ['relation/1'], affected_review_ids: [], affected_merge_ids: [], target_versions: { a: 1, 'relation/1': 3 } };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(created, { status: 201 }))
      .mockResolvedValueOnce(Response.json(decision))
      .mockResolvedValueOnce(Response.json(decision))
      .mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(Response.json(response));
    const signal = new AbortController().signal;
    const relation: CreateRelationRequest = { from_entity: 'a', to_entity: 'b', relation_type: 'RELATED_TO',
      predicate: '同组', statement: '两人同组', modality: 'stated', verification_state: 'verified', valid_at_ts: 5, version: 5 };
    const patch = { statement: '两人曾同组', confidence: null, version: 2 };
    const times = { invalid_at_ts: null, version: 3 };
    const targets = { entity_ids: ['a'], relation_ids: ['relation/1'] };
    const deletion = { ...targets, expected_target_versions: preview.target_versions };
    const casePath = '/api/v1/cases/case%2F1';
    const relationPath = `${casePath}/relations/relation%2F1`;
    const headers = { 'Content-Type': 'application/json' };
    await expect(createRelation('case/1', relation)).resolves.toEqual(created);
    await expect(patchRelation('case/1', 'relation/1', patch)).resolves.toEqual(decision);
    await expect(patchRelationTimes('case/1', 'relation/1', times)).resolves.toEqual(decision);
    await expect(previewObjectDeletion('case/1', targets, signal)).resolves.toEqual(preview);
    await expect(deleteObjects('case/1', deletion)).resolves.toEqual(response);
    expect(fetchMock.mock.calls).toEqual([
      [`${casePath}/relations`, { method: 'POST', headers, body: JSON.stringify(relation) }],
      [relationPath, { method: 'PATCH', headers, body: JSON.stringify(patch) }],
      [`${relationPath}/times`, { method: 'PATCH', headers, body: JSON.stringify(times) }],
      [`${casePath}/objects/delete-preview`, { method: 'POST', headers, body: JSON.stringify(targets), signal }],
      [`${casePath}/objects/delete`, { method: 'POST', headers, body: JSON.stringify(deletion) }],
    ]);
  });

  it('checks relation conflicts with the expected case revision [F2][08]', async () => {
    const body = { version: 5 };
    const result = { relation_id: 'relation/1', version: 6, created_review_ids: ['review-6'], existing_review_ids: ['review-2'] };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(result));

    await expect(checkRelationConflicts('case/1', 'relation/1', body)).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/v1/cases/case%2F1/relations/relation%2F1/check-conflicts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  });

  it('uses the separate layout read, patch and undo endpoints [F2][08]', async () => {
    const state = { version: 6, positions: { node: { x: 2, y: 3 } }, undo_decision_id: 'decision-6' };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json(state));
    const signal = new AbortController().signal;
    const delta = { layout_version: 5, positions: state.positions };
    const patch = { ...delta, snapshot_version: 71, operation: 'align' as const };
    const undo = { layout_version: 6, decision_id: 'decision-6' };
    const path = '/api/v1/cases/case%2F1/layout';
    await expect(getLayout('case/1', signal)).resolves.toEqual(state);
    await expect(patchLayout('case/1', patch, signal)).resolves.toEqual(state);
    await expect(undoLayout('case/1', undo, signal)).resolves.toEqual(state);
    expect(fetchMock.mock.calls).toEqual([
      [path, { signal }],
      [path, { method: 'PATCH', body: JSON.stringify(patch), headers: { 'Content-Type': 'application/json' }, signal }],
      [`${path}/undo`, { method: 'POST', body: JSON.stringify(undo), headers: { 'Content-Type': 'application/json' }, signal }],
    ]);
  });

  it('ignores unauthorized notifications from an aborted layout request [F2][M2]', async () => {
    const controller = new AbortController();
    const response = Response.json({ code: 'unauthorized' }, { status: 401 });
    const parse = response.json.bind(response);
    vi.spyOn(response, 'json').mockImplementationOnce(async () => {
      controller.abort();
      return parse();
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
    const notify = vi.fn();
    const unsubscribe = onUnauthorized(notify);
    try {
      await expect(getLayout('case-1', controller.signal)).rejects.toMatchObject({ code: 'unauthorized' });
      expect(notify).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('parses ErrorResponse envelope into ApiError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 'stale_version',
          message: 'Snapshot version mismatch',
          details: { expected: 3, actual: 2 },
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    let caught: unknown;
    try {
      await getHealth();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ApiError);
    const apiErr = caught as ApiError;
    expect(apiErr.status).toBe(409);
    expect(apiErr.code).toBe('stale_version');
    expect(apiErr.message).toBe('Snapshot version mismatch');
    expect(apiErr.details).toEqual({ expected: 3, actual: 2 });
  });

  it.each([
    [500, 'network_error'],
    [502, 'network_error'],
    [503, 'network_error'],
    [504, 'network_error'],
    [400, 'unknown'],
  ])('[08] classifies HTTP %s without an error envelope as %s', async (status, code) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('<html>Proxy error</html>', { status }));
    await expect(getHealth()).rejects.toMatchObject({ name: 'ApiError', status, code });
  });

  it('[08] classifies fetch rejections and preserves AbortError', async () => {
    const controller = new AbortController();
    const abort = new DOMException('Cancelled', 'AbortError');
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementationOnce(async () => {
        controller.abort();
        throw abort;
      });
    await expect(getSnapshot('case-1')).rejects.toMatchObject({ name: 'ApiError', status: 0, code: 'network_error' });
    await expect(getSnapshot('case-1', undefined, undefined, controller.signal)).rejects.toBe(abort);
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBe(controller.signal);
  });

  it('[08] retains a server error envelope and validation field paths', async () => {
    const details = { errors: [{ loc: ['body', 'name'], type: 'missing' }] };
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ code: 'internal_error', message: 'Internal server error' }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ code: 'invalid_state', message: 'Invalid body', details }, { status: 422 }));
    await expect(getHealth()).rejects.toMatchObject({ status: 500, code: 'internal_error' });
    await expect(getHealth()).rejects.toMatchObject({ status: 422, code: 'invalid_state', details });
  });

  it('handles ETag 304 Not Modified and 200 Snapshot responses in getSnapshot', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 304,
        headers: { ETag: 'W/"v5"' },
      }),
    );

    const notModifiedResult = await getSnapshot('case-1', 'W/"v5"');
    expect(notModifiedResult).toEqual({ notModified: true, etag: 'W/"v5"' });
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/cases/case-1/snapshot', {
      method: 'GET',
      headers: { 'If-None-Match': 'W/"v5"' },
    });

    const mockSnapshot: Snapshot = {
      schema_version: '2.1',
      case: makeCaseInfo(),
      version: 6,
      entities: [],
      relations: [],
      reviews: [],
      sources: [],
      layout: { version: 1, positions: {} },
    };

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(mockSnapshot), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: 'W/"v6"' },
      }),
    );

    const freshResult = await getSnapshot('case-1', 'W/"v5"');
    expect(freshResult).toEqual({
      notModified: false,
      snapshot: mockSnapshot,
      etag: 'W/"v6"',
    });
  });

  it('loads relation evidence by ID at an optional graph pin and forwards cancellation [F2][08]', async () => {
    const result = { relation_id: 'r/1', evidences: [] };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(result));
    const signal = new AbortController().signal;
    await expect(getRelationEvidence('case/1', 'r/1', 7, signal)).resolves.toEqual(result);
    await expect(getRelationEvidence('case/1', 'r/1')).resolves.toEqual(result);
    expect(fetchMock.mock.calls).toEqual([
      ['/api/v1/cases/case%2F1/relations/r%2F1/evidence?snapshot_version=7', { signal }],
      ['/api/v1/cases/case%2F1/relations/r%2F1/evidence', { signal: undefined }],
    ]);
  });

  it('previews a source deletion and sends explicit retention with the preview revision [F1][08]', async () => {
    const preview = { version: 4, retainable_relation_ids: ['r-1'], can_delete: true };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(Response.json({ version: 5 }))
      .mockResolvedValueOnce(Response.json({ version: 5 }));
    const path = '/api/v1/cases/case%2F1/sources/source%2F1';
    const signal = new AbortController().signal;
    await expect(previewSourceDeletion('case/1', 'source/1', signal)).resolves.toEqual(preview);
    await deleteSource('case/1', 'source/1', 4, ['r-1']);
    await deleteSource('case/1', 'source/1', 4);
    expect(fetchMock.mock.calls).toEqual([
      [`${path}/delete-preview`, { method: 'POST', signal, cache: 'no-store' }],
      [`${path}?expected_version=4`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{"retain_relation_ids":["r-1"]}',
      }],
      [`${path}?expected_version=4`, { method: 'DELETE' }],
    ]);
  });

  it('submits review and brief CAS fields, overlay, merge, and case-scoped undo bodies [F2][F4][08]', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ version: 5 }));
    const conflict = { version: 4, conflict_relation_ids: ['r1', 'r2', 'r3'], reason: '陈述存在矛盾' };
    const approval = { action: 'approve' as const, version: 2, note: '核对后批准', approved_invalid_at_ts: 1_000,
      expected_target_versions: { r1: 3 } };
    const overlay = { version: 4, first_seen_override_ts: null };
    const merge = { version: 4, alias_id: 'e2', canonical_id: 'e1' };
    const batch = { version: 5, alias_ids: ['e3', 'e4'], canonical_id: 'e1' };
    const headers = { 'Content-Type': 'application/json' };
    const path = '/api/v1/cases/case%2F1';
    await createManualConflict('case/1', conflict);
    await resolveReview('case/1', 'review/1', approval);
    await patchEntityOverlay('case/1', 'entity/1', overlay);
    await mergeEntities('case/1', { ...merge, canonical_name: undefined });
    await mergeEntities('case/1', batch);
    await undoDecision('case/1', 'decision/1', { version: 4 });
    await updateCaseBrief('case/1', { text: '案件摘要', expected_version: 4 });
    expect(fetchMock.mock.calls).toEqual([
      [`${path}/reviews/conflicts`, { method: 'POST', headers, body: JSON.stringify(conflict) }],
      [`${path}/reviews/review%2F1/resolve`, { method: 'POST', headers, body: JSON.stringify(approval) }],
      [`${path}/entities/entity%2F1/overlay`, { method: 'PATCH', headers, body: JSON.stringify(overlay) }],
      [`${path}/merges`, { method: 'POST', headers, body: JSON.stringify(merge) }],
      [`${path}/merges`, { method: 'POST', headers, body: JSON.stringify(batch) }],
      [`${path}/decisions/decision%2F1/undo`, { method: 'POST', headers, body: '{"version":4}' }],
      [`${path}/brief`, { method: 'PUT', headers, body: '{"text":"案件摘要","expected_version":4}' }],
    ]);
  });

  it('parses SSE blocks with a {generation_id}:{seq} cursor', () => {
    const heartbeat = parseSSEBlock(': keepalive');
    expect(heartbeat).toBeNull();

    const frame = parseSSEBlock(
      'id: gen-abc123:42\r\nevent: graph.changed\r\ndata: {"version":7}',
    );
    expect(frame).toEqual({
      id: 'gen-abc123:42',
      event: 'graph.changed',
      data: '{"version":7}',
    });

  });

  it('omits reliability_tier for auto-assessment and sends only files in the import upload [F1]', async () => {
    const file = new File(['原始材料'], '记录.txt', { type: 'text/plain' });
    const item = { id: 'item', kind: 'document' as const, paths: [file.name], title: '记录', reference_time_ts: 100 };
    const manifest = { name: '资料', items: [item] };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ id: 'batch' }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ ...item, source_id: 'src-1' }));
    await createSourceImport('case-1', manifest, 'idempotent-key');
    await expect(uploadSourceImportItem('case-1', 'batch', 'item', [file], 'document'))
      .resolves.toMatchObject({ source_id: 'src-1' });

    const [createPath, createRequest] = fetchMock.mock.calls[0]!;
    expect(createPath).toBe('/api/v1/cases/case-1/source-imports');
    expect(createRequest?.headers).toMatchObject({ 'Idempotency-Key': 'idempotent-key' });
    expect(JSON.parse(createRequest?.body as string)).toEqual(manifest);
    const [uploadPath, uploadRequest] = fetchMock.mock.calls[1]!;
    expect(uploadPath).toBe('/api/v1/cases/case-1/source-imports/batch/items/item/files');
    expect(uploadRequest?.method).toBe('PUT');
    expect([...(uploadRequest?.body as FormData).entries()]).toEqual([['files', file]]);
  });

  it('submits a direct document as multipart with v2 source metadata [F1]', async () => {
    const file = new File(['材料正文'], '记录.md', { type: 'text/plain' });
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ source_id: 'src-1' }, { status: 202 }));
    await expect(createSource('case/1', {
      kind: 'document', title: '记录', reference_time_ts: 1_000, file, reliability_tier: 2, synthetic: false,
    }, 'document-key')).resolves.toEqual({ source_id: 'src-1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/cases/case%2F1/sources');
    expect(init).toMatchObject({ method: 'POST', headers: { 'Idempotency-Key': 'document-key' } });
    expect(Object.fromEntries(init?.body as FormData)).toEqual({
      file, kind: 'document', title: '记录', reference_time_ts: '1000', reliability_tier: '2', synthetic: 'false',
    });
  });

  it('fails closed when an image cannot be sanitized for import [F1]', async () => {
    const rawFile = new File([new Uint8Array([1, 2, 3])], 'secret.jpg', {
      type: 'image/jpeg',
    });
    const origCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

    try {
      // Missing URL.createObjectURL -> must throw, never return rawFile
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: undefined,
      });
      await expect(sanitizeImageFile(rawFile)).rejects.toThrow(
        '图片安全清洗失败，已阻止上传原始文件以防泄露元数据',
      );

      // A decode failure must block the upload before fetch.
      const createObjectUrlSpy = vi.fn().mockReturnValue('blob:mock-bad');
      const revokeSpy = vi.fn();
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: createObjectUrlSpy,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: revokeSpy,
      });
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      class FailingImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_val: string) {
          queueMicrotask(() => this.onerror?.());
        }
      }
      vi.stubGlobal('Image', FailingImage);

      await expect(uploadSourceImportItem('case-1', 'batch', 'item', [rawFile], 'image')).rejects.toThrow(
        '图片安全清洗失败，已阻止上传原始文件以防泄露元数据',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-bad');

      // Canvas toBlob returning null -> must also fail closed
      class ValidImage {
        naturalWidth = 100;
        naturalHeight = 80;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_val: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      vi.stubGlobal('Image', ValidImage);
      const origCreateElement = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
        if (tagName === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: vi.fn() }),
            toBlob: (cb: (b: Blob | null) => void) => cb(null),
          } as unknown as HTMLCanvasElement;
        }
        return origCreateElement(tagName);
      });

      await expect(uploadSourceImportItem('case-1', 'batch', 'item', [rawFile], 'image')).rejects.toThrow(
        '图片安全清洗失败，已阻止上传原始文件以防泄露元数据',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      if (origCreateObjectURL) {
        Object.defineProperty(URL, 'createObjectURL', origCreateObjectURL);
      } else {
        delete (URL as unknown as Record<string, unknown>).createObjectURL;
      }
      if (origRevokeObjectURL) {
        Object.defineProperty(URL, 'revokeObjectURL', origRevokeObjectURL);
      } else {
        delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
      }
      vi.unstubAllGlobals();
    }
  });

  it('uploads only sanitized images and supports reviewing and confirming a draft [F1]', async () => {
    const rawFile = new File([new Uint8Array([9, 8, 7])], 'clue.png', {
      type: 'image/png',
    });
    const origCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

    try {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: vi.fn().mockReturnValue('blob:mock-ok'),
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: vi.fn(),
      });

      class ValidImage {
        naturalWidth = 4096;
        naturalHeight = 2048;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_val: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      vi.stubGlobal('Image', ValidImage);

      const drawImage = vi.fn();
      let canvasWidth = 0;
      let canvasHeight = 0;
      const origCreateElement = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
        if (tagName === 'canvas') {
          const mockCanvas = {
            get width() {
              return canvasWidth;
            },
            set width(v: number) {
              canvasWidth = v;
            },
            get height() {
              return canvasHeight;
            },
            set height(v: number) {
              canvasHeight = v;
            },
            getContext: () => ({ drawImage }),
            toBlob: (cb: (b: Blob | null) => void, type?: string) =>
              cb(new Blob([new Uint8Array([4, 5])], { type: type ?? 'image/png' })),
          };
          return mockCanvas as unknown as HTMLCanvasElement;
        }
        return origCreateElement(tagName);
      });

      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json({ id: 'item', draft_id: 'draft-1' }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              id: 'draft-1',
              status: 'awaiting_review',
              expires_at_ts: 1700001000000,
              images: [],
              reviewed_text: '已校对文本',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ source_id: 'src-1' }), {
            status: 202,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

      await expect(uploadSourceImportItem('case-1', 'batch', 'item', [rawFile, rawFile], 'image'))
        .resolves.toMatchObject({ draft_id: 'draft-1' });
      expect(canvasWidth).toBe(2048);
      expect(canvasHeight).toBe(1024);
      expect(drawImage).toHaveBeenCalledTimes(2);

      const [path, request] = fetchMock.mock.calls[0]!;
      expect(path).toBe('/api/v1/cases/case-1/source-imports/batch/items/item/files');
      expect(request?.method).toBe('PUT');
      const uploadedFiles = (request?.body as FormData).getAll('files') as File[];
      expect(uploadedFiles.map((file) => file.size)).toEqual([2, 2]);
      expect(uploadedFiles.every((file) => file !== rawFile && file.type === 'image/png')).toBe(true);

      await expect(listSources('case-1')).resolves.toEqual([]);
      expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/v1/cases/case-1/sources');

      await expect(
        updateImageDraft('draft-1', { reviewed_text: '已校对文本' }),
      ).resolves.toMatchObject({ reviewed_text: '已校对文本' });
      expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/v1/image-drafts/draft-1');
      expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('PUT');

      await expect(
        confirmImageDraft(
          'draft-1',
          {
            title: '现场照片',
            source_type: 'photo',
            reference_time_ts: 1700000000000,
            reliability_tier: 1,
            url: 'https://example.com/photo',
          },
          'idem-123',
        ),
      ).resolves.toEqual({ source_id: 'src-1' });
      expect(fetchMock.mock.calls[3]?.[0]).toBe('/api/v1/image-drafts/draft-1/confirm');
      expect(fetchMock.mock.calls[3]?.[1]?.headers).toMatchObject({
        'Idempotency-Key': 'idem-123',
      });
      expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toMatchObject({ url: 'https://example.com/photo' });

    } finally {
      if (origCreateObjectURL) {
        Object.defineProperty(URL, 'createObjectURL', origCreateObjectURL);
      } else {
        delete (URL as unknown as Record<string, unknown>).createObjectURL;
      }
      if (origRevokeObjectURL) {
        Object.defineProperty(URL, 'revokeObjectURL', origRevokeObjectURL);
      } else {
        delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
      }
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [0xff, 0xd8, 0xff, 0xe1],
    [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10],
    [...new TextEncoder().encode('GIF89a')],
    [...new TextEncoder().encode('RIFF1234WEBP')],
  ].map((bytes) => ({ bytes })))('blocks image bytes disguised as documents before uploading [F1]', async ({ bytes }) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const file = new File([new Uint8Array(bytes)], 'report.pdf', { type: 'application/pdf' });
    await expect(uploadSourceImportItem('case-1', 'batch', 'item', [file], 'document')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('handles split CRLF chunks and preserves cursor across hello during replay in CaseEventStream', async () => {
    const sseStream = createSSEStream([
      'id: gen1:10\r\nevent: hello\r\ndata: {"version":3}\r',
      '\n\r\n',
      'id: gen1:3\r\nevent: source.progress\r\ndata: {"source_id":"s1","status":"extracting","current_chunk":1,"chunk_count":2}\r\n\r',
      '\n',
      'id: gen1:4\r\nevent: graph.changed\r\ndata: {"version":4}\r\n\r\n',
    ]);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(sseStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    const cursorsObserved: Array<string | null> = [];
    const events: CaseSSEEvent[] = [];
    let stream!: CaseEventStream;

    await new Promise<void>((resolve) => {
      stream = new CaseEventStream(
        'case-1',
        {
          onEvent: (ev) => {
            events.push(ev);
            cursorsObserved.push(stream.cursor);
            if (ev.event === 'hello') {
              // On reconnect (initial cursor = gen1:2), hello (gen1:10) must NOT overwrite cursor
              expect(stream.cursor).toBe('gen1:2');
            }
            if (events.length === 3) {
              stream.close();
              resolve();
            }
          },
        },
        'gen1:2',
      );
      stream.start();
    });

    expect(events.map((e) => e.event)).toEqual(['hello', 'source.progress', 'graph.changed']);
    // Cursor is only updated AFTER dispatching non-hello events
    expect(cursorsObserved).toEqual(['gen1:2', 'gen1:2', 'gen1:3']);
    expect(stream.cursor).toBe('gen1:4');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/cases/case-1/events');
  });

  it('opts in to layout events and retains their stream cursor [F2][08]', async () => {
    const response = new Response(createSSEStream([
      'id: live:6\nevent: layout.changed\ndata: {"layout_version":19}\n\n',
    ]));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
    const events: CaseSSEEvent[] = [];
    const stream = new CaseEventStream('case/1', {
      onEvent: (event) => {
        events.push(event);
        stream.close();
      },
    }, 'live:5', { layoutEvents: true });
    stream.start();
    await vi.waitFor(() => expect(stream.cursor).toBe('live:6'));
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/cases/case%2F1/events?layout_events=true', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', 'Last-Event-ID': 'live:5' },
      signal: expect.any(AbortSignal),
    });
    expect(events).toEqual([{ id: 'live:6', event: 'layout.changed', data: { layout_version: 19 } }]);
  });

  it('sets initial cursor from hello only when cursor was null', async () => {
    const sseStream = createSSEStream([
      'id: gen2:5\nevent: hello\ndata: {"version":1}\n\n',
    ]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(sseStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    let stream!: CaseEventStream;
    await new Promise<void>((resolve) => {
      stream = new CaseEventStream('case-1', {
        onEvent: () => {
          queueMicrotask(() => {
            stream.close();
            resolve();
          });
        },
      });
      stream.start();
    });

    expect(stream.cursor).toBe('gen2:5');
  });

  it('reports case-stream EOF before reconnect and preserves the last complete cursor [FE-07][F2]', async () => {
    const first = new Response(createSSEStream([
      'id: gen:2\nevent: hello\ndata: {"version":2}\n\n',
      'id: gen:3\nevent: graph.changed\ndata: {"version":3}\n',
    ]));
    const next = new Response(createSSEStream([
      'id: gen:3\nevent: graph.changed\ndata: {"version":3}\n\n',
    ]));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const onError = vi.fn();
    const onEvent = vi.fn((event: CaseSSEEvent) => {
      if (event.event === 'graph.changed') stream.close();
    });
    const stream = new CaseEventStream('case-1', { onEvent, onError });
    vi.useFakeTimers();
    try {
      stream.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onEvent.mock.calls.map(([event]) => event.event)).toEqual(['hello']);
      expect(stream.cursor).toBe('gen:2');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(750);
      expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ 'Last-Event-ID': 'gen:2' });
      expect(onEvent.mock.calls.map(([event]) => event.event)).toEqual(['hello', 'graph.changed']);
      expect(onError).toHaveBeenCalledTimes(1); // Closing intentionally is quiet.
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  });

  it.each([[404, 'not_found'], [401, 'unauthorized']])(
    '[08] stops reconnecting after HTTP %s from the case stream',
    async (status, code) => {
      vi.useFakeTimers();
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status }));
      const onTerminal = vi.fn();
      const onUnauthorizedSession = vi.fn();
      const unsubscribe = onUnauthorized(onUnauthorizedSession);
      const stream = new CaseEventStream('case-1', { onEvent: vi.fn(), onTerminal });
      try {
        stream.start();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(onTerminal).toHaveBeenCalledExactlyOnceWith(code);
        expect(onUnauthorizedSession).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        unsubscribe();
        stream.close();
        vi.useRealTimers();
      }
    },
  );

  it('[08] pauses a case stream after 60 seconds hidden and resumes with its cursor', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_path, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('id: gen:7\nevent: graph.changed\ndata: {"version":7}\n\n'));
          init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
        },
      });
      return new Response(body);
    });
    const onError = vi.fn();
    const stream = new CaseEventStream('case-1', { onEvent: vi.fn(), onError });
    try {
      stream.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(stream.cursor).toBe('gen:7');
      const signal = fetchMock.mock.calls[0]?.[1]?.signal;
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ 'Last-Event-ID': 'gen:7' });
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  });

  it('validates image import count and byte caps before uploading [F1]', async () => {
    const upload = (files: File[]) => uploadSourceImportItem('case-1', 'batch', 'item', files, 'image');
    expect(MAX_SANITIZED_IMAGE_BYTES).toBe(Math.floor(1.5 * 1024 * 1024));
    expect(MAX_IMAGE_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_IMAGES_PER_DRAFT).toBe(10);

    const origCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const createObjectUrlSpy = vi.fn().mockReturnValue('blob:mock-cap');
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlSpy,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeSpy,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      // 0 files -> throws before sanitize or fetch
      await expect(upload([])).rejects.toThrow('请至少选择 1 张图片');

      // > MAX_IMAGES_PER_DRAFT files -> throws before sanitize or fetch
      const elevenFiles = Array.from({ length: 11 }, (_, i) =>
        new File([new Uint8Array([1])], `img-${i}.png`, { type: 'image/png' }),
      );
      await expect(upload(elevenFiles)).rejects.toThrow(
        `单次最多只能上传 ${MAX_IMAGES_PER_DRAFT} 张图片`,
      );

      // Single file > MAX_IMAGE_BYTES -> throws before sanitize or fetch
      const hugeFile = new File([new Uint8Array(MAX_IMAGE_BYTES + 1)], 'huge.png', {
        type: 'image/png',
      });
      await expect(upload([hugeFile])).rejects.toThrow('超过 10 MB 大小上限');

      // Combined raw files > MAX_IMAGE_BYTES -> throws before sanitize or fetch
      const sixMb = new File([new Uint8Array(6 * 1024 * 1024)], 'a.png', {
        type: 'image/png',
      });
      const fiveMb = new File([new Uint8Array(5 * 1024 * 1024)], 'b.png', {
        type: 'image/png',
      });
      await expect(upload([sixMb, fiveMb])).rejects.toThrow(
        '所选图片总大小超过 10 MB 上限',
      );

      expect(createObjectUrlSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Sanitized blob exceeding MAX_SANITIZED_IMAGE_BYTES (1.5 MB) -> throws after 1 sanitize, before fetch
      class ValidImage {
        naturalWidth = 100;
        naturalHeight = 100;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_val: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      vi.stubGlobal('Image', ValidImage);
      const origCreateElement = document.createElement.bind(document);
      let sanitizedOutputSize = MAX_SANITIZED_IMAGE_BYTES + 1;
      vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
        if (tagName === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: vi.fn() }),
            toBlob: (cb: (b: Blob | null) => void, type?: string) =>
              cb(
                new Blob([new Uint8Array(sanitizedOutputSize)], {
                  type: type ?? 'image/png',
                }),
              ),
          } as unknown as HTMLCanvasElement;
        }
        return origCreateElement(tagName);
      });

      const smallFile = new File([new Uint8Array([1, 2, 3])], 'small.png', {
        type: 'image/png',
      });
      await expect(upload([smallFile])).rejects.toThrow(
        '清洗后图片「small.png」超过 1.5 MB 大小上限',
      );
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 8 sanitized images of 1.4 MB each (individually <= 1.5 MB, total > 10 MB) -> rejected before fetch
      sanitizedOutputSize = Math.floor(1.4 * 1024 * 1024);
      const eightSmallFiles = Array.from({ length: 8 }, (_, idx) =>
        new File([new Uint8Array([1])], `batch-${idx}.jpg`, { type: 'image/jpeg' }),
      );
      await expect(upload(eightSmallFiles)).rejects.toThrow(
        '清洗后图片总大小超过 10 MB 上限',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      if (origCreateObjectURL) {
        Object.defineProperty(URL, 'createObjectURL', origCreateObjectURL);
      } else {
        delete (URL as unknown as Record<string, unknown>).createObjectURL;
      }
      if (origRevokeObjectURL) {
        Object.defineProperty(URL, 'revokeObjectURL', origRevokeObjectURL);
      } else {
        delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
      }
      vi.unstubAllGlobals();
    }
  });

  it('extractExifCaptureTime parses JPEG APP1 EXIF DateTimeOriginal/DateTime and returns null safely on invalid inputs [P0-1]', async () => {
    const buildJpegWithExif = (opts: {
      littleEndian?: boolean;
      dateTime?: string;
      dateTimeOriginal?: string;
    }): File => {
      const le = opts.littleEndian ?? true;
      const enc = new TextEncoder();
      const dtBytes = opts.dateTime ? enc.encode(`${opts.dateTime}\0`) : null;
      const dtoBytes = opts.dateTimeOriginal
        ? enc.encode(`${opts.dateTimeOriginal}\0`)
        : null;

      const tiffBytes = new Uint8Array(256);
      const tiffView = new DataView(tiffBytes.buffer);
      // Byte order + TIFF magic 0x002A + IFD0 offset (8)
      tiffView.setUint16(0, le ? 0x4949 : 0x4d4d, false);
      tiffView.setUint16(2, 0x002a, le);
      tiffView.setUint32(4, 8, le);

      const ifd0Entries: Array<{ tag: number; type: number; count: number; val: number }> = [];
      let dataCursor = 8 + 2 + 2 * 12 + 4; // reserve space for up to 2 IFD0 entries

      if (dtBytes) {
        tiffBytes.set(dtBytes, dataCursor);
        ifd0Entries.push({ tag: 0x0132, type: 2, count: dtBytes.length, val: dataCursor });
        dataCursor += dtBytes.length + (dtBytes.length % 2);
      }

      const exifIfdOffset = dataCursor;
      if (dtoBytes) {
        ifd0Entries.push({ tag: 0x8769, type: 4, count: 1, val: exifIfdOffset });
        const exifDataOffset = exifIfdOffset + 2 + 12 + 4;
        tiffView.setUint16(exifIfdOffset, 1, le);
        tiffView.setUint16(exifIfdOffset + 2, 0x9003, le);
        tiffView.setUint16(exifIfdOffset + 4, 2, le);
        tiffView.setUint32(exifIfdOffset + 6, dtoBytes.length, le);
        tiffView.setUint32(exifIfdOffset + 10, exifDataOffset, le);
        tiffView.setUint32(exifIfdOffset + 14, 0, le);
        tiffBytes.set(dtoBytes, exifDataOffset);
        dataCursor = exifDataOffset + dtoBytes.length;
      }

      // Write IFD0
      tiffView.setUint16(8, ifd0Entries.length, le);
      ifd0Entries.forEach((entry, idx) => {
        const off = 10 + idx * 12;
        tiffView.setUint16(off, entry.tag, le);
        tiffView.setUint16(off + 2, entry.type, le);
        tiffView.setUint32(off + 4, entry.count, le);
        tiffView.setUint32(off + 8, entry.val, le);
      });
      tiffView.setUint32(10 + ifd0Entries.length * 12, 0, le);

      const tiffPayload = tiffBytes.slice(0, dataCursor);
      const segLen = 2 + 6 + tiffPayload.length;
      const jpeg = new Uint8Array(2 + 2 + segLen + 2);
      const jpegView = new DataView(jpeg.buffer);
      jpegView.setUint16(0, 0xffd8, false); // SOI
      jpegView.setUint16(2, 0xffe1, false); // APP1
      jpegView.setUint16(4, segLen, false);
      jpeg.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 6); // "Exif\0\0"
      jpeg.set(tiffPayload, 12);
      jpegView.setUint16(12 + tiffPayload.length, 0xffd9, false); // EOI

      return new File([jpeg], 'photo.jpg', { type: 'image/jpeg' });
    };

    // Prefers DateTimeOriginal (0x9003) over DateTime (0x0132)
    const leJpeg = buildJpegWithExif({
      littleEndian: true,
      dateTime: '2026:10:15 08:00:00',
      dateTimeOriginal: '2026:11:01 10:20:45',
    });
    await expect(extractExifCaptureTime(leJpeg)).resolves.toBe('2026-11-01T10:20');

    // Falls back to DateTime (0x0132) in big-endian TIFF
    const beFallbackJpeg = buildJpegWithExif({
      littleEndian: false,
      dateTime: '2025:07:09 19:05:12',
    });
    await expect(extractExifCaptureTime(beFallbackJpeg)).resolves.toBe('2025-07-09T19:05');

    // Invalid calendar date returns null without throwing
    const badDateJpeg = buildJpegWithExif({
      dateTimeOriginal: '2026:02:30 10:20:00',
    });
    await expect(extractExifCaptureTime(badDateJpeg)).resolves.toBeNull();

    // Non-JPEG / truncated bytes return null without throwing
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'not.png', {
      type: 'image/png',
    });
    await expect(extractExifCaptureTime(pngFile)).resolves.toBeNull();
    const emptyFile = new File([], 'empty.jpg', { type: 'image/jpeg' });
    await expect(extractExifCaptureTime(emptyFile)).resolves.toBeNull();
  });
});
