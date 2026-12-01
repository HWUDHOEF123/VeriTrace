"""Read-only projection of one published v2 graph revision [F2][F3][F4][F5]."""

import re
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from pydantic import MISSING

from app.graph_types import CORE_ENTITY_TYPE_ORDER, RawEntity
from app.review.models import EvidenceRecord, RelationStateInput
from app.review.projection import (
    is_conflict_exempt,
    is_unsourced_hypothesis,
    material_conflict_members,
    project_relation,
)
from app.review.topology import conflict_topology_stale
from app.snapshot.timeline import build_timeline_summary
from app.v2_schemas import (
    AnalystRecord,
    CaseInfoV2,
    EntityType,
    EntityV2,
    EvidenceSummary,
    LayoutState,
    MergedMemberRef,
    Relation,
    ReviewItem,
    SnapshotV2,
    SourceV2,
)

_EVIDENCE_SUMMARY_LIMIT = 3
_Row = Mapping[str, Any]


@dataclass(frozen=True)
class RawV2CaseGraph:
    """Published case-scoped rows, with Neo4j values normalized by the read port.

    The port flattens graph links into original relation endpoint IDs,
    evidence `relation_id`, review DTO role fields, `derived_from` references,
    and merge rows with `member_id`, `parent_id` and `merge_id`. Entity rows
    carry `uuid`, labels and optional `created_at_ts` in epoch milliseconds.
    Overlays and earliest published episode mentions are keyed by member UUID.
    """

    case: CaseInfoV2
    version: int
    layout: LayoutState
    entities: Sequence[_Row] = ()
    relations: Sequence[_Row] = ()
    evidences: Sequence[_Row] = ()
    reviews: Sequence[_Row] = ()
    sources: Sequence[SourceV2] = ()
    merges: Sequence[_Row] = ()
    entity_overlays: Mapping[str, _Row] = field(default_factory=dict)
    first_mention_ts: Mapping[str, int] = field(default_factory=dict)


def _active_roots(
    entity_ids: set[str], merges: Sequence[_Row]
) -> tuple[dict[str, str], dict[str, _Row]]:
    parents = {}
    for merge in merges:
        member, parent = merge["member_id"], merge["parent_id"]
        if merge.get("active", True) and member in entity_ids and parent in entity_ids:
            if member in parents:
                raise ValueError(f"Multiple active parents for entity {member}")
            parents[member] = merge

    roots: dict[str, str] = {}
    for member in entity_ids:
        path: dict[str, int] = {}
        current = member
        while current in parents and current not in roots and current not in path:
            path[current] = len(path)
            current = parents[current]["parent_id"]
        if current in path:
            # A corrupt cycle still needs one stable root for every entry path.
            cycle_start = path[current]
            root = min(node for node, index in path.items() if index >= cycle_start)
        else:
            root = roots.get(current, current)
        roots[root] = root
        roots.update(dict.fromkeys(path, root))
    return roots, parents


def _evidence_order(record: EvidenceRecord) -> tuple[int, str, str]:
    # Keep the order used to select the primary observation in project_relation.
    return record.source_tier, record.origin_key, record.id


def _evidence_summary(
    record: EvidenceRecord, row: _Row, source: SourceV2
) -> EvidenceSummary:
    optional = {
        key: row[key]
        for key in ("image_id", "transcription_origin")
        if row.get(key) is not None
    }
    return EvidenceSummary(
        id=record.id,
        source_id=record.source_id,
        origin_key=record.origin_key,
        episode_id=record.episode_id,
        chunk_index=record.chunk_index,
        reliability_tier=record.source_tier,
        reference_time_ts=record.reference_time_ts,
        title=source.title,
        excerpt=row["excerpt"],
        located=record.located,
        synthetic=source.synthetic,
        **optional,
    )


def _review_rows(
    raw_reviews: Sequence[_Row],
    relations: Mapping[str, _Row],
    evidence_owners: Mapping[str, str],
) -> list[tuple[ReviewItem, _Row]]:
    reviews = []
    for row in raw_reviews:
        kind = row["kind"]
        members = list(row.get("conflict_relation_ids", ()))
        target = row.get("target_relation_id")
        trigger_relation = row.get("trigger_relation_id")
        trigger_evidence = row.get("trigger_evidence_id")
        if kind == "conflict" and len(set(members)) < 2:
            continue
        if kind == "timeline_proposal" and (
            target is None
            or target == trigger_relation
            or (trigger_relation is None and trigger_evidence is None)
        ):
            continue
        if set(members) - relations.keys():
            continue
        if target is not None and target not in relations:
            continue
        if trigger_relation is not None and trigger_relation not in relations:
            continue
        if trigger_evidence is not None and (
            trigger_evidence not in evidence_owners
            or evidence_owners[trigger_evidence] != target
        ):
            continue
        reviews.append(
            (
                ReviewItem(
                    id=row["id"],
                    kind=kind,
                    status=row["status"],
                    reason=row["reason"],
                    resolution_note=row.get("resolution_note"),
                    created_at_ts=row["created_at_ts"],
                    updated_at_ts=row["updated_at_ts"],
                    resolved_at_ts=row.get("resolved_at_ts"),
                    version=row["version"],
                    conflict_relation_ids=members,
                    target_relation_id=target,
                    trigger_relation_id=trigger_relation,
                    trigger_evidence_id=trigger_evidence,
                    proposed_invalid_at_ts=row.get("proposed_invalid_at_ts"),
                    suggested_winner_id=row.get("suggested_winner_id"),
                    stale=row.get("stale", False),
                    stale_reason=row.get("stale_reason"),
                ),
                row,
            )
        )
    return reviews


def _stale_reason(
    review: ReviewItem, relations: Mapping[str, Relation], roots: Mapping[str, str]
) -> str | None:
    if review.status != "open":
        return None
    if review.target_relation_id is not None:
        target = relations[review.target_relation_id]
        proposed_end = review.proposed_invalid_at_ts
        if proposed_end is not None and proposed_end <= target.display_valid_at_ts:
            return "建议结束时间必须晚于目标关系的开始时间"
        if target.invalid_at_ts is not None and proposed_end in (
            None,
            target.invalid_at_ts,
        ):
            return "目标关系已结束"
    elif conflict_topology_stale(
        (
            (relations[i].raw_from_entity, relations[i].raw_to_entity)
            for i in review.conflict_relation_ids
        ),
        roots,
    ):
        return "冲突成员的端点已因实体合并而重合"
    return None


def _project_entities(
    raw: RawV2CaseGraph,
    entity_rows: Mapping[str, _Row],
    roots: Mapping[str, str],
    parents: Mapping[str, _Row],
    starts: Mapping[str, int],
) -> list[EntityV2]:
    groups: dict[str, list[RawEntity]] = defaultdict(list)
    for entity_id, row in sorted(entity_rows.items()):
        groups[roots[entity_id]].append(
            RawEntity(
                uuid=entity_id,
                name=row["name"],
                labels=list(row.get("labels", ())),
                summary=row.get("summary", ""),
                created_at_ms=row.get("created_at_ts", 0),
            )
        )

    entities = []
    for root_id, members in sorted(groups.items()):
        row = entity_rows[root_id]
        overlay = raw.entity_overlays.get(root_id, {})
        entity_type, unclassified = resolve_entity_type(row.get("labels", ()))
        merged_members = [
            MergedMemberRef(
                id=member.uuid,
                name=member.name,
                type=resolve_entity_type(member.labels)[0],
                merge_id=parents[member.uuid]["merge_id"],
            )
            for member in members
            if member.uuid != root_id
        ]
        aliases = _collect_entity_aliases(
            row["name"],
            members,
            raw.case.settings.known_aliases,
            [
                alias
                for member in members
                for alias in entity_rows[member.uuid].get("aliases", ())
            ],
        )
        override = overlay.get("first_seen_override_ts")
        first_seen = override if override is not None else starts.get(root_id)
        if first_seen is None:
            first_seen = min(
                (
                    raw.first_mention_ts[m.uuid]
                    for m in members
                    if m.uuid in raw.first_mention_ts
                ),
                default=min(m.created_at_ms for m in members),
            )
        display_name = (overlay.get("display_name") or "").strip() or None
        origin = row.get("vt_origin", "extracted")
        entities.append(
            EntityV2(
                id=root_id,
                name=row["name"],
                display_name=display_name,
                type=entity_type,
                unclassified=unclassified,
                aliases=aliases,
                merged_ids=[member.id for member in merged_members],
                merged_members=merged_members,
                summary=row.get("summary")
                or next((m.summary for m in members if m.summary), ""),
                first_seen_ts=first_seen,
                first_seen_override_ts=override,
                origin="graphiti" if origin == "extracted" else origin,
                manual_notes=row.get("vt_manual_notes"),
                manual_created_at_ts=row.get("vt_manual_created_at_ts"),
                manual_metadata=row.get("manual_metadata"),
                hidden=overlay.get("hidden", False),
                **(
                    {"subtype": row["subtype"]}
                    if row.get("subtype") is not None
                    else {}
                ),
            )
        )
    return entities


def build_v2_snapshot(raw: RawV2CaseGraph) -> SnapshotV2:
    """Project active roots, evidence, reviews and relation state from scoped rows."""
    entity_rows = {row["uuid"]: row for row in raw.entities}
    roots, parents = _active_roots(set(entity_rows), raw.merges)
    relation_rows = {
        row["id"]: row
        for row in raw.relations
        if row["raw_from_entity"] in roots and row["raw_to_entity"] in roots
    }
    sources = {source.id: source for source in raw.sources}
    evidence_by_relation: dict[str, list[tuple[EvidenceRecord, _Row]]] = defaultdict(
        list
    )
    evidence_owners = {}
    for row in raw.evidences:
        relation_id = row["relation_id"]
        if (
            row.get("record_kind", "source_excerpt") == "source_excerpt"
            and relation_id in relation_rows
            and row.get("source_id") in sources
        ):
            record = EvidenceRecord.model_validate(row)
            evidence_by_relation[relation_id].append((record, row))
            evidence_owners[record.id] = relation_id

    reviews = _review_rows(raw.reviews, relation_rows, evidence_owners)
    open_reviews: dict[str, list[ReviewItem]] = defaultdict(list)
    exempt_members = {
        i
        for i, row in relation_rows.items()
        if is_conflict_exempt(row, len(evidence_by_relation[i]))
    }
    material_by_review = {
        review.id: material_conflict_members([row], exempt_members)
        for review, row in reviews
        if review.status == "open" and review.kind == "conflict"
    }
    material_conflicts = set().union(*material_by_review.values())
    for review, _ in reviews:
        if review.status != "open":
            continue
        linked_ids = set(review.conflict_relation_ids)
        if review.target_relation_id is not None:
            linked_ids.add(review.target_relation_id)
        if review.trigger_relation_id is not None:
            linked_ids.add(review.trigger_relation_id)
        for relation_id in linked_ids:
            open_reviews[relation_id].append(review)

    relations = {}
    chains = {}
    rule_1a_sources = {}
    starts: dict[str, int] = {}
    lineage_targets = {"relation": relation_rows, "source": sources}
    for relation_id, row in sorted(relation_rows.items()):
        evidence = evidence_by_relation[relation_id]
        evidence.sort(key=lambda item: _evidence_order(item[0]))
        state = RelationStateInput.model_validate(
            dict(row)
            | {
                "evidences": tuple(record for record, _ in evidence),
                "has_material_open_conflict": relation_id in material_conflicts,
            }
        )
        pinned_start = (
            not evidence
            and state.valid_at_ts is None
            and state.valid_at_ts_override is None
            and row.get("display_valid_at_ts") is not None
        )
        if pinned_start:
            # Rule 2A preserves the prior display start after the final source is gone.
            state.valid_at_ts = row["display_valid_at_ts"]
        members = {}
        fields = project_relation(state, chain_members=members).model_dump()
        if members:
            chains[relation_id] = members
        if evidence:
            rule_1a_sources[relation_id] = {
                record.id: (record.source_id, record.lineage_id)
                for record, _ in evidence
                if record.eligible_for_rule_1a and record.located != "none"
            }
        if pinned_start:
            fields.update(valid_at_ts=None, valid_at_inferred=True)

        raw_from, raw_to = row["raw_from_entity"], row["raw_to_entity"]
        from_entity, to_entity = roots[raw_from], roots[raw_to]
        for root in (from_entity, to_entity):
            start = fields["display_valid_at_ts"]
            starts[root] = min(starts.get(root, start), start)
        linked_reviews = open_reviews[relation_id]
        relations[relation_id] = Relation(
            id=relation_id,
            from_entity=from_entity,
            to_entity=to_entity,
            raw_from_entity=raw_from,
            raw_to_entity=raw_to,
            relation_type=row["relation_type"],
            predicate=row["predicate"],
            origin=state.origin,
            evidence_deleted=state.evidence_deleted,
            has_synthetic_evidence=any(
                sources[record.source_id].synthetic for record, _ in evidence
            ),
            evidences=[
                _evidence_summary(record, item, sources[record.source_id])
                for record, item in evidence[:_EVIDENCE_SUMMARY_LIMIT]
            ],
            analyst_record=AnalystRecord.model_validate(row["analyst_record"])
            if row.get("analyst_record") is not None
            else None,
            is_unsourced_hypothesis=is_unsourced_hypothesis(
                dict(row) | fields, fields["evidence_count"]
            ),
            derived_from=[
                ref
                for ref in row.get("derived_from", ())
                if ref["id"] in lineage_targets[ref["kind"]]
            ],
            possible_duplicate_of=[
                candidate
                for candidate in row.get("possible_duplicate_of") or ()
                if candidate in relation_rows
            ],
            open_review_ids=sorted(review.id for review in linked_reviews),
            has_open_conflict=any(
                review.kind == "conflict" for review in linked_reviews
            ),
            has_open_timeline_proposal=any(
                review.kind == "timeline_proposal" for review in linked_reviews
            ),
            hidden=row.get("hidden", False),
            version=row["version"],
            **fields,
        )
        relations[relation_id]._authored_fields = frozenset(
            field
            for field, overridden in (
                ("statement", state.statement_override is not None),
                ("modality", state.modality_override is not None),
                ("asserted_by", state.asserted_by_override is not MISSING),
                ("tags", state.tags_override is not None),
            )
            if overridden
        )

    projected_reviews = []
    for review, _ in reviews:
        derived_reason = _stale_reason(review, relations, roots)
        projected_reviews.append(
            review.model_copy(
                update={
                    "stale": review.stale or derived_reason is not None,
                    "stale_reason": review.stale_reason or derived_reason,
                }
            )
        )
    entities = _project_entities(raw, entity_rows, roots, parents, starts)
    projected_relations = list(relations.values())
    snapshot = SnapshotV2(
        schema_version="2.1",
        case=raw.case,
        version=raw.version,
        entities=entities,
        relations=projected_relations,
        reviews=sorted(projected_reviews, key=lambda item: item.id),
        sources=list(raw.sources),
        layout=raw.layout,
        timeline=build_timeline_summary(
            entities, projected_relations, raw.sources, raw.case.timezone
        ),
    )
    snapshot._evidence_chains = chains
    snapshot._rule_1a_sources = rule_1a_sources or None
    snapshot._material_conflict_member_ids = material_by_review
    return snapshot


_BILINGUAL_PAREN_RE = re.compile(r"^(.+?)\s*[（(]([^()（）]{1,60})[）)]\s*$")


_SENTENCE_END_PUNCT = frozenset("。！？.!?")


def _collect_entity_aliases(
    canonical_name: str,
    group_entities: Sequence[RawEntity],
    known_aliases: Sequence[Sequence[str]],
    manual_aliases: Sequence[str] = (),
) -> list[str]:
    """Collect aliases from explicit aliases, merged names, and case naming hints [F2][03][08]."""
    canonical_stripped = canonical_name.strip()
    alias_set: set[str] = {
        e.name.strip() for e in group_entities if e.name and e.name.strip()
    }
    alias_set.update(alias.strip() for alias in manual_aliases if alias.strip())
    match_tokens: set[str] = set(alias_set)
    if canonical_stripped:
        match_tokens.add(canonical_stripped)

    seed_tokens = list(match_tokens)
    for token in seed_tokens:
        match = _BILINGUAL_PAREN_RE.match(token)
        if not match:
            continue
        outer = match.group(1).strip()
        inner = match.group(2).strip()
        if any(ch in _SENTENCE_END_PUNCT for ch in inner):
            continue
        if outer:
            match_tokens.add(outer)
            alias_set.add(outer)
        if inner:
            match_tokens.add(inner)
            alias_set.add(inner)

    match_tokens_lower = {t.strip().lower() for t in match_tokens if t.strip()}
    for group in known_aliases:
        cleaned_group = [str(g).strip() for g in group if str(g).strip()]
        norm_group = {g.lower() for g in cleaned_group}
        if match_tokens_lower & norm_group:
            alias_set.update(cleaned_group)

    if canonical_stripped:
        alias_set.discard(canonical_stripped)
    return sorted(alias_set)


def resolve_entity_type(labels: Sequence[str]) -> tuple[EntityType, bool]:
    """Return the first core entity type matching ``CORE_ENTITY_TYPE_ORDER``, else Concept unclassified."""
    label_set = set(labels)
    for entity_type in CORE_ENTITY_TYPE_ORDER:
        if entity_type in label_set:
            return entity_type, False
    return "Concept", True
