"""List compact review rows and roles with visibility filtering [F6]."""

from app.agent.tools._common import (
    NO_RESULTS,
    QuoteSupport,
    Result,
    Scope,
    read_snapshot,
    review_members,
)
from app.agent.tools.base import ToolContext
from app.agent.tools.specs import LIST_REVIEWS, REVIEW_DEFAULT_LIMIT


class ListReviewsTool:
    spec = LIST_REVIEWS

    async def run(self, ctx: ToolContext, args: dict):
        snapshot = await read_snapshot(ctx)
        scope = Scope(snapshot, args.get("include_hidden", False))
        relation_id = args.get("relation_id", "")
        status = args.get("status", "open")
        matched = [
            review
            for review in snapshot.reviews
            if review.status == status
            and (not relation_id or relation_id in review_members(review))
        ]
        rows = [review for review in matched if review.id not in scope.hidden_reviews]
        rows.sort(key=lambda review: (-review.updated_at_ts, review.id))
        result = Result(ctx, snapshot.version, len(matched) - len(rows))
        payload = {"items": [], "total": len(rows)}
        page = rows[: args.get("limit", REVIEW_DEFAULT_LIMIT)]
        result.support = await QuoteSupport.load(
            ctx, scope, (key for review in page for key in review_members(review))
        )
        for review in page:
            payload["items"].append(scope.review_row(review))
            if not result.fits(payload):
                payload["items"].pop()
                break
        count = len(payload["items"])
        conflicts = sum(row["kind"] == "conflict" for row in payload["items"])
        return result.finish(
            f"共 {len(rows)} 项复核，本页有 {conflicts} 项主张冲突、{count - conflicts} 项时间提议。"
            if count
            else NO_RESULTS,
            payload,
        )
