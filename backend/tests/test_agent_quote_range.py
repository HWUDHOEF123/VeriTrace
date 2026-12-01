"""HTTP contracts for reopening the exact F6 source citation range [08][11]."""

import json
from contextlib import asynccontextmanager
from dataclasses import replace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from app.agent.ledger import EXACT_QUOTE_DIGESTS, quote_digest
from app.agent.schemas import SourceTag, StepPayloadInternal, StoredStepNode
from app.agent.tree import REDACTED, AgentScope
from app.api.v2_fixture import V2FixtureRepository
from app.config import Settings, get_settings
from app.neo4j_store import Neo4jStore
from tests.fakes.agent import MemoryAgentStore
from tests.test_agent_golden import make_app
from tests.test_v2_store_neo4j import cases as neo4j_cases

cases = neo4j_cases
pytestmark = pytest.mark.asyncio
ROOT = "/api/v1/cases/case/agent/nodes"
UNAVAILABLE = {"code": "not_found", "message": "Agent quote not found"}
PREFIX = "🧪前文。"
FIRST = "第一段🧭" * 175
SECOND = "另一段😀" * 160
CHUNK = PREFIX + FIRST + "分界" + SECOND + "保密后文"


def _step(node_id="step", *, source_id="s", version=7):
    start = len(PREFIX)
    second = start + len(FIRST) + len("分界")
    return StoredStepNode(
        id=node_id,
        session_id="session",
        turn_id="turn",
        seq=1,
        parent_id="turn",
        status="done",
        created_at_ts=1,
        case_version=version,
        source_ids=[source_id],
        payload=StepPayloadInternal(
            name="read_source",
            args={},
            result_json={},
            summary_zh="已载入卷宗",
            issued_tags=[
                SourceTag(
                    tag="S1",
                    source_id=source_id,
                    chunk_index=0,
                    char_range=(start, start + len(FIRST)),
                    read_version=version,
                ),
                SourceTag(
                    tag="S2",
                    source_id=source_id,
                    chunk_index=0,
                    char_range=(second, second + len(SECOND)),
                    read_version=version,
                ),
                SourceTag(
                    tag="S3", source_id=source_id, chunk_index=0, read_version=version
                ),
            ],
            quotes={"S1": FIRST[:600], "S2": SECOND[:600], "S3": "无法定位"},
        ),
    )


async def _seed(store, scope, node):
    await store.agent_create_session(scope, node.session_id, 1, "")
    store.nodes[scope.group_id, node.session_id].append(node)


def _app(store, **settings):
    cfg = Settings(
        _env_file=None,
        **(
            {"app_mode": "live", "auth_required": False, "live_sample_case_ids": ()}
            | settings
        ),
    )
    return make_app(store, cfg, Mock())


@asynccontextmanager
async def _client(app):
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        yield client


def _scope(app, case_id="case", owner="local", *, sample=False):
    return AgentScope(case_id, app.state.settings.group_id(case_id), owner, sample)


async def test_full_range_reopens_two_historical_unicode_ranges():
    store = MemoryAgentStore(version=10)
    app = _app(store)
    await _seed(store, _scope(app), _step())
    store.agent_original_chunk = AsyncMock(return_value=CHUNK)
    async with _client(app) as client:
        for tag, text in (("S1", FIRST), ("S2", SECOND)):
            url = f"{ROOT}/step/quote/{tag}"
            ordinary = await client.get(url)
            assert ordinary.raise_for_status().json() == {"text": text[:600]}
            assert "no-store" in ordinary.headers["cache-control"]
            full = await client.get(
                url,
                params={"full_range": "true", "source_id": "foreign", "char_start": 0},
            )
            assert full.raise_for_status().json() == {"text": text}
            assert "no-store" in full.headers["cache-control"]
        url = f"{ROOT}/step/quote/S3"
        assert (await client.get(url)).json() == {"text": "无法定位"}
        unavailable = await client.get(url, params={"full_range": "true"})
        assert (unavailable.status_code, unavailable.json()) == (404, UNAVAILABLE)
    assert [
        call.args[1].tag for call in store.agent_original_chunk.await_args_list
    ] == ["S1", "S2"]


async def test_full_range_prefers_exact_wording_already_stored():
    store = MemoryAgentStore()
    app = _app(store)
    node = _step()
    first, second, _ = node.payload.issued_tags
    start, end = first.char_range
    node.payload.result_json = {
        "status": "ok",
        "tag": "S1",
        "source_id": first.source_id,
        "chunk_index": first.chunk_index,
        "char_start": start,
        "char_end": end,
        "text": FIRST,
    }
    start, _ = second.char_range
    node.payload.issued_tags[1] = second.model_copy(
        update={"char_range": (start, start + 10), "evidence_id": "short"}
    )
    node.payload.quotes["S2"] = SECOND[:10]
    await _seed(store, _scope(app), node)
    store.agent_original_chunk = AsyncMock(return_value=None)
    async with _client(app) as client:
        for tag, text in (("S1", FIRST), ("S2", SECOND[:10])):
            result = await client.get(f"{ROOT}/step/quote/{tag}?full_range=true")
            assert result.raise_for_status().json() == {"text": text}
    store.agent_original_chunk.assert_not_awaited()


@pytest.mark.parametrize("name", ["search", "read_evidence"])
async def test_timeline_tool_quote_requires_proven_exact_range(name):
    store = MemoryAgentStore()
    app = _app(store)
    node = _step()
    node.payload.name = name
    if name == "read_evidence":
        node.payload.issued_tags[0].evidence_id = "evidence"
    await _seed(store, _scope(app), node)
    store.agent_original_chunk = AsyncMock(return_value=CHUNK)
    async with _client(app) as client:
        route = f"{ROOT}/step/quote/S1?full_range=true"
        legacy = await client.get(route)
        assert (legacy.status_code, legacy.json()) == (404, UNAVAILABLE)
        store.agent_original_chunk.assert_not_awaited()

        node.payload.result_json = {EXACT_QUOTE_DIGESTS: {"S1": quote_digest(FIRST)}}
        exact = await client.get(route)
        assert exact.raise_for_status().json() == {"text": FIRST}

        store.agent_original_chunk.return_value = CHUNK.replace(
            FIRST, FIRST[:-1] + "改"
        )
        changed = await client.get(route)
        assert (changed.status_code, changed.json()) == (404, UNAVAILABLE)


async def test_full_range_checks_case_owner_and_issuing_step():
    store = MemoryAgentStore()
    app = _app(store)
    local = _scope(app)
    await _seed(store, replace(local, owner_id="another"), _step("foreign"))
    node = _step()
    node.payload.quotes.pop("S2")
    node.payload.issued_tags.pop(1)
    local_node = node.model_copy(update={"session_id": "local-session"})
    await _seed(store, local, local_node)
    await _seed(store, _scope(app, "another"), _step("other-case"))
    store.agent_original_chunk = AsyncMock(return_value=CHUNK)
    async with _client(app) as client:
        for path in (
            f"{ROOT}/foreign/quote/S1",
            f"{ROOT}/other-case/quote/S1",
            f"{ROOT}/step/quote/S2",
        ):
            result = await client.get(path, params={"full_range": "true"})
            assert (result.status_code, result.json()) == (404, UNAVAILABLE)
    store.agent_original_chunk.assert_not_awaited()


@pytest.mark.parametrize("chunk", [None, "different" + CHUNK, CHUNK[:100]])
async def test_full_range_with_unproven_chunk_is_unavailable(chunk):
    store = MemoryAgentStore()
    app = _app(store)
    await _seed(store, _scope(app), _step())
    store.agent_original_chunk = AsyncMock(return_value=chunk)
    async with _client(app) as client:
        app.state.agent_service.loop.reads = Mock(
            read_source_chunks=AsyncMock(return_value=[])
        )
        result = await client.get(f"{ROOT}/step/quote/S1?full_range=true")
        assert (result.status_code, result.json()) == (404, UNAVAILABLE)


@pytest.mark.parametrize("chunk", [None, CHUNK])
async def test_full_range_rechecks_redaction_after_reading_chunk(chunk):
    store = MemoryAgentStore()
    app = _app(store)
    node = _step()
    await _seed(store, _scope(app), node)

    async def erase_during_read(*_args):
        node.payload.quotes = dict.fromkeys(node.payload.quotes, REDACTED)
        return chunk

    store.agent_original_chunk = AsyncMock(side_effect=erase_during_read)
    async with _client(app) as client:
        app.state.agent_service.loop.reads = Mock(
            read_source_chunks=AsyncMock(return_value=[])
        )
        for tag in ("S1", "S2", "S3"):
            result = await client.get(f"{ROOT}/step/quote/{tag}?full_range=true")
            assert result.raise_for_status().json() == {"text": REDACTED}
            assert "no-store" in result.headers["cache-control"]
    store.agent_original_chunk.assert_awaited_once()


async def test_live_image_only_quote_falls_back_to_source_chunks():
    from app.agent.tools.base import AgentSourceChunk

    store = MemoryAgentStore()
    app = _app(store)
    await _seed(store, _scope(app), _step())
    store.agent_original_chunk = AsyncMock(return_value=None)
    reads = AsyncMock(return_value=[AgentSourceChunk(0, CHUNK)])
    async with _client(app) as client:
        app.state.agent_service.loop.reads = Mock(read_source_chunks=reads)
        result = await client.get(f"{ROOT}/step/quote/S1?full_range=true")
        assert result.raise_for_status().json() == {"text": FIRST}
    assert reads.await_args.kwargs["limit"] == 1


async def test_official_sample_uses_pinned_fixture_and_fixture_mode_stays_disabled():
    case = "scenario-a-nvidia"
    repo = V2FixtureRepository(case_ids=[case])
    snapshot = repo.get_snapshot(case)
    source, chunk = next(
        (source, chunk)
        for source in snapshot.sources
        for chunk in repo.read_source_chunks(
            case, source.id, snapshot_version=snapshot.version
        )
        if len(chunk.text) > 706
    )
    start, end = 7, 707
    original = chunk.text[start:end]
    node = _step(source_id=source.id, version=snapshot.version)
    node.payload.issued_tags = [
        SourceTag(
            tag="S1",
            source_id=source.id,
            chunk_index=chunk.index,
            char_range=(start, end),
            read_version=snapshot.version,
        ),
        SourceTag(
            tag="S2",
            source_id=source.id,
            chunk_index=chunk.index,
            char_range=(start, end),
            read_version=snapshot.version - 1,
        ),
    ]
    node.payload.quotes = dict.fromkeys(("S1", "S2"), original[:600])
    route = f"/api/v1/cases/{case}/agent/nodes/step/quote"
    store = MemoryAgentStore()
    live = _app(store, live_sample_case_ids=(case,))
    await _seed(store, _scope(live, case, sample=True), node)
    async with _client(live) as client:
        result = await client.get(f"{route}/S1?full_range=true")
        assert result.raise_for_status().json() == {"text": original}
        stale = await client.get(f"{route}/S2?full_range=true")
        assert (stale.status_code, stale.json()) == (404, UNAVAILABLE)
    async with _client(_app(store, app_mode="fixture")) as client:
        result = await client.get(f"{route}/S1?full_range=true")
        assert result.status_code == 501
        assert result.json()["code"] == "fixture_read_only"


@pytest.mark.neo4j
async def test_live_full_range_requires_a_chunk_committed_at_issuance(cases):
    case = await cases(case_id="case")
    await case.source()
    await case.query(
        "MATCH (ch:IG_Chunk {group_id:$group_id,id:$chunk_id}) SET ch.text=$text",
        chunk_id=f"{case.source_id}:0",
        text=CHUNK,
    )
    publication = await case.publish(case.plan())
    await case.source(case.key("unrelated"))
    drift = await case.publish(case.plan(case.key("unrelated")), case.key("unrelated"))
    assert drift["version"] > publication["version"]
    app = _app(case.store, case_namespace=case.group_id.removesuffix("__case"))
    async with _client(app) as client:
        session = await client.post("/api/v1/cases/case/agent/sessions", json={})
        session_id = session.raise_for_status().json()["id"]
        for node_id, version in (
            ("step", publication["version"]),
            ("too-early", publication["version"] - 1),
        ):
            node = _step(node_id, source_id=case.source_id, version=version)
            await case.query(
                "CREATE (n:VT_AgentNode {group_id:$group_id}) SET n += $props",
                props=node.model_dump(exclude={"payload"})
                | {
                    "session_id": session_id,
                    "payload_json": node.payload.model_dump_json(),
                },
            )
        exact = await client.get(f"{ROOT}/step/quote/S1?full_range=true")
        assert exact.raise_for_status().json() == {"text": FIRST}
        early = await client.get(f"{ROOT}/too-early/quote/S1?full_range=true")
        assert (early.status_code, early.json()) == (404, UNAVAILABLE)
        await case.query(
            "MATCH (ch:IG_Chunk {group_id:$group_id,id:$chunk_id}) REMOVE ch.published_version",
            chunk_id=f"{case.source_id}:0",
        )
        legacy = await client.get(f"{ROOT}/step/quote/S1?full_range=true")
        assert (legacy.status_code, legacy.json()) == (404, UNAVAILABLE)
        await case.store.delete_source(
            **case.scope, source_id=case.source_id, expected_version=drift["version"]
        )
        deleted = await client.get(f"{ROOT}/step/quote/S1?full_range=true")
        assert deleted.raise_for_status().json() == {"text": REDACTED}


@pytest.mark.neo4j
async def test_live_image_only_full_range_reads_confirmed_draft(cases):
    case = await cases(case_id="case")
    source = "image"
    await case.query(
        "MATCH (c:IG_Case {group_id:$group_id,id:$case_id}) SET c.template='general'"
    )
    await case.query(
        "CREATE (:IG_Source {group_id:$group_id,case_id:$case_id,id:$source, "
        "kind:'image',status:'committed',draft_id:'draft',current_chunk:0}), "
        "(:IG_ImageDraft {group_id:$group_id,id:'draft',confirmed_source_id:$source,images_json:$images})",
        source=source,
        images=json.dumps([{"description_zh": FIRST}]),
    )
    version = (await case.store.get_case_versions(**case.scope))[0]
    app = _app(case.store, case_namespace=case.group_id.removesuffix("__case"))
    async with _client(app) as client:
        directory = Neo4jStore.from_settings(get_settings())
        app.state.agent_service.loop.reads.read_port.directory_store = directory
        session = await client.post("/api/v1/cases/case/agent/sessions", json={})
        node = _step(source_id=source, version=version)
        node.payload.issued_tags[0].char_range = (0, len(FIRST))
        chunks = await app.state.agent_service.loop.reads.read_source_chunks(
            case_id="case",
            group_id=case.group_id,
            owner_id="local",
            source_id=source,
            snapshot_version=version,
            start_chunk_index=0,
            limit=1,
        )
        assert chunks and chunks[0].text == FIRST
        await case.query(
            "CREATE (n:VT_AgentNode {group_id:$group_id}) SET n += $props",
            props=node.model_dump(exclude={"payload"})
            | {
                "session_id": session.raise_for_status().json()["id"],
                "payload_json": node.payload.model_dump_json(),
            },
        )
        result = await client.get(f"{ROOT}/step/quote/S1?full_range=true")
        assert result.raise_for_status().json() == {"text": FIRST}
        await directory.close()
