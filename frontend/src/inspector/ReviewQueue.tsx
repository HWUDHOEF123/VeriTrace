import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Clock3, GitCompareArrows } from 'lucide-react';
import { getEntityDisplayName, type ReviewItem } from '../api/types';
import { hiddenInGraph } from '../engine/temporal';
import { zhCN } from '../i18n/zh-CN';
import { inspector } from '../i18n/zh-CN/inspector';
import { reviewCopy as copy } from '../i18n/zh-CN/review';
import { InspectorCard } from './InspectorCard';
import { reviewRelationIds } from './ReviewDetailView';
import { relationLabel } from './relationDisplay';
import { useWorkbenchStore } from '../store/workbenchStore';

export type ReviewEntry = ReviewItem;
const panel = copy.queue;

export function reviewEntries(reviews: ReviewItem[]) {
  const unique = [...new Map(reviews.map(review => [review.id, review])).values()];
  return {
    pending: unique.filter(review => review.status === 'open')
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.created_at_ts - b.created_at_ts || a.id.localeCompare(b.id)),
    history: unique.filter(review => review.status !== 'open')
      .sort((a, b) => b.updated_at_ts - a.updated_at_ts || a.id.localeCompare(b.id)),
  };
}

export function ReviewQueue({ pending, history, active, select, busy, overview = false, processedCount = 0 }: ReturnType<typeof reviewEntries> & {
  active: ReviewEntry | null; select: (entry: ReviewEntry) => void; busy: boolean; overview?: boolean; processedCount?: number;
}) {
  const entityById = useWorkbenchStore(s => s.entityById);
  const relations = useWorkbenchStore(s => s.relationsById);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<keyof typeof panel.filters>('all');
  const popupId = useId();
  const triggerId = `${popupId}-trigger`;
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const canOpen = pending.length > 0 || history.length > 0;

  useEffect(() => {
    if (overview || !open || !canOpen) return;
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || trigger.current?.contains(target) || popup.current?.contains(target)) return;
      setOpen(false);
    };
    const dismissWithEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    // Consume Escape before the canvas shortcut clears the review selection.
    document.addEventListener('keydown', dismissWithEscape, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('keydown', dismissWithEscape, true);
    };
  }, [overview, open, canOpen]);

  const index = pending.findIndex(entry => entry.id === active?.id);
  const filtered = pending.filter(entry => filter === 'all' || (filter === 'stale' ? entry.stale : entry.kind === filter));
  const conflictCount = filtered.filter(entry => entry.kind === 'conflict').length;
  const go = (step: number) => { const item = pending[index + step]; if (item) select(item); };
  const row = (entry: ReviewEntry) => {
    const members = reviewRelationIds(entry).map(id => relations[id]).filter(Boolean);
    const hidden = members.some(relation =>
      hiddenInGraph(relation, entityById[relation.from_entity], entityById[relation.to_entity]));
    const kind = copy.kinds[entry.kind];
    const preview = (members[0] ? relationLabel(members[0]) : entry.reason).trim();
    const outcome = entry.status === 'open' ? null : copy.statuses[entry.status];
    const metadata = [outcome && preview && kind, outcome, hidden && inspector.hidden].filter(Boolean).join(' · ');
    const flags = [entry.stale && panel.filters.stale, entry.suggested_winner_id && panel.suggested].filter(Boolean).join(' · ');
    const endpoint = (id: string) => entityById[id] ? getEntityDisplayName(entityById[id]) : id;
    const pairs = [...new Set(members.map(relation => `${endpoint(relation.from_entity)} → ${endpoint(relation.to_entity)}`))];
    const modalities = [...new Set(members.map(relation => zhCN.modalities[relation.modality]))];
    const tiers = [...new Set(members.map(relation => relation.best_source_tier === null
      ? copy.noValue : panel.tier(relation.best_source_tier)))];
    const differences = entry.kind === 'conflict'
      ? [modalities, tiers].filter(values => values.length > 1).map(values => values.join(panel.versus)).join(' · ') : '';
    const Icon = entry.kind === 'conflict' ? GitCompareArrows : Clock3;
    const summaryId = `${popupId}-summary-${encodeURIComponent(entry.id)}`;
    const flagsId = `${summaryId}-flags`;
    const isActive = entry.id === active?.id;
    return (
      <button
        key={`${entry.kind}:${entry.id}`}
        type="button"
        disabled={busy}
        aria-pressed={isActive}
        aria-label={[preview || kind, metadata].filter(Boolean).join(' ')}
        aria-describedby={[pairs.length || differences ? summaryId : '', flags ? flagsId : ''].filter(Boolean).join(' ') || undefined}
        onClick={() => {
          select(entry);
          if (!overview) {
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }
        }}
        className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
          isActive
            ? 'bg-[var(--vt-accent-soft)] text-[var(--vt-text-primary)]'
            : 'hover:bg-[var(--vt-surface-hover)] text-[var(--vt-text-primary)]'
        }`}
      >
        <Icon size={13} aria-hidden="true" className="shrink-0 text-[var(--vt-text-secondary)]" />
        <span className="min-w-0 flex-1 text-[12px] leading-snug">
          <span className="block truncate">{preview || kind}</span>
          {(pairs.length > 0 || differences) && <span id={summaryId}>
            {pairs.length > 0 && <span className="block truncate text-[11px]">{pairs.join(' · ')}</span>}
            {differences && <span className="block truncate text-[11px] font-medium">{differences}</span>}
          </span>}
        </span>
        {(metadata || flags) && (
          <span className="max-w-[45%] shrink-0 text-right text-[11px] font-medium text-[var(--vt-text-secondary)]">
            {metadata}
            {flags && <span id={flagsId} className="block">{flags}</span>}
          </span>
        )}
      </button>
    );
  };

  const toggle = (
    <button
      type="button"
      className="vt-insp-btn-ghost"
      ref={overview ? undefined : trigger}
      id={overview ? undefined : triggerId}
      aria-expanded={open}
      aria-controls={overview ? undefined : popupId}
      onClick={event => {
        if (!overview) event.currentTarget.focus({ preventScroll: true });
        setOpen(!open);
      }}
    >
      <span>{overview ? (open ? panel.collapse : panel.expand) : panel.open}</span>
      <ChevronDown size={12} aria-hidden="true" className={open ? 'rotate-180 transition-transform' : 'transition-transform'} />
    </button>
  );

  const toolbar = pending.length > 0 ? (
    <div className="flex items-center justify-between gap-1.5">
      <div className="flex min-w-0 items-center gap-1.5" aria-live="polite">
        <span className="vt-insp-amber-dot" aria-hidden="true" />
        <span className="vt-insp-mono truncate text-[11.5px] font-medium text-[var(--vt-text-primary)]">
          {index >= 0 ? panel.position(index + 1, pending.length) : panel.pendingCount(pending.length)}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {!overview && (
          <>
            <button
              type="button"
              className="vt-insp-btn-ghost"
              aria-label={panel.previous}
              title={panel.previous}
              disabled={busy || index <= 0}
              onClick={() => go(-1)}
            >
              <ChevronLeft size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="vt-insp-btn-ghost"
              aria-label={panel.next}
              title={panel.next}
              disabled={busy || index + 1 >= pending.length}
              onClick={() => go(1)}
            >
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </>
        )}
        {toggle}
      </div>
    </div>
  ) : overview ? (
    <p className="text-[var(--vt-text-muted)]">{panel.noPending}</p>
  ) : (
    <div className="flex items-center justify-between gap-1.5">
      <h3 className="vt-insp-section-title">{panel.label}</h3>
      <div className="flex shrink-0 items-center gap-0.5">
        <span className="text-[11px] text-[var(--vt-text-muted)]">{panel.noPending}</span>
        {canOpen && toggle}
      </div>
    </div>
  );

  const filterControl = <label className="vt-field vt-review-queue-filter">{panel.filter}
    <select className="vt-input" value={filter}
      onChange={event => setFilter(event.currentTarget.value as keyof typeof panel.filters)}>
      {Object.entries(panel.filters).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select>
  </label>;

  const lists = (
    <>
      {open && pending.length > 0 && (
        <div className="space-y-2.5 pt-1">
          {filterControl}
          {filtered.length === 0 && <p role="status">{panel.noMatches}</p>}
          {conflictCount > 0 && (
            <div className="space-y-1">
              <h4 className="vt-insp-subsection-title">
                {panel.openConflicts(conflictCount)}
              </h4>
              <div className="divide-y divide-[color-mix(in_srgb,var(--vt-border)_50%,transparent)]">
                {filtered.slice(0, conflictCount).map(row)}
              </div>
            </div>
          )}
          {filtered.length > conflictCount && (
            <div className="space-y-1">
              <h4 className="vt-insp-subsection-title">
                {copy.kinds.timeline_proposal} {filtered.length - conflictCount}
              </h4>
              <div className="divide-y divide-[color-mix(in_srgb,var(--vt-border)_50%,transparent)]">
                {filtered.slice(conflictCount).map(row)}
              </div>
            </div>
          )}
        </div>
      )}

      {history.length > 0 && (
        <details className="vt-insp-disclosure pt-1">
          <summary>
            <ChevronRight size={12} className="vt-insp-chevron" aria-hidden="true" />
            <span>{panel.history}</span>
            <span className="vt-insp-section-count ml-auto">{history.length}</span>
          </summary>
          <div className="mt-1 divide-y divide-[color-mix(in_srgb,var(--vt-border)_50%,transparent)]">
            {history.map(row)}
          </div>
        </details>
      )}
    </>
  );

  const progress = processedCount > 0 && <p className="text-[11px] text-[var(--vt-text-secondary)]"
    aria-live="polite">{panel.processed(processedCount)}</p>;

  return overview ? (
    <InspectorCard title={panel.section} collapsible defaultOpen>{toolbar}{progress}{lists}</InspectorCard>
  ) : (
    <section aria-label={panel.label} className="vt-insp-section">
      <div className="relative" onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}>
        {toolbar}
        {progress}
        {canOpen && (
          <div ref={popup} id={popupId} className="vt-review-queue-popup space-y-2" role="group"
            aria-labelledby={triggerId} hidden={!open}>
            {open && lists}
          </div>
        )}
      </div>
    </section>
  );
}
