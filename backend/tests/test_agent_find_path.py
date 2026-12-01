"""Shared F5/F6 path contracts and agent citation behavior."""

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.agent.tools.find_path import FindPathTool, find_shortest_path
from app.agent.tools.read_evidence import ReadEvidenceTool
from tests.agent_read_fixtures import neutral  # noqa: F401

VECTORS = json.loads(
    (Path(__file__).parents[2] / "fixtures/contracts/path-vectors.json").read_text()
)


@pytest.mark.parametrize("vector", VECTORS, ids=lambda vector: vector["name"])
def test_shared_path_vectors(vector):
    entities = [
        SimpleNamespace(id=key, hidden=key in vector.get("hidden_entities", []))
        for key in vector["entities"]
    ]
    defaults = {
        "display_valid_at_ts": 100,
        "invalid_at_ts": None,
        "is_unsourced_hypothesis": False,
        "verification_state": "unverified",
        "hidden": False,
        "best_source_tier": 2,
        "has_synthetic_evidence": False,
        "evidences": [],
    }
    relations = [SimpleNamespace(**(defaults | row)) for row in vector["relations"]]
    result = find_shortest_path(
        entities,
        relations,
        vector["from"],
        vector["to"],
        1000,
        **vector.get("options", {}),
    )
    result["hops"] = [
        [h["relation"].id, h["reversed"], h["extra_relation_count"], h["is_historical"]]
        for h in result["hops"]
    ]
    assert result == vector["expected"]


@pytest.mark.asyncio
async def test_tool_citations_scope_and_hidden(request):
    ctx = request.getfixturevalue("neutral")
    tool = FindPathTool()
    result = await tool.run(
        ctx, {"from_entity_id": "e-merge", "to_entity_id": "e-power"}
    )
    assert result.payload["from_entity_id"] == "e-stop"
    assert result.payload["found"]
    assert all(
        row["tag"].startswith("R") and "support" in row
        for row in result.payload["hops"]
    )
    assert len(result.issued_tags) == result.payload["hop_count"]
    hidden = await tool.run(
        ctx, {"from_entity_id": "e-hidden", "to_entity_id": "e-hidden"}
    )
    assert hidden.payload["unlock_hint"]["enable_hidden"]
    assert "停机隐藏" not in hidden.summary_zh
    assert hidden.excluded_hidden_count > 0
    unknown = await tool.run(
        ctx, {"from_entity_id": "missing", "to_entity_id": "e-stop"}
    )
    assert unknown.code == "not_found"


@pytest.mark.asyncio
async def test_tool_uses_existing_quote_and_time_filter(request):
    ctx = request.getfixturevalue("neutral")
    relation = ctx.reads.snapshot.relations[0]
    evidence = await ReadEvidenceTool().run(ctx, {"relation_id": relation.id})
    result = await FindPathTool().run(
        ctx,
        {
            "from_entity_id": relation.from_entity,
            "to_entity_id": relation.to_entity,
            "at_ts": ctx.reference_ts,
        },
    )
    hop = result.payload["hops"][0]
    assert hop["relation_id"] == relation.id
    assert evidence.issued_tags[0].tag in hop["support"]
    assert result.source_ids
    future = await FindPathTool().run(
        ctx,
        {
            "from_entity_id": "e-time",
            "to_entity_id": "e-power",
            "at_ts": ctx.reference_ts,
            "include_history": False,
        },
    )
    assert future.payload["reason"] == "disconnected_under_filters"
    assert future.payload["unlock_hint"]["enable_history"]
