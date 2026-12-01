import { useEffect, useId, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { ApiError, reimportSource, retryImageDraft } from '../api/client';
import { Badge, Button, SegmentedControl } from '../components/ui';
import type { CaseInfo, ReimportSourceRequest, Source, SourceImportItem, Tier } from '../api/types';
import { zhCN } from '../i18n/zh-CN';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { intake } from '../i18n/zh-CN/source-import';
import { canEditCase, useWorkbenchStore } from '../store/workbenchStore';
import { dateInput, readDate } from '../components/CaseDate';
import { SourceReferenceTime, SourceTier, useIntakeSession } from './SourceFields';
import { ErrorNote } from '../intake/ErrorNote';
import { importError } from '../intake/errors';
import { EvidenceImage } from '../inspector/EvidenceImage';

interface Props {
  info: CaseInfo; draftId?: string; item?: SourceImportItem;
  webpage?: boolean;
  reimport?: Source;
  disabled?: boolean; onBusyChange?: (busy: boolean) => void;
  onDone: () => void; onBack?: () => void;
}

interface ReviewEdit {
  text: string;
  savedText: string;
  pages?: string[];
  version?: string | null;
  showSavedText?: boolean;
}

const draftStatusTones = {
  transcribing: 'info', awaiting_review: 'warning', failed: 'danger', expired: 'danger',
} as const;

export function SourceEditor({ info, draftId, item, webpage = false, reimport, disabled, onBusyChange, onDone, onBack }: Props) {
  const current = useIntakeSession(info.id);
  const urlHelpId = useId();
  const draft = useWorkbenchStore(s => s.drafts.find(d => d.id === draftId));
  const refreshDrafts = useWorkbenchStore(s => s.refreshDrafts);
  const [title, setTitle] = useState(reimport?.title ?? item?.title ?? (draftId ? intake.draftName(draftId) : ''));
  const initialTime = reimport && reimport.reference_time_origin !== 'pending' ? reimport.reference_time_ts : item?.reference_time_ts;
  const initialTier = reimport && reimport.tier_origin !== 'pending' ? reimport.reliability_tier : item?.reliability_tier;
  const [originalTime] = useState(() => initialTime ?? Date.now());
  const [date, setDate] = useState(() => dateInput(originalTime, info));
  const [manualTime, setManualTime] = useState(initialTime != null);
  const [tier, setTier] = useState<Tier | null>(initialTier ?? null);
  const [notes, setNotes] = useState(reimport?.notes ?? item?.notes ?? '');
  const [speaker, setSpeaker] = useState(reimport?.speaker ?? item?.speaker ?? '');
  const [url, setUrl] = useState(reimport?.url ?? '');
  const [body, setBody] = useState('');
  const [review, setReview] = useState<ReviewEdit | null>(null);
  const [reviewStale, setReviewStale] = useState(false);
  const [reviewMode, setReviewMode] = useState<'machine' | 'human'>('human');
  const [skip, setSkip] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [draftChecked, setDraftChecked] = useState(Boolean(draft));
  const [error, setError] = useState('');
  const machineText = draft?.machine_text;
  const reviewBody = review?.text ?? draft?.reviewed_text ?? machineText ?? '';
  // A saved legacy body has no page boundaries and must stay editable verbatim.
  const reviewPages = review?.pages ?? (!review && !draft?.reviewed_text && machineText === undefined && (draft?.images.length ?? 0) > 1
    ? draft?.images.map(() => '') : undefined);
  const loaded = useRef(false);
  const requestKey = useRef<{ payload: string; value: string } | null>(null);
  const working = useRef(false);
  const retryable = !item && draft && !draft.confirmed_source_id &&
    (draft.status === 'failed' || draft.status === 'awaiting_review' || draft.status === 'transcribing') &&
    draft.images.some(img => img.error !== 'source_content_unavailable' &&
      (img.error || (!img.original_text.trim() && !img.description_zh.trim())));
  useEffect(() => {
    if (draftId && !draft && !loaded.current && current()) {
      loaded.current = true;
      void refreshDrafts().then(() => { if (current()) setDraftChecked(true); });
    }
  }, [current, draftId, draft, refreshDrafts]);

  function editReview(text: string, pages?: string[]) {
    // Keep the version on which this editing buffer was based across background refreshes.
    setReview(edit => edit ? { ...edit, text, pages } : {
      text, pages, savedText: draft?.reviewed_text ?? '', version: draft?.review_version,
    });
  }

  function editPages(pages: string[]) {
    editReview(pages.map(text => text.trim()).filter(Boolean).join('\n\n'), pages);
  }

  function fillReview() {
    if (machineText !== undefined) {
      editReview(machineText);
      return;
    }
    const originals = draft?.images.map(img => img.original_text.trim()) ?? [];
    if (reviewPages) editPages(originals);
    else editReview(originals.filter(Boolean).join('\n\n'));
  }

  async function reloadReview() {
    if (!reviewStale) { await refreshDrafts(); return; }
    if (working.current || !current()) return;
    const before = useWorkbenchStore.getState().drafts.find(d => d.id === draftId);
    working.current = true;
    setBusy(true);
    try {
      await refreshDrafts();
      if (!current()) return;
      const latest = useWorkbenchStore.getState().drafts.find(d => d.id === draftId);
      if (!latest || latest === before) return;
      setReview(edit => edit && { ...edit, version: latest.review_version,
        savedText: latest.reviewed_text ?? '', showSavedText: true });
      setReviewStale(false);
      setError('');
    } finally {
      working.current = false;
      if (current()) setBusy(false);
    }
  }

  async function retryRecognition() {
    if (!draftId || !draft || !retryable || disabled || draft.status === 'transcribing' ||
        !current() || working.current || !canEditCase(useWorkbenchStore.getState(), info.id)) return;
    working.current = true;
    setRetrying(true);
    setBusy(true);
    setError('');
    try {
      const result = await retryImageDraft(info.id, draftId).catch(error => {
        if (current()) {
          setError(error instanceof ApiError && error.code === 'not_found' ? intake.draftUnavailable
            : error instanceof ApiError && error.details?.import_id ? intake.retryDraftFromReceipt
              : error instanceof ApiError && error.details?.reason === 'source_busy' ? intake.retryDraftBusy
                : importError(error));
        }
        return undefined;
      });
      if (!current()) return;
      await refreshDrafts();
      if (!current()) return;
      const latest = useWorkbenchStore.getState().drafts.find(d => d.id === draftId);
      const version = latest && latest.review_version !== draft.review_version ? latest.review_version : result?.review_version;
      if (review && version != null && version !== review.version) {
        if (review.text === review.savedText) setReview(null);
        else {
          setReviewStale(true);
          setError(intake.draftChanged);
        }
      }
    } finally {
      working.current = false;
      if (current()) {
        setRetrying(false);
        setBusy(false);
      }
    }
  }

  async function save(saveOnly = false) {
    if (disabled || reviewStale || !current() || working.current) return;
    const trimmedTitle = title.trim();
    const text = body.trim();
    const link = url.trim();
    if (webpage && !/^https?:\/\//i.test(link)) { setError(intake.invalidUrl); return; }
    if (!saveOnly && (reimport ? !trimmedTitle : draftId ? !trimmedTitle || (!skip && !reviewBody.trim()) : !webpage && !text)) return;
    const ts = manualTime && !saveOnly
      ? date === dateInput(originalTime, info) ? originalTime : readDate(date, info)
      : undefined;
    if (ts === null) { setError(intake.invalidDate); return; }
    const store = useWorkbenchStore.getState();
    if (reimport && !canEditCase(store, info.id)) return;
    working.current = true;
    setBusy(true);
    onBusyChange?.(true);
    setError('');
    try {
      const meta = { ...(ts !== undefined && { reference_time_ts: ts }), notes: notes.trim() || null,
        speaker: speaker.trim() || null, ...(tier ? { reliability_tier: tier } : {}) };
      let result;
      if (reimport) {
        const metadata: ReimportSourceRequest = {
          ...(trimmedTitle !== reimport.title.trim() && { title: trimmedTitle }),
          ...(ts !== initialTime && { reference_time_ts: ts ?? null }),
          ...(tier !== (initialTier ?? null) && { reliability_tier: tier }),
          ...(meta.notes !== (reimport.notes?.trim() || null) && { notes: meta.notes }),
          ...(meta.speaker !== (reimport.speaker?.trim() || null) && { speaker: meta.speaker }),
          ...(link !== (reimport.url?.trim() ?? '') && { url: link || null }),
        };
        const payload = JSON.stringify(metadata);
        if (requestKey.current?.payload !== payload) requestKey.current = { payload, value: crypto.randomUUID() };
        result = await reimportSource(info.id, reimport.id, metadata, requestKey.current.value);
        if (!current()) return;
        await store.refreshSources();
        const active = useWorkbenchStore.getState();
        if (current() && canEditCase(active, info.id) && active.sourceById[result.source_id]) {
          active.selectSource(result.source_id);
        }
      } else if (draftId) {
        if (!draft || draft.confirmed_source_id || draft.status !== 'awaiting_review') return;
        store.clearError();
        let version = review ? review.version : draft.review_version;
        if (saveOnly || (review && review.text !== review.savedText) || (!skip && !draft.reviewed_text?.trim())) {
          const saved = await store.updateImageDraft(draftId, { reviewed_text: reviewBody,
            ...(version != null ? { expected_review_version: version } : {}) }, { rethrow: true });
          if (!current()) return;
          if (!saved) { setError(intake.failedSave); return; }
          version = saved.review_version ?? version;
          setReview({ text: reviewBody, savedText: reviewBody, version, pages: review?.pages });
          if (saveOnly) return;
        }
        result = await store.confirmImageDraft(draftId, { ...meta, title: trimmedTitle, skip_review: skip,
          ...(item?.exif_capture_time && { exif_capture_time: item.exif_capture_time }),
          ...(version != null ? { expected_review_version: version } : {}) }, undefined, { rethrow: true });
      } else {
        const documentMetadata = { ...meta, ...(trimmedTitle && { title: trimmedTitle }) };
        const data = webpage ? {
          ...documentMetadata,
          url: link,
          notes: documentMetadata.notes ?? undefined,
          speaker: documentMetadata.speaker ?? undefined,
        } : { ...documentMetadata, kind: 'note' as const, text, url: link || null };
        // Store callers can retry an ambiguous transport failure with exactly the same request.
        const payload = JSON.stringify(data);
        if (requestKey.current?.payload !== payload) requestKey.current = { payload, value: crypto.randomUUID() };
        result = 'kind' in data
          ? await store.submitDocumentOrNote(data, requestKey.current.value)
          : await store.submitUrlSource(data, requestKey.current.value);
      }
      if (!current()) return;
      if (result) onDone();
      else setError(useWorkbenchStore.getState().error || zhCN.errors.unknown);
    } catch (e) {
      if (!current()) return;
      const stale = e instanceof ApiError && e.code === 'invalid_state' && e.details?.reason === 'image_draft_changed';
      setReviewStale(stale);
      setError(stale ? intake.draftChanged : importError(e));
    } finally {
      working.current = false;
      if (current()) {
        setBusy(false);
        onBusyChange?.(false);
      }
    }
  }
  const speakerField = <label>{intake.speaker}<input value={speaker} onChange={e => setSpeaker(e.target.value)} /></label>;
  const notesField = <label>{intake.notes}<textarea rows={2} value={notes} onChange={e => setNotes(e.target.value)} /></label>;
  const urlField = <label>{intake.url}<input type="url" value={url} onChange={e => setUrl(e.target.value)} /></label>;
  const tierField = <SourceTier value={tier} change={setTier} />;
  const titleRequired = Boolean(draftId || reimport);
  const titleField = <label><span>{intake.title}{titleRequired && <> <span className="si-required-mark" aria-hidden="true">*</span></>}</span>
    <input aria-label={intake.title} required={titleRequired} maxLength={reimport ? 255 : undefined}
      placeholder={titleRequired ? undefined : webpage ? intake.urlTitlePlaceholder : intake.automaticTitle}
      value={title} onChange={e => setTitle(e.target.value)} />
  </label>;
  return <form className="si-stack" onSubmit={e => { e.preventDefault(); void save(); }}>
    {reimport && <p>{intake.reimportExplanation}</p>}
    {draftId && <section className="si-stack">
      <div className="si-line flex-wrap"><b>{item?.title || intake.draftName(draftId)}</b>
        <Badge data-testid="draft-status-badge" aria-live="polite" variant={draft?.confirmed_source_id ? 'success'
          : retrying ? 'info' : draft ? draftStatusTones[draft.status] : draftChecked ? 'danger' : 'neutral'}>
        {draft?.confirmed_source_id ? intake.confirmed : retrying ? objectBrowser.draftStatus.transcribing
          : draft ? objectBrowser.draftStatus[draft.status] : draftChecked ? intake.draftUnavailable : intake.loadingDraft}
      </Badge><Button size="sm" disabled={busy} onClick={() => void reloadReview()}>
        {reviewStale ? intake.refreshReview : intake.refresh}
      </Button>{!disabled && (retryable || retrying) && <Button size="sm" disabled={busy || draft?.status === 'transcribing'}
        onClick={() => void retryRecognition()}>{intake.retryDraft}</Button>}</div>
      {draft?.status === 'expired' && <ErrorNote reason="draft_expired" />}
      {draft && !draft.confirmed_source_id && (draft.status === 'failed' || draft.status === 'awaiting_review') &&
        !draft.images.length && !draft.machine_text && !draft.reviewed_text &&
        <p role="alert">{intake.draftImagesUnavailable}</p>}
      <SegmentedControl label={intake.reviewMode} value={reviewMode} options={[
        { value: 'machine', label: intake.machineReview }, { value: 'human', label: intake.humanReview },
      ]} onChange={setReviewMode} />
      <div className="si-draft-review">
        {Boolean(draft?.images.length) && <div className="si-stack">
          {draft?.images.map((img, i) => <EvidenceImage key={img.image_id}
            caseId={info.id} imageId={img.image_id} alt={intake.image(i + 1)} className="si-review-image" expandable />)}
        </div>}
        <div className="si-stack">
          {draft?.images.map(img => img.error && <ErrorNote key={img.image_id} reason={img.error} />)}
          {reviewMode === 'machine' ? draft?.images.map((img, i) => <article className="si-image" key={img.image_id}>
            <b>{intake.image(i + 1)}</b><strong>{img.description_zh}</strong>
            <p>{img.original_text}</p><small>{img.detected_dates.join(' · ')}</small>
          </article>) : <>
            {review?.showSavedText && review.savedText !== reviewBody &&
              <label>{intake.savedReview}<textarea rows={3} readOnly value={review.savedText} /></label>}
            {reviewPages ? <div className="si-stack" role="group" aria-label={intake.reviewBody}>
              {reviewPages.map((page, index) => <label key={draft?.images[index]?.image_id ?? index}>{intake.image(index + 1)}
                <textarea rows={4} value={page} disabled={busy}
                  onChange={event => editPages(reviewPages.map((text, i) => i === index ? event.target.value : text))} />
              </label>)}
            </div> : <label>{intake.reviewBody}<textarea rows={8} value={reviewBody} disabled={busy || !draft}
              onChange={e => editReview(e.target.value)} /></label>}
            <div className="si-line"><Button size="sm" disabled={!(machineText || draft?.images.some(i => i.original_text.trim())) || busy}
              onClick={fillReview}>{intake.fill}</Button>
              <Button size="sm" disabled={busy || reviewStale || draft?.status !== 'awaiting_review' || Boolean(draft?.confirmed_source_id)}
                onClick={() => void save(true)}>{intake.saveReview}</Button></div>
          </>}
        </div>
      </div>
      <label className="si-check"><input type="checkbox" checked={skip} onChange={e => setSkip(e.target.checked)} />{intake.skipReview}</label>
    </section>}
    {webpage ? <label>
      <span>{intake.urlInput}{' '}<span className="si-required-mark" aria-hidden="true">*</span></span>
      <input aria-label={intake.urlInput} aria-describedby={urlHelpId} type="url" required
        placeholder={intake.urlPlaceholder} value={url} onChange={e => setUrl(e.target.value)} />
      <small id={urlHelpId}>{intake.urlHelp}</small>
    </label> : titleField}
    {!draftId && !webpage && !reimport && <label>
      <span>{intake.body}{' '}<span className="si-required-mark" aria-hidden="true">*</span></span>
      <textarea aria-label={intake.body} rows={4} required maxLength={200000} value={body} onChange={e => setBody(e.target.value)} />
    </label>}
    <SourceReferenceTime info={info} manual={manualTime} setManual={setManualTime} value={date} change={setDate} />
    {reimport ? <>
      {tierField}
      {speakerField}
      {urlField}
      {notesField}
    </> : draftId ? <>
      <details open={tier ? true : undefined}><summary>{objectBrowser.sourceTier.optional}</summary>{tierField}</details>
      {speakerField}
      {notesField}
    </> : <details onInvalid={e => { e.currentTarget.open = true; }}>
        <summary>{intake.moreOptions}</summary>
        <div className="si-stack">
          {webpage && titleField}
          {tierField}
          {speakerField}
          {!webpage && urlField}
          {notesField}
        </div>
    </details>}
    {error && <p role="alert">{error}</p>}
    <footer>{onBack && <Button disabled={busy} onClick={onBack}>{intake.back}</Button>}
      <Button type="submit" variant="primary" disabled={disabled || busy || (reimport ? !title.trim() : draftId ? !title.trim() || reviewStale || draft?.status !== 'awaiting_review' || Boolean(draft.confirmed_source_id) || (!skip && !reviewBody.trim()) : !(webpage ? url : body).trim())}>
        {webpage && busy ? <><Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />{intake.fetchingUrl}</>
          : reimport ? intake.reimportSubmit : draftId ? intake.confirm : intake.submit}</Button></footer>
  </form>;
}
