"""Test-only graph projection inspection."""

from app.review.projection import is_unsourced_hypothesis
from app.store import Props, V2Neo4jStore
from app.store.base import _identity


async def read_relation_projection_inputs(
    store: V2Neo4jStore, group_id: str, relation_ids: set[str]
) -> dict[str, Props]:
    _identity(group_id, "group_id")
    async with store.driver.session() as session:
        inputs = await store._projection_inputs(session, group_id, relation_ids)
    for row in inputs.values():
        relation = row["relation"]
        relation["is_unsourced_hypothesis"] = is_unsourced_hypothesis(
            relation, len(row["evidence"])
        )
    return inputs
