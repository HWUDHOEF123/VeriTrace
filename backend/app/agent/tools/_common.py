"""Shared visibility, temporal formatting, pagination, and tag issuance for F6."""

import base64
import json
import re
from collections import Counter, defaultdict
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta, timezone
from functools import lru_cache
from hashlib import sha256
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import MISSING

from app.agent.material_reads import OMISSION_NOTE, MaterialReads
from app.agent.prompt import estimate_tokens, json_text
from app.agent.schemas import RelationTag, SourceTag
from app.agent.tools.base import ToolContext, ToolError, ToolResult
from app.v2_schemas import EvidenceDetail, Relation, ReviewItem, SnapshotV2, SourceV2

NO_RESULTS = "在当前范围（时刻 / 可见性）未找到"
RESULT_TOKENS = 4_000
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_FIXED_ZONE = re.compile(r"(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?", re.IGNORECASE)
_TAG_PLACEHOLDER = "R000000000000000000000000"


def error(code: str, text: str) -> ToolError:
    return ToolError(code=code, message=text, summary_zh=text)


def read_args(ctx: ToolContext) -> dict:
    return {"case_id": ctx.case_id, "group_id": ctx.group_id, "owner_id": ctx.owner_id}


async def hydrate_evidence(
    ctx: ToolContext, relations: Iterable[Relation], version: int
) -> dict[str, list[EvidenceDetail]]:
    pending = [rel.id for rel in relations if len(rel.evidences) < rel.evidence_count]
    if not pending:
        return {}
    return await ctx.reads.read_relations_evidence_batch(
        **read_args(ctx), relation_ids=pending, snapshot_version=version
    )


async def read_snapshot(ctx: ToolContext) -> SnapshotV2:
    return await ctx.reads.get_snapshot(
        ctx.case_id, group_id=ctx.group_id, owner_id=ctx.owner_id
    )


@lru_cache(maxsize=128)
def _case_zone(name: str):
    fixed = _FIXED_ZONE.fullmatch(name.strip())
    if fixed:
        sign, hours, minutes = fixed.groups()
        h, m = int(hours), int(minutes or "0")
        if h <= 23 and m <= 59:
            offset = timedelta(hours=h, minutes=m)
            return timezone(-offset if sign == "-" else offset)
    try:
        return ZoneInfo(name)
    except (ValueError, ZoneInfoNotFoundError):
        return UTC


def format_case_time(
    ts: int | None,
    zone: str,
    *,
    inferred: bool = False,
    fallback_reference_start: bool = False,
    exact: bool = False,
) -> str | None:
    if ts is None:
        return None
    local = (_EPOCH + timedelta(milliseconds=ts)).astimezone(_case_zone(zone))
    date = local.date().isoformat()
    clock = "" if local.time() == datetime.min.time() else f" {local:%H:%M}"
    if exact:
        clock = f" {local:%H:%M}"
        if local.second or local.microsecond:
            clock += f":{local.second:02d}"
        if local.microsecond:
            clock += f".{local.microsecond // 1000:03d}"
    prefix = "≈ " if inferred else ""
    note = ""
    if fallback_reference_start:
        note = "（起点为导入时间）"
    elif inferred:
        note = "（推断）"
    return prefix + date + clock + note


def timestamp(field: str, ts: int | None, zone: str) -> dict:
    return {f"{field}_ts": ts, field: format_case_time(ts, zone)}


def temporal_status(relation: Relation, at_ts: int) -> str:
    if at_ts < relation.display_valid_at_ts:
        return "future"
    if relation.invalid_at_ts is not None and at_ts >= relation.invalid_at_ts:
        return "expired"
    return "active"


def source_time_origin(source: SourceV2) -> str:
    # Earlier v2 intake required an explicitly supplied reference time.
    return (
        "manual"
        if source.reference_time_origin is MISSING
        else source.reference_time_origin
    )


def assertion_speaker(evidence: EvidenceDetail) -> str | None:
    return (evidence.asserted_by or "").strip() or None


def evidence_group(evidence: EvidenceDetail, chains: dict[str, str]) -> tuple[str, str]:
    """Use unmatched origins only to suppress duplicate display rows."""
    if evidence.id in chains:
        return "chain", chains[evidence.id]
    if evidence.origin_key:
        return "origin", evidence.origin_key
    return "source", evidence.source_id


def review_members(review: ReviewItem) -> list[str]:
    return review.conflict_relation_ids or [
        key
        for key in (review.target_relation_id, review.trigger_relation_id)
        if key is not None
    ]


def is_material(snapshot: SnapshotV2, review: ReviewItem) -> bool:
    if review.stale or review.status != "open":
        return False
    if review.kind == "timeline_proposal":
        return True
    # Wire-only fixture bundles use the existing default for conflicts.
    return bool(
        snapshot._material_conflict_member_ids.get(
            review.id, review.conflict_relation_ids
        )
    )


class Scope:
    def __init__(self, snapshot: SnapshotV2, include_hidden: bool) -> None:
        self.snapshot = snapshot
        self.entities = {obj.id: obj for obj in snapshot.entities}
        self.relations = {obj.id: obj for obj in snapshot.relations}
        self.sources = {obj.id: obj for obj in snapshot.sources}
        self.reviews = {obj.id: obj for obj in snapshot.reviews}
        self.canonical = {
            member: entity.id
            for entity in snapshot.entities
            for member in entity.merged_ids
        }
        self.hidden_entities = {
            obj.id for obj in snapshot.entities if obj.hidden and not include_hidden
        }
        self.hidden_relations = {
            obj.id
            for obj in snapshot.relations
            if not include_hidden
            and (
                obj.hidden
                or obj.from_entity in self.hidden_entities
                or obj.to_entity in self.hidden_entities
            )
        }
        self.hidden_reviews = {
            review.id
            for review in snapshot.reviews
            if self.hidden_relations.intersection(review_members(review))
        }

    def entity_id(self, entity_id: str) -> str:
        return self.canonical.get(entity_id, entity_id)

    def review_flags(self, relation: Relation) -> dict:
        open_ids = [
            key for key in relation.open_review_ids if key not in self.hidden_reviews
        ]
        kinds = {self.reviews[key].kind for key in open_ids if key in self.reviews}
        return {
            "has_open_conflict": "conflict" in kinds,
            "has_open_timeline_proposal": "timeline_proposal" in kinds,
            "open_review_ids": open_ids,
        }

    def relation_row(self, relation: Relation, at_ts: int) -> dict:
        zone = self.snapshot.case.timezone
        start = relation.display_valid_at_ts
        fallback = relation.valid_at_inferred and any(
            evidence.reference_time_ts == start
            and (source := self.sources.get(evidence.source_id)) is not None
            and source.reference_time_origin == "fallback"
            for evidence in relation.evidences
        )
        label = format_case_time(
            start,
            zone,
            inferred=relation.valid_at_inferred,
            fallback_reference_start=fallback,
        )
        return {
            "id": relation.id,
            "tag": _TAG_PLACEHOLDER,
            "statement": relation.statement,
            "version": relation.version,
            "from_entity": relation.from_entity,
            "to_entity": relation.to_entity,
            "relation_type": relation.relation_type,
            "asserted_by": relation.asserted_by,
            "verification_state": relation.verification_state,
            "verification_origin": relation.verification_origin,
            "modality": relation.modality,
            "temporal_status": temporal_status(relation, at_ts),
            "display_valid_at_ts": start,
            "display_valid_at": label,
            **timestamp("invalid_at", relation.invalid_at_ts, zone),
            "valid_at_inferred": relation.valid_at_inferred,
            **self.review_flags(relation),
            "best_source_tier": relation.best_source_tier,
        }

    def review_row(self, review: ReviewItem) -> dict:
        return {
            "id": review.id,
            "kind": review.kind,
            "status": review.status,
            "material": is_material(self.snapshot, review),
            "members": [
                {"id": key}
                for key in dict.fromkeys(review_members(review))
                if key in self.relations
            ],
            "conflict_relation_ids": review.conflict_relation_ids,
            "target_relation_id": review.target_relation_id,
            "trigger_relation_id": review.trigger_relation_id,
            "trigger_evidence_id": review.trigger_evidence_id,
            **timestamp(
                "proposed_invalid_at",
                review.proposed_invalid_at_ts,
                self.snapshot.case.timezone,
            ),
            "suggested_winner_id": review.suggested_winner_id,
            "stale": review.stale,
        }


def facets(rows: list[tuple[Relation, bool]]) -> dict:
    state = Counter(relation.verification_state for relation, _ in rows)
    modality = Counter(relation.modality for relation, _ in rows)
    count_open = sum(is_open for _, is_open in rows)
    return {
        "verification_state": {
            key: state[key] for key in ("unverified", "verified", "refuted")
        },
        "modality": {
            key: modality[key] for key in ("stated", "suspected", "planned", "denied")
        },
        "has_open_review": {"yes": count_open, "no": len(rows) - count_open},
    }


class Cursor:
    """Bind an opaque continuation to the case, reference time and query."""

    def __init__(self, ctx: ToolContext, name: str, args: dict, version: int) -> None:
        query = {k: v for k, v in args.items() if k not in {"cursor", "limit"}}
        scope = [ctx.group_id, name, ctx.reference_ts, query]
        if isinstance(ctx.reads, MaterialReads):
            scope.extend([ctx.owner_id, ctx.reads.as_of_ts, "timeline"])
        self.fingerprint = sha256(json_text(scope).encode()).hexdigest()[:24]
        self.version = version
        self.previous_version = version
        self.position = None
        cursor = args.get("cursor", "")
        if cursor:
            try:
                fingerprint, previous, position = json.loads(
                    base64.b64decode(cursor, altchars=b"-_", validate=True)
                )
                if (
                    fingerprint != self.fingerprint
                    or type(previous) is not int
                    or not 0 <= previous < 2**63
                ):
                    raise ValueError
            except (ValueError, TypeError) as exc:
                raise ValueError("invalid cursor") from exc
            self.previous_version = previous
            if previous == version:
                self.position = position

    @property
    def drifted(self) -> bool:
        return self.previous_version != self.version

    def encode(self, position) -> str:
        return base64.urlsafe_b64encode(
            json_text([self.fingerprint, self.version, position]).encode()
        ).decode()

    def summary(self, message: str) -> str:
        if self.drifted:
            return f"图谱已从 v{self.previous_version} 更新到 v{self.version}，已从首页重新查询。{message}"
        return message

    def mark_restart(self, payload: dict) -> None:
        if self.drifted:
            payload["cursor_restarted_from_version"] = self.previous_version


class QuoteSupport:
    def __init__(self):
        self.tags = {}
        self.spans = {}
        self.sources = {}

    @classmethod
    async def load(cls, ctx, scope, relation_ids):
        support = cls()
        bindings = defaultdict(list)
        for binding, quote, full in ctx.ledger.source_bindings(scope.snapshot.version):
            if isinstance(ctx.reads, MaterialReads) and not ctx.reads.allows_source_tag(
                binding, quote
            ):
                continue
            support.sources[binding.tag] = binding.source_id
            bindings[binding.source_id, binding.chunk_index].append(
                (binding, quote, full)
            )
        if not bindings:
            return support
        relations = [
            scope.relations[key]
            for key in dict.fromkeys(relation_ids)
            if key in scope.relations and key not in scope.hidden_relations
        ]
        details = await hydrate_evidence(ctx, relations, scope.snapshot.version)
        for relation in relations:
            tags, spans = set(), set()
            for ev in details.get(relation.id, relation.evidences):
                if ev.located != "auto" or not ev.excerpt:
                    continue
                key = ev.source_id, ev.chunk_index
                entries = bindings.get(key, ())
                for binding, quote, full in entries:
                    start, end = binding.char_range
                    if isinstance(ctx.reads, MaterialReads):
                        _, expected_start, expected_end = ctx.reads.excerpts[ev.id]
                        if (start, end) != (expected_start, expected_end):
                            continue
                        tags.add(binding.tag)
                    elif (
                        binding.evidence_id == ev.id
                        and quote == ev.excerpt[: len(quote)]
                        and end - start == len(quote)
                    ):
                        # read_evidence only supplies offsets for a unique full excerpt.
                        tags.add(binding.tag)
                        end = start + len(ev.excerpt)
                    elif full:
                        position = quote.find(ev.excerpt)
                        if position < 0 or quote.find(ev.excerpt, position + 1) >= 0:
                            continue
                        start += position
                        end = start + len(ev.excerpt)
                    else:
                        continue
                    spans.add((*key, start, end))
                    tags.update(
                        other.tag
                        for other, _, _ in entries
                        if other.char_range[0] <= start and end <= other.char_range[1]
                    )
            support.tags[relation.id] = sorted(tags, key=lambda tag: int(tag[1:]))
            support.spans[relation.id] = spans
        return support

    def annotate(self, items):
        rows = defaultdict(list)
        for item in items:
            members = [item] if "tag" in item else item.get("members", [])
            for row in members:
                key = row["id"]
                row.setdefault("support", self.tags.get(key, []))
                row.pop("shared_quote", None)
                rows[key].append(row)
        chunks = defaultdict(list)
        for key in rows:
            for source, chunk, start, end in self.spans.get(key, ()):
                chunks[source, chunk].append((start, end, key))
        groups = defaultdict(list)
        number = 0
        for chunk in sorted(chunks):
            # At an interval end, all currently covering relations share actual characters.
            spans = sorted(chunks[chunk])
            previous = frozenset()
            for end in sorted({end for _, end, _ in spans}):
                members = frozenset(key for a, b, key in spans if a < end <= b)
                if len(members) > 1 and not members <= previous:
                    number += 1
                    for key in members:
                        groups[key].append(number)
                previous = members
        for key, numbers in groups.items():
            for row in rows[key]:
                row["shared_quote"] = numbers[0] if len(numbers) == 1 else numbers
        return bool(groups), {
            self.sources[tag]
            for copies in rows.values()
            for row in copies
            for tag in row["support"]
        }


class Result:
    def __init__(self, ctx: ToolContext, version: int, excluded: int = 0) -> None:
        self.ctx = ctx
        self.version = version
        self.excluded = excluded
        self.tags: dict[str, RelationTag | SourceTag] = {}
        self.quotes: dict[str, str] = {}
        self.sources: set[str] = set()
        self.support: QuoteSupport | None = None

    def relation_tag(self, relation: Relation) -> str:
        tag = self.ctx.ledger.issue_relation(relation.id, relation.version)
        self.tags[tag] = RelationTag(
            tag=tag, relation_id=relation.id, relation_version=relation.version
        )
        return tag

    def tag_relation_row(self, row: dict, relation: Relation) -> None:
        row["tag"] = self.relation_tag(relation)

    def excerpt_tag(self, ev) -> str:
        _, start, end = self.ctx.reads.excerpts[ev.id]
        return self.source_tag(
            ev.source_id,
            ev.excerpt,
            evidence_id=ev.id,
            chunk_index=ev.chunk_index,
            char_range=(start, end),
        )

    def source_tag(
        self,
        source_id: str,
        quote: str,
        *,
        evidence_id: str | None = None,
        chunk_index: int,
        char_range: tuple[int, int] | None,
        full_chunk: bool = False,
    ) -> str:
        tag = self.ctx.ledger.issue_source(
            source_id,
            evidence_id=evidence_id,
            chunk_index=chunk_index,
            char_range=char_range,
            version=self.version,
            quote=quote,
            full_chunk=full_chunk,
        )
        self.tags[tag] = SourceTag(
            tag=tag,
            source_id=source_id,
            evidence_id=evidence_id if evidence_id is not None else MISSING,
            chunk_index=chunk_index,
            char_range=char_range if char_range is not None else MISSING,
            read_version=self.version,
        )
        self.quotes[tag] = quote[:600]
        self.sources.add(source_id)
        return tag

    def fits(self, payload: dict) -> bool:
        if self.support is not None:
            self.support.annotate(payload["items"])
            if len(payload["items"]) == 1:
                item = payload["items"][0]
                rows = item.get("members", [item])
                # A single heavily cited relation must leave room for a continuation.
                while estimate_tokens(json_text(payload)) > RESULT_TOKENS - 150:
                    row = max(rows, key=lambda r: len(r.get("support", ())), default={})
                    tags = row.get("support", [])
                    if len(tags) < 2:
                        break
                    keep = (len(tags) + 1) // 2
                    row["support"] = tags[:keep]
                    row["support_omitted"] = len(self.support.tags[row["id"]]) - keep
        # Leave room for the model-visible summary and revision envelope.
        return estimate_tokens(json_text(payload)) <= RESULT_TOKENS - 150

    def finish(self, summary: str, payload: dict) -> ToolResult:
        if self.support is not None:
            grouped, sources = self.support.annotate(payload["items"])
            self.sources.update(sources)
            if grouped:
                summary = (
                    "标记相同 shared_quote 的关系出自同一句原话，不构成相互独立的支持。"
                    + summary
                )
        if (
            isinstance(self.ctx.reads, MaterialReads)
            and self.ctx.reads.omitted
            and summary.startswith(NO_RESULTS)
        ):
            summary += OMISSION_NOTE
        return ToolResult(
            summary_zh=summary,
            payload=payload,
            issued_tags=list(self.tags.values()),
            quotes=self.quotes,
            source_ids=sorted(self.sources),
            version=self.version,
            excluded_hidden_count=self.excluded,
        )
