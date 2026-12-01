"""Filter, count and page case relations [F6]."""

from bisect import bisect_right

from app.agent.material_reads import MaterialReads
from app.agent.tools._common import (
    NO_RESULTS,
    Cursor,
    QuoteSupport,
    Result,
    Scope,
    error,
    facets,
    hydrate_evidence,
    read_snapshot,
    temporal_status,
)
from app.agent.tools.base import ToolContext
from app.agent.tools.specs import LIST_RELATIONS, RELATION_LIMIT
from app.v2_schemas import Relation


def _order_key(relation: Relation, order: str) -> tuple:
    if order == "time":
        return relation.display_valid_at_ts, relation.id
    verification = {"verified": 0, "unverified": 1, "refuted": 2}
    return (
        verification[relation.verification_state],
        relation.best_source_tier or 4,
        -relation.independent_origin_count,
        relation.display_valid_at_ts,
        relation.id,
    )


class ListRelationsTool:
    spec = LIST_RELATIONS

    async def run(self, ctx: ToolContext, args: dict):
        snapshot = await read_snapshot(ctx)
        scoped = isinstance(ctx.reads, MaterialReads)
        scope = Scope(snapshot, args.get("include_hidden", False))
        at = args.get("at_ts", "reference")
        reference = ctx.reads.as_of_ts if scoped else ctx.reference_ts
        at_ts = reference if at == "reference" else at
        window = args.get("window", "none")
        if window != "none" and (at != "reference" or window["start"] >= window["end"]):
            return error(
                "invalid_arguments", "时间窗口必须有序，并与回合参考时刻一起使用。"
            )
        order = args.get("order", "time")
        try:
            cursor = Cursor(ctx, self.spec.name, args, snapshot.version)
            position = cursor.position
            if position is not None:
                size = 2 if order == "time" else 5
                if (
                    not isinstance(position, list)
                    or len(position) != size
                    or not isinstance(position[-1], str)
                    or any(type(value) is not int for value in position[:-1])
                ):
                    raise ValueError
        except ValueError:
            return error("invalid_arguments", "分页游标与查询不匹配。")

        entity_ids = {scope.entity_id(key) for key in args.get("entity_ids", [])}
        other_ids = {scope.entity_id(key) for key in args.get("other_entity_ids", [])}
        wanted_sources = set(args.get("source_ids", []))
        types = set(args.get("types", []))
        states = set(args.get("verification_states", []))
        modalities = set(args.get("modalities", []))
        open_filter = args.get("has_open_review", "any")
        candidates = []
        for relation in snapshot.relations:
            left, right = relation.from_entity, relation.to_entity
            if types and relation.relation_type not in types:
                continue
            if states and relation.verification_state not in states:
                continue
            if modalities and relation.modality not in modalities:
                continue
            if not (
                (
                    (not entity_ids or left in entity_ids)
                    and (not other_ids or right in other_ids)
                )
                or (
                    (not entity_ids or right in entity_ids)
                    and (not other_ids or left in other_ids)
                )
            ):
                continue
            status = temporal_status(relation, at_ts)
            if (
                window == "none"
                and status == "future"
                and not args.get("include_future", False)
            ):
                continue
            if (
                window == "none"
                and status == "expired"
                and not args.get("include_history", True)
            ):
                continue
            if window != "none" and (
                relation.display_valid_at_ts >= window["end"]
                or (
                    relation.invalid_at_ts is not None
                    and relation.invalid_at_ts <= window["start"]
                )
            ):
                continue
            is_open = (
                relation.has_open_conflict or relation.has_open_timeline_proposal
                if relation.id in scope.hidden_relations
                else bool(scope.review_flags(relation)["open_review_ids"])
            )
            if open_filter != "any" and is_open != open_filter:
                continue
            candidates.append((relation, is_open))

        if wanted_sources:
            direct = {
                relation.id
                for relation in snapshot.relations
                if any(
                    evidence.source_id in wanted_sources
                    for evidence in relation.evidences
                )
                or any(
                    ref.kind == "source" and ref.id in wanted_sources
                    for ref in relation.derived_from
                )
            }
            details = await hydrate_evidence(
                ctx,
                (relation for relation, _ in candidates if relation.id not in direct),
                snapshot.version,
            )
            direct.update(
                key
                for key, evidences in details.items()
                if any(ev.source_id in wanted_sources for ev in evidences)
            )
            candidates = [
                (rel, is_open) for rel, is_open in candidates if rel.id in direct
            ]

        rows = [
            (rel, is_open)
            for rel, is_open in candidates
            if rel.id not in scope.hidden_relations
        ]
        rows.sort(key=lambda pair: _order_key(pair[0], order))
        result = Result(ctx, snapshot.version, len(candidates) - len(rows))
        keys = [_order_key(rel, order) for rel, _ in rows]
        start = bisect_right(keys, tuple(position)) if position is not None else 0
        payload = {"items": [], "next_cursor": ""}
        cursor.mark_restart(payload)
        if position is None:
            payload["total"] = len(rows)
            payload["facets"] = facets(rows)
        limit = args.get("limit", RELATION_LIMIT)
        page = range(start, min(start + limit, len(rows)))
        result.support = await QuoteSupport.load(
            ctx, scope, (rows[i][0].id for i in page)
        )
        for index in page:
            relation = rows[index][0]
            row = scope.relation_row(relation, at_ts)
            if relation.is_unsourced_hypothesis:
                row["is_unsourced_hypothesis"] = True
            if relation.evidence_deleted:
                row["evidence_deleted"] = True
            if scoped:
                row["origin"] = relation.origin
            # A long statement or review list must leave room for pagination.
            for field in ("statement", "asserted_by"):
                if row[field] and len(row[field]) > 1000:
                    row[field] = row[field][:999] + "…"
            row["open_review_ids"] = row["open_review_ids"][:20]
            payload["items"].append(row)
            following = cursor.encode(keys[index]) if index + 1 < len(rows) else ""
            previous = payload["next_cursor"]
            payload["next_cursor"] = following
            if not result.fits(payload):
                payload["items"].pop()
                payload["next_cursor"] = previous
                break
            result.tag_relation_row(row, relation)
        count = len(payload["items"])
        ordering = "事件时间" if order == "time" else "证据强度"
        summary = (
            f"按{ordering}查到 {len(rows)} 条关系，本页列出 {count} 条。"
            if count
            else NO_RESULTS
        )
        return result.finish(cursor.summary(summary), payload)
