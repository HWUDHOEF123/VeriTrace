import { formatCaseTime } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import type { TimelineModel } from './useTimelineModel';

const t = zhCN.timeline;

export function LifespanRow({ lifespan, lifespanStyle, caseTimezone, jumpTo }: {
  lifespan: NonNullable<TimelineModel['lifespan']>;
  lifespanStyle: TimelineModel['lifespanStyle'];
  caseTimezone: string;
  jumpTo: (ts: number) => void;
}) {
  const startLabel = formatCaseTime(lifespan.startTs, caseTimezone, {
    inferred: lifespan.inferredStart,
    fallbackReferenceStart: lifespan.kind === 'relation' && lifespan.fallbackReferenceStart,
  });
  const endLabel = lifespan.openEnded ? zhCN.relation.ongoing : formatCaseTime(lifespan.endTs, caseTimezone);
  return (
    <div className="vt-timeline-lifespan-row">
      <button type="button" data-testid="timeline-lifespan" className="vt-timeline-lifespan"
        title={`${t.jumpToStart} · ${startLabel} → ${endLabel}`}
        onClick={() => jumpTo(lifespan.startTs)}>
        {lifespanStyle && <span className="vt-timeline-lifespan-fill" data-open-ended={lifespan.openEnded}
          style={lifespanStyle} aria-hidden="true" />}
        {lifespan.kind === 'entity' && lifespan.markerPositions.map((position, index) =>
          <span key={index} className="vt-timeline-lifespan-marker" aria-hidden="true"
            style={{ left: `${position}%` }} />)}
        <span className="vt-timeline-ellipsis">
          {lifespan.kind === 'entity' && `${t.observedActivity} · `}{lifespan.label}
        </span>
      </button>
    </div>
  );
}
