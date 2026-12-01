import { useCallback, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronUp, Ellipsis, RotateCcw, SkipForward, SlidersHorizontal, Sparkles } from 'lucide-react';
import { Badge, Button, IconButton, Kbd, Popover, SegmentedControl } from '../components/ui';
import { formatCaseTime } from '../engine/time/format';
import type { TimelineScaleMode } from '../engine/time/scale';
import type { TimelineRange } from '../engine/time/span';
import { canvasTools, zhCN } from '../i18n/zh-CN';
import { clampCursor, selectNewerRelationCounts } from '../store/selectors/timeline';
import { useWorkbenchStore } from '../store/workbenchStore';
import { AsOfField } from './AsOfField';
import { BucketPopover } from './BucketPopover';
import { LifespanRow } from './LifespanRow';
import { MiniTrack } from './MiniTrack';
import { RangePopover } from './RangePopover';
import { TimelineFooter } from './TimelineFooter';
import { TimelineSlider, TimelineTrack, useBucketHover } from './TimelineTrack';
import { TransportControls } from './TransportControls';
import { usePlayback } from './usePlayback';
import { useScrubController } from './useScrubController';
import { centeredSpan, containsTime, useTimelineModel } from './useTimelineModel';
import './timeline.css';

const t = zhCN.timeline;

export function TimelineConsole({ expanded, inPreview = false, onToggle }: {
  expanded: boolean;
  inPreview?: boolean;
  onToggle?: () => void;
}) {
  const snapshot = useWorkbenchStore((s) => s.snapshot);
  const setTimelineRange = useWorkbenchStore((s) => s.setTimelineRange);
  const isPlaying = useWorkbenchStore((s) => s.isPlaying);
  const isPathSettling = useWorkbenchStore((s) => s.isScrubbing && s.pathQuery !== null);
  const { newerRelationCount, outOfRangeNewerRelationCount } = useWorkbenchStore(selectNewerRelationCounts);
  const workbenchStyle = useWorkbenchStore((s) => s.workbenchStyle);
  const setIsPlaying = useWorkbenchStore((s) => s.setIsPlaying);
  const relationIndex = useWorkbenchStore((s) => s.relationsById);
  const [scaleMode, setScaleMode] = useState<TimelineScaleMode>('event');
  const [widthClass, setWidthClass] = useState<'full' | 'compact' | 'short'>('full');
  const compact = widthClass !== 'full';
  const consoleRef = useRef<HTMLElement>(null);
  const [rangeAnchor, setRangeAnchor] = useState<HTMLButtonElement | null>(null);
  const rangeTrigger = useRef<HTMLButtonElement>(null);
  const tooltipId = useId();
  const rangeDialogId = useId();
  const drawerId = useId();
  const rangeOpen = rangeAnchor !== null;
  const closeRange = useCallback(() => setRangeAnchor(null), []);

  const caseId = snapshot?.case.id;
  useLayoutEffect(() => setScaleMode('event'), [caseId]);
  const scrub = useScrubController(caseId, inPreview, expanded, setIsPlaying);
  const { scrubPreviewTs, miniNeedle, commitAsOf, jumpAsOf, flushScrubUpdate } = scrub;
  const model = useTimelineModel(snapshot, expanded, scaleMode, scrubPreviewTs);
  const { timelineRange, span, activeSpan, hasRange, scale, histogram, effectiveTs,
    caseTimezone, spanMs, granularity, lifespan, hasSpan, lifespanStyle } = model;
  const playhead = model.position(model.clampedSliderTs);

  useLayoutEffect(closeRange, [caseId, expanded, closeRange]);
  useLayoutEffect(() => {
    const node = consoleRef.current;
    if (!node) return;
    const measure = () => {
      const width = node.clientWidth;
      setWidthClass(width === 0 || width >= 680 ? 'full' : width < 360 ? 'short' : 'compact');
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [caseId]);
  useLayoutEffect(closeRange, [compact, inPreview, closeRange]);
  const { hover, setHover } = useBucketHover(caseId, expanded, timelineRange);
  usePlayback(isPlaying, caseId, scale, activeSpan, commitAsOf, setIsPlaying);

  const recenterRange = (ts: number) => {
    const centered = containsTime(span, ts) ? centeredSpan(spanMs, ts, span) : null;
    return centered && { ...timelineRange, ...centered };
  };
  const jumpTo = (ts: number, source?: 'keyboard') => {
    flushScrubUpdate();
    setHover(null);
    if (hasRange && !containsTime(activeSpan, ts)) {
      setTimelineRange(recenterRange(ts));
    }
    jumpAsOf(ts, source);
  };

  if (!snapshot || !histogram) return null;

  const updateView = (next: TimelineRange | null) => {
    flushScrubUpdate();
    setHover(null);
    setTimelineRange(next);
  };
  const applyRange = (range: TimelineRange) => {
    const next = range.minTs === span.minTs && range.maxTs === span.maxTs ? null : range;
    updateView(next);
    if (!containsTime(range, effectiveTs)) {
      jumpAsOf(clampCursor(effectiveTs, range));
    }
  };
  const slider = <TimelineSlider model={model} scrub={scrub} inPreview={inPreview}
    setIsPlaying={setIsPlaying} setHover={setHover} jumpTo={jumpTo} />;
  const changeScale = (mode: TimelineScaleMode) => {
    flushScrubUpdate();
    setHover(null);
    setScaleMode(mode);
  };
  const showUpdates = newerRelationCount > 0 || outOfRangeNewerRelationCount > 0;
  const updatesLabel = t.newerRelations(newerRelationCount, outOfRangeNewerRelationCount);

  return (
    <section ref={consoleRef} data-testid="timeline-console" data-workbench-style={workbenchStyle}
      data-scale-mode={scaleMode} data-granularity={granularity} aria-label={canvasTools.timeline} className="vt-timeline-console">
      <div className="vt-timeline-controls">
        <TransportControls model={model} isPlaying={isPlaying} setIsPlaying={setIsPlaying} jumpTo={jumpTo} />
        <div className="vt-timeline-date-rail" data-expanded={expanded}
          data-cursor-left={playhead < 50} style={{ '--timeline-playhead': `${playhead}%` } as CSSProperties}>
          {!expanded && <MiniTrack model={model} miniNeedle={miniNeedle} slider={slider} />}
          <AsOfField info={snapshot.case} effectiveTs={effectiveTs} inferred={model.inferredCursor}
            short={widthClass === 'short'} jumpTo={jumpTo} />
          {isPathSettling && <Badge className="vt-timeline-settling" role="status">{t.settling}</Badge>}
        </div>
        {showUpdates && <div data-testid="timeline-newer-relations" className="vt-timeline-update">
          <Badge role="status" title={updatesLabel} className="vt-timeline-update-label">
            <span className="vt-timeline-update-text">{updatesLabel}</span>
            <Sparkles size={12} aria-hidden />
            <span className="vt-timeline-update-count" aria-hidden>{newerRelationCount + outOfRangeNewerRelationCount}</span>
          </Badge>
          {newerRelationCount > 0 && <IconButton size="sm" variant="ghost" label={t.jumpToEnd}
            onClick={() => jumpTo(activeSpan.maxTs)}><SkipForward size={13} aria-hidden /></IconButton>}
        </div>}
        <div className="vt-timeline-actions">
          {compact ? <div className="vt-timeline-more" data-range-active={hasRange}>
            <Popover label={t.more} trigger={<Ellipsis size={15} aria-hidden />}>
              <SegmentedControl label={t.scaleLabel} value={scaleMode} onChange={changeScale} disabled={!hasSpan}
                options={[{ value: 'event', label: t.eventScaleMode }, { value: 'linear', label: t.linearScaleMode }]} />
              <Button size="sm" variant="ghost" disabled={span.maxTs <= span.minTs}
                onClick={event => {
                  const anchor = event.currentTarget.closest('.vt-timeline-more')?.querySelector('button');
                  event.currentTarget.closest<HTMLElement>('.vt-ui-popover')?.hidePopover?.();
                  if (anchor) setRangeAnchor(anchor);
                }}><SlidersHorizontal size={13} aria-hidden />{t.timeRange}</Button>
              {hasRange && <Button size="sm" variant="ghost" onClick={event => {
                event.currentTarget.closest<HTMLElement>('.vt-ui-popover')?.hidePopover?.();
                updateView(null);
              }}><RotateCcw size={13} aria-hidden />{t.resetRange}</Button>}
              <div className="vt-timeline-more-endpoints">
                <Button size="sm" variant="ghost" onClick={() => jumpTo(activeSpan.minTs)}
                  disabled={!hasSpan || effectiveTs <= activeSpan.minTs}>{t.jumpToRangeStart}<Kbd>Home</Kbd></Button>
                <Button size="sm" variant="ghost" onClick={() => jumpTo(activeSpan.maxTs)}
                  disabled={!hasSpan || effectiveTs >= activeSpan.maxTs}>{t.jumpToEnd}<Kbd>End</Kbd></Button>
              </div>
            </Popover>
          </div> : <>
            {hasSpan && <Button size="sm" className="vt-timeline-scale-toggle" data-testid="timeline-scale-toggle"
              aria-pressed={scaleMode === 'event'} data-active={scaleMode === 'event' || undefined}
              title={scaleMode === 'event' ? t.switchToLinearScale : t.switchToEventScale}
              onClick={() => changeScale(scaleMode === 'event' ? 'linear' : 'event')}>
              {scaleMode === 'event' ? t.eventScaleMode : t.linearScaleMode}
            </Button>}
            <Button ref={rangeTrigger} size="sm" className="vt-timeline-range-trigger" data-testid="timeline-range-trigger"
              data-active={hasRange || undefined} aria-label={t.timeRange} title={t.timeRange}
              aria-haspopup="dialog" aria-expanded={rangeOpen} aria-controls={rangeOpen ? rangeDialogId : undefined}
              disabled={span.maxTs <= span.minTs}
              onClick={event => setRangeAnchor(rangeOpen ? null : event.currentTarget)}>
              <SlidersHorizontal size={13} aria-hidden />
              {hasRange && `${formatCaseTime(activeSpan.minTs, caseTimezone)} – ${formatCaseTime(activeSpan.maxTs, caseTimezone)}`}
            </Button>
            {hasRange && <IconButton size="sm" variant="ghost" data-testid="timeline-range-reset" label={t.resetRange}
              onClick={() => {
                updateView(null);
                rangeTrigger.current?.focus({ preventScroll: true });
              }}><RotateCcw size={13} aria-hidden /></IconButton>}
          </>}
          {onToggle && (
            <Button size="sm" variant="ghost" className="vt-timeline-drawer-toggle" data-testid="timeline-drawer-toggle"
              aria-controls={drawerId} aria-expanded={expanded} aria-keyshortcuts="T"
              aria-label={expanded ? canvasTools.collapseTimeline : canvasTools.expandTimeline}
              title={t.toggleShortcut(expanded ? canvasTools.collapseTimeline : canvasTools.expandTimeline)} onClick={onToggle}>
              {expanded ? <ChevronDown size={15} aria-hidden /> : <ChevronUp size={15} aria-hidden />}
            </Button>
          )}
          {rangeOpen && <RangePopover id={rangeDialogId} anchor={rangeAnchor} info={snapshot.case}
            span={span} timelineRange={timelineRange} effectiveTs={effectiveTs} onApply={applyRange}
            onReset={() => updateView(null)} onClose={closeRange} />}
        </div>
      </div>

      <div className="vt-timeline-drawer" id={drawerId} aria-hidden={!expanded} data-has-lifespan={Boolean(lifespan)}>
        {expanded && <>
          <TimelineTrack model={model} histogram={histogram} hover={hover} setHover={setHover}
            tooltipId={tooltipId} jumpTo={jumpTo} slider={slider} />
          {lifespan && <LifespanRow lifespan={lifespan} lifespanStyle={lifespanStyle}
            caseTimezone={caseTimezone} jumpTo={jumpTo} />}
          <TimelineFooter model={model} inPreview={inPreview}
            onLocate={() => updateView(recenterRange(effectiveTs))} />
          {hover && <BucketPopover id={tooltipId} anchor={hover.anchor} bucket={histogram.buckets[hover.index]}
            timezone={caseTimezone} relations={relationIndex} />}
        </>}
      </div>
    </section>
  );
}
