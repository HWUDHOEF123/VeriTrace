"""[08][10][F1][F6] Exercise the real SQLite ledger and the SDK with local doubles."""

import asyncio
import json
import sqlite3
from contextlib import aclosing
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
import pytest_asyncio
from openai import APIStatusError, DefaultAsyncHttpxClient, InternalServerError

from app.agent.loop import AgentLoop
from app.agent.schemas import CreateAgentSessionRequest, StoredUserNode, UserPayload
from app.agent.service import AgentService
from app.agent.tools.specs import GET
from app.agent.tree import AgentScope, project_session
from app.auth import AuthService
from app.config import Settings
from app.errors import AppError
from app.graph.extractor import GraphExtractor, Message
from app.graph.llm_client import make_embedder, make_llm_client
from app.intake.drafts.vision import VisionTranscriber
from app.intake.service import IntakeService
from app.intake.v2_pipeline import V2ChunkIngestionPipeline
from app.provider_metering import _chat_input_units, bill_provider_to, quota_reason
from app.providers import AgentCompletion, AgentDelta, OpenAICompatProviders
from app.quota import QuotaLedger, grant_unlimited, identity_connection
from app.store.agent_sessions import AgentSessionStore
from app.v2_main import create_v2_app
from tests.fakes.agent import TURN_BODY, MemoryAgentStore, frames, turn_request
from tests.fakes.intake_store import CASE_ID, SETTINGS, MemorySources, drain_case
from tests.test_agent_golden import golden_snapshot
from tests.test_v2_api_routes import _write_bundle

pytestmark = pytest.mark.asyncio
OWNER = "case-owner"
OTHER = "other-owner"
MESSAGES = [{"role": "user", "content": "核对"}]
TOOLS = [{"type": "function", "function": {"name": "find", "description": "读材料"}}]


@pytest_asyncio.fixture
async def config(tmp_path, monkeypatch):
    path = tmp_path / "auth" / "identity.sqlite3"
    monkeypatch.setattr(Settings, "auth_db_path", property(lambda _: path))
    await AuthService(path).ready()
    with identity_connection(path) as conn:
        conn.executemany(
            "INSERT INTO users(id, username, username_key, salt, password_key) VALUES(?,?,?,?,?)",
            [(owner, owner, owner, b"a", b"b") for owner in (OWNER, OTHER)],
        )
    return SETTINGS.model_copy(
        update={
            "app_mode": "live",
            "auth_required": True,
            "llm_base_url": "http://127.0.0.1:1",
            "embedding_base_url": "http://127.0.0.1:1",
            "embedding_dim": 2,
            "llm_api_key": "test",
            "embedding_api_key": "test",
        }
    )


@pytest.fixture
def sdk(monkeypatch):
    def setup(handler):
        monkeypatch.setattr(
            "app.provider_metering.DefaultAsyncHttpxClient",
            lambda **kwargs: DefaultAsyncHttpxClient(
                **kwargs, transport=httpx.MockTransport(handler)
            ),
        )

    return setup


def balance(config, owner=OWNER):
    ledger = QuotaLedger(config)
    with identity_connection(ledger.db_path) as conn:
        return ledger.status(conn, owner)


def receipts(config):
    with identity_connection(config.auth_db_path) as conn:
        return conn.execute(
            "SELECT user_id, pool, estimated_units, actual_units, settled "
            "FROM quota_reservations ORDER BY rowid"
        ).fetchall()


def completion(content="{}", *, finish_reason="stop", prompt=11, output=3, usage=True):
    payload = {
        "choices": [
            {
                "finish_reason": finish_reason,
                "message": {"role": "assistant", "content": content},
            }
        ]
    }
    if usage:
        payload["usage"] = {"prompt_tokens": prompt, "completion_tokens": output}
    return httpx.Response(200, json=payload)


def agent_stream(provider):
    return provider.stream_agent(
        MESSAGES,
        tools=TOOLS,
        tool_choice="auto",
        thinking_level="off",
        model="fake",
        max_tokens=100,
        deadline=asyncio.get_running_loop().time() + 2,
    )


class Stream(httpx.AsyncByteStream):
    def __init__(self, *, finish_reason="stop", delta=None, usage=True, hang=False):
        self.finish_reason = finish_reason
        self.delta = {"content": "ok"} if delta is None else delta
        self.usage = usage
        self.hang = hang
        self.closed = False

    async def __aiter__(self):
        chunk = {
            "choices": [{"delta": self.delta, "finish_reason": self.finish_reason}]
        }
        yield f"data: {json.dumps(chunk)}\n\n".encode()
        if self.hang:
            await asyncio.Event().wait()
        if self.usage:
            yield b'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3}}\n\n'
        yield b"data: [DONE]\n\n"

    async def aclose(self):
        self.closed = True


async def test_stream_clips_with_tool_budget_and_settles_empty_choices_usage(
    config, sdk
):
    estimated_input = _chat_input_units({"messages": MESSAGES, "tools": TOOLS})
    config.deepseek_quota_points = estimated_input + 4 * 6
    requests = []
    wire = Stream()

    def respond(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, stream=wire)

    sdk(respond)
    provider = OpenAICompatProviders(config)
    try:
        with bill_provider_to(OWNER):
            events = [event async for event in agent_stream(provider)]
        assert events == [
            AgentDelta("content", "ok"),
            AgentCompletion({"role": "assistant", "content": "ok"}, "stop"),
        ]
        assert wire.closed
        assert requests[0]["max_tokens"] == 6
        assert requests[0]["stream_options"] == {"include_usage": True}
        assert requests[0]["tools"] == TOOLS
        assert receipts(config) == [
            (OWNER, "deepseek", config.deepseek_quota_points, 23, 1)
        ]
        assert balance(config).deepseek_remaining == config.deepseek_quota_points - 23
        assert balance(config, OTHER).deepseek_remaining == config.deepseek_quota_points
    finally:
        await provider.close()


@pytest.mark.parametrize("usage", [True, False])
async def test_allowance_clamped_stream_length_raises_and_settles_once(
    config, sdk, monkeypatch, usage
):
    estimated_input = _chat_input_units({"messages": MESSAGES, "tools": TOOLS})
    reservation = estimated_input + 4 * 3
    config.deepseek_quota_points = reservation + 3
    settle = AsyncMock(wraps=QuotaLedger(config).settle)
    monkeypatch.setattr(QuotaLedger, "settle", settle)
    wire = Stream(finish_reason="length", usage=usage)
    outbound = Mock(return_value=httpx.Response(200, stream=wire))
    sdk(outbound)
    provider = OpenAICompatProviders(config)
    events = []
    try:
        with bill_provider_to(OWNER), pytest.raises(AppError) as exhausted:
            async for event in agent_stream(provider):
                events.append(event)

        assert exhausted.value.status_code == 429
        assert exhausted.value.code == "invalid_state"
        assert quota_reason(exhausted.value) == "deepseek_quota_exhausted"
        assert events == [AgentDelta("content", "ok")]
        assert wire.closed
        outbound.assert_called_once()
        request = json.loads(outbound.call_args.args[0].content)
        assert request["max_tokens"] == 3
        assert request["stream_options"] == {"include_usage": True}
        actual = 11 + 4 * 3 if usage else None
        settle.assert_awaited_once()
        assert settle.await_args.args[1] == actual
        assert receipts(config) == [(OWNER, "deepseek", reservation, actual, 1)]
        charged = actual if usage else reservation
        assert (
            balance(config).deepseek_remaining == config.deepseek_quota_points - charged
        )
    finally:
        await provider.close()


@pytest.mark.parametrize(
    ("clamped", "error_code"),
    [(True, "deepseek_quota_exhausted"), (False, "provider_truncated")],
)
async def test_stream_length_stops_agent_turn_without_executing_tool_call(
    config, sdk, clamped, error_code
):
    config.agent_fulltext_budget = 0
    config.agent_max_completion_tokens = 4096
    config.deepseek_quota_points = 16_000 if clamped else 1_000_000
    call = {
        "index": 0,
        "id": "truncated-call",
        "type": "function",
        "function": {
            "name": "get",
            "arguments": '{"ids":["e1"],"include_hidden":false}',
        },
    }
    wire = Stream(finish_reason="length", delta={"tool_calls": [call]})
    outbound = Mock(return_value=httpx.Response(200, stream=wire))
    sdk(outbound)
    provider = OpenAICompatProviders(config)
    snapshot = golden_snapshot()
    reads = Mock(
        get_snapshot=AsyncMock(return_value=snapshot),
        read_source_chunks=AsyncMock(return_value=[]),
    )
    handler = AsyncMock()
    tool = SimpleNamespace(spec=GET, run=handler)
    agent = AgentService(
        AgentLoop(
            config,
            provider,
            reads,
            MemoryAgentStore(),
            lambda **_: [tool],
            now=lambda: 1,
        )
    )
    scope = AgentScope(CASE_ID, config.group_id(CASE_ID), OWNER, False)
    try:
        session = await agent.create_session(scope, CreateAgentSessionRequest())
        running = await agent.start_turn(
            scope,
            session.id,
            snapshot.case,
            turn_request(),
            sample_version=0,
            get_brief=AsyncMock(return_value=""),
        )
        events = frames("".join([frame async for frame in running.frames()]))
        outbound.assert_called_once()
        request = json.loads(outbound.call_args.args[0].content)
        assert request["tools"][0]["function"]["name"] == "get"
        if clamped:
            assert 0 < request["max_tokens"] < config.agent_max_completion_tokens
        else:
            assert request["max_tokens"] == config.agent_max_completion_tokens
        handler.assert_not_awaited()
        assert [event["event"] for event in events] == ["turn", "error"]
        assert events[-1]["data"]["code"] == error_code
        reopened = await agent.read_session(scope, session.id, running.turn.user.id)
        [node] = reopened.nodes
        assert (node.kind, node.status) == ("user", "error")
        stop_code = node.model_dump().get("stop_code")
        assert stop_code == (error_code if clamped else None)
    finally:
        await agent.close()
        await provider.close()


@pytest.mark.parametrize("stop", ["close", "cancel"])
async def test_stream_interruption_without_usage_charges_reservation(config, sdk, stop):
    config.deepseek_quota_points = (
        _chat_input_units({"messages": MESSAGES, "tools": TOOLS}) + 8
    )
    wire = Stream(usage=False, hang=True)
    seen = []

    def respond(request):
        seen.append(request)
        return httpx.Response(200, stream=wire)

    sdk(respond)
    provider = OpenAICompatProviders(config)
    emitted = asyncio.Event()

    async def consume():
        async with aclosing(agent_stream(provider)) as stream:
            async for event in stream:
                assert event == AgentDelta("content", "ok")
                emitted.set()
                if stop == "close":
                    return

    try:
        with bill_provider_to(OWNER):
            task = asyncio.create_task(consume())
            await asyncio.wait_for(emitted.wait(), 2)
            if stop == "cancel":
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            else:
                await task
            with pytest.raises(AppError) as exhausted:
                await anext(agent_stream(provider))
        assert exhausted.value.details == {"reason": "deepseek_quota_exhausted"}
        assert wire.closed and len(seen) == 1
        assert receipts(config) == [
            (OWNER, "deepseek", config.deepseek_quota_points, None, 1)
        ]
        assert balance(config).deepseek_remaining == 0
    finally:
        await provider.close()


async def test_cancel_during_sqlite_reservation_refunds_before_dispatch(
    config, sdk, monkeypatch
):
    real_reserve = QuotaLedger.reserve
    reserved, release = asyncio.Event(), asyncio.Event()
    outbound = Mock()

    async def reserve(*args, **kwargs):
        result = await real_reserve(*args, **kwargs)
        reserved.set()
        await release.wait()
        return result

    sdk(outbound)
    monkeypatch.setattr(QuotaLedger, "reserve", reserve)
    provider = OpenAICompatProviders(config)
    try:
        with bill_provider_to(OWNER):
            task = asyncio.create_task(provider.classify_json(MESSAGES, max_tokens=4))
        await asyncio.wait_for(reserved.wait(), 2)
        assert balance(config).deepseek_remaining < config.deepseek_quota_points
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        outbound.assert_not_called()
        assert balance(config).deepseek_remaining == config.deepseek_quota_points
        assert receipts(config)[0][-2:] == (0, 1)
    finally:
        await provider.close()


async def test_provider_error_has_one_attempt_and_restart_blocks_second_request(
    config, sdk
):
    config.deepseek_quota_points = (
        _chat_input_units(
            {"messages": MESSAGES, "response_format": {"type": "json_object"}}
        )
        + 8
    )
    outbound = Mock(return_value=httpx.Response(503))
    sdk(outbound)
    with bill_provider_to(OWNER):
        provider = OpenAICompatProviders(config)
        try:
            with pytest.raises(InternalServerError):
                await provider.classify_json(MESSAGES)
        finally:
            await provider.close()
        restarted = OpenAICompatProviders(config)
        try:
            with pytest.raises(AppError) as exhausted:
                await restarted.classify_json(MESSAGES)
        finally:
            await restarted.close()
    assert exhausted.value.status_code == 429
    assert exhausted.value.details == {"reason": "deepseek_quota_exhausted"}
    outbound.assert_called_once()
    assert receipts(config) == [
        (OWNER, "deepseek", config.deepseek_quota_points, None, 1)
    ]


@pytest.mark.parametrize(
    ("status", "usage", "charge"),
    [
        (400, None, 0),
        (401, None, 0),
        (403, None, 0),
        (404, None, 0),
        (408, None, None),
        (409, None, None),
        (413, {"prompt_tokens": 11, "completion_tokens": "3"}, 0),
        (422, None, 0),
        (422, {"prompt_tokens": 7, "completion_tokens": 2}, 15),
        (429, None, 0),
        (429, {"prompt_tokens": 11, "completion_tokens": 3}, 23),
        (503, {"prompt_tokens": 11, "completion_tokens": 3}, 23),
    ],
)
async def test_provider_refusals_refund_reservations_unless_usage_is_reported(
    config, sdk, status, usage, charge
):
    def respond(_request):
        assert balance(config).deepseek_remaining < config.deepseek_quota_points
        if usage is not None:
            return httpx.Response(status, json={"usage": usage})
        return httpx.Response(status, text="Refused")

    outbound = Mock(side_effect=respond)
    sdk(outbound)
    provider = OpenAICompatProviders(config)
    try:
        with bill_provider_to(OWNER), pytest.raises(APIStatusError) as refused:
            await provider.classify_json(MESSAGES, max_tokens=4)
        assert refused.value.status_code == status
        outbound.assert_called_once()
        [receipt] = receipts(config)
        assert receipt[-2:] == (charge, 1)
        charged_units = receipt[2] if charge is None else charge
        assert (
            balance(config).deepseek_remaining
            == config.deepseek_quota_points - charged_units
        )
    finally:
        await provider.close()


async def test_pre_dispatch_failure_and_invalid_json_settle_differently(
    config, sdk, monkeypatch
):
    outbound = Mock(return_value=completion("invalid JSON"))
    sdk(outbound)
    provider = OpenAICompatProviders(config)
    try:
        client = provider._get_llm_client()
        with bill_provider_to(OWNER):
            with monkeypatch.context() as patch:
                patch.setattr(
                    client.chat.completions, "create", AsyncMock(side_effect=TypeError)
                )
                with pytest.raises(TypeError):
                    await provider.classify_json(MESSAGES, max_tokens=4)
            outbound.assert_not_called()
            with pytest.raises(json.JSONDecodeError):
                await provider.classify_json(MESSAGES, max_tokens=4)
        outbound.assert_called_once()
        assert [row[-2:] for row in receipts(config)] == [(0, 1), (23, 1)]
    finally:
        await provider.close()


@pytest.mark.parametrize(
    "output_budget, finish_reason, unlimited, rejected",
    [
        (6, "length", False, True),
        (6, "stop", False, False),
        (20, "length", False, False),
        (6, "length", True, False),
    ],
)
async def test_structured_clamp_controls_and_no_usage_settlement(
    config, sdk, monkeypatch, output_budget, finish_reason, unlimited, rejected
):
    input_units = _chat_input_units(
        {"messages": MESSAGES, "response_format": {"type": "json_object"}}
    )
    config.deepseek_quota_points = input_units + 4 * output_budget
    if unlimited:
        with identity_connection(config.auth_db_path) as conn:
            grant_unlimited(conn, OWNER)
    settle = AsyncMock(wraps=QuotaLedger(config).settle)
    monkeypatch.setattr(QuotaLedger, "settle", settle)
    outbound = Mock(return_value=completion(finish_reason=finish_reason, usage=False))
    sdk(outbound)
    provider = OpenAICompatProviders(config)
    try:
        with bill_provider_to(OWNER):
            if rejected:
                with pytest.raises(AppError) as exc:
                    await provider.classify_json(MESSAGES, max_tokens=20)
                assert quota_reason(exc.value) == "deepseek_quota_exhausted"
            else:
                assert await provider.classify_json(MESSAGES, max_tokens=20) == {}
        outbound.assert_called_once()
        request = json.loads(outbound.call_args.args[0].content)
        assert request["max_tokens"] == (20 if unlimited else output_budget)
        if unlimited:
            settle.assert_not_awaited()
            assert receipts(config) == []
        else:
            settle.assert_awaited_once()
            assert settle.await_args.args[1] is None
            assert receipts(config) == [
                (OWNER, "deepseek", config.deepseek_quota_points, None, 1)
            ]
            assert balance(config).deepseek_remaining == 0
    finally:
        await provider.close()


@pytest.mark.parametrize("content", ['{"tier":', '{"tier":3}'])
async def test_structured_clamp_leaves_source_assessment_pending(config, sdk, content):
    config.deepseek_quota_points = 2400
    outbound = Mock(return_value=completion(content, finish_reason="length"))
    sdk(outbound)
    provider = OpenAICompatProviders(config)
    store = MemorySources()
    store.get_case = AsyncMock(return_value={"timezone": "UTC", "owner_id": OWNER})
    source = store.add(
        tier_origin="pending", reference_time_ts=None, reference_time_origin="pending"
    )
    pipeline = Mock(ingest_chunk=AsyncMock(side_effect=store.ingest))
    intake = IntakeService(
        settings=config,
        store=store,
        pipeline=pipeline,
        file_store=None,
        tier_provider=provider,
    )
    try:
        await intake._process_source(CASE_ID, source["id"])
        outbound.assert_called_once()
        request = json.loads(outbound.call_args.args[0].content)
        assert 0 < request["max_tokens"] < 384
        assert (source["status"], source["error"]) == (
            "failed",
            "deepseek_quota_exhausted",
        )
        assert source["tier_origin"] == source["reference_time_origin"] == "pending"
        assert source["reference_time_ts"] is None
        store.update_source_assessment.assert_not_awaited()
        pipeline.ingest_chunk.assert_not_awaited()
        [receipt] = receipts(config)
        assert receipt[-2:] == (23, 1)
        assert balance(config).deepseek_remaining == config.deepseek_quota_points - 23
    finally:
        await provider.close()


@pytest.mark.parametrize(
    "truncated_stage", [0, 1, 2], ids=["nodes", "edges", "metadata"]
)
async def test_structured_clamp_stops_graph_extraction_without_retry(
    config, sdk, truncated_stage
):
    config.deepseek_quota_points = 24_000
    config.llm_structured_output = "json_object"
    responses = (
        (
            '{"extracted_entities":[{"name":"甲","entity_type_id":0},'
            '{"name":"会议","entity_type_id":0}]}'
        ),
        (
            '{"edges":[{"source_entity_name":"甲","target_entity_name":"会议",'
            '"relation_type":"PARTICIPATED_IN","fact":"甲参与会议。"}]}'
        ),
    )
    requests = []

    def respond(request):
        assert request.url.path.endswith("/chat/completions")
        body = json.loads(request.content)
        system = body["messages"][0]["content"]
        if system.startswith("Extract metadata only"):
            stage = 2
        elif system.startswith("You are an expert fact extractor"):
            stage = 1
        else:
            stage = 0
        requests.append((stage, body["max_tokens"]))
        if stage == truncated_stage:
            return completion('{"partial":', finish_reason="length")
        return completion(responses[stage])

    sdk(respond)
    llm, embedder = make_llm_client(config), make_embedder(config)
    extractor = GraphExtractor(llm_client=llm, embedder=embedder)
    store = MemorySources()
    store.get_case = AsyncMock(return_value={"timezone": "UTC", "owner_id": OWNER})
    source = store.add()

    async def ingest(group_id, source_id, attempt_token, **_):
        chunk = store.chunks[source_id][0]
        chunk.update(status="processing", claim_token=attempt_token)
        await extractor.extract_raw(
            group_id=group_id,
            source_id=source_id,
            chunk_index=0,
            content="甲参与会议。",
            reference_time=datetime(2026, 1, 1, tzinfo=UTC),
        )

    pipeline = Mock(ingest_chunk=AsyncMock(side_effect=ingest))
    intake = IntakeService(
        settings=config,
        store=store,
        pipeline=pipeline,
        file_store=None,
        chunk_retry_delay_s=0,
    )
    try:
        await intake._process_source(CASE_ID, source["id"])
        assert requests and requests[-1][0] == truncated_stage
        assert 0 < requests[-1][1] < 16384
        assert (source["status"], source["error"]) == (
            "failed",
            "deepseek_quota_exhausted",
        )
        assert [stage for stage, _ in requests] == list(range(truncated_stage + 1))
        pipeline.ingest_chunk.assert_awaited_once()
        store.fail_v2_chunk.assert_awaited_once()
    finally:
        await llm.client.close()
        await embedder.client.close()


async def test_structured_clamp_vision_rejects_valid_json_without_retry(config, sdk):
    config.deepseek_quota_points = 18_000
    outbound = Mock(
        return_value=completion('{"original_text":"部分转录"}', finish_reason="length")
    )
    sdk(outbound)
    provider = OpenAICompatProviders(config)
    files = Mock(read_image=Mock(return_value=(b"test image", "image/png")))
    transcriber = VisionTranscriber(provider, files)
    image = {"image_id": "image", "original_text": "", "error": None}
    try:
        with bill_provider_to(OWNER):
            status = await transcriber.transcribe(
                CASE_ID, "draft", [image], [image], restarted=False
            )
        outbound.assert_called_once()
        request = json.loads(outbound.call_args.args[0].content)
        assert 0 < request["max_tokens"] < 8192
        assert (status, image["error"]) == ("failed", "deepseek_quota_exhausted")
        assert image["original_text"] == ""
    finally:
        await provider.close()


async def test_graphiti_embedding_batches_and_vision_use_correct_pools(config, sdk):
    requests = []

    def respond(request):
        body = json.loads(request.content)
        requests.append(body)
        if request.url.path.endswith("/embeddings"):
            items = body["input"]
            return httpx.Response(
                200,
                json={
                    "data": [
                        {"index": i, "embedding": [1.0, 2.0]} for i in range(len(items))
                    ],
                    "usage": {"prompt_tokens": len(items), "total_tokens": len(items)},
                },
            )
        return completion()

    sdk(respond)
    provider = OpenAICompatProviders(config)
    llm, embedder = make_llm_client(config), make_embedder(config)
    try:
        with bill_provider_to(OWNER):
            await provider.transcribe_images(
                [("image", b"a" * 1_000, "image/png")], "审阅"
            )
            await provider.transcribe_images(
                [("image", b"b" * 30_000, "image/png")], "审阅"
            )
            await llm.generate_response(
                [Message(role="user", content="抽取")], max_tokens=4
            )
            assert await embedder.create(iter([1, 2])) == [1.0, 2.0]
            assert len(await embedder.create_batch(["证据"] * 11)) == 11
        assert requests[0]["max_tokens"] == 8192
        assert [request["input"] for request in requests[-3:]] == [
            [1, 2],
            ["证据"] * 10,
            ["证据"],
        ]
        rows = receipts(config)
        assert rows[0][2] == rows[1][2]
        assert [row[1] for row in rows] == ["deepseek"] * 3 + ["embedding"] * 3
        assert balance(config).deepseek_remaining == config.deepseek_quota_points - 69
        assert balance(config).embedding_remaining == config.embedding_quota_tokens - 13
    finally:
        await provider.close()
        await llm.client.close()
        await embedder.client.close()


async def test_missing_owner_or_unavailable_ledger_never_dispatches(config, sdk):
    outbound = Mock()
    sdk(outbound)
    provider = OpenAICompatProviders(config)
    try:
        with pytest.raises(AppError, match="requires an account"):
            await provider.classify_json(MESSAGES)
        with bill_provider_to("deleted-account"), pytest.raises(AppError) as missing:
            await provider.classify_json(MESSAGES)
        assert missing.value.status_code == 401
        config.auth_db_path.rename(config.auth_db_path.with_suffix(".backup"))
        with (
            bill_provider_to(OWNER),
            pytest.raises(AppError, match="accounting") as offline,
        ):
            await provider.classify_json(MESSAGES)
        assert offline.value.status_code == 503
        outbound.assert_not_called()
    finally:
        await provider.close()


async def test_unspecified_max_tokens_preserved(config, sdk):
    requests = []

    def respond(request):
        requests.append(json.loads(request.content))
        return completion()

    sdk(respond)
    provider = OpenAICompatProviders(config)
    try:
        with bill_provider_to(OWNER):
            assert await provider.classify_json(MESSAGES, max_tokens=None) == {}
        assert requests[0].get("max_tokens") is None
        assert receipts(config)[0][-2:] == (23, 1)
    finally:
        await provider.close()


@pytest.mark.parametrize("failures", [1, 2])
async def test_sqlite_settlement_failure_preserves_provider_result(
    config, sdk, monkeypatch, caplog, failures
):
    sdk(lambda _: completion())
    settle = QuotaLedger.settle
    calls = []

    async def flaky(self, receipt, units):
        calls.append((receipt, units))
        if len(calls) <= failures:
            raise sqlite3.OperationalError("test settlement failure")
        await settle(self, receipt, units)

    monkeypatch.setattr(QuotaLedger, "settle", flaky)
    provider = OpenAICompatProviders(config)
    try:
        with bill_provider_to(OWNER):
            assert await provider.classify_json(MESSAGES, max_tokens=4) == {}
        assert calls == [calls[0], calls[0]]
        assert receipts(config)[0][-2:] == ((23, 1) if failures == 1 else (None, 0))
        assert ("Could not settle provider reservation" in caplog.text) == (
            failures == 2
        )
    finally:
        await provider.close()


@pytest.mark.parametrize(
    "method,args", [("classify_json", (MESSAGES,)), ("transcribe_images", ([], "图像"))]
)
async def test_empty_structured_provider_choices_are_explicit(
    config, sdk, method, args
):
    sdk(lambda _: httpx.Response(200, json={"choices": []}))
    provider = OpenAICompatProviders(config)
    try:
        with (
            bill_provider_to(OWNER),
            pytest.raises(RuntimeError, match="empty choices"),
        ):
            await getattr(provider, method)(*args)
    finally:
        await provider.close()


async def test_restarted_intake_uses_persisted_owner_and_can_resume_after_upgrade(
    config, sdk
):
    config.deepseek_quota_points = 0
    outbound = Mock(return_value=completion('{"tier":3}'))
    sdk(outbound)
    provider = OpenAICompatProviders(config)
    store = MemorySources()
    store.get_case = AsyncMock(
        return_value={
            "id": CASE_ID,
            "timezone": "UTC",
            "template_version": "2.0.0",
            "owner_id": OWNER,
        }
    )
    source = store.add(
        status="extracting", states=("processing",), tier_origin="pending"
    )
    pipeline = Mock(ingest_chunk=AsyncMock(side_effect=store.ingest))
    intake = IntakeService(
        settings=config,
        store=store,
        pipeline=pipeline,
        file_store=None,
        tier_provider=provider,
    )
    try:
        with identity_connection(config.auth_db_path) as conn:
            grant_unlimited(conn, OTHER)
        with bill_provider_to(OTHER):
            await intake.start()
            assert await intake.startup_recovery.restore() == [(CASE_ID, "source")]
            await drain_case(intake, CASE_ID)
        assert source["error"] == "deepseek_quota_exhausted"
        assert source["tier_origin"] == "pending" and source["status"] == "failed"
        assert receipts(config) == []
        outbound.assert_not_called()
        pipeline.ingest_chunk.assert_not_awaited()
        with identity_connection(config.auth_db_path) as conn:
            grant_unlimited(conn, OWNER)
        await intake.resume_source(CASE_ID, "source")
        await drain_case(intake, CASE_ID)
        assert source["status"] == "committed"
        outbound.assert_called_once()
        assert receipts(config) == []
    finally:
        await intake.stop()
        await provider.close()


async def test_zero_quota_allows_manual_relation_and_stops_agent_turn(
    config, sdk, tmp_path
):
    config.auth_registration = "open"
    config.auth_cookie_secure = False
    config.auth_trusted_origin = None
    config.deepseek_quota_points = 0
    config.live_sample_case_ids = ("sample",)
    sample_root = tmp_path / "fixtures"
    sample_root.mkdir()
    _write_bundle(sample_root / "sample", "sample")
    outbound = Mock()
    sdk(outbound)
    directory = Mock(get_case=AsyncMock())
    store = MemoryAgentStore()
    store.read_relation_autocomplete_context = AsyncMock(
        return_value={
            "version": 7,
            "from_name": "甲",
            "to_name": "乙",
            "timezone": "UTC",
            "created_at_ts": 1000,
        }
    )
    store.get_case_versions = AsyncMock(return_value=(7, 0, 0))
    store.create_manual_relation = AsyncMock(return_value={"id": "r", "version": 8})
    app = create_v2_app(
        config,
        fixtures_dir=sample_root,
        store=store,
        directory_store=directory,
        case_data_dir=tmp_path / "cases",
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://127.0.0.1"
        ) as client,
    ):
        relation_url = "/api/v1/cases/private/relations"
        relation = {
            "version": 7,
            "from_entity": "a",
            "to_entity": "b",
            "statement": "甲与乙核对了记录。",
            "auto_complete": True,
            "fallback_valid_at_ts": 123,
        }
        unauthorized = await client.post(relation_url, json=relation)
        assert unauthorized.status_code == 401
        registered = await client.post(
            "/api/v1/auth/register",
            json={"username": "Analyst", "password": "provider-test-password"},
        )
        assert registered.status_code == 201
        assert config.auth_cookie_name in client.cookies
        directory.get_case.return_value = {
            "id": "private",
            "group_id": config.group_id("private"),
            "namespace": config.namespace,
            "owner_id": registered.json()["user"]["id"],
            "name": "案件",
            "template": "general",
            "template_version": "2.0.0",
            "timezone": "UTC",
            "created_at_ts": 1000,
        }
        stale = await client.post(relation_url, json=relation | {"version": 6})
        assert stale.status_code == 409
        assert stale.json()["details"]["reason"] == "graph_version_changed"
        reply = await client.post(relation_url, json=relation)
        assert reply.status_code == 201
        assert reply.json() == {"id": "r", "version": 8}
        store.create_manual_relation.assert_awaited_once()
        saved = store.create_manual_relation.await_args.kwargs
        assert saved["expected_version"] == 7
        assert saved["relation_type"] == "RELATED_TO"
        assert saved["predicate"] == "关联"
        assert saved["modality"] == "stated"
        assert saved["valid_at_ts"] == 123
        assert saved["tags"] == []
        assert saved["statement"] == relation["statement"]
        root = "/api/v1/cases/sample/agent/sessions"
        session = await client.post(root, json={})
        assert session.status_code == 201
        url = f"{root}/{session.json()['id']}"
        response = await client.post(f"{url}/turns", json=TURN_BODY)
        assert response.status_code == 200
        events = frames(response.text)
        assert [event["event"] for event in events] == ["turn", "error"]
        assert events[-1]["data"]["code"] == "deepseek_quota_exhausted"
        reopened = await client.get(url)
        assert reopened.status_code == 200
        [node] = reopened.json()["nodes"]
        assert (node["status"], node["stop_code"]) == (
            "error",
            "deepseek_quota_exhausted",
        )
    outbound.assert_not_called()
    assert receipts(config) == []


async def test_session_store_persists_quota_stop_and_projects_only_eligible_rows():
    scope = AgentScope("sample", "test__sample", OWNER, True)
    user = StoredUserNode(
        id="turn",
        turn_id="turn",
        session_id="session",
        parent_id=None,
        seq=0,
        created_at_ts=100,
        case_version=1,
        source_ids=[],
        status="running",
        payload=UserPayload.model_validate(
            {key: value for key, value in TURN_BODY.items() if key != "parent_id"}
        ),
    )
    persisted = user.model_dump(exclude={"payload", "parent_id", "stop_code"}) | {
        "payload_json": user.payload.model_dump_json()
    }
    meta = {
        "id": user.session_id,
        "title": "案件",
        "created_at_ts": 100,
        "updated_at_ts": 110,
        "last_leaf_id": None,
        "prompt_version": "1",
        "mode": "read_only",
    }
    session = AsyncMock()

    async def query(cypher, **params):
        assert params["group_id"] == scope.group_id
        assert params["session_id"] == user.session_id
        assert "owner_id:$owner_id" in cypher
        if params["owner_id"] != OWNER:
            return Mock(data=AsyncMock(return_value=[]))
        if "SET u.status" in cypher:
            assert "kind:'user',status:'running'" in cypher
            assert "u.stop_code=$stop_code" in cypher
            persisted.update(status=params["status"], stop_code=params["stop_code"])
            return Mock(data=AsyncMock(return_value=[]))
        nodes = [
            persisted,
            {**persisted, "id": "canceled", "status": "canceled"},
            {**persisted, "id": "unexpected", "stop_code": "provider_error"},
            {key: value for key, value in persisted.items() if key != "stop_code"}
            | {"id": "legacy"},
        ]
        return Mock(data=AsyncMock(return_value=[{"meta": meta, "nodes": nodes}]))

    session.run.side_effect = query
    manager = AsyncMock()
    manager.__aenter__.return_value = session
    store = AgentSessionStore(Mock(session=Mock(return_value=manager)))
    await store.agent_fail_turn(
        scope, user, canceled=False, stop_code="embedding_quota_exhausted"
    )
    saved_meta, nodes, _ = await store.agent_session_tree(scope, user.session_id)
    view = project_session(saved_meta, nodes, None).model_dump()
    assert view["nodes"][0]["stop_code"] == "embedding_quota_exhausted"
    assert all("stop_code" not in node for node in view["nodes"][1:])
    with pytest.raises(AppError) as miss:
        await store.agent_session_tree(
            AgentScope(scope.case_id, scope.group_id, OTHER, True), user.session_id
        )
    assert miss.value.status_code == 404


async def test_prefetch_quota_denial_is_not_retried_as_current_chunk(config, sdk):
    config.embedding_quota_tokens = 0
    config.intake_prefetch_depth = 1
    outbound = Mock()
    sdk(outbound)
    embedder = make_embedder(config)
    store = MemorySources()
    store.get_case = AsyncMock(return_value={"timezone": "UTC", "owner_id": OWNER})
    source = store.add(states=("pending", "pending"))

    async def discard_pending(group_id, source_id, chunk_id, token, reason, **_):
        store.chunks[source_id][1].update(status="processing", claim_token=token)
        return await store.fail(group_id, source_id, chunk_id, token, reason)

    store.fail_v2_chunk.side_effect = discard_pending
    pipeline = Mock(spec=V2ChunkIngestionPipeline)
    pipeline.ingest_chunk = AsyncMock(side_effect=store.ingest)

    async def prefetch(**_):
        await embedder.create_batch(["证据"])

    pipeline.prefetch_chunk = AsyncMock(side_effect=prefetch)
    intake = IntakeService(
        settings=config, store=store, pipeline=pipeline, file_store=None
    )
    try:
        await intake._enqueue_source(CASE_ID, source["id"])
        await drain_case(intake, CASE_ID)
        assert source["status"] == "partial"
        assert source["error"] == "embedding_quota_exhausted"
        pipeline.prefetch_chunk.assert_awaited_once()
        pipeline.ingest_chunk.assert_awaited_once()
        outbound.assert_not_called()
        assert receipts(config) == []
    finally:
        await intake.stop()
        await embedder.client.close()
