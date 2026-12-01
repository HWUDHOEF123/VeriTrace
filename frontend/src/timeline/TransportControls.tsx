import { ChevronLeft, ChevronRight, Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import { IconButton } from '../components/ui';
import { timelineStep } from '../engine/time/transitions';
import { zhCN } from '../i18n/zh-CN';
import type { TimelineModel } from './useTimelineModel';

const t = zhCN.timeline;

export function TransportControls({ model, isPlaying, setIsPlaying, jumpTo }: {
  model: Pick<TimelineModel, 'activeSpan' | 'clampedSliderTs' | 'effectiveTs' | 'hasSpan' | 'scopedEvents' | 'timelineRange'>;
  isPlaying: boolean;
  setIsPlaying: (playing: boolean) => void;
  jumpTo: (ts: number) => void;
}) {
  const { activeSpan, clampedSliderTs, effectiveTs, hasSpan, scopedEvents, timelineRange } = model;
  const playbackLabel = isPlaying ? t.pause : t.play;

  const previousTs = timelineStep(scopedEvents, clampedSliderTs, -1, timelineRange ?? undefined);
  const nextTs = timelineStep(scopedEvents, clampedSliderTs, 1, timelineRange ?? undefined);

  return (
    <div className="vt-timeline-transport">
      <div className="vt-timeline-segment">
        <IconButton size="sm" variant="ghost" className="vt-timeline-endpoint" label={t.jumpToRangeStart}
          disabled={!hasSpan || effectiveTs <= activeSpan.minTs}
          onClick={() => jumpTo(activeSpan.minTs)}><SkipBack size={13} /></IconButton>
        <IconButton size="sm" variant="ghost" label={t.stepBack}
          disabled={previousTs === undefined} onClick={() => {
            if (previousTs !== undefined) jumpTo(previousTs);
          }}><ChevronLeft size={14} /></IconButton>
        <IconButton size="sm" variant="primary" className="vt-timeline-play" label={playbackLabel}
          disabled={!hasSpan} onClick={() => setIsPlaying(!isPlaying)}>
          {isPlaying ? <Pause size={13} /> : <Play size={13} />}
        </IconButton>
        <IconButton size="sm" variant="ghost" label={t.stepForward}
          disabled={nextTs === undefined} onClick={() => {
            if (nextTs !== undefined) jumpTo(nextTs);
          }}><ChevronRight size={14} /></IconButton>
        <IconButton size="sm" variant="ghost" className="vt-timeline-endpoint" label={t.jumpToEnd}
          disabled={!hasSpan || effectiveTs >= activeSpan.maxTs}
          onClick={() => jumpTo(activeSpan.maxTs)}><SkipForward size={13} /></IconButton>
      </div>
    </div>
  );
}
