import { memo, useId, type ReactNode, type RefCallback } from 'react';
import { EyeOff, Loader2 } from 'lucide-react';
import type { Entity, Relation, Source, Tier } from '../../api/types';
import { relationColor } from '../../engine/relationColors';
import { hiddenInGraph } from '../../engine/temporal';
import { formatCaseTime } from '../../engine/time/format';
import { zhCN } from '../../i18n/zh-CN';
import { inspector as visibilityCopy } from '../../i18n/zh-CN/inspector';
import { formatActiveSourceStage, formatSourceAttention, objectBrowser as copy } from '../../i18n/zh-CN/object-browser';
import { getAssessedSourceTier, RatingBadge } from '../../inspector/SourceTierBadge';
import { matches } from './useObjectSearch';

type ResultIdentity = { key: string; label: string; openable?: boolean };
export type EntityResult = ResultIdentity & { kind: 'entity'; entity: Entity };
export type RelationResult = ResultIdentity & {
  kind: 'relation'; relation: Relation; internal: boolean;
  fromName: string; toName: string; from?: Entity; to?: Entity;
};
export type BrowserResult = EntityResult | RelationResult
  | (ResultIdentity & { kind: 'source'; source: Source })
  | (ResultIdentity & { kind: 'import'; batchId: string; stage: string | null })
  | (ResultIdentity & { kind: 'draft'; draftId: string; stage: string | null });

const flatRowClass = 'w-full min-w-0 truncate rounded px-2 py-1.5 text-left text-xs';
const flatRowButtonClass =
  flatRowClass + ' not-aria-pressed:hover:bg-hover aria-pressed:bg-selected data-[keyboard-active=true]:ring-1 data-[keyboard-active=true]:ring-inset data-[keyboard-active=true]:ring-focus';

export function Highlight({ text, query }: { text: string; query: string }) {
  if (!query || !matches(query, text)) return text;
  const pattern = query.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&');
  return text.split(new RegExp('(' + pattern + ')', 'gi')).map((part, index) => index % 2
    ? <mark key={index} className="bg-[var(--vt-mark-bg)] text-[var(--vt-mark-fg)]">{part}</mark>
    : part);
}

function matchingExcerpt(query: string, labels: string[], values: (string | null | undefined)[]) {
  if (!query || matches(query, ...labels)) return null;
  const text = values.find((value) => matches(query, value));
  if (!text) return null;
  const start = Math.max(0, text.toLowerCase().indexOf(query) - 20);
  return (start > 0 ? '…' : '') + text.slice(start);
}

type RowProps = {
  result: BrowserResult;
  index: number;
  measure?: RefCallback<HTMLLIElement>;
  visible: boolean;
  selected: boolean;
  keyboardActive: boolean;
  query: string;
  timezone?: string;
  duplicate: boolean;
  onOpen: (result: BrowserResult) => void;
};

export const ResultRow = memo(function ResultRow({
  result, index, measure, visible, selected, keyboardActive, query, timezone, duplicate, onOpen,
}: RowProps) {
  const open = () => onOpen(result);
  const buttonProps = {
    'data-object-result': true,
    'data-keyboard-active': keyboardActive || undefined,
    'aria-pressed': selected,
    onClick: open,
  };
  let button: ReactNode;
  let excerpt: string | null = null;

  if (result.kind === 'entity') {
    const { entity, label } = result;
    excerpt = matchingExcerpt(query, [label], [entity.name, ...entity.aliases, entity.subtype, zhCN.entityTypes[entity.type]]);
    button = (
      <button type="button" {...buttonProps} data-canvas-hidden={!visible} aria-label={label}
        aria-description={entity.hidden ? visibilityCopy.hidden : visible ? undefined : copy.hidden}
        title={entity.hidden ? visibilityCopy.markHidden(label) : visible ? label : label + ' · ' + copy.hidden}
        className={flatRowButtonClass + ' block'}>
        <Highlight text={label} query={query} />{entity.hidden && <EyeOff className="ml-1 inline" size={13} aria-hidden="true" />}
      </button>
    );
  } else if (result.kind === 'relation') {
    const { relation, label, fromName, toName, internal, from, to } = result;
    const hidden = hiddenInGraph(relation, from, to);
    const description: string[] = hidden ? [visibilityCopy.hidden] : visible || internal ? [] : [copy.hidden];
    const start = timezone && duplicate ? formatCaseTime(relation.display_valid_at_ts, timezone) : undefined;
    if (start) description.push(copy.relationStart(start));
    if (relation.is_unsourced_hypothesis) description.push(zhCN.relation.unsourcedHypothesis);
    if (relation.has_open_conflict) description.push(zhCN.review.kinds.conflict);
    if (relation.has_open_timeline_proposal) description.push(zhCN.review.kinds.timeline_proposal);
    excerpt = matchingExcerpt(query, [fromName, toName], [
      relation.statement, relation.predicate !== relation.relation_type ? relation.predicate : null,
      ...relation.tags, from?.name, to?.name,
      ...(from?.aliases ?? []), ...(to?.aliases ?? []),
    ]);
    button = (
      <button type="button" {...buttonProps} data-relation-id={relation.id} data-canvas-hidden={!visible}
        aria-label={label} aria-description={description.join(' · ') || undefined}
        title={[label, ...description].join(' · ')} className={flatRowButtonClass + ' vt-outline-relation-row'}>
        <span className="vt-outline-relation-endpoint truncate"><Highlight text={fromName} query={query} /></span>
        <svg width="16" height="10" viewBox="0 0 16 10" fill="none" stroke="currentColor" strokeWidth="1.25"
          strokeLinecap="round" strokeLinejoin="round" className="vt-outline-relation-arrow" aria-hidden="true"
          style={selected ? { color: relationColor(relation.relation_type) } : undefined}>
          <path d="M1 5h13m-3-3 3 3-3 3" />
        </svg>
        <span className="vt-outline-relation-endpoint truncate"><Highlight text={toName} query={query} /></span>
        {hidden && <EyeOff size={13} className={internal ? 'vt-outline-relation-internal-hidden' : undefined} aria-hidden="true" />}
        {internal && <span className="vt-outline-relation-marker" aria-hidden="true">{copy.mergeInternal}</span>}
        {start && <span className="vt-outline-relation-marker vt-outline-relation-date" aria-hidden="true">{start.split(' ')[0]}</span>}
      </button>
    );
  } else if (result.kind === 'source') {
    const { source, label } = result;
    const tier = getAssessedSourceTier(source);
    excerpt = matchingExcerpt(query, [label], [source.speaker, source.url, source.notes]);
    button = <SourceTitle title={label} query={query} tier={tier} stage={formatActiveSourceStage(source)}
      attention={formatSourceAttention(source)} onOpen={open} selected={selected} keyboardActive={keyboardActive} />;
  } else {
    button = <SourceTitle title={result.label} query={query} stage={result.stage}
      onOpen={result.openable ? open : undefined} keyboardActive={keyboardActive} />;
  }

  return (
    <li data-index={index} ref={measure}>
      {button}
      {excerpt && <p className="truncate px-2 pb-1 text-[11px] text-[var(--vt-text-secondary)]">
        <Highlight text={excerpt} query={query} />
      </p>}
    </li>
  );
});

function SourceTitle({ title, query, tier, onOpen, selected, keyboardActive, stage, attention }: {
  title: string;
  query: string;
  tier?: Tier;
  onOpen?: () => void;
  selected?: boolean;
  keyboardActive: boolean;
  stage: string | null;
  attention?: ReturnType<typeof formatSourceAttention>;
}) {
  const stageId = useId();
  const label = tier === undefined ? title : title + ' ' + zhCN.badges.tierPrefix + tier;
  const content = <>
    <span className="flex items-center gap-2">
      {attention && <span aria-hidden="true" data-source-attention={attention.status}
        className={'size-2 shrink-0 rounded-full ' + (attention.status === 'failed'
          ? 'bg-[var(--vt-danger-text)]' : 'bg-[var(--vt-warning-text)]')} />}
      <span className="min-w-0 flex-1 truncate"><Highlight text={title} query={query} /></span>
      {tier !== undefined && <RatingBadge tier={tier} />}
    </span>
    {stage && <span id={stageId} className="mt-0.5 flex items-center gap-1 text-[var(--vt-text-secondary)]">
      <Loader2 size={12} className="animate-spin motion-reduce:animate-none shrink-0 text-fg-link" aria-hidden="true" />
      <span className="min-w-0 truncate"><Highlight text={stage} query={query} /></span>
    </span>}
  </>;
  return onOpen ? (
    <button type="button" data-object-result aria-pressed={selected}
      data-keyboard-active={keyboardActive || undefined}
      title={attention ? title + ' · ' + attention.description : title}
      aria-label={label} aria-describedby={stage ? stageId : undefined}
      aria-description={attention?.description} className={flatRowButtonClass + ' block'} onClick={onOpen}>
      {content}
    </button>
  ) : <span className={flatRowClass + ' block'} title={title}>{content}</span>;
}
