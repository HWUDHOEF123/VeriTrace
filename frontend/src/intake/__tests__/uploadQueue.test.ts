// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { advanceAuthGeneration, ApiError, createSourceImport, uploadSourceImportItem } from '../../api/client';
import type { CreateSourceImportRequest, SourceImport, SourceImportItem } from '../../api/types';
import { intake } from '../../i18n/zh-CN/source-import';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { uploadQueue } from '../uploadQueue';

vi.mock('../../api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../api/client')>(),
  createSourceImport: vi.fn(),
  uploadSourceImportItem: vi.fn(),
}));

afterEach(() => {
  advanceAuthGeneration();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function testBatch() {
  useWorkbenchStore.setState({ activeCaseId: 'case-upload', sourceImports: [], refreshSourceImports: async () => {} });
  const items: SourceImportItem[] = Array.from({ length: 4 }, (_, index) => ({
    id: 'item-' + index, paths: [index + '.txt'], title: String(index), kind: 'document',
    reference_time_ts: null, exif_capture_time: null, notes: null, reliability_tier: null, speaker: null,
    review: false, status: 'awaiting_upload', source_id: null, draft_id: null, error: null,
  }));
  const batch: SourceImport = { id: 'batch', name: '资料', created_at_ts: 0, items };
  const selection = new Map(items.map(({ paths: [path] }) => [path, { path, file: new File(['text'], path) }]));
  const complete: Array<() => void> = [];
  vi.mocked(uploadSourceImportItem).mockImplementation((_case, _batch, itemId) => new Promise(resolve => {
    const item = items.find(candidate => candidate.id === itemId)!;
    complete.push(() => resolve({ ...item, status: 'queued', source_id: itemId }));
  }));
  return { batch, selection, complete };
}

it('[F1] sends the original DOCX file through both multipart document endpoints', async () => {
  const api = await vi.importActual<typeof import('../../api/client')>('../../api/client');
  const file = new File([new Uint8Array([0x50, 0x4b, 3, 4])], '案卷.DOCX', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ source_id: 'word-source' }));
  vi.stubGlobal('fetch', fetch);
  await api.createSource('case-upload', { kind: 'document', file }, 'word-upload');
  await api.uploadSourceImportItem('case-upload', 'batch', 'word-item', [file], 'document');

  expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    ['/api/v1/cases/case-upload/sources', 'POST'],
    ['/api/v1/cases/case-upload/source-imports/batch/items/word-item/files', 'PUT'],
  ]);
  expect((fetch.mock.calls[0][1].body as FormData).get('file')).toBe(file);
  expect((fetch.mock.calls[1][1].body as FormData).get('files')).toBe(file);
});

it('[F1] continues a queued upload after the dialog unsubscribes and warns only while bytes remain unsent', async () => {
  const { batch, selection, complete } = testBatch();
  const unsubscribe = uploadQueue.subscribe(vi.fn());
  uploadQueue.upload('case-upload', batch, selection);
  expect(uploadSourceImportItem).toHaveBeenCalledTimes(3);
  unsubscribe();

  const warn = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(warn);
  expect(warn.defaultPrevented).toBe(true);
  complete[0]();
  await vi.waitFor(() => expect(uploadSourceImportItem).toHaveBeenCalledTimes(4));
  complete.slice(1).forEach(finish => finish());
  await vi.waitFor(() => expect(uploadQueue.getSnapshot().batches.get(batch.id)?.files.size).toBe(0));
  const leave = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leave);
  expect(leave.defaultPrevented).toBe(false);
});

it.each([
  [new Error(intake.imageUpload.sanitizeFailed), intake.imageUpload.sanitizeFailed, false],
  [new Error(intake.imageUpload.fileLimit('0.png', 10)), intake.imageUpload.fileLimit('0.png', 10), false],
  [new Error(intake.imageUpload.fileLimit('internal-original.png', 10)), intake.unknownReason, false],
  [new Error('internal exception'), intake.unknownReason, false],
  [new DOMException('internal browser detail', 'NotReadableError'), intake.unknownReason, false],
  [new ApiError(0, 'network_error', 'internal network detail'), '网络连接异常，请检查后端服务状态', true],
] as const)('[F1] localizes an item failure safely and keeps bytes for direct retry only when actionable (%#)',
  async (failure, message, retryable) => {
    const { batch } = testBatch();
    const [item] = batch.items;
    const path = '0.png';
    Object.assign(item, { kind: 'image', paths: [path] });
    batch.items = [item];
    vi.mocked(uploadSourceImportItem).mockRejectedValueOnce(failure);
    uploadQueue.upload('case-upload', batch, new Map([[path, { path, file: new File(['image'], path) }]]));
    const local = () => uploadQueue.getSnapshot().batches.get(batch.id);
    await vi.waitFor(() => expect(local()?.items.get(item.id)).toMatchObject({ state: 'failed', error: message, retryable }));
    expect(local()?.files.size).toBe(retryable ? 1 : 0);
  },
);

it('[F1] treats a local preparation rejection as correctable and drops it on authorization change', async () => {
  const { selection } = testBatch();
  const body: CreateSourceImportRequest = { name: '资料', items: [{ id: 'item-0', paths: ['0.txt'], kind: 'document', title: '0' }] };
  const files = [...selection.values()];
  await uploadQueue.submit('case-upload', 'request', body, files, [], Promise.reject(new Error(intake.imageUpload.required)));
  expect(uploadQueue.getSnapshot().submissions.get('request')).toMatchObject({
    body, files, error: intake.imageUpload.required, retryable: false,
  });
  expect(createSourceImport).not.toHaveBeenCalled();
  advanceAuthGeneration();
  expect(uploadQueue.getSnapshot().submissions.size).toBe(0);
});

it('[F1] invalidates queued and active uploads on an auth-generation change', async () => {
  const { batch, selection, complete } = testBatch();
  uploadQueue.upload('case-upload', batch, selection);
  const requests = vi.mocked(uploadSourceImportItem).mock.calls.map(call => call[5]);
  expect(requests).toHaveLength(3);
  expect(requests.every(signal => signal && !signal.aborted)).toBe(true);

  advanceAuthGeneration();
  expect(requests.every(signal => signal?.aborted)).toBe(true);
  complete.forEach(finish => finish());
  await Promise.resolve();
  expect(uploadQueue.getSnapshot().batches.size).toBe(0);
  expect(uploadSourceImportItem).toHaveBeenCalledTimes(3);
});

it('[F1] clears a transport failure and local bytes when the durable receipt already has the source', async () => {
  const { batch, selection } = testBatch();
  const [item] = batch.items;
  batch.items = [item];
  const refresh = vi.fn().mockResolvedValue(undefined);
  useWorkbenchStore.setState({ sourceImports: [batch], refreshSourceImports: refresh });
  vi.mocked(uploadSourceImportItem).mockRejectedValueOnce(new Error('connection lost'));
  uploadQueue.upload('case-upload', batch, selection);
  const local = () => uploadQueue.getSnapshot().batches.get(batch.id);
  await vi.waitFor(() => expect(local()?.items.get(item.id)?.state).toBe('failed'));

  useWorkbenchStore.setState({ sourceImports: [{ ...batch, items: [{ ...item, status: 'queued', source_id: 'accepted' }] }] });
  expect(local()?.items.get(item.id)?.error).toBeUndefined();
  expect(local()?.files.size).toBe(0);
  expect(refresh).toHaveBeenCalledOnce();
  expect(uploadSourceImportItem).toHaveBeenCalledOnce();
});
