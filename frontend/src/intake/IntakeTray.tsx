import { useEffect, useMemo, useRef, useState } from 'react';
import { Inbox } from 'lucide-react';
import { ApiError, cancelSource } from '../api/client';
import type { ImageDraft, Source, SourceImport, SourceImportItem } from '../api/types';
import { Badge, Button, Popover } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';
import { formatActiveSourceStage, objectBrowser } from '../i18n/zh-CN/object-browser';
import { intake } from '../i18n/zh-CN/source-import';
import { matchingFiles, needsFiles, type PickedFile } from '../panels/importFiles';
import { useWorkbenchStore } from '../store/workbenchStore';
import { importError, intakeReason } from './errors';
import { receiptWithUploads, uploadQueue, useUploadQueue } from './uploadQueue';

type Group = keyof typeof intake.trayGroups;

interface Entry {
  key: string;
  title: string;
  group: Group;
  status?: string;
  error?: string;
  source?: Source;
  batchId?: string;
  draftId?: string;
  submissionKey?: string;
  label?: string;
  retry?: () => void;
}

function sourceGroup(status: Source['status']): Group {
  if (status === 'committed') return 'done';
  if (status === 'failed' || status === 'partial') return 'action';
  return 'processing';
}

function itemGroup(item: SourceImportItem): Group {
  if (item.status === 'committed') return 'done';
  if (needsFiles(item) || item.status === 'awaiting_review' || item.status === 'failed' || item.status === 'partial') return 'action';
  return 'processing';
}

function draftGroup(draft: ImageDraft): Group {
  if (draft.status === 'awaiting_review' || draft.status === 'failed') return 'action';
  return 'processing';
}

function useEstimate(key: string, done: number, total: number) {
  const sample = useRef<{ key: string; done: number; at: number }>(null);
  const [estimate, setEstimate] = useState<{ key: string; minutes: number }>();
  useEffect(() => {
    const now = Date.now();
    const previous = sample.current;
    if (!previous || previous.key !== key || done < previous.done) {
      sample.current = { key, done, at: now };
      setEstimate(undefined);
    } else if (done > previous.done) {
      const remaining = (now - previous.at) / (done - previous.done) * (total - done);
      if (remaining > 0) setEstimate({ key, minutes: Math.max(1, Math.ceil(remaining / 60_000)) });
    }
  }, [key, done, total]);
  return estimate?.key === key && total > done ? estimate.minutes : undefined;
}

export function IntakeTray({ caseId, openReceipt, openDraft, openPreview }: {
  caseId: string;
  openReceipt(id: string): void;
  openDraft(id: string): void;
  openPreview(files: PickedFile[], error: string): void;
}) {
  const receipts = useWorkbenchStore(state => state.sourceImports);
  const sources = useWorkbenchStore(state => state.sourceById);
  const snapshotSources = useWorkbenchStore(state => state.snapshot?.sources);
  const drafts = useWorkbenchStore(state => state.drafts);
  const [canceling, setCanceling] = useState<Set<string>>(new Set());
  const queue = useUploadQueue();
  const { entries, uploadTotal, uploaded, identified, chunkDone, chunkTotal, sampleKey } = useMemo(() => {
    const entries: Entry[] = [];
    const bySource = new Map(snapshotSources?.map(source => [source.id, source]));
    for (const source of Object.values(sources)) bySource.set(source.id, source);
    const usedSources = new Set<string>();
    const usedDrafts = new Set<string>();
    const batches = new Map<string, SourceImport>(receipts.map(receipt => [receipt.id, receipt]));
    for (const [id, batch] of queue.batches) if (!batches.has(id)) batches.set(id, batch.receipt);
    let uploadTotal = 0;
    let uploaded = 0;
    let identified = 0;
    for (const [id, base] of batches) {
      const local = queue.batches.get(id);
      const receipt = receiptWithUploads(base, local);
      for (const item of receipt.items) {
        if (item.error === 'source_canceled') continue;
        uploadTotal++;
        if (!needsFiles(item)) uploaded++;
        if (item.source_id || item.status === 'awaiting_review' || item.status === 'committed') identified++;
        if (item.status === 'duplicate') continue;
        const source = item.source_id ? bySource.get(item.source_id) : undefined;
        if (item.source_id) usedSources.add(item.source_id);
        if (item.draft_id) usedDrafts.add(item.draft_id);
        const upload = local?.items.get(item.id);
        const queued = upload?.state === 'waiting' || upload?.state === 'uploading';
        const group = queued ? 'upload' : source ? sourceGroup(source.status) : itemGroup(item);
        const missingFile = needsFiles(item);
        const needsReview = item.status === 'awaiting_review' && Boolean(item.draft_id);
        const localFiles = local && missingFile && matchingFiles(item, local.files).length ? local.files : undefined;
        const retry = upload?.retryable && localFiles ? () => {
          const selection = new Map(item.paths.map(path => [path, localFiles.get(path)!]));
          uploadQueue.upload(caseId, receipt, selection);
        } : undefined;
        entries.push({
          key: id + '/' + item.id, title: item.title, group, source, batchId: id,
          draftId: needsReview ? item.draft_id ?? undefined : undefined,
          status: queued ? intake.uploading : source ? formatActiveSourceStage(source) ?? zhCN.sourceStatuses[source.status]
            : missingFile && !retry ? intake.missing : objectBrowser.imports.statuses[item.status],
          error: upload?.error ?? ((source?.error || item.error) ? intakeReason(source?.error || item.error!) : undefined),
          label: queued ? undefined : retry ? intake.retry : needsReview ? intake.reviewNow
            : missingFile ? intake.reselect : group === 'action' ? intake.openReceipt : undefined,
          retry,
        });
      }
    }
    for (const [key, submission] of queue.submissions) {
      uploadTotal += submission.body.items.length;
      if (submission.error) {
        entries.push({ key, group: 'action', title: submission.body.name, error: submission.error,
          label: submission.retryable ? intake.retry : intake.back,
          submissionKey: submission.retryable ? undefined : key,
          retry: submission.retryable ? () => {
            void uploadQueue.submit(caseId, key, submission.body, submission.files, submission.skipped);
          } : undefined,
        });
      } else {
        for (const item of submission.body.items) entries.push({
          key: key + '/' + item.id, group: 'upload', title: item.title, status: intake.uploading,
        });
      }
    }
    for (const source of bySource.values()) {
      if (usedSources.has(source.id)) continue;
      entries.push({
        key: source.id, title: source.title, group: sourceGroup(source.status), source,
        status: formatActiveSourceStage(source) ?? zhCN.sourceStatuses[source.status],
        error: source.error ? intakeReason(source.error) : undefined,
      });
    }
    for (const draft of drafts) {
      if (usedDrafts.has(draft.id) || draft.status === 'expired' || draft.confirmed_source_id) continue;
      entries.push({
        key: draft.id, title: objectBrowser.draftTitle(draft.id.slice(0, 8)), group: draftGroup(draft), draftId: draft.id,
        status: objectBrowser.draftStatus[draft.status],
        label: draft.status === 'awaiting_review' ? intake.reviewNow : undefined,
      });
    }
    const tracked = [...bySource.values()].filter(source => source.chunk_count > 0 &&
      (usedSources.has(source.id) || sourceGroup(source.status) !== 'done'));
    const chunkTotal = tracked.reduce((sum, source) => sum + source.chunk_count, 0);
    const chunkDone = tracked.reduce((sum, source) => sum + Math.min(source.current_chunk, source.chunk_count), 0);
    return { entries, uploadTotal, uploaded, identified, chunkDone, chunkTotal, sampleKey: tracked.map(source => source.id).sort().join('|') };
  }, [caseId, receipts, sources, snapshotSources, drafts, queue]);

  const estimate = useEstimate(sampleKey, chunkDone, chunkTotal);
  const groups = (Object.keys(intake.trayGroups) as Group[]).map(group => ({
    group, items: entries.filter(item => item.group === group),
  }));
  if (!entries.some(entry => entry.group !== 'done')) return null;

  function open(item: Entry) {
    if (item.submissionKey) {
      const submission = uploadQueue.takeFailedSubmission(caseId, item.submissionKey);
      if (submission?.error) openPreview(submission.files, submission.error);
    } else if (item.label === intake.reviewNow && item.draftId) openDraft(item.draftId);
    else if (item.batchId && (item.group === 'action' || !item.source)) openReceipt(item.batchId);
    else if (item.source) useWorkbenchStore.getState().selectSource(item.source.id);
    else if (item.draftId) openDraft(item.draftId);
  }

  async function cancel(sourceId: string) {
    setCanceling(current => new Set(current).add(sourceId));
    try {
      const { version } = await cancelSource(caseId, sourceId);
      const store = useWorkbenchStore.getState();
      if (store.activeCaseId !== caseId) return;
      store.pushToast({ level: 'success', text: objectBrowser.sourceDetail.canceled });
      await Promise.all([
        store.refreshSnapshot(true, { targetVersion: version }),
        store.refreshSources(),
        store.refreshSourceImports(),
        store.refreshDrafts(),
      ]);
    } catch (error) {
      const store = useWorkbenchStore.getState();
      if (store.activeCaseId !== caseId) return;
      store.pushToast({ level: 'error', text: importError(error) });
      if (error instanceof ApiError && error.details?.reason === 'source_started') {
        await Promise.all([store.refreshSources(), store.refreshSourceImports()]);
      }
    } finally {
      setCanceling(current => {
        const pending = new Set(current);
        pending.delete(sourceId);
        return pending;
      });
    }
  }
  return <div className="vt-intake-tray">
    <Popover label={intake.tray + ' · ' + groups.map(({ group, items }) => intake.trayGroups[group] + ' ' + items.length).join(' · ')}
      trigger={<><Inbox size={15} aria-hidden="true" /><span className="vt-topbar-action-text">{intake.tray}</span>
        <span className="vt-intake-counts">{groups.filter(({ items }) => items.length > 0).map(({ group, items }) => <Badge key={group} variant={group === 'action' ? 'warning' : 'neutral'}>
          {intake.trayGroups[group]} {items.length}</Badge>)}</span></>}>
      <div className="vt-intake-panel" data-testid="intake-tray">
        <h2>{intake.tray}</h2>
        <div className="vt-intake-phases" aria-live="polite">
          {[
            { label: intake.uploadPhase, done: uploaded, total: uploadTotal },
            { label: intake.recognitionPhase, done: identified, total: uploadTotal },
            { label: intake.publicationPhase, done: chunkDone, total: chunkTotal },
          ].map(({ label, done, total }) => <div key={label}>
            <div className="vt-intake-phase-label"><span>{label}</span><span>{done}/{total}</span></div>
            <div className="vt-intake-meter" role="progressbar" aria-label={label} aria-valuenow={done} aria-valuemax={Math.max(total, 1)}>
              <span style={{ width: (total ? 100 * done / total : 0) + '%' }} />
            </div>
          </div>)}
          {estimate !== undefined && <small>{intake.estimatedRemaining(estimate)}</small>}
        </div>
        {groups.map(({ group, items }) => <details key={group} open={group !== 'done'} className="vt-intake-group" data-group={group}>
          <summary>{intake.trayGroups[group]} <Badge>{items.length}</Badge></summary>
          {items.length > 0 && <ul>{items.map(item => {
            const canOpen = item.batchId || item.source || item.draftId || item.retry || item.submissionKey;
            const source = item.source;
            const canCancel = source?.status === 'queued' && source.current_chunk === 0 &&
              (!source.stage || source.stage === 'queued' || source.stage === 'assessing_metadata');
            return <li key={item.key}>
              <span className="vt-intake-dot" aria-hidden="true" />
              <div className="vt-intake-item">
                <strong title={item.title}>{item.title}</strong>
                {item.status && <small>{item.status}</small>}
                {item.error && <small className="vt-intake-error">{item.error}</small>}
              </div>
              {canOpen && <Button size="sm" onClick={event => {
                if (item.retry) { item.retry(); return; }
                event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover?.();
                open(item);
              }}>{item.label ?? (item.source ? intake.sourceDetail : item.batchId ? intake.openReceipt : intake.reviewAction)}</Button>}
              {item.submissionKey && <Button size="sm" onClick={() => {
                uploadQueue.takeFailedSubmission(caseId, item.submissionKey!);
              }}>{zhCN.actions.close}</Button>}
              {canCancel && <Button size="sm" disabled={canceling.has(source.id)}
                onClick={() => void cancel(source.id)}>{intake.cancelQueued}</Button>}
            </li>;
          })}</ul>}
        </details>)}
      </div>
    </Popover>
  </div>;
}
