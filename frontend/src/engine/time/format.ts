// ---------------------------------------------------------------------------
// Timezone-aware formatting & parsing helpers (zero external dependencies)
// ---------------------------------------------------------------------------

import { zhCN } from '../../i18n/zh-CN';

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const FIXED_OFFSET_RE = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function parseFixedOffsetMs(timezone: string): number | null {
  const match = FIXED_OFFSET_RE.exec(timezone.trim());
  if (!match) return null;
  const sign = match[1] === '-' ? -1 : 1;
  const hours = Number.parseInt(match[2], 10);
  const minutes = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (hours > 23 || minutes > 59) return null;
  return sign * (hours * 60 + minutes) * 60_000;
}

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (fmt) return fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  }
  formatterCache.set(timezone, fmt);
  return fmt;
}

function getZonedParts(ts: number, timezone: string): ZonedParts {
  const fixedOffsetMs = parseFixedOffsetMs(timezone);
  if (fixedOffsetMs !== null) {
    const d = new Date(ts + fixedOffsetMs);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }

  const parts = getFormatter(timezone).formatToParts(new Date(ts));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    switch (p.type) {
      case 'year':
        year = Number.parseInt(p.value, 10);
        break;
      case 'month':
        month = Number.parseInt(p.value, 10);
        break;
      case 'day':
        day = Number.parseInt(p.value, 10);
        break;
      case 'hour':
        hour = Number.parseInt(p.value, 10) % 24;
        break;
      case 'minute':
        minute = Number.parseInt(p.value, 10);
        break;
      case 'second':
        second = Number.parseInt(p.value, 10);
        break;
      default:
        break;
    }
  }

  return { year, month, day, hour, minute, second };
}

// Date.UTC treats years 0–99 as 1900–1999. Case calendars use the actual year.
function calendarUtc(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date.setUTCHours(hour, minute, second, 0);
}

function getZonedUtcMs(ts: number, timezone: string): number {
  const p = getZonedParts(ts, timezone);
  return calendarUtc(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

function zonedPartsToUtcMs(parts: ZonedParts, timezone: string): number | null {
  const targetUtc = calendarUtc(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  // Validate that calendar fields did not roll over (e.g., Feb 30 -> Mar 2)
  const check = new Date(targetUtc);
  if (
    check.getUTCFullYear() !== parts.year ||
    check.getUTCMonth() + 1 !== parts.month ||
    check.getUTCDate() !== parts.day
  ) {
    return null;
  }

  const fixedOffsetMs = parseFixedOffsetMs(timezone);
  if (fixedOffsetMs !== null) {
    return targetUtc - fixedOffsetMs;
  }

  // Probe offsets bracketing +/-24h around targetUtc so fall-back deterministically
  // selects the earlier occurrence. Reject non-existent DST spring-forward gaps.
  let candidate: number;
  const beforeProbe = targetUtc - 86_400_000;
  const offsetBefore = getZonedUtcMs(beforeProbe, timezone) - beforeProbe;
  const candidateBefore = targetUtc - offsetBefore;
  if (getZonedUtcMs(candidateBefore, timezone) === targetUtc) {
    candidate = candidateBefore;
  } else {
    const afterProbe = targetUtc + 86_400_000;
    const offsetAfter = getZonedUtcMs(afterProbe, timezone) - afterProbe;
    const candidateAfter = targetUtc - offsetAfter;
    if (getZonedUtcMs(candidateAfter, timezone) === targetUtc) {
      candidate = candidateAfter;
    } else {
      const offsetMid = getZonedUtcMs(targetUtc, timezone) - targetUtc;
      const candidateMid = targetUtc - offsetMid;
      if (getZonedUtcMs(candidateMid, timezone) === targetUtc) {
        candidate = candidateMid;
      } else {
        candidate = candidateBefore;
      }
    }
  }

  const roundTrip = getZonedParts(candidate, timezone);
  if (
    roundTrip.year !== parts.year ||
    roundTrip.month !== parts.month ||
    roundTrip.day !== parts.day ||
    roundTrip.hour !== parts.hour ||
    roundTrip.minute !== parts.minute ||
    roundTrip.second !== parts.second
  ) {
    return null;
  }

  return candidate;
}

function pad2(n: number): string {
  return n < 10 && n >= 0 ? `0${n}` : String(n);
}

export type CalendarTick = 'minute' | 'hour' | 'day' | 'month';

/** Formats a tick in the case timezone. [F3] */
export function formatTimestamp(
  ts: number,
  timezone: string,
  granularity: CalendarTick = 'minute',
): string {
  return formatParts(getZonedParts(ts, timezone), granularity);
}

function formatParts(parts: ZonedParts, granularity: CalendarTick): string {
  const year = String(parts.year).padStart(4, '0');
  const month = `${year}-${pad2(parts.month)}`;
  if (granularity === 'month') {
    return month;
  }
  const date = `${month}-${pad2(parts.day)}`;
  if (granularity === 'day') {
    return date;
  }
  return `${date} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/** Read-only times use the case calendar and show the date alone at midnight. [05][09] */
export function formatCaseTime(ts: number, timezone: string, {
  inferred = false, fallbackReferenceStart = false,
}: { inferred?: boolean; fallbackReferenceStart?: boolean } = {}): string {
  const parts = getZonedParts(ts, timezone);
  const dateOnly = parts.hour === 0 && parts.minute === 0 && parts.second === 0 && ts % 1000 === 0;
  const time = formatParts(parts, dateOnly ? 'day' : 'minute');
  const prefix = inferred ? zhCN.relationFlags.inferredDatePrefix + ' ' : '';
  return prefix + time + (fallbackReferenceStart ? `（${zhCN.timeline.fallbackReferenceStart}）` : '');
}

/** Move strictly to the next or previous tick boundary in the case calendar. [F3][09] */
export function stepCalendarBoundary(ts: number, timezone: string, unit: CalendarTick, direction: -1 | 1): number {
  const parts = getZonedParts(ts, timezone);
  if (unit === 'minute' || unit === 'hour') {
    const minute = 60_000;
    const remainder = parts.second * 1000 + ((ts % 1000) + 1000) % 1000;
    let boundary = ts - remainder;
    if (direction > 0 || remainder === 0) boundary += minute * direction;
    // Walk actual minutes across a clock change, including both occurrences in a fold.
    while (unit === 'hour' && getZonedParts(boundary, timezone).minute !== 0) {
      boundary += minute * direction;
    }
    return boundary;
  }

  const monthly = unit === 'month';
  const calendar = new Date(calendarUtc(parts.year, parts.month - 1, monthly ? 1 : parts.day));
  for (;;) {
    const boundary = zonedPartsToUtcMs({
      year: calendar.getUTCFullYear(), month: calendar.getUTCMonth() + 1, day: calendar.getUTCDate(),
      hour: 0, minute: 0, second: 0,
    }, timezone);
    if (boundary !== null && (boundary - ts) * direction > 0) return boundary;
    if (monthly) calendar.setUTCMonth(calendar.getUTCMonth() + direction);
    else calendar.setUTCDate(calendar.getUTCDate() + direction);
    if (!Number.isFinite(calendar.getTime())) return ts;
  }
}

const EXPLICIT_TZ_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const DATE_TIME_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const YEAR_MONTH_RE = /^(\d{4})-(\d{1,2})$/;

/**
 * Formats a UTC epoch ms timestamp as `YYYY-MM-DDTHH:mm` in the case's timezone
 * (for `<input type="datetime-local">`), never the browser's local timezone. [05][F1]
 */
export function formatCaseLocalDateTimeInput(ts: number, timezone: string): string {
  const parts = getZonedParts(ts, timezone);
  const year = String(parts.year).padStart(4, '0');
  return `${year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/**
 * Parses a case-local datetime string (`YYYY-MM-DDTHH:mm`, `YYYY-MM-DD HH:mm`,
 * `YYYY-MM-DD`, or explicit TZ ISO string) strictly in the case's timezone into
 * UTC epoch ms, or returns null when invalid. [05][F1]
 */
export function parseCaseLocalDateTime(value: string, timezone: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (EXPLICIT_TZ_RE.test(trimmed)) {
    const datePrefix = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(trimmed);
    if (datePrefix) {
      const y = Number.parseInt(datePrefix[1], 10);
      const m = Number.parseInt(datePrefix[2], 10);
      const d = Number.parseInt(datePrefix[3], 10);
      const check = new Date(calendarUtc(y, m - 1, d));
      if (
        check.getUTCFullYear() !== y ||
        check.getUTCMonth() + 1 !== m ||
        check.getUTCDate() !== d
      ) {
        return null;
      }
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }

  const dtMatch = DATE_TIME_RE.exec(trimmed);
  if (!dtMatch) {
    return null;
  }
  const year = Number.parseInt(dtMatch[1], 10);
  const month = Number.parseInt(dtMatch[2], 10);
  const day = Number.parseInt(dtMatch[3], 10);
  const hour = dtMatch[4] !== undefined ? Number.parseInt(dtMatch[4], 10) : 0;
  const minute = dtMatch[5] !== undefined ? Number.parseInt(dtMatch[5], 10) : 0;
  const second = dtMatch[6] !== undefined ? Number.parseInt(dtMatch[6], 10) : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  return zonedPartsToUtcMs({ year, month, day, hour, minute, second }, timezone);
}

/** Parses a case-local calendar date or month. [F3] */
export function parseAsOfInput(text: string, timezone: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const parsedDateTime = parseCaseLocalDateTime(trimmed, timezone);
  if (parsedDateTime !== null) {
    return parsedDateTime;
  }

  const ymMatch = YEAR_MONTH_RE.exec(trimmed);
  if (ymMatch) {
    const year = Number.parseInt(ymMatch[1], 10);
    const month = Number.parseInt(ymMatch[2], 10);
    if (month < 1 || month > 12) return null;
    return zonedPartsToUtcMs(
      { year, month, day: 1, hour: 0, minute: 0, second: 0 },
      timezone,
    );
  }

  return null;
}
