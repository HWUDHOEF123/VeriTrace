import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CaseInfo } from '../api/types';
import { Button } from '../components/ui';
import { CaseDate, dateInput, readDate } from '../components/CaseDate';
import type { TimeSpan, TimelineRange } from '../engine/temporal';
import { zhCN } from '../i18n/zh-CN';
import { showTimelinePopover } from './BucketPopover';

const t = zhCN.timeline;

const rangePresets = [
  { label: t.rangePresets.day, days: 1, months: 0 },
  { label: t.rangePresets.week, days: 7, months: 0 },
  { label: t.rangePresets.month, days: 0, months: 1 },
  { label: t.rangePresets.quarter, days: 0, months: 3 },
  { label: t.rangePresets.year, days: 0, months: 12 },
];

function presetRangeEnd(startTs: number, info: CaseInfo, days: number, months: number, maxTs: number) {
  const target = new Date(dateInput(startTs, info) + ':00Z');
  const localStart = target.getTime();
  const day = target.getUTCDate();
  target.setUTCMonth(target.getUTCMonth() + months + 1, 0);
  target.setUTCDate(Math.min(day, target.getUTCDate()) + days);
  if (target.getUTCFullYear() > 9999) return maxTs;
  // A spring-forward gap can skip the target clock time. Advance by the calendar duration in that case.
  const targetTs = readDate(target.toISOString().slice(0, 16), info) ?? startTs + target.getTime() - localStart;
  return Math.min(maxTs, targetTs);
}

export function RangePopover({ id, anchor, info, span, timelineRange, effectiveTs, onApply, onReset, onClose }: {
  id: string;
  anchor: HTMLButtonElement;
  info: CaseInfo;
  span: TimeSpan;
  timelineRange: TimelineRange | null;
  effectiveTs: number;
  onApply: (range: TimelineRange) => void;
  onReset: () => void;
  onClose: () => void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const activeSpan = timelineRange ?? span;
  const appliedStartsOnly = timelineRange?.startsOnly ?? false;
  const [startTs, setStartTs] = useState(activeSpan.minTs);
  const [endTs, setEndTs] = useState(activeSpan.maxTs);
  const [startsOnly, setStartsOnly] = useState(appliedStartsOnly);

  useLayoutEffect(() => {
    setStartTs(activeSpan.minTs);
    setEndTs(activeSpan.maxTs);
    setStartsOnly(appliedStartsOnly);
  }, [activeSpan.minTs, activeSpan.maxTs, appliedStartsOnly]);

  const start = dateInput(startTs, info);
  const clamp = (ts: number) => Math.max(span.minTs, Math.min(span.maxTs, ts));
  const range = { minTs: clamp(startTs), maxTs: clamp(endTs) };
  const currentEnd = clamp(effectiveTs);
  const rangeError = startTs >= endTs ? t.invalidRange
    : range.minTs >= range.maxTs ? t.outOfCaseSpan : null;

  useLayoutEffect(() => {
    const element = popup.current!;
    showTimelinePopover(element, anchor);
    function dismissOutside(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Node && !anchor.contains(target) && !element.contains(target)) onClose();
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [anchor, onClose]);

  useLayoutEffect(() => {
    popup.current?.focus({ preventScroll: true });
  }, []);

  const close = () => {
    onClose();
    anchor.focus({ preventScroll: true });
  };

  return createPortal(
    <div ref={popup} id={id} role="dialog" aria-label={t.timeRange} tabIndex={-1} popover="manual"
      className="vt-ui-popover vt-timeline-range-popover"
      data-testid="timeline-range-popover" onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
      <CaseDate info={info} label={t.rangeStart} value={start} commitOnDismiss
        change={value => setStartTs(readDate(value, info) ?? startTs)} />
      <CaseDate info={info} label={t.rangeEnd} value={dateInput(endTs, info)} commitOnDismiss
        quickJump={{ label: t.jumpToStartMonth, value: start }}
        change={value => setEndTs(readDate(value, info) ?? endTs)} />
      <div className="vt-timeline-range-presets" data-testid="timeline-range-presets">
        {rangePresets.map(({ label, days, months }) => (
          <Button key={label} size="sm" disabled={startTs >= span.maxTs}
            onClick={() => setEndTs(presetRangeEnd(startTs, info, days, months, span.maxTs))}>{label}</Button>
        ))}
        <Button size="sm" disabled={currentEnd <= startTs}
          onClick={() => setEndTs(currentEnd)}>{t.rangeUntilCurrent}</Button>
      </div>
      <label className="flex items-center gap-1.5">
        <input type="checkbox" checked={startsOnly} onChange={event => setStartsOnly(event.target.checked)} />
        {t.rangeStartsOnly}
      </label>
      {rangeError && <span role="alert">{rangeError}</span>}
      <footer>
        <Button size="sm" disabled={!timelineRange} onClick={() => { onReset(); close(); }}>{t.resetRange}</Button>
        <Button size="sm" variant="primary" disabled={rangeError !== null} onClick={() => {
          if (rangeError) return;
          onApply({ ...range, ...(startsOnly && { startsOnly }) });
          close();
        }}>{t.applyRange}</Button>
      </footer>
    </div>,
    document.body,
  );
}
