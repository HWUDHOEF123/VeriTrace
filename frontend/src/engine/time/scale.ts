import { upperBound } from './transitions';

export type TimelineScaleMode = 'event' | 'linear';

export interface TimelineScale {
  mode: TimelineScaleMode;
  isNonlinear: boolean;
  timeAt: (progress: number) => number;
  progressAt: (ts: number) => number;
}

/** Blend elapsed time with event-index progress and interpolate the same knots in reverse. [F3] */
export function buildPlaybackCurve(eventTimestamps: readonly number[], minTs: number, maxTs: number) {
  const span = maxTs - minTs;
  if (span <= 0) return { timeAt: () => minTs, progressAt: () => 0 };
  const events = [...new Set(eventTimestamps.filter(ts => ts >= minTs && ts <= maxTs))].sort((a, b) => a - b);
  const knots = events.length < 2 ? [minTs, maxTs] :
    [minTs, ...events.filter(ts => ts > minTs && ts < maxTs), maxTs];
  const stops = knots.map((ts, i) => ({
    ts,
    progress: 0.7 * (i / (knots.length - 1)) + 0.3 * ((ts - minTs) / span),
  }));
  const interpolate = (value: number, from: 'ts' | 'progress', to: 'ts' | 'progress') => {
    const next = upperBound(stops, value, stop => stop[from]);
    if (next === 0) return stops[0][to];
    if (next === stops.length) return stops[next - 1][to];
    const before = stops[next - 1];
    const after = stops[next];
    return before[to] + (after[to] - before[to]) * ((value - before[from]) / (after[from] - before[from]));
  };
  return { timeAt: (progress: number) => interpolate(progress, 'progress', 'ts'),
    progressAt: (ts: number) => interpolate(ts, 'ts', 'progress') };
}

export function buildTimelineScale(
  mode: TimelineScaleMode, eventTimestamps: readonly number[], minTs: number, maxTs: number,
): TimelineScale {
  const span = maxTs - minTs;
  if (span <= 0) return { mode, isNonlinear: false, timeAt: () => minTs, progressAt: () => 0 };

  if (mode === 'event' && eventTimestamps.some(ts => ts > minTs && ts < maxTs)) {
    // Count the viewport bounds so a lone interior event still anchors the scale. [F3]
    return { mode, isNonlinear: true, ...buildPlaybackCurve([minTs, ...eventTimestamps, maxTs], minTs, maxTs) };
  }
  const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
  return { mode, isNonlinear: false, timeAt: progress => minTs + clamp01(progress) * span,
    progressAt: ts => clamp01((ts - minTs) / span) };
}
