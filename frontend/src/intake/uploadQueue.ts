import { useSyncExternalStore } from 'react';
import { ApiError, createSourceImport, onAuthGenerationChange, uploadSourceImportItem } from '../api/client';
import type { CreateSourceImportRequest, SourceImport, SourceImportItem } from '../api/types';
import { matchingFiles, needsFiles, type PickedFile } from '../panels/importFiles';
import { useWorkbenchStore } from '../store/workbenchStore';
import { importError, isRetryableImportRequest, localUploadError } from './errors';

interface UploadItem {
  state: 'waiting' | 'uploading' | 'failed' | 'sent';
  before: SourceImportItem;
  result?: SourceImportItem;
  error?: string;
  retryable?: boolean;
}

interface UploadBatch {
  receipt: SourceImport;
  files: Map<string, PickedFile>;
  skipped: string[];
  items: Map<string, UploadItem>;
}

interface Submission {
  body: CreateSourceImportRequest;
  files: PickedFile[];
  skipped: string[];
  error?: string;
  retryable?: boolean;
}

const listeners = new Set<() => void>();
let scope = new AbortController();
let caseId = useWorkbenchStore.getState().activeCaseId;
let batches = new Map<string, UploadBatch>();
let submissions = new Map<string, Submission>();
let snapshot = { batches, submissions };
let running = 0;
let warning = false;

function warnBeforeLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

function publish() {
  const unsent = submissions.size > 0 || [...batches.values()].some(batch => batch.files.size > 0);
  if (unsent !== warning) {
    warning = unsent;
    if (unsent) window.addEventListener('beforeunload', warnBeforeLeaving);
    else window.removeEventListener('beforeunload', warnBeforeLeaving);
  }
  snapshot = { batches: new Map(batches), submissions: new Map(submissions) };
  for (const listener of listeners) listener();
}

function invalidate(nextCaseId: string | null) {
  scope.abort();
  scope = new AbortController();
  caseId = nextCaseId;
  running = 0;
  batches = new Map();
  submissions = new Map();
  publish();
}

onAuthGenerationChange(() => invalidate(useWorkbenchStore.getState().activeCaseId));
useWorkbenchStore.subscribe((state, previous) => {
  if (state.activeCaseId !== previous.activeCaseId) {
    invalidate(state.activeCaseId);
  } else if (state.sourceImports !== previous.sourceImports) {
    let changed = false;
    for (const receipt of state.sourceImports) {
      const batch = batches.get(receipt.id);
      if (!batch) continue;
      const settled = receipt.items.filter(item => batch.items.get(item.id)?.state === 'failed' && !needsFiles(item));
      if (!settled.length) continue;
      const files = new Map(batch.files);
      const items = new Map(batch.items);
      for (const item of settled) {
        for (const path of item.paths) files.delete(path);
        items.set(item.id, { before: item, state: 'sent' });
      }
      batches.set(receipt.id, { ...batch, files, items });
      changed = true;
    }
    for (const receipt of previous.sourceImports) {
      const batch = batches.get(receipt.id);
      if (batch && !batch.files.size && !state.sourceImports.some(current => current.id === receipt.id)) {
        batches.delete(receipt.id);
        changed = true;
      }
    }
    if (changed) publish();
  }
});

function updateItem(batchId: string, itemId: string, item: UploadItem, releaseFiles = false) {
  const batch = batches.get(batchId)!;
  const files = new Map(batch.files);
  const items = new Map(batch.items);
  if (releaseFiles) for (const path of item.before.paths) files.delete(path);
  items.set(itemId, item);
  batches.set(batchId, { ...batch, files, items });
  publish();
}

async function send(target: string, batchId: string, item: UploadItem, files: File[], signal: AbortSignal) {
  const { id, kind } = item.before;
  try {
    const result = await uploadSourceImportItem(target, batchId, id, files, kind, signal);
    if (signal.aborted) return;
    updateItem(batchId, id, { ...item, state: 'sent', result }, !needsFiles(result));
    const store = useWorkbenchStore.getState();
    void store.refreshSourceImports();
    if (result.source_id) void store.refreshSources({ coalesce: true });
    if (result.draft_id) void store.refreshDrafts();
  } catch (error) {
    if (signal.aborted) return;
    const store = useWorkbenchStore.getState();
    const accepted = store.sourceImports.find(receipt => receipt.id === batchId)?.items.find(entry => entry.id === id);
    if (accepted && !needsFiles(accepted)) {
      updateItem(batchId, id, { before: accepted, state: 'sent' }, true);
    } else {
      const requestError = error instanceof ApiError;
      updateItem(batchId, id, {
        ...item, state: 'failed', error: localUploadError(error, files) ?? importError(error),
        retryable: requestError && isRetryableImportRequest(error),
      }, !requestError);
      void store.refreshSourceImports();
    }
  } finally {
    if (!signal.aborted) {
      running--;
      pump();
    }
  }
}

function pump() {
  if (!caseId) return;
  for (const [batchId, batch] of batches) {
    for (const [id, item] of batch.items) {
      if (running >= 3) return;
      if (item.state !== 'waiting') continue;
      running++;
      updateItem(batchId, id, { ...item, state: 'uploading' });
      void send(caseId, batchId, item, matchingFiles(item.before, batch.files), scope.signal);
    }
  }
}

function upload(target: string, receipt: SourceImport, selection: Map<string, PickedFile>, skipped: string[] = []) {
  if (target !== caseId) return;
  const previous = batches.get(receipt.id);
  const files = new Map(previous?.files);
  const items = new Map(previous?.items);
  for (const item of receipt.items) {
    if (!needsFiles(item) || !matchingFiles(item, selection).length) continue;
    const existing = items.get(item.id);
    if (existing?.state === 'waiting' || existing?.state === 'uploading') continue;
    for (const path of item.paths) files.set(path, selection.get(path)!);
    items.set(item.id, { before: item, state: 'waiting' });
  }
  batches.set(receipt.id, { receipt, files, items, skipped: previous?.skipped ?? skipped });
  publish();
  pump();
}

async function submit(target: string, key: string, body: CreateSourceImportRequest, files: PickedFile[], skipped: string[],
  prepared?: Promise<CreateSourceImportRequest>) {
  if (target !== caseId) return;
  const signal = scope.signal;
  const submission = { body, files, skipped };
  submissions.set(key, submission);
  publish();
  let request = body;
  let requested = false;
  try {
    if (prepared) request = await prepared;
    if (signal.aborted) return;
    requested = true;
    const receipt = await createSourceImport(target, request, key);
    if (signal.aborted) return;
    submissions.delete(key);
    upload(target, receipt, new Map(files.map(file => [file.path, file])), skipped);
    void useWorkbenchStore.getState().refreshSourceImports();
    return receipt;
  } catch (error) {
    if (signal.aborted) return;
    const validation = localUploadError(error, files.map(({ file }) => file));
    // An unreadable or missing create response can hide a committed receipt.
    const retryable = requested && !validation && (!(error instanceof ApiError) || isRetryableImportRequest(error));
    submissions.set(key, { ...submission, body: request, error: validation ?? importError(error), retryable });
    publish();
  }
}

function takeFailedSubmission(target: string, key: string) {
  const submission = submissions.get(key);
  if (target !== caseId || !submission?.error || submission.retryable) return;
  submissions.delete(key);
  publish();
  return submission;
}

export function receiptWithUploads(receipt: SourceImport, batch?: UploadBatch): SourceImport {
  if (!batch) return receipt;
  return { ...receipt, items: receipt.items.map(item => {
    const upload = batch.items.get(item.id);
    if (!upload?.result) return item;
    const before = upload.before;
    return item.status === before.status && item.source_id === before.source_id && item.draft_id === before.draft_id
      && item.error === before.error ? upload.result : item;
  }) };
}

export const uploadQueue = {
  getSnapshot: () => snapshot,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  upload,
  submit,
  takeFailedSubmission,
};

export function useUploadQueue() {
  return useSyncExternalStore(uploadQueue.subscribe, uploadQueue.getSnapshot);
}
