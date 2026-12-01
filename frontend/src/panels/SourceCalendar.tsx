import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '../components/ui';
import { intake } from '../i18n/zh-CN/source-import';

const copy = intake.calendar;
const minYear = 1;
const maxYear = 9999;
const months = Array.from({ length: 12 }, (_, index) => index + 1);
const dayOffsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

function calendarDate(year: number, month: number, day: number) {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

function daysInMonth(year: number, month: number) {
  return calendarDate(year, month + 1, 0).getUTCDate();
}

function timePart(value: string, max: number) {
  const digits = value.normalize('NFKC');
  return /^\d{1,2}$/.test(digits) && Number(digits) <= max ? digits.padStart(2, '0') : null;
}

interface Props {
  id: string;
  labelId: string;
  anchor: HTMLButtonElement;
  value: string;
  isValid: (draft: string) => boolean;
  commitOnDismiss?: boolean;
  quickJump?: { label: string; value: string };
  onClose: (restoreFocus?: boolean) => void;
  onConfirm: (draft: string, restoreFocus?: boolean) => void;
}

export function SourceCalendar({
  id, labelId, anchor, value, isValid, commitOnDismiss = false, quickJump, onClose, onConfirm,
}: Props) {
  const [initialDate, initialTime] = value.split('T');
  const [initialYear, initialMonth, initialDay] = initialDate.split('-').map(Number);
  const [initialHour, initialMinute] = initialTime.split(':');
  const [cursor, setCursor] = useState(() => calendarDate(initialYear, initialMonth, initialDay));
  const [selected, setSelected] = useState(initialDate);
  const [yearInput, setYearInput] = useState(String(initialYear));
  const [hour, setHour] = useState(initialHour);
  const [minute, setMinute] = useState(initialMinute);
  const panel = useRef<HTMLDivElement>(null);
  const activeDay = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(true);
  const yearInputDay = useRef<number | null>(null);
  const errorId = useId();
  const year = cursor.getUTCFullYear();
  const month = cursor.getUTCMonth() + 1;
  const days = daysInMonth(year, month);
  const firstColumn = (calendarDate(year, month, 1).getUTCDay() + 6) % 7 + 1;
  const hh = timePart(hour, 23);
  const mm = timePart(minute, 59);
  const validYear = /^\d{1,4}$/.test(yearInput) && Number(yearInput) === year;
  const draft = hh !== null && mm !== null && validYear ? selected + 'T' + hh + ':' + mm : null;
  const validDraft = draft !== null && isValid(draft) ? draft : null;
  const jumpDate = quickJump?.value.split('T')[0];
  const jumpTarget = jumpDate && /^\d{4}-\d{2}-\d{2}$/.test(jumpDate) ? new Date(jumpDate) : null;
  const canJump = jumpTarget && Number.isFinite(jumpTarget.getTime()) &&
    jumpTarget.getUTCFullYear() >= minYear && jumpTarget.toISOString().slice(0, 10) === jumpDate;

  const dismissDraft = useCallback((restoreFocus: boolean) => {
    if (commitOnDismiss && validDraft !== null && validDraft !== value) onConfirm(validDraft, false);
    else onClose(restoreFocus);
  }, [commitOnDismiss, onClose, onConfirm, validDraft, value]);

  useLayoutEffect(() => {
    const popup = panel.current!;
    function position() {
      const gap = 6;
      const edge = 8;
      const field = anchor.getBoundingClientRect();
      const bounds = commitOnDismiss ? popup.parentElement?.getBoundingClientRect() ?? field : field;
      const { offsetWidth: width, offsetHeight: height } = popup;
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = document.documentElement.clientHeight;
      const below = viewportHeight - bounds.bottom;
      const above = bounds.top;
      const preferredTop = below >= height + gap + edge || below >= above
        ? bounds.bottom + gap : bounds.top - gap - height;
      popup.style.left = Math.max(edge, Math.min(field.left, viewportWidth - width - edge)) + 'px';
      popup.style.top = Math.max(edge, Math.min(preferredTop, viewportHeight - height - edge)) + 'px';
    }
    function dismiss(event: PointerEvent) {
      if (!(event.target instanceof Node) || popup.contains(event.target) || anchor.contains(event.target)) return;
      const host = popup.parentElement;
      // Native dialogs retarget backdrop clicks to the dialog element.
      if (!commitOnDismiss && (event.target === host || !host?.contains(event.target))) event.preventDefault();
      dismissDraft(!commitOnDismiss && popup.contains(document.activeElement));
    }
    position();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(popup);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('pointerdown', dismiss, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', dismiss, true);
    };
  }, [anchor, commitOnDismiss, dismissDraft]);

  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    activeDay.current?.focus({ preventScroll: true });
  }, [cursor]);

  function selectDate(target: Date) {
    setSelected(target.toISOString().slice(0, 10));
    setYearInput(String(target.getUTCFullYear()));
    setCursor(target);
  }

  function syncSelected(nextYear: number, nextMonth: number, day = Number(selected.slice(8, 10))) {
    selectDate(calendarDate(nextYear, nextMonth, Math.min(day, daysInMonth(nextYear, nextMonth))));
  }

  function showMonth(year: number, month: number) {
    const target = calendarDate(year, month, 1);
    syncSelected(target.getUTCFullYear(), target.getUTCMonth() + 1);
  }

  return <div ref={panel} className="si-date-picker" id={id} role="dialog" aria-labelledby={labelId}
    onBlur={e => {
      if (e.relatedTarget && e.relatedTarget !== anchor && !e.currentTarget.contains(e.relatedTarget)) dismissDraft(false);
    }}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
        e.preventDefault();
        if (validDraft !== null) onConfirm(validDraft);
      }
    }}>
    <div className="si-calendar-navigation">
      <Button size="sm" aria-label={copy.previous} disabled={year <= minYear && month === 1}
        onClick={() => showMonth(year, month - 1)}><ChevronLeft size={16} aria-hidden="true" /></Button>
      <input type="text" inputMode="numeric" aria-label={copy.year} value={yearInput}
        onFocus={() => { yearInputDay.current = Number(selected.slice(8, 10)); }}
        onBlur={() => { yearInputDay.current = null; }}
        onChange={e => {
          const input = e.target.value.normalize('NFKC');
          if (/^\d{1,4}$/.test(input) && Number(input) >= minYear) {
            syncSelected(Number(input), month, yearInputDay.current ?? undefined);
          }
          setYearInput(input);
        }} />
      <select aria-label={copy.month} value={month} onChange={e => showMonth(year, Number(e.target.value))}>
        {months.map(number => <option key={number} value={number}>{copy.monthOption(number)}</option>)}
      </select>
      <Button size="sm" aria-label={copy.next} disabled={year >= maxYear && month === 12}
        onClick={() => showMonth(year, month + 1)}><ChevronRight size={16} aria-hidden="true" /></Button>
    </div>
    <div className="si-calendar-days" role="group" aria-label={copy.date}>
      {copy.weekdays.map(day => <span key={day} aria-hidden="true">{day}</span>)}
      {Array.from({ length: days }, (_, index) => {
        const day = index + 1;
        const date = calendarDate(year, month, day);
        const key = date.toISOString().slice(0, 10);
        const active = day === cursor.getUTCDate();
        return <Button key={key} size="sm" variant="ghost" aria-label={key} aria-pressed={key === selected}
          tabIndex={active ? 0 : -1} ref={active ? activeDay : undefined}
          style={day === 1 ? { gridColumnStart: firstColumn } : undefined}
          onClick={() => selectDate(date)}
          onKeyDown={e => {
            const offset = dayOffsets[e.key];
            if (offset === undefined) return;
            e.preventDefault();
            const next = calendarDate(year, month, day + offset);
            const nextYear = next.getUTCFullYear();
            if (nextYear < minYear || nextYear > maxYear) return;
            moveFocus.current = true;
            setYearInput(String(nextYear));
            setCursor(next);
          }}>{day}</Button>;
      })}
    </div>
    <div className="si-calendar-clock">
      <label>{copy.hour}<input type="text" inputMode="numeric" value={hour}
        aria-invalid={hh === null} onChange={e => setHour(e.target.value)} /></label>
      <label>{copy.minute}<input type="text" inputMode="numeric" value={minute}
        aria-invalid={mm === null} onChange={e => setMinute(e.target.value)} /></label>
    </div>
    <footer>
      {quickJump && canJump && <Button size="sm" className="si-calendar-quick-jump"
        onClick={() => selectDate(jumpTarget)}>{quickJump.label}</Button>}
      {validDraft === null && <span id={errorId} role="alert">{intake.invalidDate}</span>}
      <Button size="sm" variant="primary" disabled={validDraft === null}
        aria-describedby={validDraft === null ? errorId : undefined}
        onClick={() => { if (validDraft !== null) onConfirm(validDraft); }}>{copy.confirm}</Button>
    </footer>
  </div>;
}
