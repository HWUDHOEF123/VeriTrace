import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Relation } from '../api/types';
import { formatCaseTime } from '../engine/time/format';
import type { HistogramBucket } from '../engine/time/histogram';
import { zhCN } from '../i18n/zh-CN';

const t = zhCN.timeline;

export function showTimelinePopover(popup: HTMLElement, source: HTMLElement) {
  // TypeScript's DOM bindings predate the implicit CSS anchor option.
  const show = popup.showPopover as ((options: { source: HTMLElement }) => void) | undefined;
  show?.call(popup, { source });
}

export function TimelineTooltip({ id, anchor, children, testId }: {
  id: string; anchor: HTMLElement; children: ReactNode; testId?: string;
}) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    showTimelinePopover(popup.current!, anchor);
  }, [anchor]);

  return createPortal(
    <div ref={popup} id={id} role="tooltip" popover="manual"
      className="vt-ui-popover vt-timeline-popover" data-testid={testId}>
      {children}
    </div>, document.body,
  );
}

export function BucketPopover({ id, anchor, bucket, timezone, relations }: {
  id: string; anchor: HTMLElement; bucket: HistogramBucket; timezone: string; relations: Record<string, Relation>;
}) {
  const from = bucket.firstEventTs === null ? t.emptyBucket : formatCaseTime(bucket.firstEventTs, timezone);
  const to = bucket.lastEventTs === null ? from : formatCaseTime(bucket.lastEventTs, timezone);
  return (
    <TimelineTooltip id={id} anchor={anchor} testId="timeline-bucket-popover">
      <div className="vt-timeline-popover-date">{from === to ? from : `${from} — ${to}`}</div>
      <div className="vt-timeline-popover-signals">
        <span>{t.added(bucket.count)}</span>
        <span>{t.expired(bucket.expiredCount)}</span>
        {bucket.hasT1Source && <span><i className="vt-timeline-t1" aria-hidden />{t.tierOne}</span>}
        {bucket.hasOpenConflict && <span><i className="vt-timeline-conflict" aria-hidden />{zhCN.review.kinds.conflict}</span>}
        {bucket.hasTimelineProposal && <span>
          <i className="vt-timeline-timeline_proposal" aria-hidden />{zhCN.review.kinds.timeline_proposal}
        </span>}
      </div>
      {bucket.relationIds.slice(0, 3).map(id => (
        <div key={id} className="vt-timeline-ellipsis">
          {relations[id]?.statement || relations[id]?.predicate}
          {bucket.fallbackRelationIds.includes(id) && ` · ${t.fallbackReferenceStart}`}
        </div>
      ))}
    </TimelineTooltip>
  );
}
