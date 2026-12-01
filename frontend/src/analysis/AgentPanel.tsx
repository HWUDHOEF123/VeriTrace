import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { ChevronDown, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { InlineNameEditor } from '../components/InlineNameEditor';
import { Badge, Button, Dialog, EmptyState, IconButton, Kbd, Popover } from '../components/ui';
import type { AgentMode, AgentNodeSkeleton, AgentProposalKind, AgentTimeScope, AgentTurnOrigin, AgentViewHint } from '../api/agent-types';
import { getEntityDisplayName, type Snapshot, type ThinkingLevel } from '../api/types';
import { computeTimeSpan } from '../engine/temporal';
import { formatCaseTime } from '../engine/time/format';
import { analysis as copy } from '../i18n/zh-CN/analysis';
import { selectSettledAsOfTs, selectTimeMotion } from '../store/selectors/timeline';
import { canEditCase, useWorkbenchStore } from '../store/workbenchStore';
import { AnalysisTurn } from './AnalysisTurn';
import type { CitationBinding, InspectCitation } from './CitationChip';
import { formatEventTime, groupTurns } from './session';
import { SessionTree } from './SessionTree';
import { useAgentSession } from './useAgentSession';
import './analysis.css';

const modes: AgentMode[] = ['read_only', 'review', 'auto_organize'];
const levels: ThinkingLevel[] = ['off', 'low', 'medium', 'high'];
const slashKinds = Object.keys(copy.slashKinds) as AgentProposalKind[];
const leadingSlash = /^\s*\/(\S*)/;

type ComposerTarget = { rowId: string; parent: string | null; kind: 'rewrite' | 'reply'; question: string };

function Hint({ children, remove, disabled }: { children: string; remove?: () => void; disabled?: boolean }) {
  return <Badge className="vt-analysis-hint">
    <span>{children}</span>
    {remove && <IconButton size="sm" variant="ghost" label={copy.removeHint(children)} disabled={disabled} onClick={remove}>
      <X size={12} aria-hidden="true" />
    </IconButton>}
  </Badge>;
}

function closePopover(node: HTMLElement) {
  node.closest<HTMLElement>('[popover]')?.hidePopover?.();
}

function closeComposerChoice(node: HTMLElement) {
  const trigger = node.closest('.vt-analysis-choice')?.querySelector('button');
  closePopover(node);
  trigger?.focus({ preventScroll: true });
  return trigger ?? null;
}

function titleLabel(snapshot: Snapshot, detail: NonNullable<AgentViewHint['open_detail']>) {
  switch (detail.kind) {
    case 'entity': {
      const entity = snapshot.entities.find(item => item.id === detail.id);
      return entity ? getEntityDisplayName(entity) : null;
    }
    case 'relation': {
      const relation = snapshot.relations.find(item => item.id === detail.id);
      return relation ? relation.statement || relation.predicate : null;
    }
    case 'source':
      return snapshot.sources.find(item => item.id === detail.id)?.title ?? null;
    case 'review':
      return snapshot.reviews.find(item => item.id === detail.id)?.reason ?? null;
    default:
      return null;
  }
}

export function AgentPanel({ snapshot, open, inspect, close }: {
  snapshot: Snapshot;
  open: boolean;
  inspect: InspectCitation;
  close: () => void;
}) {
  const caseId = snapshot.case.id;
  const timezone = snapshot.case.timezone;
  const thinkingHelpId = useId();
  const slashListId = useId();
  const slashHelpId = `${slashListId}-help`;
  const agent = useAgentSession(caseId, snapshot.case.read_only);
  const { session, busy } = agent;
  const [draft, setDraft] = useState('');
  const [slashIndex, setSlashIndex] = useState<number | null>(null);
  const [origin, setOrigin] = useState<AgentTurnOrigin>('typed');
  const [anchor, setAnchor] = useState<ComposerTarget>();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [target, setTarget] = useState<{ id: string }>();
  const [scopeOverride, setScopeOverride] = useState<{ cursor: number | null; scope: AgentTimeScope }>();
  const [deletion, setDeletion] = useState<{ id: string; name: string; active: boolean; row: HTMLLIElement | null }>();
  const reading = useRef(false);
  const [thinking, setThinking] = useState<ThinkingLevel>();
  const [removedWindow, setRemovedWindow] = useState('');
  const [removedDetail, setRemovedDetail] = useState('');
  const [highlighted, setHighlighted] = useState<string>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const restoreModeFocus = useRef<HTMLButtonElement>(null);
  const historyAnchor = useRef<HTMLDivElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const scroll = useRef(new Map<string, number>());
  const follow = useRef(true);
  const previousPosition = useRef<string | undefined>(undefined);
  const previousSources = useRef(snapshot.sources);
  const cursor = useWorkbenchStore(selectSettledAsOfTs);
  const hasCursor = typeof cursor === 'number';
  const motion = useWorkbenchStore(selectTimeMotion);
  const latestEvent = useMemo(() => computeTimeSpan(snapshot).maxTs, [snapshot]);
  const asOf = cursor ?? latestEvent;
  const timelineLabel = cursor !== null && motion === 'idle'
    ? copy.timelineScope(formatEventTime(cursor, timezone)) : copy.followTimeline;
  const range = useWorkbenchStore(s => s.timelineRange);
  const scopeAt = (value: number | null): AgentTimeScope => value === null ? 'full_case'
    : scopeOverride?.cursor === value ? scopeOverride.scope
    : value >= latestEvent ? 'full_case' : 'timeline';
  const timeScope = scopeAt(cursor);
  const ids = useWorkbenchStore(s => s.analysisHintIds);
  const detail = useWorkbenchStore(s => s.analysisDetailHint);
  const provider = useWorkbenchStore(s => s.providerLLM);
  const writable = useWorkbenchStore(s => canEditCase(s, caseId) && !snapshot.case.read_only);
  const windowKey = range ? `${range.minTs}:${range.maxTs}` : '';
  const detailKey = detail ? `${detail.kind}:${detail.id}` : '';
  const detailName = detail && titleLabel(snapshot, detail);
  const windowStartAt = (ts: number) => range && removedWindow !== windowKey && range.minTs < ts ? range.minTs : null;
  const windowStart = windowStartAt(asOf);
  const openDetail = detailName && removedDetail !== detailKey ? detail : null;
  const mode = snapshot.case.read_only ? 'read_only' : session?.mode ?? 'read_only';
  const slashPrefix = draft.match(leadingSlash);
  const slashQuery = slashPrefix?.[1];
  const slashOptions = open && !busy && origin === 'typed' && slashIndex !== null && slashQuery !== undefined
    ? slashKinds.filter(kind => kind.includes(slashQuery) || copy.slashKinds[kind].includes(slashQuery)) : [];
  const activeSlash = slashOptions[slashIndex ?? 0];
  const slashOptionId = (kind: AgentProposalKind) => `${slashListId}-${kind}`;
  const activeSlashId = activeSlash && slashOptionId(activeSlash);
  const slashDisabled = !writable || mode === 'read_only';
  const slashHelp = slashDisabled ? snapshot.case.read_only ? copy.modeLocked : copy.slashReadOnly : undefined;
  const availableLevels = provider?.thinking_levels.length ? provider.thinking_levels : levels;
  const chosenThinking = thinking ?? snapshot.case.settings.thinking.qa_default;
  const activeThinking = availableLevels.includes(chosenThinking) ? chosenThinking : availableLevels[0];
  const thinkingLabel = `${copy.thinkingLabel} · ${copy.levels[activeThinking]}`;
  useLayoutEffect(() => {
    if (busy || !restoreModeFocus.current) return;
    const trigger = restoreModeFocus.current;
    restoreModeFocus.current = null;
    // Disabling the trigger during the permission update can blur it.
    if (open && document.activeElement === document.body) trigger.focus({ preventScroll: true });
  }, [agent.error, busy, mode, open]);
  const skeleton = useMemo(() => new Map(session?.nodes.map(node => [node.id, node])), [session?.nodes]);
  const removedSource = snapshot.sources !== previousSources.current &&
    previousSources.current.some(source => !snapshot.sources.some(current => current.id === source.id));
  const turns = session && (!removedSource || busy) ? groupTurns(session) : [];
  const proposals = writable ? turns.flatMap(turn => turn.writes.filter(node => node.kind === 'proposal')) : [];
  const pendingProposals = proposals.filter(node => skeleton.get(node.id)?.status === 'pending');
  const path = new Set(removedSource && !busy ? undefined : session?.path.map(node => node.id));
  const activeTurn = turns.at(-1);
  const position = `${session?.id ?? ''}:${activeTurn?.user.id ?? ''}`;
  const last = session?.path.at(-1);
  const defaultParent = last?.kind === 'assistant' ? last.id : skeleton.get(activeTurn?.user.id ?? '')?.parent_id ?? null;
  const parent = anchor ? anchor.parent : defaultParent;
  const siblings = new Map<string | null, AgentNodeSkeleton[]>();
  for (const question of skeleton.values()) {
    if (question.kind !== 'user') continue;
    const group = siblings.get(question.parent_id) ?? [];
    group.push(question);
    siblings.set(question.parent_id, group);
  }
  const bindings = new Map<string, CitationBinding>();
  const formatTime = (time: number) => formatCaseTime(time, timezone);
  const trimmedDraft = draft.trim();
  const bareSlash = trimmedDraft.startsWith('/') && Object.hasOwn(copy.slashKinds, trimmedDraft.slice(1));
  const canSubmit = !busy && Boolean(trimmedDraft) && !bareSlash && [...trimmedDraft].length <= 4000;
  const setCanvas = (relations: string[]) => useWorkbenchStore.getState().setAnalysisHighlightedRelationIds(relations);

  useLayoutEffect(() => {
    if (activeSlashId) document.getElementById(activeSlashId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeSlashId]);

  useLayoutEffect(() => {
    const area = log.current;
    if (!open || !area) {
      previousPosition.current = undefined;
      return;
    }
    if (target) {
      const element = document.getElementById(target.id);
      if (element && area.contains(element)) {
        if (element instanceof HTMLDetailsElement) element.open = true;
        const focus = element instanceof HTMLDetailsElement ? element.querySelector('summary') : element;
        focus?.focus({ preventScroll: true });
        focus?.scrollIntoView?.({ block: 'nearest' });
        if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) focus?.animate?.([{ outline: '2px solid var(--vt-accent)' }, { outline: '2px solid transparent' }], 900);
        scroll.current.set(position, area.scrollTop);
        previousPosition.current = position;
      }
      setTarget(undefined);
      return;
    }
    if (previousPosition.current !== position) {
      previousPosition.current = position;
      area.scrollTop = scroll.current.get(position) ?? area.scrollHeight;
      follow.current = area.scrollHeight - area.scrollTop - area.clientHeight < 45;
    } else if (follow.current && !reading.current) {
      area.scrollTop = area.scrollHeight;
    }
  }, [open, position, session, agent.stream, target]);

  useLayoutEffect(() => {
    if (removedSource && busy) return;
    previousSources.current = snapshot.sources;
    if (removedSource) {
      setCanvas([]);
      setHighlighted(undefined);
      void agent.refreshAfterSourceRemoval();
    }
  }, [snapshot.sources, removedSource, busy]);

  const observedVersion = useRef(snapshot.version);
  const previousSession = useRef(session?.id);
  useEffect(() => {
    if (previousSession.current !== session?.id) {
      if (previousSession.current !== undefined) { setAnchor(undefined); setOrigin('typed'); }
      previousSession.current = session?.id;
    }
  }, [session?.id]);
  useEffect(() => {
    if (!open || busy || !session || removedSource) return;
    if (snapshot.version > observedVersion.current && snapshot.version > agent.syncedVersion.current) void agent.refreshActive();
    observedVersion.current = snapshot.version;
  }, [open, busy, session?.id, snapshot.version, removedSource]);

  useEffect(() => () => {
    const state = useWorkbenchStore.getState();
    if (state.activeCaseId === caseId && state.analysisHighlightedRelationIds.length) state.setAnalysisHighlightedRelationIds([]);
  }, [caseId]);

  function saveScroll() {
    const area = log.current;
    if (!open || !area) return;
    scroll.current.set(position, area.scrollTop);
    follow.current = area.scrollHeight - area.scrollTop - area.clientHeight < 45;
  }

  function resetConversation() {
    setHighlighted(undefined);
    setCanvas([]);
    setAnchor(undefined);
    reading.current = false;
    setDraft('');
    setSlashIndex(null);
    setOrigin('typed');
  }

  function move(work: (moved: () => void) => void) {
    saveScroll();
    work(resetConversation);
  }

  function locateQuestion(id: string) {
    saveScroll();
    agent.selectBranch(id, () => {
      reading.current = true;
      setCanvas([]);
      setHighlighted(undefined);
      setTarget({ id: `analysis-question-${id}` });
    });
  }

  function toggleProcess(id: string, value: boolean) {
    setExpanded(current => {
      const next = new Set(current);
      if (value) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function locateStep(id: string) {
    const owner = turns.find(turn => turn.steps.some(step => step.id === id));
    if (!owner) return;
    reading.current = true;
    toggleProcess(owner.user.id, true);
    setTarget({ id: `analysis-step-${id}` });
  }

  function bindTarget(rowId: string, parent: string | null, kind: ComposerTarget['kind'], question: string, suggestion?: string) {
    agent.cancelPathRead();
    setAnchor({ rowId, parent, kind, question: question.split(/\r?\n/, 1)[0] });
    if (suggestion !== undefined) {
      setDraft(suggestion);
      setOrigin('suggested');
    } else {
      setOrigin('typed');
      if (kind === 'rewrite') setDraft(current => current || question);
    }
    composer.current?.focus();
    setSlashIndex(null);
  }

  function selectTreeRow(node: AgentNodeSkeleton, question: string, confirmed: () => void) {
    const rewrite = node.kind === 'user';
    const parent = rewrite ? node.parent_id : node.id;
    saveScroll();
    const done = () => {
      setHighlighted(undefined);
      setCanvas([]);
      reading.current = false;
      follow.current = true;
      confirmed();
      bindTarget(node.id, parent, rewrite ? 'rewrite' : 'reply', question);
    };
    if (rewrite && parent === null) { done(); return; }
    return agent.selectPath(parent, done);
  }

  function send(value: string, inputOrigin: AgentTurnOrigin, parentId: string | null, fromComposer = false) {
    const text = value.trim();
    if (busy || !text || [...text].length > 4000) return;
    // The settled cursor can lag during playback and scrubbing. Freeze the live cursor before any async work.
    const { asOfTs } = useWorkbenchStore.getState();
    const turnAsOf = asOfTs ?? latestEvent;
    const timeScope = scopeAt(asOfTs);
    const view: AgentViewHint = { selected_ids: ids, as_of_ts: turnAsOf, window_start_ts: windowStartAt(turnAsOf), open_detail: openDetail };
    saveScroll();
    setHighlighted(undefined);
    setCanvas([]);
    reading.current = false;
    follow.current = true;
    void agent.send({ parent_id: parentId, text, view, origin: inputOrigin, thinking: activeThinking, expected_mode: mode,
      time_scope: timeScope }, fromComposer ? () => {
      if (composer.current?.value !== value) return;
      setDraft('');
      setOrigin('typed');
      setAnchor(undefined);
    } : undefined);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (canSubmit) {
      setSlashIndex(null);
      send(draft, origin, parent, true);
    }
  }

  function updateSlash(input: HTMLTextAreaElement) {
    const prefix = input.value.match(leadingSlash)?.[0];
    setSlashIndex(prefix && input.selectionStart <= prefix.length ? 0 : null);
  }

  function chooseSlash(kind: AgentProposalKind) {
    const input = composer.current;
    if (slashDisabled || !slashPrefix || !input) return;
    const prefix = `/${kind} `;
    const instructions = draft.slice(slashPrefix[0].length).replace(/^ /, '');
    flushSync(() => {
      setDraft(prefix + instructions);
      setOrigin('typed');
      setSlashIndex(null);
    });
    input.focus({ preventScroll: true });
    input.setSelectionRange(prefix.length, prefix.length);
  }

  function composerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (activeSlash && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setSlashIndex(null);
    } else if (activeSlash && !event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setSlashIndex((slashOptions.indexOf(activeSlash) + step + slashOptions.length) % slashOptions.length);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (event.repeat) return;
      if (activeSlash) chooseSlash(activeSlash);
      else if (canSubmit) event.currentTarget.form?.requestSubmit();
    }
  }

  const title = session?.title || copy.untitled;
  const history = <Popover label={copy.history} disabled={busy && !agent.historyBusy}
    trigger={<><span title={title}>{title}</span><ChevronDown size={14} aria-hidden="true" /></>}>
      <h3>{copy.history}</h3>
      {agent.sessions.length ? <ul className="vt-analysis-menu vt-analysis-history" aria-disabled={busy || undefined}
        onClickCapture={event => {
          if (!busy) return;
          event.preventDefault();
          event.stopPropagation();
        }}>
        {agent.sessions.map(item => {
          const name = item.title || copy.untitled;
          const active = item.id === session?.id;
          return <li key={item.id} className="vt-analysis-history-row">
            <InlineNameEditor value={item.title} editLabel={copy.renameSession(name)} inputLabel={copy.sessionName(name)}
              maxLength={120} onSave={next => agent.rename(item.id, next)}>
              <Button size="sm" variant="ghost" className="vt-analysis-history-title" title={name}
                aria-current={active ? 'true' : undefined} onClick={event => {
                  closePopover(event.currentTarget);
                  if (!active) move(moved => agent.selectSession(item.id, moved));
                }}><span>{name}</span></Button>
            </InlineNameEditor>
            <IconButton size="sm" variant="ghost" label={copy.deleteSession(name)} onClick={event => {
              setDeletion({ id: item.id, name, active, row: event.currentTarget.closest('li') });
            }}><Trash2 size={14} aria-hidden="true" /></IconButton>
          </li>;
        })}
      </ul> : <p>{copy.noHistory}</p>}
      <Dialog open={Boolean(deletion)} title={copy.deleteTitle} onClose={() => setDeletion(undefined)}>
      <p>{deletion && copy.deletePrompt(deletion.name)}</p>
      <div className="vt-analysis-actions">
        <Button onClick={() => setDeletion(undefined)}>{copy.cancel}</Button>
        <Button variant="danger" onClick={() => {
          if (!deletion) return;
          const { id, active, row } = deletion;
          setDeletion(undefined);
          if (active) saveScroll();
          void agent.remove(id, () => {
            if (row?.contains(document.activeElement)) historyAnchor.current?.querySelector('button')?.focus();
            if (active) resetConversation();
          });
        }}>{copy.confirmDelete}</Button>
      </div>
      </Dialog>
    </Popover>;
  return <section role="region" aria-label={copy.title} id="analysis-panel" data-testid="analysis-panel"
    className="vt-analysis-panel" hidden={!open}>
    <header className="vt-analysis-header">
      <Sparkles size={17} aria-hidden="true" />
      <div ref={historyAnchor} className="vt-analysis-session-title">{history}</div>
      <IconButton size="sm" variant="ghost" label={copy.newSession} disabled={busy} onClick={() => move(agent.newSession)}><Plus size={16} /></IconButton>
      {open && <SessionTree key={session?.id} nodes={skeleton} path={path}
        selected={anchor ? anchor.rowId : parent ?? undefined} current={activeTurn?.user.id}
        busy={busy} hidePreviews={removedSource} confirm={selectTreeRow} />}
      <IconButton size="sm" variant="ghost" label={copy.close} onClick={close}><X size={15} aria-hidden="true" /></IconButton>
    </header>
    <div ref={log} className="vt-analysis-log" data-testid="analysis-log" onScroll={saveScroll}>
      {busy && !session && <p role="status">{copy.load}</p>}
      {!turns.length && !busy && !agent.error && !anchor && <EmptyState title={copy.start} description={copy.emptyHint}
        icon={<Sparkles size={20} />} actions={<Kbd>Q</Kbd>} />}
      {turns.map((turn, index) => {
        const entry = skeleton.get(turn.user.id);
        const answerId = turn.answerId;
        const turnBindings = new Map(bindings);
        for (const step of turn.steps) for (const binding of step.payload.issued_tags) {
          const issued = bindings.get(binding.tag) ?? { stepId: step.id, tag: binding };
          bindings.set(binding.tag, issued);
          if (!turnBindings.has(binding.tag) || ('source_id' in binding &&
              ['read_source', 'read_evidence', 'search'].includes(step.payload.name))) {
            turnBindings.set(binding.tag, { ...issued, readStepId: step.id });
          }
        }
        return <AnalysisTurn key={turn.user.id} turn={turn} snapshot={snapshot}
          siblings={siblings.get(entry?.parent_id ?? null) ?? []} skeleton={skeleton} bindings={turnBindings}
          stream={index === turns.length - 1 && entry?.status === 'running' ? agent.stream : undefined}
          error={agent.turnErrors[turn.user.id]} busy={busy} writable={writable}
          selected={highlighted === turn.user.id} write={agent.updateWrite}
          inspect={(next, citation, trigger) => { saveScroll(); inspect(next, citation, trigger); }}
          setHighlight={(relations, selected) => { setCanvas(relations); setHighlighted(selected ? turn.user.id : undefined); }}
          switchBranch={locateQuestion}
          elapsed={turn.answerId && agent.elapsed(turn.answerId)} expanded={expanded.has(turn.user.id)}
          toggle={value => toggleProcess(turn.user.id, value)} locateStep={locateStep}
          rewrite={immediate => {
            const turnParent = entry?.parent_id ?? null;
            if (immediate) send(turn.user.payload.text, turn.user.payload.origin, turnParent);
            else bindTarget(turn.user.id, turnParent, 'rewrite', turn.user.payload.text);
          }}
          resume={answerId && answerId !== parent
            ? () => bindTarget(answerId, answerId, 'reply', turn.user.payload.text) : undefined}
          suggest={value => bindTarget(turn.answerId!, turn.answerId!, 'reply', turn.user.payload.text, value)}
        />;
      })}
      {agent.stream && !activeTurn && <p role="status">{copy.ready}</p>}
    </div>
    {agent.error && <div className="vt-analysis-error">
      <p role="alert">{agent.error}</p>
      <div className="vt-analysis-actions">
        {agent.retryableError && <Button size="sm" disabled={busy} onClick={agent.reload}>{copy.retryLoad}</Button>}
        <IconButton size="sm" variant="ghost" label={copy.closeError} onClick={agent.dismissError}><X size={14} aria-hidden="true" /></IconButton>
      </div>
    </div>}
    <form className="vt-analysis-composer" onSubmit={submit}>
      <div className="vt-analysis-hints" role="group" aria-label={copy.hints}>
        <div className="vt-ui-segments vt-analysis-scope" data-size="sm" role="group" aria-label={copy.scope}>
          <button type="button" aria-pressed={timeScope === 'full_case'} onClick={() => setScopeOverride({ cursor, scope: 'full_case' })}>{copy.fullCase}</button>
          {hasCursor && <button type="button" aria-pressed={timeScope === 'timeline'} title={copy.timelineScopeHelp}
            onClick={() => setScopeOverride({ cursor, scope: 'timeline' })}>{copy.timeline} · <span>{timelineLabel}</span></button>}
        </div>
        {pendingProposals.length > 0 && <Button size="sm" className="vt-analysis-pending" onClick={() => {
          const index = proposals.findIndex(node => node.id === pendingProposals[0].id);
          log.current?.querySelectorAll('.vt-analysis-proposal')[index]?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        }}>{copy.pendingProposals(pendingProposals.length)}</Button>}
        {ids.map(id => {
          const entity = snapshot.entities.find(item => item.id === id);
          const title = titleLabel(snapshot, { id, kind: entity ? 'entity' : 'relation' });
          return title && <Hint key={id} remove={() => useWorkbenchStore.getState().setAnalysisHintIds(ids.filter(item => item !== id))}>
            {title}
          </Hint>;
        })}
        {windowStart != null && <Hint remove={() => setRemovedWindow(windowKey)}>
          {copy.window(formatTime(windowStart), formatTime(asOf))}
        </Hint>}
        {openDetail && detailName && <Hint remove={() => setRemovedDetail(detailKey)}>{copy.detail(detailName)}</Hint>}
        {ids.filter(id => titleLabel(snapshot, { id, kind: snapshot.entities.some(item => item.id === id) ? 'entity' : 'relation' })).length + (openDetail && detailName ? 1 : 0) >= 2 &&
          <Button size="sm" variant="ghost" onClick={() => { useWorkbenchStore.getState().setAnalysisHintIds([]); setRemovedDetail(detailKey); }}>{copy.clearHints}</Button>}
      </div>
      {anchor && <div className="vt-analysis-hints">
        <Hint disabled={busy} remove={() => { setAnchor(undefined); setOrigin('typed'); }}>
          {anchor.kind === 'rewrite' ? copy.rewriteAnchor(anchor.question) : copy.anchor(anchor.question)}
        </Hint>
      </div>}
      <div className="vt-analysis-input">
        {activeSlash && <div className="vt-analysis-slash">
          <ul id={slashListId} role="listbox" aria-label={copy.slashCommands} aria-describedby={slashHelp ? slashHelpId : undefined}>
            {slashOptions.map(kind => <li id={slashOptionId(kind)} key={kind} role="option"
              aria-selected={kind === activeSlash} aria-disabled={slashDisabled || undefined}
              onMouseDown={event => event.preventDefault()} onClick={() => chooseSlash(kind)}>
              <span>{copy.slashKinds[kind]}</span> <code>/{kind}</code>
            </li>)}
          </ul>
          {slashHelp && <p id={slashHelpId}>{slashHelp}</p>}
        </div>}
        <textarea ref={composer} aria-label={copy.input} value={draft} placeholder={copy.placeholder}
          rows={2} aria-autocomplete="list" aria-controls={activeSlash ? slashListId : undefined}
          aria-activedescendant={activeSlashId} aria-describedby={activeSlash && slashHelp ? slashHelpId : undefined}
          onFocus={event => updateSlash(event.currentTarget)} onBlur={() => setSlashIndex(null)}
          onSelect={event => {
            if (slashPrefix && event.currentTarget.selectionStart > slashPrefix[0].length) setSlashIndex(null);
          }}
          onChange={event => { setDraft(event.target.value); setOrigin('typed'); updateSlash(event.currentTarget); }}
          onKeyDown={composerKeyDown} />
      </div>
      {[...draft].length >= 3500 && <small className="vt-analysis-muted" role="status">{copy.characterCount([...draft].length)}</small>}
      <div className="vt-analysis-composer-actions">
        <div className="vt-analysis-choice" title={snapshot.case.read_only ? copy.modeLocked : mode === 'read_only' ? copy.modeReadOnlyHelp : copy.modeChange}>
          <Popover label={`${copy.mode} · ${copy.modes[mode]}`} disabled={busy || snapshot.case.read_only}
            trigger={<>{copy.modes[mode]}<ChevronDown size={12} aria-hidden="true" /></>}>
            <p>{copy.modeChange}</p>
            {modes.map(value => <Button size="sm" key={value} variant="ghost" aria-pressed={value === mode}
              onClick={event => {
                const trigger = closeComposerChoice(event.currentTarget);
                if (mode === value) return;
                restoreModeFocus.current = trigger;
                void agent.changeMode(value);
              }}>
              <strong>{copy.modes[value]}</strong><small>{copy.modeHelp[value]}</small>
            </Button>)}
          </Popover>
        </div>
        <div className="vt-analysis-choice">
          <Popover label={thinkingLabel} disabled={busy}
            trigger={<>{thinkingLabel}<ChevronDown size={12} aria-hidden="true" /></>}>
            <div role="group" aria-label={copy.thinking} aria-describedby={thinkingHelpId}>
              <p id={thinkingHelpId}>{copy.thinkingHelp}</p>
              {levels.filter(value => availableLevels.includes(value)).map(value => <Button key={value} size="sm"
                variant="ghost" aria-pressed={value === activeThinking} onClick={event => {
                  closeComposerChoice(event.currentTarget);
                  setThinking(value);
                }}>{copy.levels[value]}</Button>)}
            </div>
          </Popover>
        </div>
        {agent.stream ? <Button size="sm" onClick={agent.stop}>{copy.stop}</Button>
          : <Button type="submit" size="sm" variant="primary" disabled={!canSubmit}>{copy.submit}</Button>}
      </div>
      {snapshot.case.read_only && <small className="vt-analysis-muted">{copy.modeLocked}</small>}
    </form>
  </section>;
}
