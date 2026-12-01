import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useWorkbenchStore } from '../store/workbenchStore';

export function useScrubController(
  caseId: string | undefined, inPreview: boolean, expanded: boolean, setIsPlaying: (playing: boolean) => void,
) {
  const setIsScrubbing = useWorkbenchStore((s) => s.setIsScrubbing);
  const [scrubPreviewTs, setScrubPreviewTs] = useState<number | null>(null);
  const miniNeedle = useRef<HTMLSpanElement>(null);
  const localTimeWrite = useRef(false);
  const commitAsOf = useCallback((ts: number) => {
    localTimeWrite.current = true;
    useWorkbenchStore.getState().setAsOfTs(ts);
    localTimeWrite.current = false;
  }, []);
  const jumpAsOf = useCallback((ts: number, source?: 'keyboard') => {
    localTimeWrite.current = true;
    useWorkbenchStore.getState().jumpToAsOfTs(ts, source);
    localTimeWrite.current = false;
  }, []);
  const scrubRafRef = useRef<number | null>(null);
  const scrubGestureRef = useRef(false);
  const pendingScrubTsRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    setScrubPreviewTs(null);
    pendingScrubTsRef.current = null;
    if (scrubRafRef.current !== null) {
      cancelAnimationFrame(scrubRafRef.current);
      scrubRafRef.current = null;
    }
    if (scrubGestureRef.current) {
      scrubGestureRef.current = false;
      setIsScrubbing(false);
    }
  }, [caseId, inPreview, setIsScrubbing]);

  useEffect(() => {
    return () => {
      if (scrubRafRef.current !== null) {
        cancelAnimationFrame(scrubRafRef.current);
      }
      if (scrubGestureRef.current) setIsScrubbing(false);
    };
  }, [setIsScrubbing]);

  const scheduleScrubUpdate = useCallback(
    (nextTs: number) => {
      setScrubPreviewTs(nextTs);
      pendingScrubTsRef.current = nextTs;
      if (scrubRafRef.current !== null) return;
      scrubRafRef.current = requestAnimationFrame(() => {
        scrubRafRef.current = null;
        const target = pendingScrubTsRef.current;
        pendingScrubTsRef.current = null;
        setScrubPreviewTs(null);
        if (target !== null) {
          if (scrubGestureRef.current) commitAsOf(target);
          else jumpAsOf(target);
        }
      });
    },
    [commitAsOf, jumpAsOf],
  );

  const startScrub = () => {
    if (scrubGestureRef.current) return;
    scrubGestureRef.current = true;
    setIsScrubbing(true);
    setIsPlaying(false);
  };

  const flushScrubUpdate = useCallback(() => {
    if (scrubRafRef.current !== null) {
      cancelAnimationFrame(scrubRafRef.current);
      scrubRafRef.current = null;
    }
    const target = pendingScrubTsRef.current;
    pendingScrubTsRef.current = null;
    setScrubPreviewTs(null);
    if (scrubGestureRef.current) {
      scrubGestureRef.current = false;
      localTimeWrite.current = true;
      setIsScrubbing(false, target ?? undefined);
      localTimeWrite.current = false;
    } else if (target !== null) {
      jumpAsOf(target);
    }
  }, [jumpAsOf, setIsScrubbing]);

  useEffect(() => {
    const onPageHide = () => {
      flushScrubUpdate();
      useWorkbenchStore.getState().persistTimelineCursor();
    };
    window.addEventListener('blur', flushScrubUpdate);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('blur', flushScrubUpdate);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [flushScrubUpdate]);

  useLayoutEffect(() => {
    if (scrubGestureRef.current || pendingScrubTsRef.current !== null) flushScrubUpdate();
  }, [expanded, flushScrubUpdate]);

  useLayoutEffect(() => {
    if (expanded) return;
    let pulse: Animation | undefined;
    const unsubscribe = useWorkbenchStore.subscribe((state, previous) => {
      if (localTimeWrite.current || state.asOfTs === previous.asOfTs || state.snapshot !== previous.snapshot ||
          state.isPlaying || state.isScrubbing || state.isPreview !== previous.isPreview ||
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      pulse?.cancel();
      pulse = miniNeedle.current?.animate?.([
        { boxShadow: '0 0 0 4px var(--vt-accent-soft)' },
        { boxShadow: '0 0 0 0 transparent' },
      ], { duration: 600, easing: 'ease-out' });
    });
    return () => { unsubscribe(); pulse?.cancel(); };
  }, [expanded]);

  return { scrubPreviewTs, miniNeedle, commitAsOf, jumpAsOf, scheduleScrubUpdate, startScrub, flushScrubUpdate };
}
