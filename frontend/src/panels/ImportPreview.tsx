import { useEffect, useRef, useState, type Ref } from 'react';
import { File, Files, FolderOpen, SlidersHorizontal, Upload, X } from 'lucide-react';
import { extractExifCaptureTime, MAX_IMAGE_BYTES, MAX_IMAGES_PER_DRAFT } from '../api/client';
import type { CaseInfo, CreateSourceImportRequest, Tier } from '../api/types';
import { Button, Section, SegmentedControl } from '../components/ui';
import { SourceKindIcon } from '../components/SourceKindIcon';
import { formatCaseTime } from '../engine/time/format';
import { inspector } from '../i18n/zh-CN/inspector';
import { intake } from '../i18n/zh-CN/source-import';
import { SourceEditor } from './SourceEditor';
import { CaseDate, dateInput, readDate } from '../components/CaseDate';
import { SourceReferenceTime, SourceTier } from './SourceFields';
import { fileAccept, fromPicker, isSystemFile, planFile, readDrop, type PickedFile, type PlanItem } from './importFiles';

const tiers = [
  { value: '', label: inspector.origin.auto },
  ...([1, 2, 3] as const).map(tier => ({ value: String(tier), label: 'T' + tier })),
];

export function FileZone({ disabled, onPick, onError, onReading, pickerButtonRef }: {
  disabled: boolean; onPick: (files: PickedFile[]) => void; onError: (error: string) => void; onReading?: (reading: boolean) => void;
  pickerButtonRef?: Ref<HTMLButtonElement>;
}) {
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const live = useRef(false);
  const [reading, setReading] = useState(false);
  const [dragging, setDragging] = useState(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const handlePick = (input: HTMLInputElement) => {
    if (input.files?.length) onPick(fromPicker(Array.from(input.files)));
    input.value = '';
  };
  return <section className="si-drop" aria-label={intake.drop} data-dragging={dragging && !disabled && !reading}
    onDragOver={e => {
      e.preventDefault();
      if (!disabled && !reading) setDragging(true);
    }}
    onDragLeave={e => {
      if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragging(false);
    }}
    onDrop={async e => {
      e.preventDefault();
      setDragging(false);
      if (disabled || reading) return;
      setReading(true); onReading?.(true);
      try {
        const entries = await readDrop(e.dataTransfer);
        if (live.current) entries.length ? onPick(entries) : onError(intake.noFiles);
      } catch { if (live.current) onError(intake.readError); }
      finally { if (live.current) { setReading(false); onReading?.(false); } }
    }}>
    <Upload size={23} aria-hidden /><strong>{reading ? intake.preparing : intake.drop}</strong><small>{intake.formats}</small>
    <div className="si-line"><Button ref={pickerButtonRef} disabled={disabled || reading} onClick={() => files.current?.click()}><File size={14} />{intake.files}</Button>
      <Button disabled={disabled || reading} onClick={() => folder.current?.click()}><FolderOpen size={15} />{intake.folder}</Button></div>
    <input hidden type="file" disabled={disabled || reading} multiple accept={fileAccept} aria-label={intake.files} ref={files} onChange={e => handlePick(e.target)} />
    <input hidden type="file" disabled={disabled || reading} multiple {...{ webkitdirectory: '' }} aria-label={intake.folder} ref={folder} onChange={e => handlePick(e.target)} />
  </section>;
}

interface Props {
  info: CaseInfo; busy: boolean;
  initialFiles?: PickedFile[];
  submit: (body: CreateSourceImportRequest, files: PickedFile[], skipped: string[],
    prepared: Promise<CreateSourceImportRequest>) => void;
  close: () => void;
  onBusyChange: (busy: boolean) => void;
}
export function ImportPreview({ info, busy, submit, close, initialFiles, onBusyChange }: Props) {
  const pickerButton = useRef<HTMLButtonElement>(null);
  const exif = useRef(new WeakMap<File, Promise<string | null>>());
  const [mode, setMode] = useState<'importFiles' | 'pasteText' | 'webpage'>('importFiles');
  const [webpageOpened, setWebpageOpened] = useState(false);
  const [reading, setReading] = useState(false);
  const [manualBusy, setManualBusy] = useState(false);
  function changeManualBusy(value: boolean) {
    setManualBusy(value);
    onBusyChange(value);
  }
  const [rows, setRows] = useState<PlanItem[]>([]);
  const [systemPaths, setSystemPaths] = useState<string[]>([]);
  const initialPicked = useRef(false);
  const [name, setName] = useState('');
  const [date, setDate] = useState(() => dateInput(Date.now(), info));
  const [manualTime, setManualTime] = useState(false);
  const [tier, setTier] = useState<Tier | null>(null);
  const [review, setReview] = useState(false);
  const [speaker, setSpeaker] = useState('');
  const [notes, setNotes] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [bulkTier, setBulkTier] = useState<Tier | null>(null);
  const [bulkTime, setBulkTime] = useState(false);
  const [bulkDate, setBulkDate] = useState(date);
  const [bulkReview, setBulkReview] = useState(false);
  const [message, setMessage] = useState('');
  const all = rows.flatMap(row => row.files);
  const counts = new Map<string, number>();
  for (const f of all) counts.set(f.path, (counts.get(f.path) ?? 0) + 1);
  const repeated = (row: PlanItem) => row.files.some(f => counts.get(f.path)! > 1);
  const validRows = rows.filter(row => !row.issue && row.kind !== null);
  const rejectedRows = rows.filter(row => row.issue);
  const skipped = [...systemPaths, ...rejectedRows.flatMap(row => row.files.map(f => f.path))];
  const eligible = validRows.flatMap(row => row.files);
  const ambiguous = rows.some(repeated);
  const batchIssue = eligible.length > 100 ? intake.fileLimit
    : validRows.reduce((sum, row) => sum + row.files.reduce((bytes, { file }) =>
      bytes + file.size * (row.kind === 'image' ? 0.5 : 1), 0), 0) > 200 * 1024 * 1024 ? intake.byteLimit : '';
  const selectedRows = validRows.filter(row => selected.includes(row.id) && !repeated(row));
  const groupable = selectedRows.length >= 2 && selectedRows.every(row => row.kind === 'image' && row.files.length === 1);

  function addFiles(entries: PickedFile[]) {
    const planned: PlanItem[] = [];
    const ignored: string[] = [];
    for (const entry of entries) {
      if (isSystemFile(entry.path)) { ignored.push(entry.path); continue; }
      const row = planFile(entry);
      const { file } = entry;
      if (!row.issue && row.kind === 'image' && /\.jpe?g$/i.test(file.name) && !exif.current.has(file)) {
        exif.current.set(file, extractExifCaptureTime(file).catch(() => null));
      }
      planned.push(row);
    }
    setRows(current => [...current, ...planned]);
    setSystemPaths(current => [...current, ...ignored]);
    const first = planned[0]?.files[0];
    if (first) setName(current => current || (first.path.includes('/') ? first.path.split('/')[0] : first.file.name));
    setMessage('');
  }
  useEffect(() => {
    if (!initialFiles || initialPicked.current) return;
    initialPicked.current = true;
    addFiles(initialFiles);
  }, [initialFiles]);

  function removeRow(row: PlanItem) {
    if (rows.length === 1) pickerButton.current?.focus();
    setRows(current => current.filter(item => item.id !== row.id));
    setSelected(current => current.filter(id => id !== row.id));
    setMessage('');
  }
  function patch(id: string, delta: Partial<PlanItem>) {
    setRows(current => current.map(row => row.id === id ? { ...row, ...delta } : row));
  }
  function groupPages() {
    const batch = selectedRows;
    const pages = batch.flatMap(row => row.files);
    if (pages.length < 2 || pages.length > MAX_IMAGES_PER_DRAFT || pages.reduce((n, p) => n + p.file.size, 0) > MAX_IMAGE_BYTES) {
      setMessage(intake.groupLimit); return;
    }
    setRows(rows.flatMap(row => row.id === batch[0].id ? [{ ...row, files: pages }] : batch.includes(row) ? [] : [row]));
    setSelected([]);
    setMessage('');
  }
  function start() {
    if (busy || reading || !validRows.length || batchIssue || ambiguous) return;
    const items: CreateSourceImportRequest['items'] = [];
    for (const row of validRows) {
      const manualDate = row.date === undefined ? (manualTime ? date : null) : row.date;
      const ts = manualDate == null ? undefined : readDate(manualDate, info);
      if (!row.kind || ts === null) { setMessage(intake.invalidDate); return; }
      if (!row.title.trim()) { setMessage(intake.requiredTitle); return; }
      items.push({ id: row.id, paths: row.files.map(f => f.path), kind: row.kind, title: row.title.trim(),
        ...(ts !== undefined && { reference_time_ts: ts }), notes: (row.notes ?? notes).trim() || null, speaker: (row.speaker ?? speaker).trim() || null,
        reliability_tier: row.tier === undefined ? tier : row.tier, review: row.kind === 'image' && (row.review ?? review) });
    }
    const body = { name: name.trim() || intake.batchDefault, items };
    const prepared = Promise.all(validRows.map(async (row, index) => {
      const hints = await Promise.all(row.files.map(({ file }) => exif.current.get(file)));
      const hint = hints.find(Boolean);
      return hint ? { ...items[index], exif_capture_time: hint } : items[index];
    })).then(preparedItems => ({ ...body, items: preparedItems }));
    submit(body, eligible, skipped, prepared);
  }
  const locked = busy || manualBusy;
  const preview = <fieldset disabled={locked} className="si-stack">
    <FileZone pickerButtonRef={pickerButton} disabled={locked} onError={setMessage} onReading={setReading} onPick={addFiles} />
    {rows.length > 0 && <>
      <div className="si-line"><h3>{intake.preview}</h3><small>{intake.filesCount(all.length + systemPaths.length)}</small></div>
      <SourceReferenceTime info={info} manual={manualTime} setManual={setManualTime} value={date} change={setDate} />
      <details><summary>{intake.moreSettings}</summary><div className="si-stack">
        <label>{intake.batchName}<input value={name} onChange={e => setName(e.target.value)} /></label>
        <SourceTier value={tier} change={setTier} />
        <label>{intake.speaker}<input value={speaker} onChange={e => setSpeaker(e.target.value)} /></label>
        <label>{intake.notes}<input value={notes} onChange={e => setNotes(e.target.value)} /></label>
        {rows.some(r => r.kind === 'image') && <label className="si-check"><input type="checkbox" checked={review} onChange={e => setReview(e.target.checked)} />{intake.review}</label>}
      </div></details>
      {selectedRows.length > 0 && <Section title={intake.selected(selectedRows.length)}>
        <div className="si-stack">
          <SourceTier value={bulkTier} change={setBulkTier} />
          <SourceReferenceTime info={info} manual={bulkTime} setManual={setBulkTime} value={bulkDate} change={setBulkDate} />
          {selectedRows.some(row => row.kind === 'image') && <label className="si-check">
            <input type="checkbox" checked={bulkReview} onChange={e => setBulkReview(e.target.checked)} />{intake.review}
          </label>}
          <div className="si-line">
            <Button size="sm" onClick={() => {
              if (bulkTime && readDate(bulkDate, info) === null) { setMessage(intake.invalidDate); return; }
              setRows(current => current.map(row => selectedRows.includes(row)
                ? { ...row, tier: bulkTier, date: bulkTime ? bulkDate : null, review: bulkReview } : row));
              setMessage('');
            }}>{intake.applySelected}</Button>
            {groupable && <Button size="sm" onClick={groupPages}><Files size={15} />{intake.group} · {intake.pages(selected.length)}</Button>}
          </div>
        </div>
      </Section>}
      <div className="si-table-wrap"><div className="si-table" role="table" aria-label={intake.preview}>
        <div className="si-table-row si-table-head" role="row">
          <div role="columnheader"><input type="checkbox" aria-label={intake.selectAll}
            checked={selectedRows.length > 0 && selectedRows.length === validRows.length} onChange={e =>
              setSelected(e.target.checked ? validRows.filter(row => !repeated(row)).map(row => row.id) : [])} /></div>
          <div role="columnheader">{intake.path}</div><div role="columnheader">{intake.title}</div>
          <div role="columnheader">{intake.tier}</div><div role="columnheader">{intake.referenceTime}</div>
          <div role="columnheader">{intake.reviewColumn}</div><div role="columnheader" aria-label={intake.actions} />
        </div>
        {validRows.map(row => {
          const path = row.files[0].path;
          const expandedRow = expanded.includes(row.id);
          const rowDate = row.date === undefined ? (manualTime ? date : null) : row.date;
          const timestamp = rowDate != null ? readDate(rowDate, info) : null;
          return <article key={row.id} className="si-table-row" role="row">
            <div role="cell"><input type="checkbox" aria-label={row.kind === 'image' ? intake.groupSelect(path) : intake.selectRow(path)}
              disabled={repeated(row)} checked={selected.includes(row.id)}
              onChange={e => setSelected(e.target.checked ? [...selected, row.id] : selected.filter(id => id !== row.id))} /></div>
            <div role="cell" className="si-table-path"><SourceKindIcon kind={row.kind === 'image' ? 'image' : 'document'} />
              <div>{row.files.map(f => {
                const nameStart = f.path.lastIndexOf('/') + 1;
                return <code key={f.path} title={f.path}>
                  {nameStart > 0 && <bdi>{f.path.slice(0, nameStart)}</bdi>}<bdi>{f.path.slice(nameStart)}</bdi>
                </code>;
              })}</div></div>
            <div role="cell"><input aria-label={intake.title} value={row.title} onChange={e => patch(row.id, { title: e.target.value })} /></div>
            <div role="cell"><SegmentedControl label={intake.tier} value={String((row.tier === undefined ? tier : row.tier) ?? '')}
              options={tiers} onChange={value => patch(row.id, { tier: value ? Number(value) as Tier : null })} /></div>
            <div role="cell"><small>{timestamp !== null ? formatCaseTime(timestamp, info.timezone)
              : rowDate != null ? intake.invalidDate : inspector.origin.auto}</small></div>
            <div role="cell">{row.kind === 'image' && <input type="checkbox" aria-label={intake.review} title={intake.imageReviewHelp}
              checked={row.review ?? review} onChange={e => patch(row.id, { review: e.target.checked })} />}</div>
            <div role="cell" className="si-table-actions">
              {!repeated(row) && <Button size="sm" variant="ghost" title={intake.metadata} aria-label={intake.metadata}
                aria-expanded={expandedRow} onClick={() => setExpanded(current => expandedRow
                  ? current.filter(id => id !== row.id) : [...current, row.id])}><SlidersHorizontal size={14} aria-hidden="true" /></Button>}
              <Button size="sm" variant="ghost" aria-label={intake.remove(path)} onClick={() => removeRow(row)}><X size={14} aria-hidden="true" /></Button>
            </div>
            {repeated(row) ? <div role="cell" className="si-table-extra"><p role="alert">{intake.repeated}</p></div>
              : expandedRow && <div role="cell" className="si-table-extra"><div className="si-stack">
                {row.files.length > 1 && <Button size="sm" onClick={() => {
                  setRows(rows.flatMap(r => r.id === row.id ? row.files.map((p, i) => i ? { ...row, ...planFile(p) } : { ...row, files: [p] }) : [r]));
                }}>{intake.split}</Button>}
                <label>{intake.speaker}<input value={row.speaker ?? speaker} onChange={e => patch(row.id, { speaker: e.target.value })} /></label>
                <label>{intake.notes}<input value={row.notes ?? notes} onChange={e => patch(row.id, { notes: e.target.value })} /></label>
                <label className="si-check"><input type="checkbox" checked={Boolean(row.date)} onChange={e => patch(row.id, { date: e.target.checked ? date : undefined })} />{intake.ownDate}</label>
                {row.date && <CaseDate help info={info} value={row.date} change={v => patch(row.id, { date: v })} />}
              </div></div>}
          </article>;
        })}
      </div></div>
      {validRows.some(row => row.kind === 'image') && <small>{intake.imageReviewHelp}</small>}
    </>}
    {skipped.length > 0 && (rejectedRows.length > 0 ? <details>
      <summary>{intake.skipped} · {intake.filesCount(skipped.length)}</summary>
      <div className="si-stack">
        {rejectedRows.map(row => <div className="si-line" key={row.id}>
          <code>{row.files[0].path}</code><span>{row.issue}</span>
          <Button size="sm" variant="ghost" aria-label={intake.remove(row.files[0].path)} onClick={() => removeRow(row)}><X size={14} /></Button>
        </div>)}
      </div>
    </details> : <small>{intake.skipped} · {intake.filesCount(skipped.length)}</small>)}
    {(message || batchIssue) && <p role="alert">{message || batchIssue}</p>}
    {rows.length > 0 && <footer><Button variant="primary" disabled={reading || Boolean(batchIssue) || ambiguous || !validRows.length} onClick={start}>
      {busy ? intake.uploading : skipped.length ? intake.validOnly(validRows.length) : intake.begin}</Button></footer>}
  </fieldset>;
  return <div className="si-stack">
    <div role="group" aria-label={intake.inputMode} className="vt-ui-segments si-modes">
      {(['importFiles', 'pasteText', 'webpage'] as const).map(option => <button key={option} type="button"
        aria-pressed={mode === option} disabled={locked || reading}
        onClick={() => {
          if (option === 'webpage') setWebpageOpened(true);
          setMode(option);
        }}>{intake[option]}</button>)}
    </div>
    <div hidden={mode !== 'importFiles'}>{preview}</div>
    <section hidden={mode !== 'pasteText'} aria-label={intake.pasteText}>
      <SourceEditor info={info} disabled={mode !== 'pasteText'} onBusyChange={changeManualBusy} onDone={close} />
    </section>
    {webpageOpened && <section hidden={mode !== 'webpage'} aria-label={intake.webpage}>
      <SourceEditor info={info} webpage disabled={mode !== 'webpage'} onBusyChange={changeManualBusy} onDone={close} />
    </section>}
  </div>;
}
