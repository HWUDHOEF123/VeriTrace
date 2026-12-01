import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useWorkbenchStore } from '../store/workbenchStore';
import type { AgentNodeSkeleton } from '../api/agent-types';
import type { Snapshot } from '../api/types';
import { Button } from '../components/ui';
import { analysis as copy } from '../i18n/zh-CN/analysis';
import { writeLabel, type WriteNode } from './AgentWrite';
import { relationIds, type SessionNode } from './session';

type StepNode = SessionNode<'step'>;

function dossier(step: StepNode) {
  const { name, args, batch, summary_zh } = step.payload;
  return name === 'dossier' || (name === 'read_source' &&
    ((batch === undefined && Object.keys(args).length === 0) || /^已载入(?:全部原文|卷宗|时间点卷宗)/.test(summary_zh)));
}

function action(step: StepNode, snapshot: Snapshot) {
  const { name, args, issued_tags } = step.payload;
  if (dossier(step)) return step.payload.summary_zh.startsWith(copy.timelineDossier) ? copy.timelineDossier : copy.dossier;
  if (name === 'search' && typeof args.query === 'string') return copy.searchFor(args.query);
  if (name === 'lookup' && typeof args.query === 'string') return copy.lookupFor(args.query);
  if (name === 'read_source') {
    const id = args.source_id ?? issued_tags.find(tag => 'source_id' in tag)?.source_id;
    const source = snapshot.sources.find(item => item.id === id);
    if (source) return copy.readFrom(source.title);
  }
  return copy.actions[name] ?? copy.check;
}

function result(step: StepNode) {
  const { summary_zh } = step.payload;
  if (dossier(step)) return summary_zh.replace(/^已载入全部原文/, copy.dossier);
  return summary_zh.replace('在当前范围（时刻 / 可见性）未找到', copy.noResults);
}

type Activity = StepNode | WriteNode;

function batches(activities: Activity[], skeleton: ReadonlyMap<string, AgentNodeSkeleton>) {
  const groups: (StepNode[] | WriteNode)[] = [];
  const byBatch = new Map<number, StepNode[]>();
  for (const step of activities) {
    if (step.kind !== 'step') {
      groups.push(step);
      continue;
    }
    const batch = step.payload.batch;
    const existing = batch === undefined ? undefined : byBatch.get(batch);
    if (existing) existing.push(step);
    else {
      const group = [step];
      groups.push(group);
      if (batch !== undefined) byBatch.set(batch, group);
    }
  }
  // Read batches may return a failed call before other successful siblings.
  for (let index = groups.length - 1; index > 0; index--) {
    const current = groups[index];
    const previous = groups[index - 1];
    if (!Array.isArray(previous) || !Array.isArray(current)) continue;
    const retry = previous.some(step => skeleton.get(step.id)?.status === 'error'
      && current.some(next => next.payload.batch === current[0].payload.batch && next.payload.name === step.payload.name));
    if (retry) {
      previous.push(...current);
      groups.splice(index, 1);
    }
  }
  return groups;
}

export function StepBar({ steps, skeleton, snapshot, running, elapsed, expanded, toggle, highlight }: {
  steps: Activity[];
  skeleton: ReadonlyMap<string, AgentNodeSkeleton>;
  snapshot: Snapshot;
  running: boolean;
  elapsed?: string;
  expanded: boolean;
  toggle: (value: boolean) => void;
  highlight: (ids: string[]) => void;
}) {
  const [active, setActive] = useState<string>();
  const [focused, setFocused] = useState<string>();
  const visibleSteps = steps.filter(step => step.kind !== 'step' || step.payload.name !== 'answer_retry');
  const latest = visibleSteps.at(-1);
  const modelSteps = visibleSteps.filter(step => step.kind !== 'step' || !dossier(step)).length;
  const time = elapsed === undefined ? '' : copy.duration(Number(elapsed));
  let label = modelSteps === 0 && latest?.kind === 'step' ? `${result(latest)}${time ? ` · ${time}` : ''}` : copy.process(modelSteps, time);
  function locate(id: string, ids: string[], focus = false) {
    if ((!focus && active === id) || (focus && focused === id)) { setActive(undefined); setFocused(undefined); highlight([]); return; }
    setActive(id); setFocused(focus ? id : undefined); highlight(ids);
    if (focus) useWorkbenchStore.setState({ analysisFocusRequest: { caseId: snapshot.case.id, relationIds: ids } });
  }
  if (!running && !visibleSteps.length) return null;
  if (running) {
    label = copy.ready;
    if (latest) label = latest.kind === 'step' ? result(latest) : writeLabel(latest);
  }
  return <details className="vt-analysis-process" data-testid="analysis-process" open={expanded}>
    <summary onClick={event => { event.preventDefault(); toggle(!expanded); }}>
      <ChevronRight size={13} className="vt-analysis-chevron" aria-hidden="true" />
      <span aria-live="polite" aria-atomic="true">{label}</span>
    </summary>
    {expanded && batches(visibleSteps, skeleton).map(group => {
      if (!Array.isArray(group)) {
        const status = skeleton.get(group.id)?.status;
        return <p key={group.id}>{writeLabel(group)} · {copy.statuses[status as keyof typeof copy.statuses]}</p>;
      }
      const first = group[0];
      const heading = group.find(step => step.payload.intent)?.payload.intent ?? action(first, snapshot);
      return <section key={first.id} className="vt-analysis-batch">
        <h4>{heading}</h4>
        <ol>{group.map(step => {
          const ids = relationIds(snapshot, step.payload.issued_tags);
          const failed = skeleton.get(step.id)?.status === 'error';
          return <li key={step.id}><details id={`analysis-step-${step.id}`}>
            <summary data-active={active === step.id || undefined} onClick={() => locate(step.id, ids)}>
              <ChevronRight size={13} className="vt-analysis-chevron" aria-hidden="true" />
              <span>{dossier(step) ? result(step) : <>{copy.actions[step.payload.name] ?? copy.check} → {failed && <strong>{copy.stepError} · </strong>}{result(step)}</>}</span>
            </summary>
            <div className="vt-analysis-step-tags" aria-label={copy.issued}>
              {step.payload.issued_tags.length
                ? step.payload.issued_tags.map(tag => <span key={tag.tag}>[{tag.tag}] </span>) : copy.noTags}
            </div>
            {ids.length > 0 && <Button size="sm" variant="ghost" aria-pressed={active === step.id} onClick={() => locate(step.id, ids, true)}>{copy.locateCanvas}</Button>}
          </details></li>;
        })}</ol>
      </section>;
    })}
  </details>;
}
