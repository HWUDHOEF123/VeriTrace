"""Pure conversion of source calendar bounds in the case time zone [05]."""

import re
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta, timezone, tzinfo
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

EndBasis = Literal["effective_from", "through"]
END_BASES = (None, "effective_from", "through")
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_ISO_PERIOD = re.compile(r"([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?")
_FIXED_OFFSET = re.compile(r"[+-](?:[01][0-9]|2[0-3]):?[0-5][0-9]")
_ISO_CLOCK_TIME = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ][0-9]{2}:[0-9]{2}"
    r"(?::[0-9]{2}(?:[.,][0-9]+)?)?(?:Z|[+-](?:[01][0-9]|2[0-3])(?::?[0-5][0-9])?)?"
)


def parse_case_timezone(value: str | None) -> timezone | ZoneInfo:
    cleaned = (value or "").strip()
    if not cleaned or cleaned.upper() == "UTC" or cleaned == "Z":
        return UTC
    if _FIXED_OFFSET.fullmatch(cleaned):
        offset = timedelta(hours=int(cleaned[1:3]), minutes=int(cleaned[-2:]))
        return timezone(-offset if cleaned[0] == "-" else offset)
    try:
        return ZoneInfo(cleaned)
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise ValueError("Invalid case time zone") from exc


def epoch_ms(value: datetime) -> int:
    if value.utcoffset() is None:
        raise ValueError("A timezone offset is required")
    return (value - _EPOCH) // timedelta(milliseconds=1)


def _local_time(wall_time: datetime, zone: tzinfo) -> datetime:
    local = wall_time.replace(tzinfo=zone)
    if local.utcoffset() != local.replace(fold=1).utcoffset():
        raise ValueError("Ambiguous or nonexistent local time in the case time zone")
    return local


@dataclass(frozen=True, slots=True)
class TimeBound:
    instant: datetime
    local_clock: bool = False
    period: str | None = None

    def retrospective_start(self, zone: tzinfo) -> int:
        # Find the beginning of the last calendar period before the exclusive end.
        local = self.instant.astimezone(zone)
        last_day = local.date()
        if local.time() == time.min:
            last_day -= timedelta(days=1)
        if self.period == "year":
            last_day = last_day.replace(month=1, day=1)
        elif self.period == "month":
            last_day = last_day.replace(day=1)
        return epoch_ms(_local_time(datetime.combine(last_day, time.min), zone))


def parse_time_bound(
    value: object, zone: tzinfo, *, end_basis: EndBasis | None = None
) -> TimeBound:
    """Convert a period start, an inclusive period end, or an exact instant."""
    if not isinstance(value, str) or end_basis not in END_BASES:
        raise ValueError("Expected an ISO date or time and a valid end basis")
    if match := _ISO_PERIOD.fullmatch(value):
        year, month, day = match.groups()
        boundary = date(int(year), int(month or 1), int(day or 1))
        period = "day" if day else "month" if month else "year"
        if end_basis == "through":
            if day:
                boundary += timedelta(days=1)
            elif month and boundary.month < 12:
                boundary = boundary.replace(month=boundary.month + 1)
            else:
                boundary = date(boundary.year + 1, 1, 1)
        return TimeBound(
            _local_time(datetime.combine(boundary, time.min), zone), period=period
        )
    if not _ISO_CLOCK_TIME.fullmatch(value):
        raise ValueError("Expected an ISO date or time")
    instant = datetime.fromisoformat(value)
    if instant.tzinfo is None:
        return TimeBound(_local_time(instant, zone), local_clock=True)
    return TimeBound(instant)
