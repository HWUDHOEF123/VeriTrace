"""Object deletion invalidates proposals in the same case transaction [F2][F6]."""

import json

import pytest

from app.errors import AppError
from tests.test_v2_store_neo4j import (
    cases,  # noqa: F401 - pytest fixture
    entity,
    relation,
)

pytestmark = [pytest.mark.neo4j, pytest.mark.asyncio]


async def test_delete_objects_stales_only_pending_proposals_with_deleted_targets(cases):  # noqa: F811
    case, foreign = await cases(), await cases()
    await case.source()
    await case.publish(
        case.plan(
            entities=[entity(i) for i in ("X", "Y", "Z")],
            relations=[relation("deleted"), relation("surviving", "Y", "Z")],
            reviews=[
                {
                    "id": "conflict",
                    "kind": "conflict",
                    "conflict_relation_ids": ["deleted", "surviving"],
                }
            ],
        )
    )
    proposals = [
        ("entity", "pending", {"entities": {case.key("X"): 1}}),
        ("relation", "pending", {"relations": {"deleted": 1}}),
        ("review", "pending", {"reviews": {"conflict": 1}}),
        ("unrelated", "pending", {"entities": {case.key("Y"): 1}}),
        ("dismissed", "rejected", {"relations": {"deleted": 1}}),
    ]
    rows = [
        {
            "id": identity,
            "status": status,
            "payload": json.dumps(
                {
                    "expected_versions": {
                        "entities": {},
                        "relations": {},
                        "reviews": {},
                    }
                    | targets
                }
            ),
        }
        for identity, status, targets in proposals
    ]
    for group in (case, foreign):
        await group.query(
            """UNWIND $rows AS row
            CREATE (:VT_AgentNode {group_id:$group_id,id:row.id,kind:'proposal',
                                  status:row.status,payload_json:row.payload})""",
            rows=rows,
        )
    selection = case.scope | {"entity_ids": [case.key("X")]}
    preview = await case.store.preview_object_deletion(**selection)
    with pytest.raises(AppError) as stale:
        await case.store.delete_objects(**selection, expected_target_versions={})
    assert stale.value.code == "stale_version"
    assert (await case.props("VT_AgentNode", "entity"))["status"] == "pending"

    await case.store.delete_objects(
        **selection, expected_target_versions=preview["target_versions"]
    )
    for row in rows:
        actual = await case.props("VT_AgentNode", row["id"])
        assert actual["status"] == (
            "stale" if row["id"] in ("entity", "relation", "review") else row["status"]
        )
        assert actual["payload_json"] == row["payload"]
        assert (await foreign.props("VT_AgentNode", row["id"]))["status"] == row[
            "status"
        ]
    assert await case.props("VT_ReviewItem", "conflict") is None
    assert await case.props("VT_Relation", "surviving") is not None
