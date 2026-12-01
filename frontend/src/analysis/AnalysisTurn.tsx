import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Copy, GitBranchPlus, Highlighter, Pencil } from 'lucide-react';
import { Button, IconButton } from '../components/ui';
import type { AgentNodeSkeleton } from '../api/agent-types';
import { isQuotaExhaustion } from '../api/client';
import type { Snapshot } from '../api/types';
import { formatTimestamp } from '../engine/time/format';
import { analysis as copy } from '../i18n/zh-CN/analysis';
import { useWorkbenchStore } from '../store/workbenchStore';
import { AgentWrite, type WriteCommand, type WriteNode } from './AgentWrite';
import { StepBar } from './StepBar';
import { AnswerMarkdown } from './AnswerMarkdown';
import { CitationChip, type CitationBinding, type InspectCitation } from './CitationChip';
import { errorText, formatEventTime, groupTurns, relationIds } from './session';

function AnswerTime({ ts, timezone }: { ts: number; timezone: string }) {
  const title = formatTimestamp(ts, timezone);
  const [date, clock] = title.split(' ');
  const [, month, day] = date.split('-');
  const time = clock.replace(/^0/, '');
  return <time className="vt-analysis-muted" dateTime={new Date(ts).toISOString()} title={title}>
    {date === formatTimestamp(Date.now(), timezone, 'day') ? time : copy.answerDate(Number(month), Number(day), time)}
  </time>;
}

export function AnalysisTurn({ turn, snapshot, siblings, skeleton, bindings, stream, error, busy, writable,
  selected, rewrite, switchBranch, inspect, suggest, resume, setHighlight, write, elapsed, expanded, toggle, locateStep }: {
  turn: ReturnType<typeof groupTurns>[number];
  snapshot: Snapshot;
  siblings: AgentNodeSkeleton[];
  skeleton: ReadonlyMap<string, AgentNodeSkeleton>;
  bindings: Map<string, CitationBinding>;
  stream?: { text: string };
  error?: string;
  busy: boolean;
  writable: boolean;
  selected: boolean;
  rewrite: (immediate: boolean) => void;
  switchBranch: (id: string) => void;
  inspect: InspectCitation;
  resume?: () => void;
  elapsed?: string;
  expanded: boolean;
  toggle: (expanded: boolean) => void;
  locateStep: (id: string) => void;
  suggest: (text: string) => void;
  setHighlight: (ids: string[], selectTurn?: boolean) => void;
  write: (node: WriteNode, command: WriteCommand) => void;
}) {
  const { user, steps, writes, answer } = turn;
  const { time_scope, evidence_cutoff_date, view } = user.payload;
  const scopeLabel = evidence_cutoff_date ? copy.cutoffSummary(evidence_cutoff_date)
    : time_scope === 'timeline' ? copy.timelineScope(formatEventTime(view.as_of_ts, snapshot.case.timezone)) : copy.fullCase;
  const node = skeleton.get(user.id);
  const status = node?.status;
  const stopCode = node?.kind === 'user' && status === 'error' ? node.stop_code : undefined;
  const index = siblings.findIndex(sibling => sibling.id === user.id);
  const text = answer?.text ?? stream?.text ?? '';
  const process = <StepBar steps={writable ? turn.activities : steps} skeleton={skeleton} snapshot={snapshot}
    running={status === 'running'} elapsed={elapsed} expanded={expanded} toggle={toggle} highlight={setHighlight} />;
  const citationIds = answer ? relationIds(snapshot, answer.citations.items) : [];
  const [copied, setCopied] = useState(false);
  const resetCopy = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(resetCopy.current), []);

  async function copyAnswer() {
    if (!answer) return;
    try {
      const references = answer.citations.items.flatMap(item => {
        if (!answer.text.includes(`[${item.tag}]`) || item.flags.some(flag => flag === 'invalid' || flag === 'deleted')) return [];
        if (item.source_id) {
          const source = snapshot.sources.find(row => row.id === item.source_id);
          if (!source) return [];
          const tag = bindings.get(item.tag)?.tag;
          const location = tag && 'source_id' in tag ? [tag.chunk_index != null ? copy.chunk(tag.chunk_index) : '',
            tag.char_range ? copy.location(...tag.char_range) : ''].filter(Boolean).join(' · ') : '';
          return [`[${item.tag}] ${[source.title, source.speaker, source.reference_time_ts ? formatTimestamp(source.reference_time_ts, snapshot.case.timezone, 'day') : '', location].filter(Boolean).join(' · ')}`];
        }
        const relation = snapshot.relations.find(row => row.id === item.relation_id);
        if (!relation) return [];
        return [`[${item.tag}] ${relation.statement || relation.predicate}`];
      });
      await navigator.clipboard.writeText(answer.text + (references.length ? `\n\n## ${copy.references}\n${references.join('\n')}` : ''));
      setCopied(true);
      window.clearTimeout(resetCopy.current);
      resetCopy.current = window.setTimeout(() => setCopied(false), 1500);
      useWorkbenchStore.getState().pushToast({ level: 'success', text: copy.copied });
    } catch {
      useWorkbenchStore.getState().pushToast({ level: 'error', text: copy.copyError });
    }
  }

  return <article className="vt-analysis-turn" data-testid="analysis-turn">
    <div className="vt-analysis-question" id={`analysis-question-${user.id}`} tabIndex={-1}>
      <p className="vt-analysis-question-bubble">{user.payload.text}</p>
      <div className="vt-analysis-question-footer">
        <div className="vt-analysis-question-meta">
          <small className="vt-analysis-muted">{copy.modes[snapshot.case.read_only ? 'read_only' : user.payload.mode ?? 'review']}</small>
          <small className="vt-analysis-muted">{scopeLabel}</small>
        </div>
        <div className="vt-analysis-actions">
          {siblings.length > 1 && <>
            <IconButton size="sm" variant="ghost" label={copy.prevBranch} disabled={busy || index <= 0}
              onClick={() => switchBranch(siblings[index - 1].id)}><ChevronLeft size={14} /></IconButton>
            <span>{copy.branchPosition(index + 1, siblings.length)}</span>
            <IconButton size="sm" variant="ghost" label={copy.nextBranch} disabled={busy || index === siblings.length - 1}
              onClick={() => switchBranch(siblings[index + 1].id)}><ChevronRight size={14} /></IconButton>
          </>}
          <IconButton size="sm" variant="ghost" className="vt-analysis-rewrite" label={copy.rewrite}
            disabled={busy} onClick={() => rewrite(false)}><Pencil size={14} /></IconButton>
        </div>
      </div>
    </div>
    {status === 'running' && process}
    {text && <div className="vt-analysis-answer" data-testid="analysis-answer" data-streaming={Boolean(stream)}>
      <AnswerMarkdown text={text} judgments={answer?.citations.judgments ?? []} citation={tag => {
        const binding = bindings.get(tag);
        const provisional = stream && binding && { ...binding.tag, flags: [] };
        return <CitationChip tag={tag} item={answer?.citations.items.find(item => item.tag === tag) ?? provisional}
          binding={binding} locateStep={locateStep} snapshot={snapshot} inspect={inspect} />;
      }} />
    </div>}
    {status !== 'running' && process}
    {writable && writes.map(node => <AgentWrite key={node.id} node={node} status={skeleton.get(node.id)!.status}
      busy={busy} command={write} />)}
    {(status === 'error' || status === 'canceled') && <div className="vt-analysis-error">
      <p role="status">{isQuotaExhaustion(stopCode)
        ? errorText(stopCode)
        : error ?? errorText(status === 'canceled' ? 'canceled' : 'provider_error')}</p>
      <Button size="sm" disabled={busy} onClick={() => rewrite(true)}>{copy.retry}</Button>
    </div>}
    {answer && status === 'done' && <>
      {!!answer.next_steps.length && <div className="vt-analysis-suggestions" role="group" aria-label={copy.nextSteps}>
        <h3>{copy.nextSteps}</h3>
        {answer.next_steps.slice(0, 3).map((value, i) =>
          <Button size="sm" key={i} disabled={busy} onClick={() => suggest(value)}>{value}</Button>)}
      </div>}
      <div className="vt-analysis-answer-toolbar">
        <IconButton size="sm" variant="ghost" label={copy.copy} disabled={answer.text === copy.redactedQuote} onClick={copyAnswer}>
          {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
        </IconButton>
        <IconButton size="sm" variant="ghost" className="vt-analysis-highlight" label={copy.highlightTurn}
          title={copy.highlightTurnHelp} aria-pressed={selected} disabled={!citationIds.length}
          onClick={() => setHighlight(selected ? [] : citationIds, !selected)}>
          <Highlighter size={16} aria-hidden="true" />
        </IconButton>
        {resume && answer.text.trim() && answer.text !== copy.redactedQuote && <IconButton size="sm" variant="ghost"
          label={copy.followUp} disabled={busy} onClick={resume}>
          <GitBranchPlus size={16} aria-hidden="true" />
        </IconButton>}
        {turn.answerTime != null && <AnswerTime ts={turn.answerTime} timezone={snapshot.case.timezone} />}
      </div>
    </>}
  </article>;
}
