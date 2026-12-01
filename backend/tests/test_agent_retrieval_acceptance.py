"""F6 acceptance through AgentService, with scripted completions and in-memory reads."""

import json
from dataclasses import replace
from unittest.mock import AsyncMock, Mock, patch

import pytest

from app.agent.schemas import CreateAgentSessionRequest, PatchAgentSessionRequest
from app.agent.tree import AgentScope
from app.agent.wiring import build_agent_service
from app.errors import AppError
from app.snapshot.v2_builder import build_v2_snapshot
from tests.agent_context_quality import (
    Delivered,
    Span,
    compare,
    measure,
    selections,
)
from tests.agent_context_quality_cases import CASES, Material, materials
from tests.agent_read_fixtures import MemoryReads
from tests.fakes.agent import MemoryAgentStore, turn_request
from tests.test_agent_cutoff_acceptance import (
    ANSWER,
    EARLY,
    assert_full_coverage,
    captured_passages,
    question,
    raw_reads,
    settings,
    stamp,
)
from tests.test_agent_cutoff_loop import act, call
from tests.test_agent_loop import RecordingProvider, collect
from tests.test_v2_snapshot import entity, graph, relation

pytestmark = pytest.mark.asyncio


async def replay(
    reads,
    provider,
    *,
    time_scope=None,
    view=None,
    text,
    mode="read_only",
    terminal="done",
    **options,
):
    cfg = settings(**options)
    case = reads.snapshot.case
    scope = AgentScope(case.id, cfg.group_id(case.id), "owner", False)
    store = MemoryAgentStore(version=reads.snapshot.version)
    write = AsyncMock(side_effect=AssertionError("Unexpected graph write"))
    # Use application wiring, replacing only storage and the model provider.
    with patch("app.agent.wiring.build_agent_reads", return_value=reads):
        agent = build_agent_service(cfg, Mock(), store, provider)
    agent.loop.write = write
    session = await agent.create_session(scope, CreateAgentSessionRequest())
    await agent.patch_session(scope, session.id, PatchAgentSessionRequest(mode=mode))
    body = question(text, **({"time_scope": time_scope} if time_scope else {}))
    if view is not None:
        body["view"] = view
    turn = await agent.start_turn(
        scope,
        session.id,
        case,
        turn_request(**body),
        sample_version=0,
        get_brief=AsyncMock(return_value="事后简报禁入历史查询"),
    )
    events = await collect(turn)
    assert events[-1]["event"] == terminal, events
    assert sum(event["event"] in {"done", "error"} for event in events) == 1
    write.assert_not_called()
    reopened = (await agent.read_session(scope, session.id)).model_dump(mode="json")
    if terminal == "done" and time_scope is not None:
        assert reopened["path"][0]["payload"]["time_scope"] == time_scope
    return reopened, events


def offered(request):
    return {tool["function"]["name"] for tool in request[1]["tools"]}


def replies(request):
    return {
        msg["tool_call_id"]: json.loads(msg["content"])
        for msg in request[0]
        if msg["role"] == "tool"
    }


async def test_f6_small_candidate_preserves_originals_and_scoped_tools(monkeypatch):
    monkeypatch.setenv("AGENT_RETRIEVAL_CANDIDATE", "true")
    case = CASES[1]
    docs = materials(case)
    query = "通过"
    provider = RecordingProvider(
        [
            call(
                "search",
                "future",
                query=query,
                kinds=["text"],
                limit=10,
                include_hidden=False,
            ),
            call("get", "source", ids=["D1"], include_hidden=False),
            act(),
        ],
        "",
        "目前材料不足以判断是否实际完成复听。",
    )
    reopened, _ = await replay(raw_reads(case, docs), provider, text=case.question)
    first, followup, final = provider.requests
    assert offered(first) == {"search", "get"}
    delivered, bindings = captured_passages(
        first[0], reopened, {sid: [doc.text] for sid, doc in docs.items()}
    )
    assert_full_coverage(docs, list(delivered.values()), cutoff=False)
    assert any("预定九日复听" in passage.text for passage in delivered.values())
    results = replies(followup)
    assert results["write"]["code"] == "unavailable_tool"
    assert [item["id"] for item in results["source"]["items"]] == ["D1"]
    [hit] = results["future"]["items"]
    _, binding = bindings[hit["tag"]]
    start, end = binding["char_range"]
    assert binding["source_id"] == "D1"
    assert docs["D1"].text[start:end] == hit["line"]
    assert query in hit["line"]
    assert final[0][:-1] == followup[0]
    assert final[1]["tool_choice"] == "none"
    assert first[1]["deadline"] == final[1]["deadline"]


@pytest.mark.parametrize("mode", ["review", "auto_organize"])
async def test_f6_lookup_and_read_in_ordinary_question_leave_case_unchanged(
    monkeypatch, mode
):
    monkeypatch.setenv("AGENT_RETRIEVAL_CANDIDATE", "true")
    case = CASES[0]
    provider = RecordingProvider(
        [
            call("lookup", "subject", query="天象厅", kinds=["entity"]),
            call("get", "source", ids=["D1"], include_hidden=False),
        ],
        ANSWER,
    )
    reopened, events = await replay(
        raw_reads(case, materials(case)),
        provider,
        text=case.question,
        mode=mode,
    )
    assert {"lookup", "get", "act"} <= offered(provider.requests[0])
    results = replies(provider.requests[1])
    [subject] = results["subject"]["items"]
    assert subject["name"] == "天象厅" and subject["handle"].startswith("@entity/")
    assert [item["id"] for item in results["source"]["items"]] == ["D1"]
    assert reopened["path"][0]["payload"]["mode"] == mode
    assert not any(node["kind"] in {"proposal", "action"} for node in reopened["path"])
    assert not any(event["event"] in {"proposal", "action"} for event in events)


@pytest.mark.parametrize("case", CASES, ids=lambda case: case.cluster)
async def test_f6_unseeded_large_candidate_delivers_citable_originals(
    monkeypatch, case, record_property
):
    docs = materials(case, large=True)
    unseeded = "有哪些原始材料？"
    captures = []
    for enabled in ("false", "true"):
        monkeypatch.setenv("AGENT_RETRIEVAL_CANDIDATE", enabled)
        provider = RecordingProvider(ANSWER)
        reopened, _ = await replay(
            raw_reads(case, docs),
            provider,
            text=unseeded,
        )
        messages, _ = provider.requests[0]
        passages, _ = captured_passages(
            messages, reopened, {sid: [doc.text] for sid, doc in docs.items()}
        )
        captures.append(
            Delivered(
                messages[2]["content"],
                {
                    tag: Span(row.source_id, row.start, row.end)
                    for tag, row in passages.items()
                },
            )
        )
    incumbent, candidate = captures
    assert not incumbent.refs
    docs = {sid: replace(doc, visible=None) for sid, doc in docs.items()}
    case = replace(case, forbidden=())
    assert candidate.refs
    case = replace(case, question=unseeded)
    lexical, _ = selections(case, docs, 6000)
    record_property("incumbent", measure(case, docs, incumbent))
    comparison = compare(case, docs, lexical, candidate, 6000)
    record_property("equal_budget_dev", comparison)
    assert all(rank is not None for rank in comparison["plain"]["witness_ranks"])
    assert not comparison["lost"], comparison


async def test_f6_full_case_retains_revised_and_undated_originals():
    original = "联单编号甲十七。"
    revision = "复核补档证实联单缺少第三联。"
    docs = {
        "D1": Material(
            "发布日期：2024-03-09",
            f"发布日期：2024-03-05\n修订日期：2024-03-09\n旧版原话：{original}\n{revision}",
        ),
        "D2": Material("改后的展签", f"发布日期：2024-03-05\n{original}"),
        "D3": Material("事后摘要", "整理人称旧联单有三联。", date=None),
    }
    reads = raw_reads(CASES[0], docs)
    for index, source in enumerate(reads.snapshot.sources):
        if source.id == "D3":
            reads.snapshot.sources[index] = source.model_copy(
                update={
                    "reference_time_origin": "automatic",
                    "reference_time_reason": "根据正文中的事件日期推断。",
                }
            )
    provider = RecordingProvider(ANSWER)
    session, _ = await replay(reads, provider, text="联单记载了什么？")
    messages = provider.requests[0][0]
    delivered, _ = captured_passages(
        messages, session, {sid: [doc.text] for sid, doc in docs.items()}
    )
    originals = {item.source_id for item in delivered.values() if original in item.text}
    assert originals == {"D1", "D2"}
    assert revision in messages[2]["content"]
    assert "整理人称旧联单有三联" in messages[2]["content"]


async def test_f6_manual_only_turn_can_read_analyst_record_without_source_citation(
    monkeypatch,
):
    monkeypatch.setenv("AGENT_RETRIEVAL_CANDIDATE", "true")
    statement = "移交台账由馆员补录。"
    manual = [
        entity(
            key,
            name,
            vt_origin="manual",
            vt_manual_created_at_ts=stamp(EARLY),
            manual_metadata={
                "name": name,
                "type": "Person",
                "aliases": [],
                "notes": None,
            },
        )
        for key, name in (("a", "馆员"), ("z", "登记者"))
    ]
    row = relation(
        "r1",
        origin="manual",
        statement=statement,
        modality="stated",
        valid_at_ts=stamp(EARLY),
        analyst_record={
            "id": "manual-record",
            "statement": statement,
            "modality": "stated",
            "created_at_ts": stamp("2026-11-29"),
        },
    )
    future = relation(
        "future-record",
        origin="manual",
        statement="事后核准了移交台账。",
        modality="stated",
        valid_at_ts=stamp("2024-03-08"),
        analyst_record={
            "id": "future-note",
            "statement": "事后核准了移交台账。",
            "modality": "stated",
            "created_at_ts": stamp("2024-03-08"),
        },
    )
    snapshot = build_v2_snapshot(
        graph(version=7, sources=[], entities=manual, relations=[row, future])
    )
    reads = MemoryReads(snapshot, {}, {})
    provider = RecordingProvider(
        [call("get", "manual", ids=["r1", "future-record"], include_hidden=False)],
        "案卷没有来源原文。人工记录称移交台账由馆员补录。",
    )
    reopened, events = await replay(
        reads,
        provider,
        time_scope="timeline",
        text="有移交原件吗？",
        agent_fulltext_budget=0,
    )
    [item] = replies(provider.requests[1])["manual"]["items"]
    assert item["statement"] == statement
    assert item["evidence_count"] == 0
    assert item["record_kind"] == "analyst_record"
    assert all(
        future["statement"] not in (msg["content"] or "")
        for messages, _ in provider.requests
        for msg in messages
    )
    assert not any(
        "source_id" in tag
        for node in reopened["path"]
        if node["kind"] == "step"
        for tag in node["payload"]["issued_tags"]
    )
    assert not any(event["event"] in {"action", "proposal"} for event in events)


async def test_f6_empty_timeline_keeps_unlinked_original_out_of_scope(monkeypatch):
    monkeypatch.setenv("AGENT_RETRIEVAL_CANDIDATE", "true")
    case = CASES[3]
    docs = {"D4": materials(case)["D4"]}
    original = docs["D4"].text
    source_reads = raw_reads(case, docs)
    reads = MemoryReads(
        source_reads.snapshot.model_copy(update={"entities": [], "relations": []}),
        {},
        source_reads.chunks,
    )
    answer = "当前时间点没有可分析的图谱记录。"
    provider = RecordingProvider(answer)
    reopened, events = await replay(
        reads,
        provider,
        time_scope="timeline",
        text=case.question,
        view={"selected_ids": [], "as_of_ts": stamp(EARLY) - 1},
    )
    model_context = json.dumps(provider.requests[0][0], ensure_ascii=False)
    assert original not in model_context
    assert answer in model_context
    assert any(
        event["event"] == "step" and event["data"]["summary_zh"] == answer
        for event in events
    )
    assert reopened["path"][-1]["payload"]["text"] == answer
    assert (
        next(
            event["data"]["items"] for event in events if event["event"] == "citations"
        )
        == []
    )
    provider = RecordingProvider(ANSWER)
    reopened, _ = await replay(
        reads, provider, time_scope="full_case", text=case.question
    )
    delivered, _ = captured_passages(
        provider.requests[0][0], reopened, {"D4": [original]}
    )
    assert_full_coverage(docs, list(delivered.values()), cutoff=False)


async def test_f6_timeline_evidence_read_failure_is_distinct_from_empty_graph(
    monkeypatch,
):
    monkeypatch.setenv("AGENT_RETRIEVAL_CANDIDATE", "true")
    case = CASES[0]
    reads = raw_reads(case, materials(case))
    broken_read = AsyncMock(
        side_effect=AppError(503, "internal_error", "材料读取失败。")
    )
    monkeypatch.setattr(reads, "read_relations_evidence_batch", broken_read)
    provider = RecordingProvider()
    _, events = await replay(
        reads, provider, time_scope="timeline", text=case.question, terminal="error"
    )
    assert broken_read.await_count > 0
    assert not provider.requests
    assert any(
        event["event"] == "step"
        and event["data"]["status"] == "error"
        and "读取失败" in event["data"]["summary_zh"]
        for event in events
    )
    assert "全案" not in json.dumps(events, ensure_ascii=False)


async def test_f6_large_search_read_failure_can_be_retried(monkeypatch):
    monkeypatch.setenv("AGENT_RETRIEVAL_CANDIDATE", "true")
    case = CASES[0]
    docs = materials(case)
    reads = raw_reads(case, docs)
    original_read = reads.read_source_chunks
    failed = False

    async def read(**kwargs):
        nonlocal failed
        if provider.requests and not failed:
            failed = True
            raise AppError(503, "internal_error", "材料读取失败。")
        return await original_read(**kwargs)

    monkeypatch.setattr(reads, "read_source_chunks", read)
    search = {"query": "副镜", "kinds": ["text"], "limit": 10, "include_hidden": False}
    provider = RecordingProvider(
        [call("search", "first", **search)],
        [call("search", "retry", **search)],
        "已找到与副镜有关的原文。",
    )
    _, events = await replay(
        reads, provider, text=case.question, agent_fulltext_budget=0
    )
    failure = replies(provider.requests[1])["first"]
    assert failure["code"] == "internal_error"
    assert replies(provider.requests[2])["retry"]["items"]
    assert [e["data"]["status"] for e in events if e["event"] == "step"][-2:] == [
        "error",
        "done",
    ]
