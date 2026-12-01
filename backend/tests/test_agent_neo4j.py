"""F6 session isolation and source erasure on Community Neo4j."""

import asyncio
import json
from dataclasses import replace
from unittest.mock import AsyncMock, Mock

import pytest
from neo4j.exceptions import ConstraintError

from app.agent.loop import WriteReceipt
from app.agent.schemas import (
    ActProposedResult,
    CreateAgentSessionRequest,
    StoredProposalNode,
)
from app.agent.service import AgentService
from app.agent.tools.specs import READ_SOURCE
from app.agent.tree import REDACTED, AgentScope
from app.api.case_directory import CaseDirectoryService
from app.api.sse import CaseEventBus
from app.config import get_settings
from app.errors import AppError
from app.neo4j_store import Neo4jStore
from app.providers import AgentCompletion
from app.store.agent_sessions import AgentSessionStore
from app.store.base import _now
from tests.fakes.agent import GOLDEN, frames, turn_request
from tests.test_agent_golden import golden_snapshot
from tests.test_agent_loop import (
    Reader,
    RecordingProvider,
    completed,
    native_call,
    result,
    service,
)
from tests.test_v2_store_neo4j import cases as neo4j_cases

cases = neo4j_cases

pytestmark = [pytest.mark.neo4j, pytest.mark.asyncio]


def scope_of(case, *, sample=False, owner="owner"):
    return AgentScope(case.case_id, case.group_id, owner, sample)


async def make_session(agent, scope):
    agent.loop.now = _now
    return await agent.create_session(scope, CreateAgentSessionRequest())


async def start_turn(agent, scope, session, **kwargs):
    return await agent.start_turn(
        scope,
        session.id,
        golden_snapshot().case,
        turn_request(**kwargs),
        sample_version=7,
        get_brief=AsyncMock(return_value=""),
    )


async def finished(running):
    return frames("".join([frame async for frame in running.frames()]))


async def test_new_session_read_only_and_legacy_mode_defaults_to_review(cases):
    case = await cases()
    scope = scope_of(case)
    agent = service(
        RecordingProvider("完成。"), store=AgentSessionStore(case.store.driver)
    )
    session = await make_session(agent, scope)
    assert session.mode == "read_only"
    await case.query(
        "MATCH (s:VT_AgentSession {group_id:$group_id,id:$sid}) REMOVE s.mode",
        sid=session.id,
    )
    assert (await agent.read_session(scope, session.id)).mode == "review"
    assert (await agent.list_sessions(scope))[0].mode == "review"


async def test_snapshot_reads_authored_modality_from_neo4j(cases):
    case = await cases()
    await case.query(
        "CREATE (a:Entity {group_id:$group_id,uuid: $a}), "
        "(b:Entity {group_id:$group_id,uuid: $b}), "
        '(r:VT_Relation {group_id:$group_id,id: $rid,modality: "stated",modality_override: "planned"}), '
        "(r)-[:FROM]->(a), (r)-[:TO]->(b)",
        a=case.key("a"),
        b=case.key("b"),
        rid=case.key("r"),
    )
    raw = await case.store.read_case_graph_raw(**case.scope)
    assert raw["relations"][0]["modality_override"] == "planned"


async def test_session_identity_indexes_edges_and_sample_isolation(cases):
    case = await cases(case_id="official-sample")
    await case.query("MATCH (n:IG_Case {group_id:$group_id,id:$case_id}) DELETE n")
    own = scope_of(case, sample=True)
    other = replace(own, owner_id="other")
    agent = service(
        RecordingProvider("已查询。"), store=AgentSessionStore(case.store.driver)
    )
    session = await make_session(agent, own)
    running = await start_turn(agent, own, session)
    events = await finished(running)
    assert events[-1]["event"] == "done"
    own_session = await agent.read_session(own, session.id)
    assert own_session.turn_count == 1 and own_session.last_leaf_id
    assert [value.id for value in await agent.list_sessions(own)] == [session.id]
    assert await agent.list_sessions(other) == []
    with pytest.raises(AppError) as denied:
        await agent.read_session(other, session.id)
    assert denied.value.status_code == 404
    rows = await case.query(
        """MATCH (n:VT_AgentSession|VT_AgentNode {group_id:$group_id})
           RETURN count(n) AS total, sum(COUNT { (n)--() }) AS edges"""
    )
    assert rows == [{"total": 3, "edges": 0}]
    constraints = await case.query(
        "SHOW CONSTRAINTS YIELD name,properties WHERE name STARTS WITH 'vt_agent_' RETURN name,properties"
    )
    assert {row["name"]: row["properties"] for row in constraints} == {
        "vt_agent_session_identity": ["group_id", "id"],
        "vt_agent_node_identity": ["group_id", "id"],
    }
    indexes = await case.query(
        "SHOW INDEXES YIELD name,properties,state WHERE name IN ['vt_agent_session_owner','vt_agent_node_session'] "
        "RETURN name,properties,state"
    )
    assert {row["name"]: (row["properties"], row["state"]) for row in indexes} == {
        "vt_agent_session_owner": (["group_id", "owner_id"], "ONLINE"),
        "vt_agent_node_session": (["group_id", "session_id"], "ONLINE"),
    }
    with pytest.raises(ConstraintError):
        await case.query(
            "CREATE (:VT_AgentSession {group_id:$group_id,id:$sid,owner_id:'other'})",
            sid=session.id,
        )
    with pytest.raises(ConstraintError):
        await case.query(
            "CREATE (:VT_AgentNode {group_id:$group_id,id:$id,session_id:'other'})",
            id=running.turn.user.id,
        )
    await agent.delete_session(own, session.id)
    assert await agent.list_sessions(own) == []
    assert await case.query(
        "MATCH (n:VT_AgentSession|VT_AgentNode {group_id:$group_id}) RETURN count(n) AS count"
    ) == [{"count": 0}]


async def test_case_deletion_closes_running_agent_and_erases_edge_free_nodes(
    cases, tmp_path
):
    case = await cases()
    cfg = get_settings().model_copy(
        update={"case_namespace": case.group_id.removesuffix("__" + case.case_id)}
    )
    scope = scope_of(case)
    entered, upstream_closed = asyncio.Event(), asyncio.Event()

    class Waiting:
        async def stream_agent(self, messages, **kwargs):
            try:
                entered.set()
                await asyncio.Event().wait()
                yield completed("")
            finally:
                upstream_closed.set()

    agent = service(Waiting(), store=AgentSessionStore(case.store.driver))
    session = await make_session(agent, scope)
    running = await start_turn(agent, scope, session)
    await asyncio.wait_for(entered.wait(), 3)
    store = Neo4jStore.from_settings(cfg)
    try:
        directory = CaseDirectoryService(store, cfg, tmp_path)
        await directory.delete_case(case.case_id, None, CaseEventBus(), agent)
        assert upstream_closed.is_set()
        assert (await finished(running))[-1] == GOLDEN["error_frame"]
        assert await case.query(
            "MATCH (n:VT_AgentSession|VT_AgentNode {group_id:$group_id}) RETURN count(n) AS count"
        ) == [{"count": 0}]
    finally:
        await store.close()


def source_result(ctx, source_id):
    tag = ctx.ledger.issue_source(
        source_id, chunk_index=0, char_range=(0, 8), version=7
    )
    text = f"原始文本 {source_id}"
    binding = {
        "tag": tag,
        "source_id": source_id,
        "chunk_index": 0,
        "char_range": (0, 8),
        "read_version": 7,
    }
    return result(
        payload={"text": text},
        issued_tags=[binding],
        quotes={tag: text},
        source_ids=[source_id],
    )


@pytest.mark.parametrize("during", ["provider", "before_done"])
async def test_source_erasure_redacts_old_branch_and_aborts_current_turn(
    cases, monkeypatch, during
):
    case = await cases()
    s1, s2 = case.key("s1"), case.key("s2")
    await case.source(source_id=s1)
    await case.source(source_id=s2)
    scope = scope_of(case)
    snapshot = golden_snapshot(source_ids=(s1, s2))
    reads = Mock(
        get_snapshot=AsyncMock(return_value=snapshot),
        read_source_chunks=AsyncMock(return_value=[]),
    )
    tool = Reader(
        READ_SOURCE,
        AsyncMock(side_effect=lambda ctx, args: source_result(ctx, args["source_id"])),
    )
    calls = [
        native_call(
            "read_source",
            json.dumps(
                {
                    "source_id": item,
                    "chunk_index": "first",
                    "cursor": "",
                    "include_hidden": False,
                }
            ),
            id=item,
        )
        for item in (s1, s2)
    ]
    old_answer = "旧答案引用两份原始文本。[S1][S2]"
    sibling_answer = "另一分支的回答。"
    agent: AgentService = service(
        RecordingProvider(calls, old_answer, sibling_answer),
        store=AgentSessionStore(case.store.driver),
        reads=reads,
        tools=[tool],
    )
    case.store._agent_on_source_deleted = agent.source_deleted
    session = await make_session(agent, scope)
    await agent.store.agent_patch_session(scope, session.id, {"mode": "review"}, _now())
    old = await start_turn(agent, scope, session)
    old_leaf = (await finished(old))[-1]["data"]["assistant_node_id"]
    persisted = await agent.read_session(scope, session.id)
    step_one, step_two = [item.id for item in persisted.path if item.kind == "step"]
    assert await agent.quote(scope, step_one, "S1") == f"原始文本 {s1}"

    sibling = await start_turn(agent, scope, session, parent_id=None)
    sibling_leaf = (await finished(sibling))[-1]["data"]["assistant_node_id"]
    inactive = await agent.read_session(scope, session.id, sibling_leaf)
    assert inactive.path[-1].id == sibling_leaf
    assert old_leaf not in {node.id for node in inactive.path}
    old_skeleton = next(node for node in inactive.nodes if node.id == old_leaf)
    assert old_skeleton.answer_preview == old_answer

    entered, closed = asyncio.Event(), asyncio.Event()
    proposals = []
    original_append = agent.store.agent_append_node

    async def write(call):
        proposal = StoredProposalNode(
            id=call.node_id,
            session_id=call.user.session_id,
            turn_id=call.user.id,
            parent_id=call.parent_id,
            seq=call.seq,
            status="pending",
            created_at_ts=1,
            case_version=7,
            source_ids=[s1],
            payload={
                "kind": call.args["kind"],
                "args": call.args["args"],
                "reason": call.args["reason"],
                "preview": {
                    "title": "复核",
                    "summary_zh": "引用内容",
                    "changes": [],
                    "warnings": [],
                },
                "expected_versions": {
                    "relations": {},
                    "entities": {},
                    "reviews": {"review": 1},
                },
            },
        )
        await original_append(
            call.scope, proposal, call.deletion_version, set(call.source_ids), set()
        )
        proposals.append(proposal.id)
        return WriteReceipt(proposal, ActProposedResult(node_id=proposal.id))

    class Followup(RecordingProvider):
        async def stream_agent(self, messages, **kwargs):
            if during == "provider" and self.requests:
                try:
                    entered.set()
                    await asyncio.Event().wait()
                finally:
                    closed.set()
            async for event in super().stream_agent(messages, **kwargs):
                yield event

    proposal_call = native_call(
        "act",
        json.dumps(
            {
                "kind": "resolve_review",
                "reason": "引用内容",
                "args": {"review_id": "review", "action": "hold", "note": ""},
            }
        ),
        id="proposal",
    )
    intent_text = "核查此前原话。不要展示第二句。"
    agent.loop.provider = Followup(
        AgentCompletion(
            {
                "role": "assistant",
                "content": intent_text,
                "tool_calls": [calls[1], proposal_call],
            },
            "tool_calls",
        ),
        "刚核对原话。[S1]",
    )
    agent.loop.write = write

    async def gated_append(
        scope_arg, node, deletion_version, used_sources, context_sources
    ):
        if node.kind == "assistant" and during == "before_done":
            entered.set()
            await asyncio.Event().wait()
        await original_append(
            scope_arg, node, deletion_version, used_sources, context_sources
        )

    monkeypatch.setattr(agent.store, "agent_append_node", gated_append)
    current = await start_turn(agent, scope, session, parent_id=old_leaf)
    stream = current.frames()
    seen = []
    try:
        if during == "provider":
            while not seen or "event: proposal" not in seen[-1]:
                seen.append(await asyncio.wait_for(anext(stream), 3))
        await asyncio.wait_for(entered.wait(), 3)
        if during == "before_done":
            while not current.queue.empty():
                seen.append(await anext(stream))
            assert all(e["event"] != "citations" for e in frames("".join(seen)))
        step_frame = next(
            e["data"]
            for e in frames("".join(seen))
            if e["event"] == "step" and "intent" in e["data"]
        )
        assert step_frame["intent"] == "核查此前原话。"
        intent_node = await case.props("VT_AgentNode", step_frame["node_id"])
        assert intent_node["source_ids"] == [s1, s2]
        await case.store.delete_source(**case.scope, source_id=s1, expected_version=1)
        scrubbed = json.loads(
            (await case.props("VT_AgentNode", step_frame["node_id"]))["payload_json"]
        )
        assert "intent" not in scrubbed and scrubbed["summary_zh"] == REDACTED
        seen.extend([frame async for frame in stream])
    finally:
        await current.close()
        await stream.aclose()
    terminal = [
        entry for entry in frames("".join(seen)) if entry["event"] in {"done", "error"}
    ]
    assert len(terminal) == 1 and terminal[0]["data"]["code"] == "source_deleted"
    if during == "provider":
        assert closed.is_set()
    reopened = await agent.read_session(scope, session.id, old_leaf)
    assert reopened.path[-1].payload.text == REDACTED
    assert reopened.path[0].payload.text == old.turn.user.payload.text
    assert {
        item.tag: item.flags for item in reopened.path[-1].payload.citations.items
    } == {
        "S1": ["deleted"],
        "S2": [],
    }
    assert await agent.quote(scope, step_one, "S1") == REDACTED
    assert await agent.quote(scope, step_two, "S2") == f"原始文本 {s2}"
    assert [node.status for node in reopened.nodes if node.id in proposals] == ["stale"]
    inactive = await agent.read_session(scope, session.id, sibling_leaf)
    assert old_leaf not in {node.id for node in inactive.path}
    assert {
        node.id: node.answer_preview
        for node in inactive.nodes
        if node.kind == "assistant"
    } == {old_leaf: REDACTED, sibling_leaf: sibling_answer}
    with pytest.raises(AppError) as denied:
        await agent.read_session(replace(scope, owner_id="other"), session.id, old_leaf)
    assert denied.value.status_code == 404
    step = next(item for item in reopened.path if item.id == step_one)
    assert (
        step.payload.summary_zh == REDACTED and step.payload.issued_tags[0].tag == "S1"
    )
    raw = await case.props("VT_AgentNode", step_one)
    assert json.loads(raw["payload_json"])["result_json"] == {"message": REDACTED}
