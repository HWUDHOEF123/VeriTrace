"""A pinned, turn-local event-time view of graph records and linked excerpts [F6]."""

import asyncio
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from itertools import islice

from pydantic import MISSING

from app.agent.material_time import assertion_start, locate_excerpt
from app.agent.schemas import AgentViewHint
from app.agent.tools.base import AgentReads, AgentSourceChunk
from app.errors import invalid_state, not_found, stale_version
from app.review.models import IndependentExcerpt
from app.review.projection import independent_chains
from app.snapshot.timeline import build_timeline_summary
from app.v2_schemas import EvidenceDetail, LayoutState, SnapshotV2

OMISSION_NOTE = "部分关联原文无法定位，仍可查看关系记录。"
FOCUS_NOTE = "所选对象中有记录不在本轮时间点范围内。"
_CHUNK_BATCH = 8
_CHUNK_PAGE_SIZE = 8


@dataclass(frozen=True)
class MaterialReads:
    snapshot: SnapshotV2
    omitted: bool
    as_of_ts: int
    group_id: str
    owner_id: str
    _passages: dict[str, dict[int, list[AgentSourceChunk]]]
    _evidence: dict[str, list[EvidenceDetail]]
    excerpts: dict[str, tuple[EvidenceDetail, int, int]]

    def _check(self, case_id, group_id, owner_id, version):
        if (case_id, group_id, owner_id) != (
            self.snapshot.case.id,
            self.group_id,
            self.owner_id,
        ):
            raise not_found()
        if version != self.snapshot.version:
            raise stale_version(
                reason="graph_version_changed", version=self.snapshot.version
            )

    async def get_snapshot(self, case_id, *, group_id, owner_id):
        self._check(case_id, group_id, owner_id, self.snapshot.version)
        return self.snapshot

    async def read_relations_evidence_batch(
        self,
        *,
        case_id,
        group_id,
        owner_id,
        relation_ids: Sequence[str],
        snapshot_version,
    ):
        self._check(case_id, group_id, owner_id, snapshot_version)
        return {
            key: self._evidence[key] for key in relation_ids if key in self._evidence
        }

    async def read_source_chunks(
        self,
        *,
        case_id,
        group_id,
        owner_id,
        source_id,
        snapshot_version,
        start_chunk_index=0,
        limit=1,
        include_hidden=False,
    ):
        self._check(case_id, group_id, owner_id, snapshot_version)
        if start_chunk_index < 0 or limit < 1:
            raise invalid_state("Invalid source chunk page")
        chunks = self._passages.get(source_id, {})
        visible = self.visible_excerpt_ranges(include_hidden)
        chunks = {
            i: [p for p in parts if (source_id, i, p.char_start, p.char_end) in visible]
            for i, parts in chunks.items()
        }
        chunks = {i: parts for i, parts in chunks.items() if parts}
        return [
            passage
            for index in islice((i for i in chunks if i >= start_chunk_index), limit)
            for passage in chunks[index]
        ]

    def visible_excerpt_ranges(self, include_hidden=False):
        from app.agent.tools._common import Scope

        scope = Scope(self.snapshot, include_hidden)
        return {
            (ev.source_id, ev.chunk_index, start, end)
            for rid, rows in self._evidence.items()
            if rid not in scope.hidden_relations
            for ev in rows
            if ev.id in self.excerpts
            for _, start, end in [self.excerpts[ev.id]]
        }

    def allows_source_range(self, source_id, chunk, start, end):
        return any(
            (start, end) == (p.char_start, p.char_end)
            for p in self._passages.get(source_id, {}).get(chunk, ())
        )

    def allows_source_tag(self, binding, quote=None):
        if binding.char_range is MISSING or binding.chunk_index is MISSING:
            return False
        if binding.evidence_id is not MISSING:
            return self.allows_excerpt(binding, quote)
        return any(
            binding.char_range == (p.char_start, p.char_end)
            and (quote is None or quote in (p.text, p.text[:600]))
            for p in self._passages.get(binding.source_id, {}).get(
                binding.chunk_index, ()
            )
        )

    def allows_excerpt(self, binding, quote=None):
        entry = self.excerpts.get(binding.evidence_id)
        if entry is None or binding.char_range is MISSING:
            return False
        ev, start, end = entry
        return (
            (ev.source_id, ev.chunk_index) == (binding.source_id, binding.chunk_index)
            and binding.char_range == (start, end)
            and (quote is None or quote in (ev.excerpt, ev.excerpt[:600]))
        )

    def clean_focus(self, view: AgentViewHint) -> AgentViewHint:
        from app.agent.tools._common import Scope

        scope = Scope(self.snapshot, False)
        visible = {
            "entity": (scope.entities.keys() - scope.hidden_entities)
            | {
                alias
                for alias, canonical in scope.canonical.items()
                if canonical not in scope.hidden_entities
            },
            "relation": scope.relations.keys() - scope.hidden_relations,
            "source": scope.sources.keys(),
            "review": scope.reviews.keys() - scope.hidden_reviews,
        }
        detail = view.open_detail
        if detail not in (None, MISSING) and detail.id not in visible.get(
            detail.kind, ()
        ):
            detail = MISSING
        return view.model_copy(
            update={
                "selected_ids": [
                    key
                    for key in view.selected_ids
                    if any(key in ids for ids in visible.values())
                ],
                "open_detail": detail,
            }
        )

    def missing_focus(self, view: AgentViewHint) -> bool:
        return self.clean_focus(view) != view


async def project_material_reads(
    reads: AgentReads,
    snapshot: SnapshotV2,
    *,
    case_id: str,
    group_id: str,
    owner_id: str,
    as_of_ts: int,
) -> MaterialReads:
    scope = {"case_id": case_id, "group_id": group_id, "owner_id": owner_id}
    if snapshot.case.id != case_id:
        raise not_found()
    version = snapshot.version
    pinned = await reads.get_snapshot(**scope)
    _check_pin(pinned, case_id, version)
    args = scope | {"snapshot_version": version}

    entities = [
        e.model_copy(update={"manual_notes": None, "manual_metadata": None})
        for e in pinned.entities
        if (
            e.first_seen_override_ts
            if e.first_seen_override_ts is not None
            else e.first_seen_ts
        )
        <= as_of_ts
    ]
    entity_ids = {e.id for e in entities}
    candidates = [
        r
        for r in pinned.relations
        if r.display_valid_at_ts <= as_of_ts
        and {r.from_entity, r.to_entity} <= entity_ids
    ]
    expected_counts = {r.id: r.evidence_count for r in candidates if r.evidence_count}
    sourced = list(expected_counts)
    details = {}
    for start in range(0, len(sourced), 200):
        batch = sourced[start : start + 200]
        page = await reads.read_relations_evidence_batch(**args, relation_ids=batch)
        if any(len(page.get(key, ())) != expected_counts[key] for key in batch):
            raise invalid_state("Timeline evidence data unavailable")
        details.update(page)

    sources_by_id = {s.id: s for s in pinned.sources}
    timed = {
        r.id: [
            ev
            for ev in details.get(r.id, ())
            if ev.source_id in sources_by_id and assertion_start(ev, r) <= as_of_ts
        ]
        for r in candidates
    }
    chunks = await _read_linked_chunks(reads, args, timed)
    excerpts = {}
    evidence = {}
    omitted = False
    for rid, assertions in timed.items():
        approved = evidence[rid] = []
        for ev in assertions:
            chunk = chunks.get((ev.source_id, ev.chunk_index))
            span = locate_excerpt(ev, chunk) if chunk is not None else None
            if span is None:
                omitted = True
                continue
            approved.append(ev)
            excerpts[ev.id] = (ev, *span)

    ranges = defaultdict(lambda: defaultdict(dict))
    for ev, start, end in sorted(
        excerpts.values(),
        key=lambda entry: (
            entry[0].source_id,
            entry[0].chunk_index,
            entry[1],
            entry[2],
        ),
    ):
        ranges[ev.source_id][ev.chunk_index][start, end] = AgentSourceChunk(
            ev.chunk_index, ev.excerpt, char_start=start, full_chunk=False
        )
    passages = {
        source_id: {index: list(rows.values()) for index, rows in groups.items()}
        for source_id, groups in ranges.items()
    }
    source_ids = {ev.source_id for rows in timed.values() for ev in rows}
    sources = [
        source.model_copy(
            update={
                "tier_reason": MISSING,
                "reference_time_reason": MISSING,
                "notes": MISSING,
                "url": MISSING,
                "error": MISSING,
                "warnings": MISSING,
                "stage": None,
                "replaces_source_id": MISSING,
            }
        )
        for source in pinned.sources
        if source.id in source_ids
    ]

    relation_ids = {r.id for r in candidates}
    reviews = [
        item
        for item in pinned.reviews
        if (
            set(item.conflict_relation_ids)
            | {
                key
                for key in (
                    item.target_relation_id,
                    item.trigger_relation_id,
                    item.suggested_winner_id,
                )
                if key is not None
            }
        )
        <= relation_ids
        and (item.trigger_evidence_id is None or item.trigger_evidence_id in excerpts)
    ]
    open_reviews = {item.id: item.kind for item in reviews if item.status == "open"}
    relations = []
    chains = {}
    for r in candidates:
        approved = evidence[r.id]
        rows = timed[r.id]
        modality = r.modality
        if r.origin == "extracted" and "modality" not in r._authored_fields and rows:
            modality = min(
                (ev.modality for ev in rows),
                key=("denied", "suspected", "planned", "stated").index,
            )
        eligible = _eligible_excerpts(pinned, r.id, rows)
        members: dict[str, str] = {}
        origins = independent_chains(eligible, members=members)
        chains[r.id] = members
        kept_reviews = [key for key in r.open_review_ids if key in open_reviews]
        same = {members[item.id] for item in eligible if item.modality == modality}
        material = any(
            open_reviews[key] == "conflict"
            and r.id in pinned._material_conflict_member_ids.get(key, {r.id})
            for key in kept_reviews
        )
        state = r.verification_state
        if r.verification_origin == "auto":
            verified = (
                not material
                and modality != "suspected"
                and (
                    any(origins[key] == 1 for key in same)
                    or sum(origins[key] <= 2 for key in same) >= 2
                )
            )
            state = "verified" if verified else "unverified"
        update = {
            "modality": modality,
            "verification_state": state,
            "is_unsourced_hypothesis": r.origin == "manual"
            and state == "unverified"
            and r.analyst_record is not None
            and not rows
            and not r.evidence_deleted,
            "evidences": approved,
            "evidence_count": len(rows),
            "independent_origin_count": len(same),
            "has_synthetic_evidence": any(ev.synthetic for ev in approved),
            "possible_duplicate_of": [
                key for key in r.possible_duplicate_of if key in relation_ids
            ],
            "derived_from": [
                ref
                for ref in r.derived_from
                if ref.id in (relation_ids if ref.kind == "relation" else source_ids)
            ],
            "open_review_ids": kept_reviews,
            "has_open_conflict": any(
                open_reviews[key] == "conflict" for key in kept_reviews
            ),
            "has_open_timeline_proposal": any(
                open_reviews[key] == "timeline_proposal" for key in kept_reviews
            ),
        }
        if len(approved) != r.evidence_count:
            update.update(
                best_source_tier=min(
                    (ev.reliability_tier for ev in approved), default=None
                ),
            )
        if r.analyst_record is not None:
            update["analyst_record"] = r.analyst_record.model_copy(
                update={"note": None}
            )
        elif r.origin == "extracted" and len(timed[r.id]) != len(details.get(r.id, ())):
            primary = min(
                timed[r.id],
                key=lambda ev: (ev.reliability_tier, ev.origin_key, ev.id),
                default=None,
            )
            automatic = {
                "statement": primary.statement if primary else None,
                "asserted_by": primary.asserted_by if primary else None,
                "tags": primary.auto_tags if primary else [],
            }
            update.update(
                (field, value)
                for field, value in automatic.items()
                if field not in r._authored_fields
            )
        relations.append(r.model_copy(update=update))

    projected = pinned.model_copy(
        update={
            "entities": entities,
            "relations": relations,
            "sources": sources,
            "reviews": reviews,
            "layout": LayoutState(version=0, positions={}),
            "timeline": build_timeline_summary(
                entities, relations, [], pinned.case.timezone
            ),
        }
    )
    projected._evidence_chains = chains
    _check_pin(await reads.get_snapshot(**scope), case_id, version)
    return MaterialReads(
        projected, omitted, as_of_ts, group_id, owner_id, passages, evidence, excerpts
    )


def _check_pin(snapshot, case_id, version):
    if snapshot.case.id != case_id or snapshot.case.deletion_pending:
        raise not_found()
    if snapshot.version != version:
        raise stale_version(reason="graph_version_changed", version=snapshot.version)


def _eligible_excerpts(
    snapshot: SnapshotV2, relation_id: str, evidence: Sequence[EvidenceDetail]
) -> list[IndependentExcerpt]:
    sources = snapshot._rule_1a_sources
    live = sources.get(relation_id, {}) if sources is not None else None
    eligible = []
    for ev in evidence:
        lineage_id = None
        if ev.located == "none":
            continue
        if live is not None:
            source = live.get(ev.id)
            if source is None or source[0] != ev.source_id:
                continue
            lineage_id = source[1]
        elif ev.synthetic or ev.transcription_origin == "machine":
            continue
        eligible.append(
            IndependentExcerpt(
                id=ev.id,
                source_id=ev.source_id,
                origin_key=ev.origin_key,
                source_tier=ev.reliability_tier,
                modality=ev.modality,
                lineage_id=lineage_id,
            )
        )
    return eligible


async def _read_linked_chunks(reads, args, timed):
    keys = sorted(
        {
            (ev.source_id, ev.chunk_index)
            for assertions in timed.values()
            for ev in assertions
            if ev.located == "auto" and ev.excerpt
        }
    )
    requests: list[tuple[str, int, int]] = []
    for source_id, index in keys:
        if requests:
            source, start, size = requests[-1]
            if (
                source == source_id
                and start + size == index
                and size < _CHUNK_PAGE_SIZE
            ):
                requests[-1] = (source, start, size + 1)
                continue
        requests.append((source_id, index, 1))

    chunks = {}
    for start in range(0, len(requests), _CHUNK_BATCH):
        batch = requests[start : start + _CHUNK_BATCH]
        pages = await asyncio.gather(
            *(
                reads.read_source_chunks(
                    **args, source_id=source_id, start_chunk_index=index, limit=size
                )
                for source_id, index, size in batch
            )
        )
        for (source_id, index, size), page in zip(batch, pages, strict=True):
            seen = set()
            for chunk in page:
                key = (source_id, chunk.chunk_index)
                if not index <= chunk.chunk_index < index + size:
                    continue
                if key in seen:
                    chunks.pop(key, None)
                else:
                    chunks[key] = chunk
                    seen.add(key)
    return chunks
