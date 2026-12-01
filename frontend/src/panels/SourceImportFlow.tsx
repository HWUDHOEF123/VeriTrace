import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { Check, FolderOpen, Loader2 } from 'lucide-react';
import { getSourceImport, retrySourceImportItem } from '../api/client';
import type { CaseInfo, CreateSourceImportRequest, SourceImport, SourceImportItem } from '../api/types';
import { Badge, Button } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';
import { formatActiveSourceStage, objectBrowser } from '../i18n/zh-CN/object-browser';
import { intake } from '../i18n/zh-CN/source-import';
import { ErrorNote } from '../intake/ErrorNote';
import { importError } from '../intake/errors';
import { receiptWithUploads, uploadQueue, useUploadQueue } from '../intake/uploadQueue';
import { useWorkbenchStore } from '../store/workbenchStore';
import { FileZone, ImportPreview } from './ImportPreview';
import { inspectFile, matchingFiles, needsFiles, type PickedFile } from './importFiles';
import { SourceEditor } from './SourceEditor';
import { useIntakeSession } from './SourceFields';

interface Props {
  info: CaseInfo;
  initialImportId?: string | null;
  initialFiles?: PickedFile[];
  initialError?: string;
  close: () => void;
  onBusyChange: (busy: boolean) => void;
}

const statusTones = {
  awaiting_upload: 'neutral', transcribing: 'info', awaiting_review: 'warning',
  queued: 'neutral', processing: 'info', committed: 'success',
  duplicate: 'warning', failed: 'danger', partial: 'warning',
} as const satisfies Record<SourceImportItem['status'], NonNullable<ComponentProps<typeof Badge>['variant']>>;

export function SourceImportFlow({ info, initialImportId, initialFiles, initialError, close, onBusyChange }: Props) {
  const current = useIntakeSession(info.id);
  const [importId, setId] = useState(initialImportId);
  const cached = useWorkbenchStore(s => s.sourceImports.find(batch => batch.id === importId));
  const sourcesById = useWorkbenchStore(s => importId ? s.sourceById : undefined);
  const hadCachedBatch = useRef(Boolean(cached));
  const refresh = useWorkbenchStore(s => s.refreshSourceImports);
  const [receipt, setReceipt] = useState<SourceImport | undefined>(cached);
  const [selection, setSelection] = useState<Map<string, PickedFile>>();
  const [message, setMessage] = useState(initialError ?? '');
  const [busy, setBusy] = useState(false);
  const [reviewItem, setReviewItem] = useState<SourceImportItem | null>(null);
  const lock = useRef(false);
  const readVersion = useRef(0);
  const idempotency = useRef<{ body: string; key: string } | null>(null);
  const queue = useUploadQueue();
  const queuedBatch = importId ? queue.batches.get(importId) : undefined;
  const base = receipt ?? queuedBatch?.receipt;
  const batch = base && receiptWithUploads(base, queuedBatch);
  const files = selection ?? queuedBatch?.files ?? new Map<string, PickedFile>();

  useEffect(() => {
    if (!cached && hadCachedBatch.current) {
      ++readVersion.current;
      close();
    }
    hadCachedBatch.current = Boolean(cached);
  }, [cached, close]);
  useEffect(() => {
    if (cached && !lock.current) {
      ++readVersion.current;
      setReceipt(cached);
    }
  }, [cached]);
  const load = useCallback(async (id: string) => {
    const version = ++readVersion.current;
    try {
      const result = await getSourceImport(info.id, id);
      if (current() && version === readVersion.current) { setReceipt(result); setMessage(''); }
    } catch (error) {
      if (current() && version === readVersion.current) setMessage(importError(error));
    }
  }, [current, info.id]);
  useEffect(() => {
    if (initialImportId && current()) void load(initialImportId);
    return () => { ++readVersion.current; };
  }, [initialImportId, current, load]);

  async function run(job: () => Promise<void>) {
    if (lock.current || !current()) return;
    lock.current = true;
    ++readVersion.current;
    setBusy(true);
    onBusyChange(true);
    setMessage('');
    try { await job(); }
    catch (error) { if (current()) setMessage(importError(error)); }
    finally {
      lock.current = false;
      if (current()) {
        setBusy(false);
        onBusyChange(false);
      }
    }
  }

  function start(body: CreateSourceImportRequest, picked: PickedFile[], skipped: string[], prepared: Promise<CreateSourceImportRequest>) {
    void run(async () => {
      const serialized = JSON.stringify(body);
      if (idempotency.current?.body !== serialized) idempotency.current = { body: serialized, key: crypto.randomUUID() };
      const { key } = idempotency.current;
      const created = await uploadQueue.submit(info.id, key, body, picked, skipped, prepared);
      if (!current()) return;
      if (created) {
        setId(created.id);
        setReceipt(created);
      } else {
        setMessage(uploadQueue.getSnapshot().submissions.get(key)?.error ?? '');
      }
    });
  }

  function reselect(picked: PickedFile[]) {
    if (!batch || !current()) return;
    const wanted = new Map(batch.items.filter(needsFiles).flatMap(i => i.paths.map(p => [p, i.kind] as const)));
    const next = new Map(files);
    let matches = 0;
    const issues: string[] = [];
    const repeated = new Set<string>();
    const seen = new Set<string>();
    for (const { path } of picked) {
      if (seen.has(path)) repeated.add(path);
      seen.add(path);
    }
    for (const path of repeated) {
      if (wanted.has(path)) { next.delete(path); issues.push(path + ' · ' + intake.repeated); }
    }
    for (const file of picked) {
      if (repeated.has(file.path)) continue;
      const kind = wanted.get(file.path);
      if (!kind) continue;
      const inspection = inspectFile(file);
      if (inspection.issue || inspection.kind !== kind) {
        issues.push(file.path + ' · ' + (inspection.issue || intake.invalidType));
      } else { next.set(file.path, file); matches++; }
    }
    setSelection(next);
    setMessage(issues.join('\n') || (matches ? '' : intake.noMatch));
  }

  if (reviewItem?.draft_id && batch?.items.some(item => item.id === reviewItem.id)) return <SourceEditor info={info} draftId={reviewItem.draft_id} item={reviewItem}
    onBack={() => setReviewItem(null)} onDone={() => { setReviewItem(null); void refresh(); if (importId) void load(importId); }} />;
  if (!importId) return <>{message && <p role="alert">{message}</p>}
    <ImportPreview info={info} busy={busy} submit={start} close={close} initialFiles={initialFiles} onBusyChange={onBusyChange} /></>;
  if (!batch) return <div className="si-stack">{message ? <p role="alert">{message}</p> : <p role="status">{zhCN.app.loading}</p>}
    <Button onClick={() => void load(importId)}>{intake.refresh}</Button></div>;

  const uploadState = (item: SourceImportItem) => queuedBatch?.items.get(item.id);
  const uploading = (item: SourceImportItem) => ['waiting', 'uploading'].includes(uploadState(item)?.state ?? '');
  const pending = batch.items.filter(item => needsFiles(item) && !uploading(item));
  const ready = pending.filter(item => matchingFiles(item, files).length);
  const failedUploads = ready.filter(item => item.status === 'failed' || uploadState(item)?.state === 'failed');
  const retryable = batch.items.filter(item => (item.source_id || item.draft_id) &&
    item.error !== 'draft_expired' && (item.status === 'failed' || item.status === 'partial'));
  const done = batch.items.filter(item => item.status === 'committed').length;
  const action = batch.items.filter(item => item.error !== 'source_canceled' && !uploading(item) && (needsFiles(item) ||
    ['failed', 'partial', 'awaiting_review'].includes(item.status))).length;
  const terminal = batch.items.filter(item => item.status === 'duplicate' || item.error === 'source_canceled').length;
  const processing = batch.items.length - done - action - terminal;
  const skipped = queuedBatch?.skipped ?? [];

  function retry(items: SourceImportItem[]) {
    void run(async () => {
      const results = await Promise.allSettled(items.map(item => retrySourceImportItem(info.id, batch!.id, item.id)));
      if (!current()) return;
      setReceipt({ ...batch!, items: batch!.items.map(item => {
        const index = items.findIndex(retryItem => retryItem.id === item.id);
        const result = results[index];
        return result?.status === 'fulfilled' ? result.value : item;
      }) });
      const failure = results.find(result => result.status === 'rejected');
      if (failure) setMessage(importError(failure.reason));
      void refresh();
    });
  }

  return <section className="si-stack" aria-label={intake.receipt}>
    <div className="si-receipt"><FolderOpen size={20} aria-hidden="true" /><div><small>{intake.receipt}</small><h3>{batch.name}</h3></div>
      <Button size="sm" disabled={busy} onClick={() => void load(batch.id)}>{intake.refresh}</Button></div>
    <div className="si-line" role="status"><Check size={15} aria-hidden="true" />{intake.receiptCounts(done, processing, action)}</div>
    <div className="si-list">{batch.items.map(item => {
      const missing = needsFiles(item);
      const source = item.source_id && item.status !== 'duplicate' ? sourcesById?.[item.source_id] : undefined;
      const stage = source ? formatActiveSourceStage(source) : null;
      const error = uploadState(item)?.error;
      return <article className="si-row" key={item.id}>
        <div className="si-line"><strong>{item.title}</strong><Badge variant={stage || uploading(item) ? 'info' : statusTones[item.status]}>
          {stage ? <><Loader2 size={12} className="mr-1 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />{stage}</>
            : uploading(item) ? intake.uploading : objectBrowser.imports.statuses[item.status]}
        </Badge></div>
        <div className="si-paths">{item.paths.map(path => <code key={path}>{path} · {missing ? (files.has(path) ? intake.local : intake.missing) : intake.accepted}</code>)}</div>
        {error ? <p role="alert">{error}</p> : item.error && <ErrorNote reason={item.error} />}
        {item.status === 'awaiting_review' && item.draft_id && <Button size="sm" disabled={busy} onClick={() => setReviewItem(item)}>{intake.reviewAction}</Button>}
        {item.status === 'duplicate' && item.source_id && <Button size="sm" disabled={busy} onClick={() => {
          useWorkbenchStore.getState().selectSource(item.source_id!);
          close();
        }}>{objectBrowser.imports.original}</Button>}
        {retryable.includes(item) && <Button size="sm" disabled={busy} onClick={() => retry([item])}>{intake.retry}</Button>}
      </article>;
    })}</div>
    {skipped.length > 0 && <details><summary>{intake.skipped} · {intake.filesCount(skipped.length)}</summary><div className="si-paths">{skipped.map(path => <code key={path}>{path}</code>)}</div></details>}
    {pending.length > 0 && <>
      <b>{intake.chooseAgain}</b><FileZone disabled={busy} onPick={reselect} onError={setMessage} /></>}
    {message && <p role="alert">{message}</p>}
    <footer>
      {retryable.length + failedUploads.length > 1 && <Button disabled={busy} onClick={() => {
        const retryPaths = new Set(failedUploads.flatMap(item => item.paths));
        if (retryPaths.size) uploadQueue.upload(info.id, batch, new Map([...files].filter(([path]) => retryPaths.has(path))));
        if (retryable.length) retry(retryable);
      }}>{intake.retryAll}</Button>}
      {ready.length > 0 && <Button variant="primary" disabled={busy} onClick={() => {
        uploadQueue.upload(info.id, batch, files);
        setSelection(undefined);
        setMessage('');
      }}>{intake.upload}</Button>}
      <Button disabled={busy} onClick={close}>{intake.done}</Button>
    </footer>
  </section>;
}
