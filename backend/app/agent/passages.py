"""Bounded retrieval of pinned original wording shared by F6 preload and search."""

import asyncio
import re
import unicodedata
from dataclasses import dataclass
from functools import cached_property
from heapq import nsmallest
from itertools import chain, islice
from typing import Literal

from app.agent.tools._common import format_case_time, read_args

_SCAN_SOURCES = 32
_PAGE_SIZE = 4
_SOURCE_PAGES = 2
_SCAN_CHARS_PER_SPAN = 8192
ScanCoverage = Literal["partial", "readable", "empty"]


def _normalize(value: str) -> str:
    return unicodedata.normalize("NFKC", value).casefold()


def _bigrams(value: str) -> set[str]:
    return {part[i : i + 2] for part in value.split() for i in range(len(part) - 1)}


class _Query:
    def __init__(self, text: str) -> None:
        self.text = " ".join(_normalize(text).split())
        self.terms = set(self.text.split())
        self.bigrams = _bigrams(self.text)

    @cached_property
    def identifiers(self) -> re.Pattern[str] | None:
        identifiers = sorted(
            term
            for term in self.terms
            if term.isascii()
            and len(term) >= 2
            and any(c.isalnum() for c in term)
            and (
                len(term) >= 3
                or any(c in "_-/." for c in term)
                or (any(c.isalpha() for c in term) and any(c.isdigit() for c in term))
            )
        )
        return (
            re.compile(
                r"(?<![a-z0-9_-])(?:"
                + "|".join(map(re.escape, identifiers))
                + r")(?![a-z0-9_-])"
            )
            if identifiers
            else None
        )

    def rank(self, *values: str, exact: bool = False) -> tuple[int, int] | None:
        normalized = [_normalize(value) for value in values if value]
        if exact:
            names = [" ".join(value.split()) for value in normalized]
            if any(name == self.text or name in self.terms for name in names):
                return 0, 0
            contained = [
                name
                for name in names
                if " " not in self.text and len(name) >= 2 and name in self.text
            ]
            if contained:
                return 1, -max(map(len, contained))
        found = {
            term for term in self.terms if any(term in value for value in normalized)
        }
        if found:
            return 1, -len(found)
        if self.bigrams and normalized:
            overlap = len(self.bigrams & set.union(*map(_bigrams, normalized)))
            if overlap:
                return 2, -overlap
        return None


def _matched_excerpt(
    line: str, query: _Query, position: int | None = None
) -> tuple[str, int]:
    if len(line) <= 600:
        return line, 0
    if position is None:
        normalized = _normalize(line)
        positions = [
            index for term in query.terms if (index := normalized.find(term)) >= 0
        ] or [index for pair in query.bigrams if (index := normalized.find(pair)) >= 0]
        position = min(positions, default=0)
    # Find the original character offset after compatibility normalization expands a word.
    low, high = 0, len(line)
    while low < high:
        mid = (low + high) // 2
        if len(_normalize(line[:mid])) <= position:
            low = mid + 1
        else:
            high = mid
    start = max(0, low - 101)
    return line[start : start + 600], start


@dataclass(frozen=True)
class PassageMatch:
    source_id: str
    chunk_index: int
    start: int
    text: str
    rank: tuple[int, int] | None
    full: bool

    @property
    def end(self) -> int:
        return self.start + len(self.text)


def _lines(source_id, chunk, query):
    offset = chunk.char_start
    for line in chunk.text[:_SCAN_CHARS_PER_SPAN].splitlines(keepends=True):
        original = line.rstrip("\r\n")
        if original.strip():
            exact = query.identifiers and query.identifiers.search(_normalize(original))
            rank = (0, 0) if exact else query.rank(original)
            excerpt, start = _matched_excerpt(
                original, query, exact.start() if exact else None
            )
            yield PassageMatch(
                source_id,
                chunk.chunk_index,
                offset + start,
                excerpt,
                rank,
                chunk.full_chunk and len(excerpt) == len(chunk.text),
            )
        offset += len(line)


def _rank(match):
    return match.rank or (3, 0)


async def _scan_source(ctx, source, version, query, limit):
    best = []
    has_text = False
    partial = False
    start = 0
    for _ in range(_SOURCE_PAGES):
        page = await ctx.reads.read_source_chunks(
            **read_args(ctx),
            source_id=source.id,
            snapshot_version=version,
            start_chunk_index=start,
            limit=_PAGE_SIZE,
        )
        # Cutoff reads may return several disjoint permitted spans per chunk index.
        rows = list(islice(page, 2 * _PAGE_SIZE))
        partial |= len(page) > len(rows) or any(
            len(chunk.text) > _SCAN_CHARS_PER_SPAN for chunk in rows
        )
        lines = (line for chunk in rows for line in _lines(source.id, chunk, query))

        if (first := next(lines, None)) is not None:
            has_text = True
            eligible = (
                line
                for line in chain((first,), lines)
                if limit is None or line.rank is not None
            )
            best = nsmallest(limit or 2, chain(best, eligible), key=_rank)
        if len({chunk.chunk_index for chunk in rows}) < _PAGE_SIZE:
            break
        start = rows[-1].chunk_index + 1
    else:
        # A full last page cannot establish exhaustion without another read.
        partial = True
    return best, has_text, partial


def _representatives(matches, sources, zone):
    # Identical wording and known republications do not earn separate coverage slots.
    seen_text, seen_dates, seen_origins = set(), set(), set()
    primary, same_date, repeats = [], [], []
    for match in matches:
        source = sources[match.source_id]
        wording = " ".join(_normalize(match.text).split())
        if wording in seen_text:
            continue
        seen_text.add(wording)
        date = format_case_time(source.reference_time_ts, zone)[:10]
        origin = _origin(source, sources)
        if origin in seen_origins:
            repeats.append(match)
        else:
            (same_date if date in seen_dates else primary).append(match)
            seen_origins.add(origin)
            seen_dates.add(date)
    return primary + same_date + repeats


def _origin(source, sources):
    visited = {source.id}
    while isinstance(source.replaces_source_id, str):
        previous = source.replaces_source_id
        if previous in visited or previous not in sources:
            return "source", previous
        visited.add(previous)
        source = sources[previous]
    if isinstance(source.url, str) and source.url:
        return "url", source.url
    return "source", source.id


async def retrieve_passages(
    ctx, snapshot, query, *, limit=None
) -> tuple[list[PassageMatch], ScanCoverage]:
    """Read only the supplied authorized snapshot. A limit requests lexical hits."""
    sources = sorted(
        (
            source
            for source in snapshot.sources
            if source.status in {"committed", "partial"} or source.current_chunk > 0
        ),
        key=lambda source: (source.reference_time_ts, source.id),
    )
    # shortcut: bounded date-stratified sampling can miss later chunks or unsampled
    # sources, add scoped lexical indexing if independent recall justifies it.
    partial = len(sources) > _SCAN_SOURCES
    if partial:
        sources = [
            sources[i * (len(sources) - 1) // (_SCAN_SOURCES - 1)]
            for i in range(_SCAN_SOURCES)
        ]
    matches = []
    has_text = False
    for start in range(0, len(sources), 8):
        scanned = await asyncio.gather(
            *(
                _scan_source(ctx, source, snapshot.version, query, limit)
                for source in sources[start : start + 8]
            )
        )
        for hits, readable, truncated in scanned:
            matches.extend(hits)
            has_text |= readable
            partial |= truncated
    if limit is None:
        matches.sort(key=_rank)
        matches = _representatives(
            matches,
            {source.id: source for source in snapshot.sources},
            snapshot.case.timezone,
        )
    else:
        matches = nsmallest(
            limit,
            matches,
            key=lambda m: (_rank(m), m.source_id, m.chunk_index, m.start),
        )
    return matches, "partial" if partial else "readable" if has_text else "empty"
