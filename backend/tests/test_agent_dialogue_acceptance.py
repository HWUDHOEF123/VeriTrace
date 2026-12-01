"""F6 dialogue continuity and evidence isolation at the provider boundary."""

import asyncio
import json
from unittest.mock import AsyncMock

import pytest

from app.agent.schemas import CreateAgentSessionRequest, PatchAgentSessionRequest
from app.agent.tree import REDACTED, AgentScope
from app.agent.wiring import build_agent_service
from app.store.agent_sessions import AgentSessionStore
from tests.fakes.agent import turn_request
from tests.test_agent_cutoff_loop import call
from tests.test_agent_loop import RecordingProvider, collect
from tests.test_agent_material_day_acceptance import (
    DAY,
    GRAPH_ID,
    WITNESSES,
    ask,
    captured_passages,
    open_case,
    settings,
    stamp,
)
from tests.test_agent_material_day_acceptance import enron as enron_fixture
from tests.test_v2_store_neo4j import cases as neo4j_cases

enron = enron_fixture
cases = neo4j_cases
pytestmark = pytest.mark.asyncio


async def test_f6_numbered_answer_survives_followup_rewind_and_return_to_full_case(
    enron,
):
    snapshot, _, chunks, _ = enron
    rewind_day = "2001-08-19"
    first_question = "请把 LJM2 的分析列成两点。"
    first_answer = "1. 管理层作出回应。\n2. 管理层否认隐瞒债务。[R1][S1]"
    second_answer = "第二点指管理层对隐瞒债务的否认。[R1][S1]"
    recap_answer = "刚才谈的是管理层的否认。此时点无记录可支持。[R1][S1]"
    evidence_call = call(
        "read_evidence",
        "denial",
        relation_id=GRAPH_ID["L1"],
        limit=5,
        include_hidden=False,
    )
    future_call = call(
        "read_evidence",
        "future",
        relation_id=GRAPH_ID["L2"],
        limit=5,
        include_hidden=False,
    )
    provider = RecordingProvider(
        first_answer,
        [evidence_call, future_call],
        second_answer,
        [evidence_call],
        recap_answer,
        "已回到全案。",
        "已开始新会话。",
    )
    agent, scope, sid = await open_case(enron, provider)
    first = await ask(
        agent,
        scope,
        sid,
        snapshot,
        time_scope="timeline",
        text=first_question,
    )
    second = await ask(
        agent,
        scope,
        sid,
        snapshot,
        time_scope="timeline",
        text="第二点是什么意思？",
        parent_id=first["path"][-1]["id"],
    )
    rewind = await ask(
        agent,
        scope,
        sid,
        snapshot,
        time_scope="timeline",
        view={"as_of_ts": stamp(rewind_day), "selected_ids": []},
        text="刚才我们聊了什么？",
        parent_id=second["path"][-1]["id"],
    )
    full = await ask(
        agent,
        scope,
        sid,
        snapshot,
        time_scope="full_case",
        parent_id=rewind["path"][-1]["id"],
    )
    fresh = await agent.create_session(scope, CreateAgentSessionRequest())
    await ask(agent, scope, fresh.id, snapshot, time_scope="timeline")

    (
        first_input,
        second_input,
        second_read,
        rewind_input,
        rewind_read,
        full_input,
        fresh_input,
    ) = (messages for messages, _ in provider.requests)
    for messages, day in (
        (first_input, DAY),
        (second_input, DAY),
        (rewind_input, rewind_day),
        (full_input, DAY),
    ):
        assert json.loads(messages[4]["content"])["view"]["as_of_ts"] == stamp(day)

    delivered, _ = captured_passages(first_input, first, chunks)
    assert delivered["S1"].source_id == "L1"
    for session in (first, second):
        citations = session["path"][-1]["payload"]["citations"]["items"]
        assert {item["tag"]: item["flags"] for item in citations} == {
            "R1": [],
            "S1": [],
        }
        assert citations[0]["relation_id"] == GRAPH_ID["L1"]
    assert delivered["S1"].text in second_input[2]["content"]
    assert WITNESSES["L2"] not in second_input[2]["content"]
    reads = {
        msg["tool_call_id"]: json.loads(msg["content"])["items"]
        for msg in second_read
        if msg["role"] == "tool"
    }
    [current] = reads["denial"]
    assert current["source_id"] == "L1" and current["excerpt"] == delivered["S1"].text
    assert reads["future"] == []

    assert "没有可分析的图谱记录" in rewind_input[2]["content"]
    assert delivered["S1"].text not in rewind_input[2]["content"]
    assert json.loads(rewind_read[-1]["content"])["items"] == []
    citations = rewind["path"][-1]["payload"]["citations"]["items"]
    assert {item["tag"] for item in citations} == {"R1", "S1"}
    assert all("invalid" in item["flags"] for item in citations)

    full_passages, _ = captured_passages(full_input, full, chunks)
    assert {item.source_id for item in full_passages.values()} == set(chunks)
    assert first_question not in fresh_input[3]["content"]
    assert first_answer not in fresh_input[3]["content"]
    second_digest, rewind_digest, full_digest = (
        messages[3]["content"] for messages in (second_input, rewind_input, full_input)
    )
    assert "关系 " + GRAPH_ID["L1"] not in rewind_digest
    for digest, expected in (
        (second_digest, (first_question, first_answer, DAY)),
        (rewind_digest, (first_answer, second_answer, DAY)),
        (full_digest, (recap_answer, rewind_day)),
    ):
        assert all(fragment in digest for fragment in expected), (expected, digest)
    assert rewind_digest.index(first_answer) < rewind_digest.index(second_answer)


@pytest.mark.neo4j
async def test_f6_delete_source_used_only_through_history_aborts_and_redacts(
    enron,
    cases,
):
    snapshot, _, chunks, state = enron
    case = await cases(case_id=snapshot.case.id)
    await case.source(source_id="L2")
    await case.query(
        "MATCH (c:IG_Case {group_id:$group_id,id:$case_id}) SET c.version=$version",
        version=snapshot.version,
    )
    cfg = settings(auth_required=True, case_namespace=case.group_id.split("__", 1)[0])
    scope = AgentScope(case.case_id, cfg.group_id(case.case_id), "owner", False)
    entered, resume, closed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    original_answer = "此前的回答使用了十月的预警。"
    inherited_answer = "刚才谈到十月的预警。"

    class PausedProvider(RecordingProvider):
        async def stream_agent(self, messages, **kwargs):
            async for event in super().stream_agent(messages, **kwargs):
                if len(self.requests) == 3:
                    try:
                        entered.set()
                        await resume.wait()
                    finally:
                        closed.set()
                yield event

    provider = PausedProvider(original_answer, inherited_answer, "这里仍在回顾。")
    agent = build_agent_service(
        cfg, state(cfg), AgentSessionStore(case.store.driver), provider
    )
    case.store._agent_on_source_deleted = agent.source_deleted
    session = await agent.create_session(scope, CreateAgentSessionRequest())
    await agent.patch_session(
        scope, session.id, PatchAgentSessionRequest(mode="read_only")
    )
    original = await ask(agent, scope, session.id, snapshot, time_scope="full_case")
    original_id = original["path"][-1]["id"]
    descendant = await ask(
        agent,
        scope,
        session.id,
        snapshot,
        time_scope="timeline",
        parent_id=original_id,
    )
    descendant_id = descendant["path"][-1]["id"]
    running = await agent.start_turn(
        scope,
        session.id,
        snapshot.case,
        turn_request(
            text="继续回顾。",
            parent_id=descendant_id,
            time_scope="timeline",
            view={"as_of_ts": stamp(DAY), "selected_ids": []},
        ),
        sample_version=0,
        get_brief=AsyncMock(return_value=""),
    )
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        for messages, _ in provider.requests[1:]:
            assert WITNESSES["L1"] in messages[2]["content"]
            assert WITNESSES["L2"] not in messages[2]["content"]
        originally_read, _ = captured_passages(
            provider.requests[0][0], original, chunks
        )
        assert any(item.source_id == "L2" for item in originally_read.values())
        deletion = await case.store.delete_source(
            **case.scope,
            source_id="L2",
            expected_version=snapshot.version,
        )
        assert deletion["version"] > snapshot.version
        resume.set()
        events = await asyncio.wait_for(collect(running), timeout=5)
    finally:
        await running.close()

    reopened = await agent.read_session(scope, session.id, descendant_id)
    answers = {
        node.id: node.payload.text for node in reopened.path if node.kind == "assistant"
    }
    assert answers[original_id] == REDACTED
    assert closed.is_set()
    terminal = events[-1]
    assert (
        answers[descendant_id],
        terminal["event"],
        terminal["data"].get("code"),
    ) == (
        REDACTED,
        "error",
        "source_deleted",
    )
    assert original_answer in provider.requests[1][0][3]["content"]
    assert inherited_answer in provider.requests[2][0][3]["content"]
    assert not any(event["event"] == "token" for event in events)
    assert all(
        node.kind != "assistant" or node.id in answers for node in reopened.nodes
    )
