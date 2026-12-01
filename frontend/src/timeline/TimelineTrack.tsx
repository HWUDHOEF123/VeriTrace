import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { TimelineHistogram } from '../engine/time/histogram';
import { formatCaseTime, stepCalendarBoundary } from '../engine/time/format';
import type { TimeSpan } from '../engine/time/span';
import { timelineStep } from '../engine/time/transitions';
import { canvasTools, zhCN } from '../i18n/zh-CN';
import { TimelineTooltip } from './BucketPopover';
import type { useScrubController } from './useScrubController';
import type { TimelineModel } from './useTimelineModel';

const t = zhCN.timeline;

type BucketHover = { index: number; anchor: HTMLElement };

export function useBucketHover(caseId: string | undefined, expanded: boolean, timelineRange: TimeSpan | null) {
  const [hover, setHover] = useState<BucketHover | null>(null);
  useLayoutEffect(() => setHover(null), [caseId, expanded, timelineRange]);

  useEffect(() => {
    if (hover === null) return;
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setHover(null);
    };
    window.addEventListener('keydown', dismissOnEscape, true);
    return () => window.removeEventListener('keydown', dismissOnEscape, true);
  }, [hover]);

  return { hover, setHover };
}

export function TimelineTrack({ model, histogram, hover, setHover, tooltipId, jumpTo, slider }: {
  model: Pick<TimelineModel,
    'bucketLabels' | 'clampedSliderTs' | 'compressedGaps' | 'densitySegments' | 'effectiveTs' |
    'offscreen' | 'position' | 'milestones' | 'signalsByBucket' | 'timelineTicks'>;
  histogram: TimelineHistogram;
  hover: BucketHover | null;
  setHover: (hover: BucketHover | null) => void;
  tooltipId: string;
  jumpTo: (ts: number) => void;
  slider: ReactNode;
}) {
  const { bucketLabels, clampedSliderTs, compressedGaps, densitySegments, effectiveTs, offscreen,
    position, signalsByBucket, timelineTicks } = model;

  return (
    <div className="vt-timeline-track">
      <SignalLane model={model} histogram={histogram} jumpTo={jumpTo} />
      <div data-testid="timeline-histogram" className="vt-timeline-histogram" role="group"
        aria-label={`${canvasTools.timeline} · ${zhCN.relation.label}`}>
        {histogram.buckets.map((bucket, idx) => {
          const { solid, hatched } = densitySegments[idx];
          const signals = signalsByBucket.get(idx) ?? [];
          const signalLabels = signals.map(({ kind, count, relation_count }) => t.milestones[kind](count, relation_count));
          const { firstEventTs } = bucket;
          return <button key={idx} type="button"
            className="vt-timeline-bucket"
            data-testid={`histogram-bucket-${idx}`}
            data-past={bucket.latestEventTs !== null && bucket.latestEventTs <= effectiveTs}
            disabled={firstEventTs === null}
            aria-label={bucketLabels?.[idx]}
            aria-description={signalLabels.join(' · ') || undefined}
            aria-describedby={hover?.index === idx ? tooltipId : undefined}
            onClick={() => { if (firstEventTs !== null) jumpTo(firstEventTs); }}
            onPointerEnter={event => setHover({ index: idx, anchor: event.currentTarget })}
            onPointerLeave={() => setHover(null)}
            onFocus={event => setHover({ index: idx, anchor: event.currentTarget })}
            onBlur={() => setHover(null)}>
            <span className="vt-timeline-density-stack" aria-hidden="true">
              {hatched > 0 && <span className="vt-timeline-density-fallback" data-testid={`histogram-fallback-${idx}`}
                style={{ height: Math.max(3, hatched * 28) }} />}
              <span className="vt-timeline-density" style={{
                height: solid > 0 ? Math.max(4, solid * 28) : hatched > 0 ? 0 : 2,
              }} />
            </span>
          </button>;
        })}
        {!offscreen && <span className="vt-timeline-needle" style={{ left: `${position(clampedSliderTs)}%` }} aria-hidden="true" />}
      </div>

      {slider}

      <CalendarTicks ticks={timelineTicks} compressedGaps={compressedGaps} />
    </div>
  );
}

function useTrackWidth() {
  const track = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  useLayoutEffect(() => {
    const node = track.current!;
    const measure = () => { if (node.clientWidth) setWidth(node.clientWidth); };
    measure();
    if (!node.clientWidth || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { track, width };
}

function SignalLane({ model, histogram, jumpTo }: {
  model: Pick<TimelineModel, 'milestones' | 'position' | 'signalsByBucket'>;
  histogram: TimelineHistogram;
  jumpTo: (ts: number) => void;
}) {
  const { track, width } = useTrackWidth();
  const [tooltipAnchor, setTooltipAnchor] = useState<HTMLButtonElement | null>(null);
  const tooltipId = useId();
  const visible = [...model.signalsByBucket.values()].flat().sort((a, b) => a.ts - b.ts);
  const spacing = Math.min(15, width / Math.max(1, visible.length));
  let next = spacing / 2;

  return (
    <div ref={track} className="vt-timeline-signal-lane" data-testid="timeline-signal-lane"
      role="group" aria-label={t.milestonesLabel}
      onKeyDown={event => {
        if (event.key === 'Escape' && tooltipAnchor) {
          event.preventDefault();
          event.stopPropagation();
          setTooltipAnchor(null);
        }
      }}>
      {visible.map(({ ts, kind, count, relation_count }, index) => {
        // Give nearby signals separate targets while staying as close to their times as possible.
        const left = Math.min(width - spacing * (visible.length - index - 0.5),
          Math.max(next, model.position(ts) * width / 100));
        next = left + spacing;
        const label = t.milestones[kind](count, relation_count);
        const active = tooltipAnchor?.dataset.milestone === `${kind}-${ts}`;
        return <button key={`${kind}-${ts}`} type="button" className="vt-timeline-signal"
          data-milestone={`${kind}-${ts}`} data-kind={kind} style={{ left }}
          aria-label={label} aria-describedby={active ? tooltipId : undefined} onClick={() => jumpTo(ts)}
          onPointerEnter={event => setTooltipAnchor(event.currentTarget)}
          onPointerLeave={event => {
            if (document.activeElement !== event.currentTarget) setTooltipAnchor(null);
          }}
          onFocus={event => setTooltipAnchor(event.currentTarget)} onBlur={() => setTooltipAnchor(null)}>
          <i aria-hidden="true" className={`vt-timeline-${kind}`} />
          {active && tooltipAnchor && <TimelineTooltip id={tooltipId} anchor={tooltipAnchor}>{label}</TimelineTooltip>}
        </button>;
      })}
      {!model.milestones.length && histogram.buckets.map((bucket, idx) => (bucket.hasT1Source || bucket.hasOpenConflict) &&
        <span key={idx} className="vt-timeline-legacy-signals" aria-hidden="true"
          style={{ left: `${(idx + 0.5) * 100 / histogram.buckets.length}%` }}>
          {bucket.hasT1Source && <i className="vt-timeline-t1" data-testid={`histogram-t1-${idx}`} />}
          {bucket.hasOpenConflict && <i className="vt-timeline-conflict" data-testid={`histogram-conflict-${idx}`} />}
        </span>)}
    </div>
  );
}

function CalendarTicks({ ticks, compressedGaps }: {
  ticks: TimelineModel['timelineTicks']; compressedGaps: number[];
}) {
  const { track, width } = useTrackWidth();

  const lastIndex = ticks.length - 1;
  const labelWidth = (label: string) => label.length * 6 + 4;
  const lastLeft = width - labelWidth(ticks[lastIndex].label);
  let previousRight = labelWidth(ticks[0].label);
  const visible = ticks.map((tick, index) => {
    if (index === 0 || index === lastIndex) return true;
    if (width < 245 || (width < 390 && index % 2 === 1)) return false;
    const half = labelWidth(tick.label) / 2;
    const center = tick.progress * width;
    if (center - half < previousRight || center + half > lastLeft) return false;
    previousRight = center + half;
    return true;
  });

  return <div ref={track} data-testid="timeline-ticks" className="vt-timeline-ticks">
    {ticks.map((tick, index) => visible[index] && <time key={tick.ts} data-testid={`timeline-tick-${index}`}
      data-ts={tick.ts} style={{ left: `${tick.progress * 100}%` }}>{tick.label}</time>)}
    {compressedGaps.map(progress => <i key={progress} title={t.compressedGap} aria-label={t.compressedGap}
      style={{ left: `${progress * 100}%` }}>⫽</i>)}
  </div>;
}

export function TimelineSlider({ model, scrub, inPreview, setIsPlaying, setHover, jumpTo }: {
  model: Pick<TimelineModel, 'activeSpan' | 'caseTimezone' | 'clampedSliderTs' | 'granularity' | 'hasSpan' | 'scale'
    | 'scopedEvents' | 'sliderValue' | 'spanMs' | 'timelineRange'>;
  scrub: Pick<ReturnType<typeof useScrubController>, 'flushScrubUpdate' | 'scheduleScrubUpdate' | 'startScrub'>;
  inPreview: boolean;
  setIsPlaying: (playing: boolean) => void;
  setHover: (hover: BucketHover | null) => void;
  jumpTo: (ts: number, source?: 'keyboard') => void;
}) {
  const { activeSpan, caseTimezone, clampedSliderTs, granularity, hasSpan, scale, scopedEvents,
    sliderValue, spanMs, timelineRange } = model;
  const { flushScrubUpdate, scheduleScrubUpdate, startScrub } = scrub;

  return (
    <input key={inPreview ? 'preview' : 'work'} data-testid="timeline-slider" type="range" className="vt-timeline-slider"
      aria-label={t.sliderPosition} aria-valuetext={formatCaseTime(clampedSliderTs, caseTimezone)}
      min={activeSpan.minTs} max={activeSpan.maxTs} step={1} disabled={!hasSpan} value={sliderValue}
      onChange={event => {
        const nextValue = event.target.valueAsNumber;
        if (Number.isFinite(nextValue)) {
          const nextTs = scale.isNonlinear && hasSpan
            ? Math.round(scale.timeAt((nextValue - activeSpan.minTs) / spanMs))
            : nextValue;
          setIsPlaying(false);
          scheduleScrubUpdate(nextTs);
        }
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        setHover(null);
        startScrub();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerUp={flushScrubUpdate} onPointerCancel={flushScrubUpdate} onLostPointerCapture={flushScrubUpdate}
      onKeyDown={event => {
        let nextTs: number | undefined;
        let steps = 0;
        switch (event.key) {
          case 'ArrowRight':
          case 'ArrowUp':
            steps = 1;
            break;
          case 'ArrowLeft':
          case 'ArrowDown':
            steps = -1;
            break;
          case 'PageUp':
            steps = 5;
            break;
          case 'PageDown':
            steps = -5;
            break;
          case 'Home':
            nextTs = activeSpan.minTs;
            break;
          case 'End':
            nextTs = activeSpan.maxTs;
            break;
          default:
            return;
        }
        if (steps !== 0) {
          if (event.shiftKey && Math.abs(steps) === 1) {
            nextTs = stepCalendarBoundary(clampedSliderTs, caseTimezone, granularity, steps > 0 ? 1 : -1);
          } else {
            nextTs = timelineStep(scopedEvents, clampedSliderTs, steps, timelineRange ?? undefined);
          }
        }
        event.preventDefault();
        if (nextTs !== undefined && activeSpan.minTs <= nextTs && nextTs <= activeSpan.maxTs) {
          jumpTo(nextTs, steps !== 0 ? 'keyboard' : undefined);
        }
      }}
      onBlur={flushScrubUpdate} />
  );
}
