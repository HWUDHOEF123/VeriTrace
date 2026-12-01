"""Deterministic event-time summary for a published snapshot [F3][05][08]."""

import re
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, tzinfo
from statistics import median
from zoneinfo import ZoneInfoNotFoundError

from app.intake.tiering import parse_case_timezone
from app.v2_schemas import (
    EntityV2,
    Relation,
    SourceV2,
    TimelineMilestone,
    TimelineSummary,
)

_MINUTE_MS = 60_000
_HOUR_MS = 60 * _MINUTE_MS
_DAY_MS = 24 * _HOUR_MS


def build_timeline_summary(
    entities: Sequence[EntityV2],
    relations: Sequence[Relation],
    sources: Sequence[SourceV2],
    timezone: str,
) -> TimelineSummary:
    hidden_entity_ids = {entity.id for entity in entities if entity.hidden}
    eligible_relations = [
        relation
        for relation in relations
        if not relation.hidden
        and relation.from_entity not in hidden_entity_ids
        and relation.to_entity not in hidden_entity_ids
    ]
    eligible_sources = [source for source in sources if source.status != "failed"]
    fallback_sources = {
        source.id for source in sources if source.reference_time_origin == "fallback"
    }
    fallback_relation_ids = {
        relation.id
        for relation in eligible_relations
        if relation.valid_at_inferred
        and any(
            evidence.source_id in fallback_sources
            and evidence.reference_time_ts == relation.display_valid_at_ts
            for evidence in relation.evidences
        )
    }
    timestamps = [relation.display_valid_at_ts for relation in eligible_relations]
    timestamps.extend(
        entity.first_seen_ts
        for entity in entities
        if not entity.hidden and entity.first_seen_ts is not None
    )
    timestamps.extend(
        relation.invalid_at_ts
        for relation in eligible_relations
        if relation.invalid_at_ts is not None
    )
    timestamps.extend(source.reference_time_ts for source in eligible_sources)
    if not timestamps:
        return TimelineSummary()

    min_ts, max_ts = min(timestamps), max(timestamps)
    return TimelineSummary(
        min_ts=min_ts,
        max_ts=max_ts,
        milestones=_milestones(
            eligible_relations,
            eligible_sources,
            fallback_relation_ids,
            timezone,
            min_ts,
            max_ts,
        ),
    )


@dataclass
class _Bucket:
    rep_ts: int
    relations: list[Relation] = field(default_factory=list)
    eligible_starts: list[Relation] = field(default_factory=list)
    source_ids: list[str] = field(default_factory=list)


def _milestones(
    relations: Sequence[Relation],
    sources: Sequence[SourceV2],
    fallback_relation_ids: set[str],
    timezone: str,
    min_ts: int,
    max_ts: int,
) -> list[TimelineMilestone]:
    zone = _case_zone(timezone)
    span_ms = max_ts - min_ts
    if span_ms > 3 * _DAY_MS:
        bucket_width, key_size = _DAY_MS, 3
    elif span_ms > 2 * _HOUR_MS:
        bucket_width, key_size = _HOUR_MS, 4
    else:
        bucket_width, key_size = _MINUTE_MS, 5

    def bucket_key(ts: int) -> tuple[int, ...]:
        try:
            local = datetime.fromtimestamp(ts // 1000, tz=zone)
        except (OverflowError, OSError, ValueError):
            # Keep wire timestamps outside the datetime range in UTC buckets.
            return (ts // bucket_width,)
        # A repeated wall-clock bucket during a DST fold uses the latest instant.
        return (local.year, local.month, local.day, local.hour, local.minute)[:key_size]

    buckets: defaultdict[tuple[int, ...], _Bucket] = defaultdict(
        lambda: _Bucket(min_ts)
    )
    for relation in relations:
        ts = relation.display_valid_at_ts
        bucket = buckets[bucket_key(ts)]
        bucket.relations.append(relation)
        if relation.id not in fallback_relation_ids:
            bucket.eligible_starts.append(relation)
        bucket.rep_ts = max(bucket.rep_ts, ts)
    for source in sources:
        if source.reliability_tier == 1:
            ts = source.reference_time_ts
            bucket = buckets[bucket_key(ts)]
            bucket.source_ids.append(source.id)
            bucket.rep_ts = max(bucket.rep_ts, ts)

    relation_counts = [
        len(bucket.eligible_starts)
        for bucket in buckets.values()
        if bucket.eligible_starts
    ]
    median_rel_count = median(relation_counts) if relation_counts else 0
    candidates: list[tuple[tuple[int, int, int], TimelineMilestone]] = []
    for bucket in buckets.values():
        relation_count = len(bucket.eligible_starts)
        conflict_count = sum(
            relation.has_open_conflict for relation in bucket.relations
        )
        proposal_count = sum(
            relation.has_open_timeline_proposal for relation in bucket.relations
        )
        if conflict_count:
            priority, kind, count = 4, "conflict", conflict_count
        elif proposal_count:
            priority, kind, count = 3, "timeline_proposal", proposal_count
        elif bucket.source_ids:
            priority, kind, count = 2, "t1", len(bucket.source_ids)
        elif relation_count >= 2 and relation_count > median_rel_count:
            priority, kind, count = 1, "peak", relation_count
        else:
            continue

        milestone_relations = (
            bucket.eligible_starts if kind == "peak" else bucket.relations
        )
        ts = min(
            max_ts,
            max(relation.display_valid_at_ts for relation in milestone_relations)
            if kind == "peak"
            else bucket.rep_ts,
        )
        milestone = TimelineMilestone(
            ts=ts,
            kind=kind,
            count=count,
            relation_count=relation_count,
            relation_ids=sorted(relation.id for relation in milestone_relations)[:8],
            source_ids=sorted(bucket.source_ids)[:8],
        )
        candidates.append(((-priority, -count, -ts), milestone))

    candidates.sort(key=lambda candidate: candidate[0])
    return sorted(
        (milestone for _, milestone in candidates[:12]), key=lambda item: item.ts
    )


def _case_zone(name: str) -> tzinfo:
    name = name.strip()
    if offset := re.fullmatch(
        r"UTC([+-][0-9]{2})(?::([0-9]{2}))?", name, re.IGNORECASE
    ):
        name = f"{offset[1]}:{offset[2] or '00'}"
    try:
        return parse_case_timezone(name)
    except (ValueError, ZoneInfoNotFoundError):
        return UTC
