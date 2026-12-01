"""Offline verification of store ownership and mutation guards [07]."""

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app.config import Settings
from app.graph.case_deletion import delete_case_graph
from app.store import V2Neo4jStore, relations
from app.store.meta import Neo4jStore


@pytest.mark.asyncio
async def test_metadata_driver_ownership(monkeypatch):
    settings = Settings(_env_file=None)
    shared = AsyncMock()
    created = AsyncMock()
    factory = Mock(return_value=created)
    monkeypatch.setattr("app.store.meta.base.AsyncGraphDatabase.driver", factory)

    graph = V2Neo4jStore(shared)
    metadata = Neo4jStore.from_settings(settings, driver=graph.driver)
    assert metadata._driver is graph.driver
    factory.assert_not_called()
    await metadata.close()
    shared.close.assert_not_awaited()
    await graph.close()
    shared.close.assert_awaited_once()

    await Neo4jStore.from_settings(settings, driver=shared, owns_driver=True).close()
    assert shared.close.await_count == 2
    await Neo4jStore.from_settings(settings).close()
    factory.assert_called_once()
    created.close.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("group_id", ["", " ", None])
async def test_case_erasure_validates_scope_before_cypher(group_id):
    tx = AsyncMock()
    with pytest.raises(ValueError, match="group_id"):
        await delete_case_graph(tx, group_id)
    tx.run.assert_not_awaited()


@pytest.mark.asyncio
async def test_time_override_with_unchanged_projection_creates_no_decision(monkeypatch):
    @asynccontextmanager
    async def transaction(*_):
        yield object()

    relation = {
        "valid_at_ts": None,
        "valid_at_inferred": True,
        "display_valid_at_ts": 10,
        "invalid_at_ts": None,
    }
    store = SimpleNamespace(
        case_transaction=transaction,
        _relation_for_edit=AsyncMock(
            return_value={
                "relation": relation,
                "evidence": [],
                "has_material_open_conflict": False,
            }
        ),
        _check_version=AsyncMock(return_value=7),
        _incompatible_proposals=AsyncMock(return_value=[]),
        _patch=AsyncMock(),
        _advance=AsyncMock(return_value=8),
        _record_decision=AsyncMock(),
    )
    monkeypatch.setattr(relations, "_project", Mock(return_value=relation))
    result = await relations.RelationOps.patch_relation_times(
        store,
        group_id="group",
        case_id="case",
        relation_id="r",
        expected_version=1,
        invalid_at_ts=20,
    )
    assert result == {"version": 7, "decision_id": None}
    store._incompatible_proposals.assert_not_awaited()
    store._patch.assert_not_awaited()
    store._advance.assert_not_awaited()
    store._record_decision.assert_not_awaited()
