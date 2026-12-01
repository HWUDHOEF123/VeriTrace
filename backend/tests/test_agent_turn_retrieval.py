"""Scripted F6 comparisons for the candidate turn loop and its selector seams."""

import asyncio
import json
from inspect import signature
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from app.agent import loop
from app.agent.schemas import PatchAgentSessionRequest
from app.agent.tools import registry
from app.agent.tools.base import AgentSourceChunk, ToolError, ToolResult
from app.agent.tools.get import GetTool
from app.agent.tree import REDACTED, AgentScope
from app.config import Settings
from app.errors import not_found, stale_version
from app.snapshot.v2_builder import build_v2_snapshot
from app.store import agent_sessions
from tests.fakes.agent import GOLDEN, TURN_BODY, MemoryAgentStore, frames, turn_request
from tests.test_agent_cutoff_loop import (
    EARLY,
    LATE_ID,
    LATE_TITLE,
    LATER,
    PREFIX,
    TIMELINE,
)
from tests.test_agent_cutoff_loop import corpus as timeline_corpus  # noqa: F401 - pytest fixture
from tests.test_agent_golden import CASE, make_app
from tests.test_agent_loop import (
    RecordingProvider,
    collect,
    golden_snapshot,
    native_call,
    result,
    service,
    start,
)
from tests.test_v2_snapshot import graph, relation


@pytest.fixture
def selector_seams(monkeypatch):
    dossier = loop.build_dossier_blocks
    search = registry.SearchTool

    async def build_dossier(*args, retrieval_candidate):
        assert retrieval_candidate is True
        return await dossier(*args)

    class Search(search):
        def __init__(self, *, retrieval_candidate):
            assert retrieval_candidate is True
            super().__init__()

        async def run(self, ctx, args):
            reply = await super().run(ctx, args)
            if isinstance(reply, ToolResult) and not reply.payload["items"]:
                reply.summary_zh = _PARTIAL_MISS
            return reply

    monkeypatch.setattr(loop, "build_dossier_blocks", build_dossier)
    monkeypatch.setattr(registry, "SearchTool", Search)


_PARTIAL_MISS = "在已查范围内未命中，部分原文未扫描。"


def search(query, call_id):
    return native_call(
        "search",
        json.dumps(
            {"query": query, "kinds": ["text"], "limit": 4, "include_hidden": False}
        ),
        call_id,
    )


def candidate(provider, chunks, *, budget=12000):
    snapshot = golden_snapshot()
    reads = Mock(
        get_snapshot=AsyncMock(return_value=snapshot),
        read_source_chunks=AsyncMock(side_effect=chunks),
    )
    agent = service(
        provider,
        reads=reads,
        agent_fulltext_budget=budget,
        agent_retrieval_candidate=True,
    )
    agent.loop.tool_factory = lambda *, writable, small: registry.build_tools(
        writable=writable, small=small, retrieval_candidate=True
    )
    agent.loop.write = AsyncMock()
    return agent


def names(options):
    return [tool["function"]["name"] for tool in options["tools"]]


def model_results(request):
    return [
        json.loads(message["content"])
        for message in request[0]
        if message["role"] == "tool"
    ]


@pytest.mark.parametrize("enabled", [False, True])
def test_candidate_env_wires_tools_through_asgi(monkeypatch, request, enabled):
    monkeypatch.setenv("AGENT_RETRIEVAL_CANDIDATE", str(enabled).lower())
    if (
        enabled
        and "retrieval_candidate" not in signature(loop.build_dossier_blocks).parameters
    ):
        request.getfixturevalue("selector_seams")
    cfg = Settings(
        _env_file=None, app_mode="live", agent_provider="default", auth_required=False
    )
    rounds = ([search("签收", "search")],) if enabled else ()
    provider = RecordingProvider(*rounds, "原文只记载签收。[S1]")
    app = make_app(MemoryAgentStore(), cfg, provider)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        app.state.agent_service.loop.reads = Mock(
            get_snapshot=AsyncMock(return_value=golden_snapshot()),
            read_source_chunks=AsyncMock(return_value=[AgentSourceChunk(0, "签收")]),
        )
        sessions = CASE + "/agent/sessions"
        sid = client.post(sessions, json={}).json()["id"]
        response = client.post(sessions + f"/{sid}/turns", json=TURN_BODY)
        assert response.status_code == 200
        assert frames(response.text)[-1]["data"]["steps"] == int(enabled)
    assert names(provider.requests[0][1]) == (["search", "get"] if enabled else [])
    if enabled:
        [search_result] = model_results(provider.requests[-1])
        assert search_result["items"][0]["line"] == "签收"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["read_only", "review", "auto_organize", "sample"])
async def test_candidate_small_preserves_edit_admission(selector_seams, mode):
    entry = GOLDEN["turn_2"]["model_rounds"][0]["calls"][0]
    provider = RecordingProvider(
        [native_call("act", json.dumps(entry["arguments"]))],
        "已核对修改请求。",
    )
    agent = candidate(provider, AsyncMock(return_value=[AgentSourceChunk(0, "票据")]))
    agent.loop.write.return_value = ToolError(
        code="invalid_state", message="Test write stub", summary_zh="测试收据。"
    )
    sample = mode == "sample"
    scope = AgentScope("case", agent.loop.settings.group_id("case"), "owner", sample)
    session = await agent.create_session(scope, SimpleNamespace(title=""))
    if not sample:
        await agent.patch_session(
            scope, session.id, PatchAgentSessionRequest(mode=mode)
        )
    running = await agent.start_turn(
        scope,
        session.id,
        golden_snapshot().case,
        turn_request(text="请隐藏这条关系。"),
        sample_version=7,
        get_brief=AsyncMock(return_value=""),
    )
    events = await collect(running)
    assert events[-1]["event"] == "done"
    offered = names(provider.requests[0][1])
    writable = mode in {"review", "auto_organize"}
    assert offered == (
        ["search", "get", "lookup", "act"] if writable else ["search", "get"]
    )
    if writable:
        agent.loop.write.assert_awaited_once()
        call = agent.loop.write.await_args.args[0]
        assert call.user.payload.mode == mode and call.args == entry["arguments"]
    else:
        agent.loop.write.assert_not_awaited()
        assert model_results(provider.requests[1])[-1]["code"] == "unavailable_tool"


@pytest.mark.asyncio
@pytest.mark.parametrize("budget", [100, 1])
async def test_candidate_allows_direct_analytical_answer(selector_seams, budget):
    provider = RecordingProvider("原文只记载签收。")

    async def chunks(**_):
        return [AgentSourceChunk(0, "票据记载签收")]

    agent = candidate(provider, chunks, budget=budget)
    _, _, running = await start(agent, body=turn_request(text="能确认什么？"))
    events = await collect(running)
    assert events[-1]["event"] == "done" and events[-1]["data"]["steps"] == 0
    [(messages, options)] = provider.requests
    offered = names(options)
    assert {"search", "get"} <= set(offered)
    assert ("lookup" in offered) == (budget == 100)
    assert ("read_evidence" in offered) == (budget == 1)
    assert "直接作答" in messages[0]["content"]
    agent.loop.write.assert_not_awaited()


@pytest.mark.asyncio
async def test_candidate_empty_dossier_surfaces_without_exploration(selector_seams):
    provider = RecordingProvider("本轮没有可用原文，无法判断是否验收。")
    agent = candidate(provider, AsyncMock(return_value=[]))
    _, _, running = await start(agent, body=turn_request(text="是否验收？"))
    events = await collect(running)
    assert events[-1]["event"] == "done" and events[-1]["data"]["steps"] == 0
    [(messages, _)] = provider.requests
    assert "本轮没有可用原文" in messages[0]["content"]
    [step] = [event["data"] for event in events if event["event"] == "step"]
    assert "本轮没有可用原文" in step["summary_zh"]


@pytest.mark.asyncio
async def test_candidate_empty_dossier_distinguishes_analyst_record(selector_seams):
    provider = RecordingProvider("仅分析师记录提到交接有待查证。[R1]")
    agent = candidate(provider, AsyncMock(return_value=[]))
    agent.loop.reads.get_snapshot.return_value = build_v2_snapshot(
        graph(
            sources=[],
            relations=[
                relation(
                    "manual",
                    origin="manual",
                    analyst_record={
                        "id": "note",
                        "statement": "交接有待查证。",
                        "modality": "suspected",
                    },
                )
            ],
        )
    )
    _, _, running = await start(agent, body=turn_request(text="分析师记录了什么？"))
    events = await collect(running)
    [(messages, _)] = provider.requests
    assert "卷宗仅含分析师记录。" in messages[0]["content"]
    [step] = [e["data"] for e in events if e["event"] == "step"]
    assert "卷宗仅含分析师记录。" in step["summary_zh"]
    assert [tag["tag"] for tag in step["issued_tags"]] == ["R1"]
    assert events[-1]["event"] == "done"


@pytest.mark.asyncio
async def test_candidate_failed_preload_does_not_present_empty_corpus(selector_seams):
    provider = RecordingProvider()
    agent = candidate(provider, AsyncMock(side_effect=not_found()))
    _, _, running = await start(agent)
    events = await collect(running)
    assert not provider.requests
    [step] = [e["data"] for e in events if e["event"] == "step"]
    assert step["status"] == "error" and "读取失败" in step["summary_zh"]
    assert events[-1]["event"] == "error"


CATALOG_TITLE = "仅目录可见的标题"


@pytest.mark.asyncio
@pytest.mark.parametrize("fallback", [False, True])
async def test_candidate_catalog_only_input_aborts_on_deletion(monkeypatch, fallback):
    opened = asyncio.Event()
    closed = asyncio.Event()

    class WaitingProvider(RecordingProvider):
        async def stream_agent(self, messages, **options):
            self.requests.append((messages, options))
            try:
                opened.set()
                await asyncio.Future()
                yield
            finally:
                closed.set()

    async def dossier(*_, retrieval_candidate):
        assert retrieval_candidate
        if fallback:
            raise stale_version(reason="snapshot_changed_during_read")
        return loop.DossierBlocks((CATALOG_TITLE,)), result(
            source_ids=["s1"], payload={"partial": True}
        )

    monkeypatch.setattr(loop, "build_dossier_blocks", dossier)
    provider = WaitingProvider()
    agent = candidate(provider, AsyncMock(), budget=0)
    agent.loop.tool_factory = lambda **_: ()
    snapshot = golden_snapshot()
    snapshot.sources[0].title = CATALOG_TITLE
    agent.loop.reads.get_snapshot.return_value = snapshot
    scope, _, running = await start(agent)
    async with asyncio.timeout(2):
        await opened.wait()
        messages = provider.requests[0][0]
        assert CATALOG_TITLE in messages[2]["content"]
        assert ("部分内容无法" in messages[0]["content"]) == fallback
        if not fallback:
            agent.source_deleted(scope.group_id, "s2")
            assert not running.stop_code
        agent.source_deleted(scope.group_id, "s1")
        events = await collect(running)
    assert closed.is_set()
    assert [e["event"] for e in events] == ["turn", "error"]
    assert events[-1]["data"]["code"] == "source_deleted"


@pytest.mark.asyncio
async def test_candidate_catalog_only_dependency_redacts_answer_and_followup(
    monkeypatch,
):
    async def dossier(snapshot, *_, retrieval_candidate):
        assert retrieval_candidate
        if not snapshot.sources:
            return loop.DossierBlocks(()), result(payload={"partial": True})
        return loop.DossierBlocks((CATALOG_TITLE,)), result(
            source_ids=["s1"], payload={"partial": True}
        )

    monkeypatch.setattr(loop, "build_dossier_blocks", dossier)
    provider = RecordingProvider(
        [native_call("get", '{"ids":["missing"],"include_hidden":false}')],
        CATALOG_TITLE,
        "已无可用原文。",
    )
    agent = candidate(provider, AsyncMock())
    agent.loop.tool_factory = lambda **_: [GetTool()]
    append = AsyncMock(wraps=agent.store.agent_append_node)
    agent.store.agent_append_node = append
    scope, sid, running = await start(agent)
    assert (await collect(running))[-1]["event"] == "done"
    _, nodes, deps = await agent.store.agent_session_tree(scope, sid)
    assert [node.kind for node in nodes] == ["user", "step", "assistant"]
    assert nodes[1].payload.name == "get"
    assert append.await_args_list[0].args[-1] == {"s1"}
    answer = nodes[-1]
    assert answer.source_ids == ["s1"] and deps[answer.id] == {"s1"}

    rows = AsyncMock(
        side_effect=[
            [
                {
                    "id": answer.id,
                    "kind": answer.kind,
                    "payload": answer.payload.model_dump_json(),
                    "uses_source": True,
                }
            ],
            [],
        ]
    )
    monkeypatch.setattr(agent_sessions, "_rows", rows)
    await agent_sessions.redact_agent_source(
        object(), scope.group_id, "s1", set(), set()
    )
    [update] = rows.await_args.kwargs["updates"]
    assert update["id"] == answer.id
    redacted = answer.payload.model_validate_json(update["payload"])
    assert redacted.text == REDACTED
    agent.store.nodes[scope.group_id, sid][-1] = answer.model_copy(
        update={"payload": redacted}
    )
    agent.store.sources[scope.group_id, sid].clear()
    agent.loop.reads.get_snapshot.return_value = golden_snapshot().model_copy(
        update={"sources": []}
    )
    session = await agent.read_session(scope, sid)
    _, _, followup = await start(
        agent, session=session, body=turn_request(parent_id=answer.id)
    )
    assert (await collect(followup))[-1]["event"] == "done"
    digest = provider.requests[-1][0][3]["content"]
    assert REDACTED not in digest and CATALOG_TITLE not in digest


@pytest.mark.asyncio
async def test_candidate_timeline_discards_stale_read_and_reissues_exact_range(
    selector_seams, request
):
    state, reads, project = request.getfixturevalue("timeline_corpus")

    class ChangingProvider(RecordingProvider):
        async def stream_agent(self, messages, **options):
            if not self.requests:
                state.snapshot = state.snapshot.model_copy(update={"version": 8})
            async for event in super().stream_agent(messages, **options):
                yield event

    provider = ChangingProvider(
        [search(EARLY[:8], "old-search")],
        [search(EARLY[:8], "fresh-search")],
        "见原始资料。",
    )
    agent = candidate(provider, AsyncMock(), budget=0)
    agent.loop.reads = reads
    _, _, running = await start(agent, body=turn_request(**TIMELINE))
    events = await collect(running)
    assert events[-1]["event"] == "done" and project.await_count == 2
    for messages, _ in provider.requests:
        raw = json.dumps(messages, ensure_ascii=False)
        assert all(term not in raw for term in (LATER, LATE_ID, LATE_TITLE))
    assert "old-search" not in json.dumps(provider.requests[1][0])
    [latest] = model_results(provider.requests[-1])
    assert latest["items"][0]["line"] == EARLY
    successful = [
        event["data"]
        for event in events
        if event["event"] == "step"
        and event["data"]["name"] == "search"
        and event["data"]["status"] == "done"
    ]
    [tag] = successful[0]["issued_tags"]
    assert tag["read_version"] == state.snapshot.version
    start_offset, end_offset = tag["char_range"]
    assert (start_offset, end_offset) == (len(PREFIX), len(PREFIX + EARLY))


@pytest.mark.asyncio
async def test_candidate_no_match_can_recover_and_duplicates_force_final(
    selector_seams,
):
    provider = RecordingProvider(
        [search("不存在的词", "miss")],
        [search("签收", "hit")],
        [search("  签收  ", "repeat")],
        [search("签收", "repeat-again")],
        "我先核查原文。",
        "签收凭据不能证明已经验收。",
    )

    async def chunks(**_):
        return [AgentSourceChunk(0, "签收凭据\n没有验收凭据")]

    agent = candidate(provider, chunks, budget=1)
    _, _, running = await start(agent, body=turn_request(text="是否验收？"))
    events = await collect(running)
    assert [e["event"] for e in events if e["event"] in {"done", "error"}] == ["done"]
    assert model_results(provider.requests[1])[-1]["summary_zh"] == _PARTIAL_MISS
    assert any(
        e["event"] == "step" and e["data"]["summary_zh"] == _PARTIAL_MISS
        for e in events
    )
    assert model_results(provider.requests[2])[-1]["items"]
    assert [options["tool_choice"] for _, options in provider.requests] == [
        "auto",
        "auto",
        "auto",
        "auto",
        "none",
        "none",
    ]
    assert events[-1]["data"]["steps"] == 4


@pytest.mark.asyncio
async def test_candidate_read_error_keeps_error_and_cancellation_stops_reads(
    selector_seams,
):
    provider = RecordingProvider(
        [search("签收", "failure")],
        [search("验收", "wait")],
    )
    waiting = asyncio.Event()
    closed = asyncio.Event()

    async def chunks(**_):
        if not provider.requests:
            return [AgentSourceChunk(0, "签收凭据")]
        if len(provider.requests) == 1:
            raise not_found()
        waiting.set()
        try:
            await asyncio.Future()
        finally:
            closed.set()

    agent = candidate(provider, chunks)
    _, _, running = await start(agent, body=turn_request(text="是否验收？"))
    async with asyncio.timeout(2):
        await waiting.wait()
        running.stop()
        events = await collect(running)
    assert closed.is_set()
    [error] = model_results(provider.requests[1])
    assert error["code"] == "not_found" and "读取失败" in error["summary_zh"]
    assert events[-1]["data"]["code"] == "canceled"
    assert [e["data"]["status"] for e in events if e["event"] == "step"] == [
        "done",
        "error",
    ]
