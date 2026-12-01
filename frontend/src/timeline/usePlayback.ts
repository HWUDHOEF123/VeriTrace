import { useEffect } from 'react';
import type { TimelineScale } from '../engine/time/scale';
import type { TimeSpan } from '../engine/time/span';
import { useWorkbenchStore } from '../store/workbenchStore';

const PLAYBACK_DURATION_MS = 8000;

export function usePlayback(
  isPlaying: boolean, caseId: string | undefined, scale: TimelineScale, activeSpan: TimeSpan,
  commitAsOf: (ts: number) => void, setIsPlaying: (playing: boolean) => void,
) {
  // Playback loop via requestAnimationFrame (zero server calls)
  useEffect(() => {
    if (!isPlaying || !caseId) return;
    if (activeSpan.maxTs <= activeSpan.minTs) {
      setIsPlaying(false);
      return;
    }

    let cursor = useWorkbenchStore.getState().asOfTs ?? activeSpan.maxTs;
    if (cursor < activeSpan.minTs || cursor >= activeSpan.maxTs) {
      cursor = activeSpan.minTs;
      commitAsOf(cursor);
    }

    const initialProgress = scale.progressAt(cursor);
    const startTime = performance.now();
    let frame = requestAnimationFrame(tick);

    function tick(now: number) {
      const state = useWorkbenchStore.getState();
      if (!state.isPlaying || state.snapshot?.case.id !== caseId) return;
      const progress = Math.min(1, initialProgress + Math.max(0, now - startTime) / PLAYBACK_DURATION_MS);
      if (progress >= 1) {
        commitAsOf(activeSpan.maxTs);
        setIsPlaying(false);
        return;
      }
      // A rounded timestamp can hit the end before playback has finished on a short span.
      const ts = Math.min(activeSpan.maxTs - 1, Math.round(scale.timeAt(progress)));
      if (ts !== state.asOfTs) commitAsOf(ts);
      frame = requestAnimationFrame(tick);
    }

    return () => cancelAnimationFrame(frame);
  }, [isPlaying, caseId, scale, activeSpan, commitAsOf, setIsPlaying]);
}
