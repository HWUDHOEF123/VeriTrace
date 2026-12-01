import type { Relation } from '../api/types';
import { formatCaseTime } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { reviewCopy as copy } from '../i18n/zh-CN/review';
import type { ReactNode } from 'react';

export function IntervalStrip({ target, proposed, trigger, evidenceTime, timezone, children }: {
  target: Relation;
  proposed: number | null;
  trigger?: Relation;
  evidenceTime?: number;
  timezone: string;
  children?: ReactNode;
}) {
  const start = target.display_valid_at_ts;
  const end = target.invalid_at_ts;
  const triggerTime = trigger?.display_valid_at_ts ?? evidenceTime ?? null;
  const points = [start, end, proposed, triggerTime].filter((value): value is number => value !== null);
  const min = Math.min(...points);
  const span = Math.max(1, Math.max(...points) - min);
  const x = (value: number) => 5 + (value - min) / span * 88;
  const date = (value: number | null, inferred = false) => value === null ? copy.noValue
    : (inferred ? zhCN.relationFlags.inferredDatePrefix + ' ' : '') + formatCaseTime(value, timezone);
  return <div className="vt-insp-surface space-y-1">
    <p className="font-semibold">{copy.proposedEndAt(date(proposed))}</p>
    <div className="vt-review-interval-track" aria-hidden="true">
      <div className="vt-review-interval-published" style={{ left: x(start) + '%', right: (end === null ? 0 : 100 - x(end)) + '%' }} />
      {proposed !== null && <div className="vt-review-interval-proposed" style={{
        left: Math.min(x(start), x(proposed)) + '%', width: Math.abs(x(start) - x(proposed)) + '%',
      }} />}
      {([['start', start], ['end', end], ['proposed', proposed], ['trigger', triggerTime]] as const).map(([point, value]) =>
        value === null ? null : <div key={point} className="vt-review-interval-marker" data-point={point} style={{ left: x(value) + '%' }} />)}
    </div>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-vt-xs [&>dt]:text-[var(--vt-fg-muted)] [&>dd]:wrap-anywhere">
      <dt>{copy.start}</dt><dd className="vt-insp-mono">{date(start, target.valid_at_inferred)}</dd>
      <dt>{copy.currentEnd}</dt><dd className="vt-insp-mono">{end === null ? zhCN.relation.ongoing : date(end)}</dd>
      <dt>{trigger ? copy.triggerStart : copy.triggerTime}</dt><dd className="vt-insp-mono">{date(triggerTime, trigger?.valid_at_inferred)}</dd>
    </dl>
    {children}
  </div>;
}
