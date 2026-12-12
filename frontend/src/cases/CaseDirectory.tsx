import { useId, useRef, useState, type MouseEvent } from 'react';
import { ArrowUpRight, CirclePlay, FolderOpen, Plus, Search, Trash2 } from 'lucide-react';
import type { CaseSummary } from '../api/types';
import type { AuthAccount } from '../auth/AuthGate';
import { BrandMark } from '../components/BrandMark';
import { Badge, Button, EmptyState, IconButton } from '../components/ui';
import { formatTimestamp } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { introText } from '../i18n/zh-CN/intro';
import { workspace } from '../i18n/zh-CN/workspace';
import { IntroVideoDialog } from '../intro/IntroVideoDialog';
import { modeLabels } from '../shell/ModeBadge';
import { useWorkbenchStore } from '../store/workbenchStore';
import { CaseCreate } from './CaseCreate';
import { CaseDelete } from './CaseDelete';
import { WorkspaceAccount } from './WorkspaceAccount';
import { casePath } from './caseRoutes';
import './directory.css';

const byName = new Intl.Collator('zh-CN', { numeric: true });
const relativeTime = new Intl.RelativeTimeFormat('zh-CN');

function formatUpdatedTime(ts: number, now: number) {
  const minutes = (ts - now) / 60_000;
  const magnitude = Math.abs(minutes);
  if (magnitude < 1) return workspace.directoryJustUpdated;
  if (magnitude < 60) return relativeTime.format(Math.trunc(minutes), 'minute');
  if (magnitude < 1440) return relativeTime.format(Math.trunc(minutes / 60), 'hour');
  return relativeTime.format(Math.trunc(minutes / 1440), 'day');
}

function formatUpdatedTitle(date: Date, timezone: string) {
  try {
    return date.toLocaleString('zh-CN', { dateStyle: 'full', timeStyle: 'long', timeZone: timezone });
  } catch {
    // The API also accepts Z and fixed offsets that some browsers reject.
    return `${formatTimestamp(date.getTime(), timezone)} ${timezone}`;
  }
}

export function CaseDirectory({ navigate, account }: { navigate: (path: string) => void; account?: AuthAccount }) {
  const cases = useWorkbenchStore((s) => s.cases);
  const isFixture = useWorkbenchStore((s) => s.appMode === 'fixture');
  const isPreview = useWorkbenchStore((s) => s.isPreview);
  const caseGuideEnabled = useWorkbenchStore((s) => s.caseGuideEnabled);
  const setCaseGuideEnabled = useWorkbenchStore((s) => s.setCaseGuideEnabled);
  const guideHintId = useId();
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('updated');
  const [createOpen, setCreateOpen] = useState(false);
  const [introOpen, setIntroOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ entry: CaseSummary; button: HTMLButtonElement } | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const directoryTitle = account?.user ? workspace.privateDirectory : workspace.directory;
  const search = query.trim().toLocaleLowerCase('zh-CN');
  const entries = cases.filter((entry) =>
    [entry.name, entry.id, entry.timezone]
      .some((value) => value.toLocaleLowerCase('zh-CN').includes(search))
  ).sort((a, b) =>
    (sort === 'updated' ? (b.updated_at_ts ?? -Infinity) - (a.updated_at_ts ?? -Infinity) : 0)
    || byName.compare(a.name, b.name) || byName.compare(a.id, b.id)
  );
  const myCases = entries.filter((entry) => !entry.is_sample);
  const sampleCases = entries.filter((entry) => entry.is_sample);
  const hasMyCases = cases.some((entry) => !entry.is_sample);
  const canCreate = !isFixture && !isPreview;
  const now = Date.now();
  const createButton = (
    <Button variant="primary" onClick={() => setCreateOpen(true)}>
      <Plus size={16} aria-hidden="true" />
      {zhCN.actions.createCase}
    </Button>
  );

  const followCase = (event: MouseEvent<HTMLAnchorElement>, id: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    navigate(casePath(id));
  };

  const renderCaseRow = (entry: CaseSummary) => {
    const updated = entry.updated_at_ts == null ? null : new Date(entry.updated_at_ts);
    const content = (
      <>
        <span className="vt-case-row-icon"><FolderOpen size={18} aria-hidden="true" /></span>
        <span className="min-w-0">
          <span className="flex items-center gap-2">
            <span className="truncate font-semibold">{entry.name}</span>
            {entry.is_sample && !isFixture && <Badge className="shrink-0">{modeLabels.live_sample}</Badge>}
          </span>
          <span className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-[var(--vt-fg-muted)]">
            <span>
              {workspace.directoryActivity(entry.source_count, entry.open_review_count)}
              {updated && <> · <time dateTime={updated.toISOString()} title={formatUpdatedTitle(updated, entry.timezone)}>
                {workspace.directoryUpdated(formatUpdatedTime(updated.getTime(), now))}
              </time></>}
            </span>
            <span>{entry.timezone}</span>
            {entry.deletion_pending && (
              <span className="font-medium text-[var(--vt-warning-text)]">{workspace.caseDeletionPending}</span>
            )}
          </span>
        </span>
      </>
    );
    return (
      <li key={entry.id}>
        {entry.deletion_pending ? (
          <div className="vt-case-row min-h-14 py-2!">{content}</div>
        ) : (
          <a href={casePath(entry.id)} onClick={(event) => followCase(event, entry.id)} className="vt-case-row min-h-14 py-2!">
            {content}
            <ArrowUpRight className="ml-auto shrink-0 text-[var(--vt-text-muted)]" size={16} aria-hidden="true" />
          </a>
        )}
        {!isFixture && !isPreview && !entry.read_only && !entry.is_sample && (
          <IconButton className="vt-case-delete" label={workspace.deleteCase(entry.name)}
            onClick={(event) => setDeleteTarget({ entry, button: event.currentTarget })}>
            <Trash2 size={16} aria-hidden="true" />
          </IconButton>
        )}
      </li>
    );
  };

  return (
    <div className="vt-directory">
      <header className="vt-directory-brand">
        <BrandMark />
        <span>{workspace.brand}</span>
        <div className="ml-auto flex items-center gap-2">
          {(isFixture || isPreview) && <Badge>{modeLabels[isPreview ? 'preview' : 'fixture']}</Badge>}
          {account?.user && <WorkspaceAccount account={account} />}
        </div>
      </header>
      <main className="vt-directory-main">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{directoryTitle}</h1>
            <p className="mt-1 text-xs text-[var(--vt-text-secondary)]" role="status">{workspace.caseCount(entries.length)}</p>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 text-xs">
              <label className="inline-flex min-h-6 cursor-pointer items-center gap-2 font-medium">
                <input type="checkbox" role="switch" className="size-4 accent-[var(--vt-accent)]"
                  aria-describedby={guideHintId} checked={caseGuideEnabled}
                  onChange={(event) => setCaseGuideEnabled(event.target.checked)} />
                {workspace.caseGuide.label}
              </label>
              <span id={guideHintId} className="text-[var(--vt-text-secondary)]">{workspace.caseGuide.hint}</span>
            </div>
          </div>
          {canCreate && hasMyCases && createButton}
        </div>
        <div className="mt-5 mb-3 flex flex-wrap items-center gap-3">
          <label className="vt-directory-search min-w-48 flex-1">
            <Search size={16} aria-hidden="true" />
            <input ref={searchInput} type="search" data-case-directory-search aria-label={workspace.directorySearch}
              placeholder={workspace.directorySearchHint} value={query}
              onChange={(event) => setQuery(event.target.value)} />
          </label>
          <select className="vt-input vt-directory-sort" aria-label={workspace.directorySort} value={sort}
            onChange={(event) => setSort(event.target.value)}>
            <option value="updated">{workspace.directorySortUpdated}</option>
            <option value="name">{workspace.directorySortName}</option>
          </select>
        </div>
        {myCases.length > 0 ? (
          <ul className="vt-case-list" aria-label={directoryTitle}>
            {myCases.map(renderCaseRow)}
          </ul>
        ) : (!isFixture || sampleCases.length === 0) && (
          <div data-testid="empty-cases-banner">
            <EmptyState title={hasMyCases || search ? workspace.noMatches : workspace.emptyCases}
              icon={<FolderOpen size={24} />} actions={canCreate && !hasMyCases ? createButton : undefined} />
          </div>
        )}
        {sampleCases.length > 0 && (
          <section aria-label={workspace.officialSamples} data-testid="sample-cases-section" className="mt-6 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[var(--vt-text-secondary)]">{workspace.officialSamples}</h2>
              <Button aria-haspopup="dialog" onClick={() => setIntroOpen(true)}>
                <CirclePlay size={15} aria-hidden="true" />
                {introText.directoryAction}
              </Button>
            </div>
            <ul className="vt-case-list" aria-label={workspace.officialSamples}>
              {sampleCases.map(renderCaseRow)}
            </ul>
          </section>
        )}
      </main>
      <footer className="vt-directory-footer">
        <a href="https://github.com/HWUDHOEF123/VeriTrace" target="_blank" rel="noopener noreferrer">
          {workspace.githubRepo}
          <ArrowUpRight size={14} aria-hidden="true" />
        </a>
      </footer>
      <IntroVideoDialog open={introOpen} onClose={() => setIntroOpen(false)} />
      {createOpen && (
        <CaseCreate
          onClose={() => setCreateOpen(false)}
          onCreated={(id) => {
            setCreateOpen(false);
            if (window.location.pathname === '/' || /^\/cases\/?$/.test(window.location.pathname)) {
              navigate(casePath(id));
            }
          }}
        />
      )}
      {deleteTarget && (
        <CaseDelete entry={deleteTarget.entry} onClose={() => {
          setDeleteTarget(null);
          requestAnimationFrame(() => {
            const focusTarget = deleteTarget.button.isConnected ? deleteTarget.button : searchInput.current;
            focusTarget?.focus({ preventScroll: true });
          });
        }} />
      )}
    </div>
  );
}
