import type { ReactNode, Ref } from 'react';
import type { TimelineModel } from './useTimelineModel';

export function MiniTrack({ model, miniNeedle, slider }: {
  model: Pick<TimelineModel, 'clampedSliderTs' | 'effectiveTs' | 'histogram' | 'density' | 'hasRange' | 'lifespanStyle' | 'offscreen' | 'position'>;
  miniNeedle: Ref<HTMLSpanElement>;
  slider: ReactNode;
}) {
  const { clampedSliderTs, effectiveTs, histogram, density, hasRange, lifespanStyle, offscreen, position } = model;

  return (
    <div data-testid="timeline-mini-track" className="vt-timeline-mini-track" data-range-active={hasRange}>
      <div className="vt-timeline-mini-density" aria-hidden="true">
        {density.map((ratio, index) => (
          <span className="vt-timeline-mini-bar" key={index}
            data-past={(histogram?.buckets[index].latestEventTs ?? Infinity) <= effectiveTs}
            style={{ height: Math.max(2, ratio * 11) }} />
        ))}
        {lifespanStyle && <span className="vt-timeline-mini-lifespan" style={lifespanStyle} />}
        <span className="vt-timeline-needle" ref={miniNeedle} data-offscreen={offscreen}
          style={{ left: `${position(clampedSliderTs)}%` }} />
      </div>
      {slider}
    </div>
  );
}
