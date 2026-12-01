"""Read the latest case counts and timeline [F6]."""

from collections import Counter

from app.agent.tools._common import Result, Scope, is_material, read_snapshot, timestamp
from app.agent.tools.base import ToolContext
from app.agent.tools.specs import CASE_OVERVIEW
from app.snapshot.v2_builder import build_timeline_summary


class CaseOverviewTool:
    spec = CASE_OVERVIEW

    async def run(self, ctx: ToolContext, args: dict):
        snapshot = await read_snapshot(ctx)
        scope = Scope(snapshot, args.get("include_hidden", False))
        zone = snapshot.case.timezone
        entities = len(snapshot.entities) - len(scope.hidden_entities)
        verification = Counter(
            obj.verification_state
            for obj in snapshot.relations
            if obj.id not in scope.hidden_relations
        )
        tiers = Counter(source.reliability_tier for source in snapshot.sources)
        statuses = Counter(source.status for source in snapshot.sources)
        reviews = [
            review
            for review in snapshot.reviews
            if review.id not in scope.hidden_reviews and review.status == "open"
        ]
        kinds = Counter(review.kind for review in reviews)
        timeline = snapshot.timeline
        if scope.hidden_entities or scope.hidden_relations:
            timeline = build_timeline_summary(
                [
                    entity
                    for entity in snapshot.entities
                    if entity.id not in scope.hidden_entities
                ],
                [
                    relation
                    for relation in snapshot.relations
                    if relation.id not in scope.hidden_relations
                ],
                snapshot.sources,
                zone,
            )
        payload = {
            "entity_count": entities,
            "relation_counts": {
                key: verification[key] for key in ("unverified", "verified", "refuted")
            },
            "source_counts": {
                "by_tier": {str(tier): tiers[tier] for tier in (1, 2, 3)},
                "failed": statuses["failed"],
                "partial": statuses["partial"],
            },
            "open_review_counts": {
                "conflict": kinds["conflict"],
                "timeline_proposal": kinds["timeline_proposal"],
                "material_conflict": sum(
                    review.kind == "conflict" and is_material(snapshot, review)
                    for review in reviews
                ),
            },
            "timeline": {
                **timestamp("min", timeline.min_ts, zone),
                **timestamp("max", timeline.max_ts, zone),
                "milestones": [],
            },
        }
        result = Result(
            ctx,
            snapshot.version,
            len(scope.hidden_entities)
            + len(scope.hidden_relations)
            + len(scope.hidden_reviews),
        )
        milestones = payload["timeline"]["milestones"]
        for item in timeline.milestones[:12]:
            milestones.append(
                {
                    "ts": item.ts,
                    "time": timestamp("time", item.ts, zone)["time"],
                    "kind": item.kind,
                    "count": item.count,
                    "relation_count": item.relation_count,
                    "relation_ids": [
                        key
                        for key in item.relation_ids
                        if key not in scope.hidden_relations
                    ],
                    "source_ids": item.source_ids,
                }
            )
            if not result.fits(payload):
                milestones.pop()
                break
        return result.finish(
            f"查看案件概览，共 {entities} 个实体、{verification.total()} 条关系、{len(reviews)} 项开放复核。",
            payload,
        )
