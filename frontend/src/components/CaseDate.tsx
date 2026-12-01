import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarClock, CircleHelp } from 'lucide-react';
import type { CaseInfo } from '../api/types';
import { formatCaseLocalDateTimeInput, parseAsOfInput } from '../engine/temporal';
import { intake } from '../i18n/zh-CN/source-import';
import { SourceCalendar } from '../panels/SourceCalendar';
import '../panels/source-import.css';

function DateHelp() {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLSpanElement>(null);
  const id = useId();
  const host = anchor && (anchor.closest('[role=dialog], [data-workbench-theme]') ?? document.body);

  useLayoutEffect(() => {
    const popup = panel.current;
    if (!anchor || !host || !popup) return;
    const position = () => {
      const edge = 8;
      const gap = 6;
      const trigger = anchor.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = popup;
      const viewport = document.documentElement;
      const below = viewport.clientHeight - trigger.bottom;
      const top = below >= height + gap + edge || below >= trigger.top
        ? trigger.bottom + gap : trigger.top - gap - height;
      popup.style.left = Math.max(edge, Math.min(trigger.right - width, viewport.clientWidth - width - edge)) + 'px';
      popup.style.top = Math.max(edge, Math.min(top, viewport.clientHeight - height - edge)) + 'px';
    };
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || anchor.contains(target) || popup.contains(target)) return;
      setAnchor(null);
    };
    const dismissWithEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      setAnchor(null);
      anchor.focus({ preventScroll: true });
    };
    position();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(popup);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('pointerdown', dismissOutside, true);
    // Escape belongs to the help even if focus has moved off the trigger.
    document.addEventListener('keydown', dismissWithEscape, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('keydown', dismissWithEscape, true);
    };
  }, [anchor, host]);

  return <>
    <button type="button" className="case-date-help" aria-label={intake.dateHelpLabel}
      aria-expanded={Boolean(host)} aria-controls={host ? id : undefined} aria-describedby={host ? id : undefined}
      onBlur={e => {
        if (e.relatedTarget && !panel.current?.contains(e.relatedTarget)) setAnchor(null);
      }}
      onClick={e => {
        e.currentTarget.focus({ preventScroll: true });
        setAnchor(anchor ? null : e.currentTarget);
      }}>
      <CircleHelp size={14} aria-hidden /></button>
    {host && createPortal(<span ref={panel} id={id} className="case-date-explanation">{intake.dateHelp}</span>, host)}
  </>;
}

export function dateInput(ts: number, info: CaseInfo) {
  return formatCaseLocalDateTimeInput(ts, info.timezone);
}
export function readDate(value: string, info: CaseInfo) {
  const ts = parseAsOfInput(value, info.timezone);
  return ts !== null && ts >= -62135596800000 && ts <= 253402300799999 ? ts : null;
}
interface CaseDateProps {
  info: CaseInfo; value: string; change: (value: string) => void; label?: string; help?: boolean;
  commitOnDismiss?: boolean;
  quickJump?: { label: string; value: string };
}

export function CaseDate({
  info, value, change, label = intake.date(info.timezone), help = false, commitOnDismiss, quickJump,
}: CaseDateProps) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const labelId = useId();
  const appliedId = useId();
  const popupId = useId();
  const host = anchor && (anchor.closest('[role=dialog], [data-workbench-theme]') ?? document.body);
  const close = useCallback((restoreFocus = true) => {
    setAnchor(null);
    if (restoreFocus) anchor?.focus({ preventScroll: true });
  }, [anchor]);

  return <>
    <div className="case-date" role="group" aria-labelledby={labelId}>
      <div className={help ? 'case-date-help-row' : undefined}>
        <span id={labelId}>{label}</span>
        {help && <><span aria-hidden className="si-required-mark">*</span><DateHelp /></>}
      </div>
      <button type="button" className="si-date-trigger" aria-haspopup="dialog"
        aria-expanded={Boolean(host)} aria-controls={host ? popupId : undefined}
        aria-labelledby={labelId} aria-describedby={appliedId}
        onClick={e => { if (anchor) close(); else setAnchor(e.currentTarget); }}>
        <CalendarClock size={15} aria-hidden="true" />
        <span id={appliedId}>{value.replace('T', ' ')}</span>
      </button>
    </div>
    {host && anchor && createPortal(
      <SourceCalendar id={popupId} labelId={labelId} anchor={anchor} value={value}
        isValid={draft => readDate(draft, info) !== null} onClose={close} commitOnDismiss={commitOnDismiss}
        quickJump={quickJump}
        onConfirm={(draft, restoreFocus) => { if (draft !== value) change(draft); close(restoreFocus); }} />,
      host,
    )}
  </>;
}
