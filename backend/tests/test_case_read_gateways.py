from threading import get_ident
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from starlette.datastructures import State

from app.api import v2_fixture
from app.api.gateways import FixtureGateway, LiveGateway
from app.api.v2_fixture import V2FixtureRepository
from app.config import Settings
from app.v2_schemas import CaseLayoutState


@pytest.mark.asyncio
async def test_case_read_gateways_share_the_wire_contract(tmp_path):
    repo = V2FixtureRepository(tmp_path)
    (case,) = repo.list_cases()
    fixture = FixtureGateway(repo, case.id)
    snapshot, etag = await fixture.get_snapshot_entry()
    relation_id = snapshot.relations[0].id
    layout = CaseLayoutState(**snapshot.layout.model_dump(), undo_decision_id=None)
    state = State(
        {
            "settings": Settings(case_namespace="gateway-tests"),
            "snapshot_service": SimpleNamespace(
                get_snapshot_entry=AsyncMock(return_value=(snapshot, etag))
            ),
            "read_port": SimpleNamespace(
                get_case_versions=AsyncMock(return_value=(snapshot.version, 0, 0))
            ),
            "intake_service": SimpleNamespace(
                list_sources=AsyncMock(return_value=snapshot.sources),
                list_image_drafts=AsyncMock(return_value=[]),
            ),
            "directory": SimpleNamespace(
                get_brief=AsyncMock(return_value=repo.get_brief(case.id)),
            ),
            "decision_service": SimpleNamespace(list=AsyncMock(return_value=[])),
            "case_service": SimpleNamespace(
                read_relation_evidence=AsyncMock(
                    return_value=repo.get_relation_evidence(case.id, relation_id)
                ),
            ),
            "layout_service": SimpleNamespace(get=AsyncMock(return_value=layout)),
        }
    )
    live = LiveGateway(state, case)

    assert await live.get_case() == await fixture.get_case()
    assert await live.get_snapshot_entry() == await fixture.get_snapshot_entry()
    assert await live.get_graph_version() == await fixture.get_graph_version()
    assert await live.list_sources() == await fixture.list_sources()
    assert await live.get_brief() == await fixture.get_brief()
    assert await live.list_decisions({}) == await fixture.list_decisions({})
    assert await live.list_image_drafts() == await fixture.list_image_drafts()
    assert await live.get_layout() == await fixture.get_layout()
    pin = {"snapshot_version": snapshot.version}
    assert await live.get_relation_evidence(
        relation_id, **pin
    ) == await fixture.get_relation_evidence(relation_id, **pin)


@pytest.mark.asyncio
async def test_fixture_gateway_precomputes_etag_and_reads_images_off_loop(
    tmp_path, monkeypatch
):
    hash_snapshot = Mock(wraps=v2_fixture.snapshot_etag)
    monkeypatch.setattr(v2_fixture, "snapshot_etag", hash_snapshot)
    repo = V2FixtureRepository(tmp_path)
    (case,) = repo.list_cases()
    gateway = FixtureGateway(repo, case.id)
    assert await gateway.get_snapshot_entry() == await gateway.get_snapshot_entry()
    hash_snapshot.assert_called_once()

    event_loop_thread = get_ident()

    def read_image(case_id, image_id):
        assert (case_id, image_id) == (case.id, "image")
        assert get_ident() != event_loop_thread
        return b"image bytes", "image/png"

    monkeypatch.setattr(repo, "get_image_bytes", read_image)
    assert await gateway.get_image_bytes("image") == (b"image bytes", "image/png")
