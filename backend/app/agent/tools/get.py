"""Inspect explicitly requested case objects without returning analyst notes [F6]."""

from collections import Counter

from app.agent.material_reads import MaterialReads
from app.agent.tools._common import (
    NO_RESULTS,
    QuoteSupport,
    Result,
    Scope,
    error,
    facets,
    hydrate_evidence,
    read_snapshot,
    review_members,
    source_time_origin,
    timestamp,
)
from app.agent.tools.base import ToolContext
from app.agent.tools.specs import GET, GET_IDS_LIMIT


class GetTool:
    spec = GET

    async def run(self, ctx: ToolContext, args: dict):
        ids = args["ids"]
        if not 1 <= len(ids) <= GET_IDS_LIMIT:
            return error("invalid_arguments", "每次须提供 1 至 10 个对象 ID。")
        snapshot = await read_snapshot(ctx)
        scoped = isinstance(ctx.reads, MaterialReads)
        scope = Scope(snapshot, args.get("include_hidden", False))
        result = Result(ctx, snapshot.version)
        zone = snapshot.case.timezone
        payload = {"items": [], "missing_ids": []}
        sources = set(ids).intersection(scope.sources)
        excerpt_counts, relation_counts = await self._source_outputs(
            ctx, scope, sources
        )
        members = [
            member
            for key in ids
            if key in scope.reviews and key not in scope.hidden_reviews
            for member in review_members(scope.reviews[key])
        ]
        result.support = await QuoteSupport.load(ctx, scope, [*ids, *members])
        seen = set()
        for key in dict.fromkeys(ids):
            key = scope.entity_id(key)
            if key in seen:
                continue
            seen.add(key)
            if (
                key in scope.hidden_entities
                or key in scope.hidden_relations
                or key in scope.hidden_reviews
            ):
                result.excluded += 1
                continue
            relation = scope.relations.get(key)
            entity = scope.entities.get(key)
            if entity is not None:
                related = []
                for rel in scope.relations.values():
                    if rel.id not in scope.hidden_relations and key in (
                        rel.from_entity,
                        rel.to_entity,
                    ):
                        related.append(
                            (rel, bool(scope.review_flags(rel)["open_review_ids"]))
                        )
                row = {
                    "kind": "entity",
                    "id": key,
                    "name": entity.display_name or entity.name,
                    "aliases": entity.aliases,
                    "type": entity.type,
                    "summary": entity.summary[:600],
                    **timestamp(
                        "first_seen",
                        entity.first_seen_override_ts
                        if entity.first_seen_override_ts is not None
                        else entity.first_seen_ts,
                        zone,
                    ),
                    "relation_facets": facets(related),
                    "merged_members": [
                        member.model_dump(mode="json")
                        for member in entity.merged_members
                    ],
                }
            elif relation is not None:
                row = {
                    "kind": "relation",
                    **scope.relation_row(
                        relation, ctx.reads.as_of_ts if scoped else ctx.reference_ts
                    ),
                    "predicate": relation.predicate,
                    **timestamp("valid_at", relation.valid_at_ts, zone),
                    "is_unsourced_hypothesis": relation.is_unsourced_hypothesis,
                    "evidence_deleted": relation.evidence_deleted,
                    "derived_from": [
                        {"kind": ref.kind, "id": ref.id}
                        for ref in relation.derived_from
                    ],
                    "confidence": relation.confidence,
                    "confidence_origin": relation.confidence_origin,
                    "evidence_count": relation.evidence_count,
                    "possible_duplicate_of": [
                        ref
                        for ref in relation.possible_duplicate_of
                        if ref not in scope.hidden_relations
                    ],
                }
                if scoped:
                    row["origin"] = relation.origin
            elif (source := scope.sources.get(key)) is not None:
                row = {
                    "kind": "source",
                    "id": key,
                    "source_kind": source.kind,
                    "source_type": source.source_type,
                    "title": source.title,
                    "reliability_tier": source.reliability_tier,
                    **timestamp("reference_time", source.reference_time_ts, zone),
                    "reference_time_origin": source_time_origin(source),
                    "status": source.status,
                    "current_chunk": source.current_chunk,
                    "chunk_count": source.chunk_count,
                    "evidence_count": excerpt_counts[key],
                    "relation_count": relation_counts[key],
                }
            elif (review := scope.reviews.get(key)) is not None:
                row = scope.review_row(review)
                row["review_kind"] = row.pop("kind")
                row["kind"] = "review"
            else:
                if not isinstance(ctx.reads, MaterialReads):
                    payload["missing_ids"].append(key)
                    if not result.fits(payload):
                        payload["missing_ids"].pop()
                continue
            payload["items"].append(row)
            if not result.fits(payload):
                payload["items"].pop()
                continue
            if relation is not None:
                result.tag_relation_row(row, relation)
        count = len(payload["items"])
        omitted = len(seen) - count - result.excluded - len(payload["missing_ids"])
        summary = f"查看 {count} 个对象。" if count else NO_RESULTS
        if omitted:
            summary += f"受结果长度限制，省略 {omitted} 个对象。"
        return result.finish(summary, payload)

    async def _source_outputs(self, ctx, scope, source_ids):
        excerpts, relations = Counter(), Counter()
        if not source_ids:
            return excerpts, relations
        visible = [
            row
            for row in scope.relations.values()
            if row.evidence_count and row.id not in scope.hidden_relations
        ]
        full = await hydrate_evidence(ctx, visible, scope.snapshot.version)
        for row in visible:
            outputs = [
                evidence.source_id
                for evidence in full.get(row.id, row.evidences)
                if evidence.source_id in source_ids
            ]
            excerpts.update(outputs)
            relations.update(set(outputs))
        return excerpts, relations
