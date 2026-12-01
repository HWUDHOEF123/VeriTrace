import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Badge, Button } from '../components/ui';
import type { AgentCitationFlag, AgentCitationItem, IssuedTag, SourceTag } from '../api/agent-types';
import { CitationQuote } from './CitationQuote';
import type { CitationFocus, Snapshot } from '../api/types';
import { analysis as copy } from '../i18n/zh-CN/analysis';
import { getAssessedSourceTier, RatingBadge } from '../inspector/SourceTierBadge';
import { type InspectorNavEntry, useWorkbenchStore } from '../store/workbenchStore';

type LocatedTag = SourceTag & Required<Pick<SourceTag, 'chunk_index' | 'char_range'>>;
export type SourceCitation = { stepId: string; sourceTag: LocatedTag };
export type FocusedCitation = CitationFocus | SourceCitation;
export type InspectCitation = (entry: InspectorNavEntry, citation: FocusedCitation, trigger?: HTMLButtonElement | null) => void;

export type CitationBinding = { stepId: string; readStepId?: string; tag: IssuedTag };

function located(tag: SourceTag): tag is LocatedTag {
  const { chunk_index: chunk, char_range: range } = tag;
  return chunk != null && chunk >= 0 && !!range && range[0] >= 0 && range[1] > range[0];
}

export function CitationChip({ tag, item, binding, snapshot, inspect, locateStep }: {
  tag: string;
  item?: AgentCitationItem;
  binding?: CitationBinding;
  snapshot: Snapshot;
  inspect: InspectCitation;
  locateStep?: (id: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const flags = new Set<AgentCitationFlag>(item?.flags ?? ['invalid']);
  const invalid = flags.has('invalid');
  const relation = invalid ? undefined : snapshot.relations.find(row => row.id === item?.relation_id);
  const issued = binding?.tag;
  const quote = issued && 'source_id' in issued ? issued : undefined;
  const sourceId = item?.source_id ?? quote?.source_id;
  const source = invalid ? undefined : snapshot.sources.find(row => row.id === sourceId);
  const tier = relation?.best_source_tier ?? (source && getAssessedSourceTier(source));
  if (issued && 'relation_id' in issued && relation && relation.version !== issued.relation_version) flags.add('changed');
  if (!invalid && ((item?.relation_id && !relation) || (sourceId && !source))) flags.add('deleted');
  const deleted = flags.has('deleted');
  const stepId = !invalid && !deleted && source && quote?.source_id === source.id ? binding?.stepId : undefined;
  const range = quote?.char_range;
  const chunk = quote?.chunk_index ?? item?.chunk_index;
  const support = relation?.evidences[0];
  const navigate = relation ? () => inspect({ kind: 'relation', id: relation.id }, {
    relation_id: relation.id, source_id: support?.source_id ?? null, evidence_id: support?.id ?? null,
  }, trigger.current) : stepId && source && quote && located(quote)
    ? () => inspect({ kind: 'source', id: source.id }, { stepId, sourceTag: quote }, trigger.current) : undefined;

  function show() {
    const layer = popover.current;
    // The source option supplies a CSS anchor for a popover opened by hover.
    if (layer?.showPopover && !layer.matches(':popover-open')) {
      (layer.showPopover as (options: { source: HTMLElement | undefined }) => void)({ source: trigger.current ?? undefined });
    }
    setOpen(true);
  }

  function close() {
    clearTimeout(timer.current);
    if (popover.current?.hidePopover && popover.current.matches(':popover-open')) popover.current.hidePopover();
    setOpen(false);
  }

  function schedule(showing: boolean) {
    clearTimeout(timer.current);
    timer.current = setTimeout(showing ? show : close, showing ? 300 : 150);
  }

  function openDetail() {
    close();
    navigate?.();
  }

  useEffect(() => () => clearTimeout(timer.current), []);

  return <span className="vt-analysis-citation" onPointerEnter={() => schedule(true)}
    onPointerLeave={() => schedule(false)} onBlur={event => {
      // Focus events from the portal bubble here even though it sits outside the span in the DOM.
      if (!event.currentTarget.contains(event.relatedTarget) && !popover.current?.contains(event.relatedTarget)) schedule(false);
    }}>
    <button ref={trigger} type="button" className="vt-analysis-chip" aria-controls={id} aria-expanded={open}
      data-invalid={invalid || deleted || undefined} onFocus={() => schedule(true)}
      onClick={event => { if (navigate && event.detail > 0) openDetail(); else { show(); requestAnimationFrame(() => popover.current?.querySelector<HTMLButtonElement>('button')?.focus()); } }}>
      [{tag}]
    </button>
    {createPortal(<div ref={popover} id={id} popover="auto" className="vt-ui-popover vt-analysis-citation-popover"
      role="group" aria-label={copy.citation(tag)} hidden={!open} tabIndex={-1}
      onToggle={event => setOpen(event.newState === 'open')}
      onPointerEnter={() => clearTimeout(timer.current)} onPointerLeave={() => schedule(false)} onFocus={() => clearTimeout(timer.current)}>
      <div className="vt-analysis-flags">
        {[...flags].map(flag => <Badge key={flag} variant={invalid || deleted ? 'danger' : 'warning'}>{copy.flags[flag]}</Badge>)}
      </div>
      {relation && <>
        <p>{relation.statement || relation.predicate}</p>
      </>}
      {tier ? <RatingBadge tier={tier} /> : relation && <Badge>{copy.noTier}</Badge>}
      {stepId && <>
        {source && <p>{source.title}</p>}
        {open && <CitationQuote key={`${snapshot.version}:${stepId}:${tag}`} caseId={snapshot.case.id} snapshotVersion={snapshot.version} stepId={stepId} tag={tag} />}
        <p className="vt-analysis-muted">
          {chunk !== undefined && <>{copy.chunk(chunk)} · </>}
          {navigate && range ? copy.location(...range) : copy.unknownLocation}
        </p>
      </>}
      {!relation && !stepId && <p>{copy.noCitation}</p>}
      {(relation || navigate || (binding && !invalid && !deleted && locateStep)) && <div className="vt-analysis-actions">
        {binding && !invalid && !deleted && locateStep && <Button size="sm" onClick={() => {
          close();
          locateStep(binding.readStepId ?? binding.stepId);
        }}>{copy.locateRead}</Button>}
        {relation && <Button size="sm" onClick={() => {
          useWorkbenchStore.getState().jumpToAsOfTs(relation.display_valid_at_ts);
          close();
          trigger.current?.focus();
        }}>{copy.jump}</Button>}
        {navigate && <Button size="sm" onClick={openDetail}>{relation ? copy.openDetail : copy.openSource}</Button>}
      </div>}
    </div>, document.querySelector('.vt-workspace') ?? document.body)}
  </span>;
}
