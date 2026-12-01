"""F6 write, CAS, and receipt contracts against a real scoped graph."""

import asyncio
import json
from collections import defaultdict
from dataclasses import dataclass
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
import pytest_asyncio

from app.agent.loop import WriteCall, WriteReceipt
from app.agent.prompt import json_text
from app.agent.schemas import PatchAgentSessionRequest, StoredUserNode, UserPayload
from app.agent.tools.base import ToolError
from app.agent.tools.registry import build_tools
from app.agent.tree import REDACTED, AgentScope, project_session
from app.agent.writes import AgentWrites
from app.api.v2_service import V2CaseService
from app.errors import AppError
from app.store.agent_sessions import AgentSessionStore
from app.store.base import _now
from app.v2_schemas import UpdateVisibilityRequest
from tests.fakes.agent import TURN_BODY, turn_request
from tests.test_agent_golden import golden_snapshot
from tests.test_agent_loop import RecordingProvider, collect, native_call, service
from tests.test_v2_service_neo4j import publish, supported_evidence
from tests.test_v2_store_neo4j import cases as neo4j_cases
from tests.test_v2_store_neo4j import entity, relation

cases = neo4j_cases
pytestmark = [pytest.mark.neo4j, pytest.mark.asyncio]


def hypothesis(case):
    return {
        "from_entity": case.key("X"),
        "to_entity": case.key("Z"),
        "relation_type": "RELATED_TO",
        "predicate": "认识",
        "statement": "可能认识",
        "modality": "suspected",
        "valid_at_ts": 10,
        "invalid_at_ts": "open",
        "tags": ["待核实"],
    }


def visibility(case):
    return {
        "entities": [
            {"id": case.key("X"), "hidden": True},
            {"id": case.key("Y"), "hidden": False},
        ],
        "relations": [{"id": "r", "hidden": True}],
    }


TAGS = {"relation_id": "r", "tags": ["新标签"]}


def proposals(case):
    return {
        "resolve_review": {"review_id": "review", "action": "hold", "note": "等待记录"},
        "merge_entities": {
            "canonical_id": case.key("X"),
            "alias_ids": [case.key("Y")],
            "canonical_name": "主实体",
        },
        "edit_relation_times": {
            "relation_id": "r",
            "valid_at_ts": "unchanged",
            "invalid_at_ts": 30,
        },
        "set_verification": {"relation_id": "r", "verification_state": "refuted"},
    }


@dataclass
class Workbench:
    case: object
    scope: AgentScope
    writes: AgentWrites
    session_id: str
    user: object

    @property
    def store(self):
        return self.writes.sessions

    async def node(self, node_id):
        async with self.case.store.driver.session() as tx:
            return await self.store.agent_owned_node(tx, self.scope, node_id)

    async def version(self):
        return (await self.case.store.get_case_versions(**self.case.scope))[0]

    async def act(self, kind, args, *, call_id=None, sources=()):
        return await self.writes(
            WriteCall(
                self.scope,
                self.user,
                call_id or uuid4().hex,
                self.user.id,
                1,
                {"kind": kind, "args": args, "reason": "根据当前指令。"},
                frozenset(sources),
                0,
            )
        )

    async def undo(self, node):
        return await self.writes.undo(self.scope, node.id)

    async def confirm(self, node):
        return await self.writes.confirm(self.scope, node.id)


async def workbench(case, *, origin="typed", owner="owner", mode="auto_organize"):
    # Existing action/undo tests exercise immediate organization explicitly.
    sessions = AgentSessionStore(case.store.driver)
    scope = AgentScope(case.case_id, case.group_id, owner, False)
    writes = AgentWrites(
        V2CaseService(case.store),
        case.store,
        sessions,
        defaultdict(asyncio.Lock).__getitem__,
        Mock(),
        _now,
    )
    session_id = uuid4().hex
    await sessions.agent_create_session(scope, session_id, _now(), "写操作")
    await sessions.agent_patch_session(scope, session_id, {"mode": mode}, _now())
    user_id = uuid4().hex
    user = StoredUserNode(
        id=user_id,
        turn_id=user_id,
        session_id=session_id,
        parent_id=None,
        status="running",
        seq=0,
        created_at_ts=_now(),
        case_version=0,
        source_ids=[],
        payload=UserPayload.model_validate(
            {
                "text": TURN_BODY["text"],
                "view": TURN_BODY["view"],
                "origin": origin,
            }
        ),
    )
    user, _ = await sessions.agent_begin_turn(scope, user, 0, _now() + 60_000)
    return Workbench(case, scope, writes, session_id, user)


@pytest_asyncio.fixture
async def graph(cases):
    case = await cases()
    await publish(
        case,
        relations=[
            relation("r", tags=["相识"], verification_state="unverified"),
            relation("m", "Y", "Z", verification_state="unverified"),
        ],
        evidences=[supported_evidence("excerpt", "r")],
        reviews=[
            {
                "id": "review",
                "kind": "conflict",
                "reason": "分歧",
                "conflict_relation_ids": ["r", "m"],
            }
        ],
    )
    return case


async def publish_unrelated(case):
    await case.source(case.key("other"))
    await case.publish(
        case.plan(case.key("other"), entities=[entity("unrelated")]), case.key("other")
    )


async def assert_error(awaitable, code, reason=None):
    with pytest.raises(AppError) as failed:
        await awaitable
    assert failed.value.code == code
    if reason is not None:
        assert failed.value.details["reason"] == reason


@pytest.mark.parametrize(
    ("mode", "origin", "organization", "adjudication"),
    [
        ("read_only", "typed", "denied", "denied"),
        ("read_only", "suggested", "denied", "denied"),
        ("review", "typed", "proposal", "proposal"),
        ("review", "suggested", "proposal", "proposal"),
        ("auto_organize", "typed", "action", "proposal"),
        ("auto_organize", "suggested", "proposal", "proposal"),
    ],
)
async def test_frozen_mode_and_origin_control_write_receipts(
    graph, mode, origin, organization, adjudication
):
    wb = await workbench(graph, mode=mode, origin=origin)
    # Changing the preference while this turn is running cannot grant or revoke authority.
    next_mode = "read_only" if mode == "auto_organize" else "auto_organize"
    await wb.store.agent_patch_session(
        wb.scope, wb.session_id, {"mode": next_mode}, _now()
    )
    for kind, args, expected in (
        ("create_hypothesis", hypothesis(graph), organization),
        ("resolve_review", proposals(graph)["resolve_review"], adjudication),
    ):
        before = await wb.version()
        receipt = await wb.act(kind, args)
        if expected == "denied":
            assert isinstance(receipt, ToolError) and receipt.code == "unavailable_tool"
        else:
            assert receipt.node.kind == expected
        assert await wb.version() == before + (expected == "action")
    session, nodes, _ = await wb.store.agent_session_tree(wb.scope, wb.session_id)
    assert session["mode"] == next_mode
    assert next(n for n in nodes if n.id == wb.user.id).payload.mode == mode


@pytest.mark.parametrize("mode", ["read_only", "review", "auto_organize"])
async def test_analyst_can_decide_pending_writes_in_every_mode(graph, mode):
    wb = await workbench(graph, mode="review")
    suggestion = (await wb.act("create_hypothesis", hypothesis(graph))).node
    review = (await wb.act("resolve_review", proposals(graph)["resolve_review"])).node
    original = await wb.version()
    await wb.store.agent_patch_session(wb.scope, wb.session_id, {"mode": mode}, _now())
    assert (await wb.node(suggestion.id)).status == "pending"
    assert await wb.version() == original
    await wb.writes.dismiss(wb.scope, review.id)
    assert (await wb.node(review.id)).status == "dismissed"
    assert (await wb.confirm(suggestion)).version == original + 1
    assert (await wb.undo(suggestion)).version == original + 2


async def test_typed_hypothesis_has_one_audit_receipt_and_no_decision(graph):
    wb = await workbench(graph)
    call_id = uuid4().hex
    receipt = await wb.act("create_hypothesis", hypothesis(graph), call_id=call_id)
    node = receipt.node
    assert (
        await wb.act("create_hypothesis", hypothesis(graph), call_id=call_id) == receipt
    )
    identity = node.payload.result["relation_id"]
    props = await graph.props("VT_Relation", identity)
    assert (props["origin"], props["verification_state"], props.get("confidence")) == (
        "manual",
        "unverified",
        None,
    )
    analyst = await graph.props("VT_Evidence", f"ar-{identity}")
    assert analyst["note"] == "AI 分析提出：根据当前指令。"
    assert receipt.result.result == {"relation_id": identity}
    assert node.payload.inverse == {
        "relation_id": identity,
        "expected_relation_version": 1,
    }
    result = await wb.undo(node)
    assert result.version == receipt.node.case_version + 1
    assert await graph.props("VT_Relation", identity) is None
    assert await graph.props("VT_Evidence", f"ar-{identity}") is None
    assert (await wb.node(node.id)).status == "undone"
    assert await wb.writes.cases.list_decisions(**graph.scope) == []
    assert [call.args[-1]["version"] for call in wb.writes.publish.call_args_list] == [
        receipt.node.case_version,
        result.version,
    ]


@pytest.mark.parametrize(
    ("mode", "origin"),
    [("auto_organize", "typed"), ("auto_organize", "suggested"), ("review", "typed")],
)
async def test_invalid_hypothesis_tags_are_rejected_before_the_write_transaction(
    graph, monkeypatch, mode, origin
):
    wb = await workbench(graph)
    initial = await wb.version()
    snapshot = golden_snapshot(version=initial)
    provider = RecordingProvider(
        [
            native_call(
                "act",
                json_text(
                    {
                        "kind": "create_hypothesis",
                        "args": hypothesis(graph)
                        | {"tags": [f"标签{i}" for i in range(9)]},
                        "reason": "按要求登记。",
                    }
                ),
            )
        ],
        "标签超限，未登记。",
    )
    agent = service(provider, store=wb.store, agent_fulltext_budget=0)
    agent.loop.reads.get_snapshot.return_value = snapshot
    agent.loop.tool_factory = build_tools
    agent.loop.write = wb.writes
    session = await agent.create_session(wb.scope, SimpleNamespace(title="校验标签"))
    await agent.patch_session(wb.scope, session.id, PatchAgentSessionRequest(mode=mode))
    transaction = Mock(wraps=graph.store.case_transaction)
    monkeypatch.setattr(graph.store, "case_transaction", transaction)
    running = await agent.start_turn(
        wb.scope,
        session.id,
        snapshot.case,
        turn_request(origin=origin),
        sample_version=0,
        get_brief=AsyncMock(return_value=""),
    )
    events = await collect(running)
    assert events[-1]["event"] == "done" and events[-1]["data"]["steps"] == 1
    assert (
        json.loads(provider.requests[1][0][-1]["content"])["code"]
        == "invalid_arguments"
    )
    _, nodes, _ = await wb.store.agent_session_tree(wb.scope, session.id)
    assert [node.kind for node in nodes] == ["user", "step", "assistant"]
    assert await wb.version() == initial
    wb.writes.publish.assert_not_called()
    transaction.assert_not_called()


@pytest.mark.parametrize("mutation", ["edit", "lineage", "review"])
async def test_hypothesis_undo_rejects_drift_or_dependencies(graph, mutation):
    wb = await workbench(graph)
    node = (await wb.act("create_hypothesis", hypothesis(graph))).node
    identity = node.payload.result["relation_id"]
    if mutation == "edit":
        await wb.writes.cases.patch_relation(
            **graph.scope,
            relation_id=identity,
            request={"version": 1, "tags": ["已改"]},
        )
    elif mutation == "lineage":
        await wb.writes.cases.create_relation(
            **graph.scope,
            request={
                **hypothesis(graph),
                "invalid_at_ts": None,
                "version": await wb.version(),
                "derived_from": [{"kind": "relation", "id": identity}],
            },
        )
    else:
        await graph.query(
            """MATCH (r:VT_Relation {group_id:$group_id,id:$id}),
                     (v:VT_ReviewItem {group_id:$group_id,id:'review'})
               CREATE (v)-[:CONFLICT_MEMBER]->(r)""",
            id=identity,
        )
    await assert_error(
        wb.undo(node),
        "not_undoable",
        "target_changed" if mutation == "edit" else "has_dependents",
    )
    assert await graph.props("VT_Relation", identity) is not None
    assert (await wb.node(node.id)).status == "applied"


@pytest.mark.parametrize("aba", [False, True])
async def test_visibility_undo_is_object_version_cas_and_restores_the_whole_batch(
    graph, aba
):
    wb = await workbench(graph)
    node = (await wb.act("set_visibility", visibility(graph))).node
    assert node.payload.result == {
        "entities": {graph.key("X"): True},
        "relations": {"r": True},
    }
    assert set(node.payload.inverse["entities"]) == {graph.key("X")}
    assert node.payload.inverse["relations"]["r"]["prev_hidden"] is False
    repeated = await wb.act("set_visibility", visibility(graph))
    assert repeated.code == "no_change"
    await publish_unrelated(graph)
    if aba:
        for hidden in (False, True):
            await wb.writes.cases.update_visibility(
                **graph.scope,
                request=UpdateVisibilityRequest(
                    version=await wb.version(),
                    entities=[{"id": graph.key("X"), "hidden": hidden}],
                ),
            )
        await assert_error(wb.undo(node), "not_undoable", "target_changed")
    else:
        await wb.undo(node)
    assert bool((await graph.props("VT_Relation", "r")).get("hidden")) is aba
    assert (
        bool(
            (await graph.props("IG_EntityOverlay", f"ov:{graph.key('X')}")).get(
                "hidden"
            )
        )
        is aba
    )
    assert (await wb.node(node.id)).status == ("applied" if aba else "undone")


async def test_tags_use_a_decision_inverse_and_reject_a_no_op(graph):
    wb = await workbench(graph)
    before = (await graph.props("VT_Relation", "r"))["tags"]
    unchanged = await wb.act("set_tags", TAGS | {"tags": before})
    assert isinstance(unchanged, ToolError) and unchanged.code == "no_change"
    node = (await wb.act("set_tags", TAGS)).node
    [record] = await wb.writes.cases.list_decisions(**graph.scope)
    assert node.payload.result == node.payload.inverse == {"decision_id": record.id}
    await wb.undo(node)
    assert (await graph.props("VT_Relation", "r"))["tags"] == before
    assert (await wb.node(node.id)).status == "undone"
    assert (await graph.props("IG_Decision", record.id))["undone_by_decision_id"]


@pytest.mark.parametrize(
    "kind",
    ["create_hypothesis", "set_visibility", "set_tags"],
)
async def test_suggested_actions_require_confirmation_with_the_original_kind(
    graph, kind
):
    args = {
        "create_hypothesis": hypothesis(graph),
        "set_visibility": visibility(graph),
        "set_tags": TAGS,
    }[kind]
    wb = await workbench(graph, origin="suggested")
    original = await wb.version()
    receipt = await wb.act(kind, args)
    node = receipt.node
    assert (node.kind, node.status, node.payload.kind) == ("proposal", "pending", kind)
    assert receipt.result.applied is False and await wb.version() == original
    duplicate = await wb.act(kind, args)
    assert isinstance(duplicate, ToolError) and duplicate.code == "invalid_state"
    confirmed = await wb.confirm(node)
    assert confirmed.version == original + 1
    assert await wb.confirm(node) == confirmed
    if kind == "set_tags":
        assert confirmed.decision_id
        await assert_error(wb.undo(node), "not_undoable")
        await wb.writes.cases.undo_decision(
            **graph.scope, decision_id=confirmed.decision_id
        )
    else:
        assert confirmed.decision_id is None
        assert await wb.writes.cases.list_decisions(**graph.scope) == []
        await wb.undo(node)
    assert (await wb.node(node.id)).status == "undone"
    assert await wb.confirm(node) == confirmed


async def target_state(case, kind):
    if kind == "resolve_review":
        return (await case.props("VT_ReviewItem", "review")).get("resolution_note")
    if kind == "merge_entities":
        return await case.query(
            """MATCH (a:Entity {group_id:$group_id,uuid:$y})-[:VT_MERGED_INTO]->
                     (b:Entity {group_id:$group_id,uuid:$x}) RETURN b.uuid AS root""",
            x=case.key("X"),
            y=case.key("Y"),
        )
    if kind == "edit_relation_times":
        return (await case.props("VT_Relation", "r")).get("invalid_at_ts")
    return (await case.props("VT_Relation", "r"))["verification_state"]


@pytest.mark.parametrize(
    "kind",
    ["resolve_review", "merge_entities", "edit_relation_times", "set_verification"],
)
async def test_proposal_previews_confirm_at_current_revision_and_undo_through_decision(
    graph, kind
):
    wb = await workbench(graph)
    before = await target_state(graph, kind)
    node = (await wb.act(kind, proposals(graph)[kind])).node
    assert node.status == "pending" and await target_state(graph, kind) == before
    if kind == "merge_entities":
        assert await graph.props("IG_EntityOverlay", f"ov:{graph.key('X')}") is None
    preview = node.payload.preview
    assert preview.title and preview.summary_zh and preview.warnings == []
    assert any(change.before != change.after for change in preview.changes)
    await publish_unrelated(graph)
    expected = await wb.version() + 1
    confirmed = await wb.confirm(node)
    assert confirmed.version == expected
    assert await wb.confirm(node) == confirmed
    assert await target_state(graph, kind) != before
    [decision] = await wb.writes.cases.list_decisions(**graph.scope)
    assert decision.id == confirmed.decision_id and decision.actor == "analyst"
    assert (
        decision.inputs
        | {
            "proposed_by": "agent",
            "agent_session_id": wb.session_id,
            "agent_node_id": node.id,
        }
        == decision.inputs
    )
    await wb.writes.cases.undo_decision(**graph.scope, decision_id=decision.id)
    assert await target_state(graph, kind) == before
    assert (await wb.node(node.id)).status == "undone"


async def test_review_adjudication_normalizes_unique_states_and_succession(graph):
    wb = await workbench(graph)
    args = {
        "review_id": "review",
        "action": "adjudicate",
        "note": "",
        "verification_states": [
            {"relation_id": "r", "verification_state": "verified"},
            {"relation_id": "m", "verification_state": "refuted"},
        ],
        "invalid_at_ts_by_relation": [{"relation_id": "r", "invalid_at_ts": 30}],
    }
    for field in ("verification_states", "invalid_at_ts_by_relation"):
        invalid = await wb.act("resolve_review", args | {field: args[field] * 2})
        assert isinstance(invalid, ToolError) and invalid.code == "invalid_arguments"
    node = (await wb.act("resolve_review", args)).node
    assert any(change.before == "无终点" for change in node.payload.preview.changes)
    receipt = await wb.confirm(node)
    relation_props = await graph.props("VT_Relation", "r")
    assert (relation_props["verification_state"], relation_props["invalid_at_ts"]) == (
        "verified",
        30,
    )
    assert (await graph.props("VT_Relation", "m"))["verification_state"] == "refuted"
    await wb.writes.cases.undo_decision(**graph.scope, decision_id=receipt.decision_id)
    assert (await graph.props("VT_Relation", "r")).get("invalid_at_ts") is None


async def test_approve_review_uses_suggested_end(graph):
    await graph.source(graph.key("timeline-source"))
    await graph.publish(
        graph.plan(
            graph.key("timeline-source"),
            reviews=[
                {
                    "id": "timeline",
                    "kind": "timeline_proposal",
                    "target_relation_id": "r",
                    "trigger_relation_id": "m",
                    "proposed_invalid_at_ts": 40,
                }
            ],
        ),
        graph.key("timeline-source"),
    )
    wb = await workbench(graph)
    node = (
        await wb.act(
            "resolve_review",
            {
                "review_id": "timeline",
                "action": "approve",
                "note": "",
                "approved_invalid_at_ts": "suggested",
            },
        )
    ).node
    assert node.payload.expected_versions.relations.keys() == {"r", "m"}
    await wb.confirm(node)
    assert (await graph.props("VT_Relation", "r"))["invalid_at_ts"] == 40


@pytest.mark.parametrize(
    "kind",
    ["resolve_review", "merge_entities", "edit_relation_times", "set_verification"],
)
async def test_target_change_marks_each_proposal_stale(graph, kind):
    wb = await workbench(graph)
    node = (await wb.act(kind, proposals(graph)[kind])).node
    if kind == "merge_entities":
        await wb.writes.cases.patch_entity_overlay(
            **graph.scope,
            entity_id=graph.key("X"),
            expected_version=await wb.version(),
            display_name="已修改名称",
        )
    elif kind == "resolve_review":
        version = (await graph.props("VT_ReviewItem", "review"))["version"]
        await wb.writes.cases.resolve_review(
            **graph.scope,
            review_id="review",
            request={"version": version, "action": "hold", "note": "新注释"},
        )
    else:
        version = (await graph.props("VT_Relation", "r"))["version"]
        await wb.writes.cases.patch_relation(
            **graph.scope,
            relation_id="r",
            request={"version": version, "tags": ["已修改"]},
        )
    after = await wb.version()
    for _ in range(2):
        await assert_error(wb.confirm(node), "stale_version")
    assert (await wb.node(node.id)).status == "stale"
    assert await wb.version() == after


async def test_confirm_and_dismiss_race_even_across_different_process_locks(graph):
    wb = await workbench(graph)
    other = AgentWrites(
        wb.writes.cases,
        graph.store,
        wb.store,
        defaultdict(asyncio.Lock).__getitem__,
        Mock(),
        _now,
    )
    node = (await wb.act("set_verification", proposals(graph)["set_verification"])).node
    outcomes = await asyncio.gather(
        wb.confirm(node),
        other.dismiss(wb.scope, node.id),
        return_exceptions=True,
    )
    [rejected] = [outcome for outcome in outcomes if isinstance(outcome, AppError)]
    assert rejected.code == "invalid_state"
    if isinstance(outcomes[0], AppError):
        assert (await wb.node(node.id)).status == "dismissed"
        assert await wb.writes.cases.list_decisions(**graph.scope) == []
    else:
        assert (await wb.node(node.id)).status == "applied"
        assert len(await wb.writes.cases.list_decisions(**graph.scope)) == 1


@pytest.mark.parametrize("is_proposal", [False, True])
async def test_failure_after_graph_and_decision_writes_rolls_back_receipt_and_graph(
    graph, monkeypatch, is_proposal
):
    wb = await workbench(graph)
    version = await wb.version()
    before = await graph.props("VT_Relation", "r")
    if is_proposal:
        node = (
            await wb.act("set_verification", proposals(graph)["set_verification"])
        ).node
        node_id, attr = node.id, "agent_transition_write"
    else:
        node_id, attr = uuid4().hex, "agent_append_node"

    async def fail(*args, **kwargs):
        tx = args[0] if is_proposal else kwargs["transaction"]
        assert await graph.store._check_version(tx, **graph.scope) == version + 1
        rows = await graph.store._nodes(tx, graph.group_id, "VT_Relation", {"r"})
        assert rows["r"]["version"] > before["version"]
        cursor = await tx.run(
            "MATCH (d:IG_Decision {group_id:$group_id}) RETURN count(d) AS count",
            group_id=graph.group_id,
        )
        assert (await cursor.single())["count"] == 1
        raise RuntimeError("injected receipt failure")

    with monkeypatch.context() as patch:
        patch.setattr(wb.store, attr, fail)
        with pytest.raises(RuntimeError, match="injected receipt failure"):
            if is_proposal:
                await wb.confirm(node)
            else:
                await wb.act("set_tags", TAGS, call_id=node_id)
    assert await wb.version() == version
    assert await graph.props("VT_Relation", "r") == before
    assert await wb.writes.cases.list_decisions(**graph.scope) == []
    saved = await wb.node(node_id)
    assert (saved.status if saved else None) == ("pending" if is_proposal else None)
    wb.writes.publish.assert_not_called()
    if is_proposal:
        assert (await wb.confirm(node)).version == version + 1
    else:
        assert isinstance(await wb.act("set_tags", TAGS, call_id=node_id), WriteReceipt)


async def test_owners_and_case_scope_cannot_access_other_writes(graph, cases):
    own, other = await workbench(graph), await workbench(graph, owner="other")
    for wb, stranger in ((own, other), (other, own)):
        proposal = (
            await wb.act("resolve_review", proposals(graph)["resolve_review"])
        ).node
        action = (await wb.act("create_hypothesis", hypothesis(graph))).node
        await assert_error(
            stranger.writes.confirm(stranger.scope, proposal.id), "not_found"
        )
        await assert_error(stranger.writes.undo(stranger.scope, action.id), "not_found")
    foreign = await workbench(await cases(), owner=own.scope.owner_id)
    await assert_error(foreign.writes.confirm(foreign.scope, proposal.id), "not_found")


async def test_source_deletion_stales_a_pending_proposal(graph):
    wb = await workbench(graph)
    node = (
        await wb.act(
            "set_verification",
            proposals(graph)["set_verification"],
            sources={graph.source_id},
        )
    ).node
    await graph.store.delete_source(
        **graph.scope, source_id=graph.source_id, expected_version=await wb.version()
    )
    assert (await wb.node(node.id)).status == "stale"
    await assert_error(wb.confirm(node), "stale_version")


async def test_clearing_absent_extracted_time_override_is_no_change(graph):
    await graph.query(
        "MATCH (r:VT_Relation {group_id:$group_id,id:'r'}) "
        "SET r.valid_at_ts=10 "
        "REMOVE r.valid_at_ts_override, r.base_valid_at_ts, r.base_display_valid_at_ts"
    )
    wb = await workbench(graph, mode="review")
    result = await wb.act(
        "edit_relation_times",
        {"relation_id": "r", "valid_at_ts": "clear", "invalid_at_ts": "unchanged"},
    )
    assert isinstance(result, ToolError) and result.code == "no_change"


async def test_visibility_proposal_uses_relation_label(graph):
    wb = await workbench(graph, mode="review")
    receipt = await wb.act("set_visibility", visibility(graph))
    relation = await graph.props("VT_Relation", "r")
    label = (
        relation.get("statement_override")
        or relation.get("statement")
        or relation.get("predicate")
    )
    assert label and label in [
        change.label for change in receipt.node.payload.preview.changes
    ]


async def test_deletion_redacts_write_receipts_and_stales_indirect_proposals(graph):
    wb = await workbench(graph)
    action = (
        await wb.act("create_hypothesis", hypothesis(graph), sources={graph.source_id})
    ).node
    proposal = (await wb.act("set_tags", TAGS, sources={graph.source_id})).node
    # A suggested turn makes an organizing operation a proposal.
    if proposal.kind == "action":
        await wb.store.agent_patch_session(
            wb.scope, wb.session_id, {"mode": "review"}, _now()
        )
        wb = await workbench(graph, mode="review")
        proposal = (
            await wb.act(
                "set_verification",
                proposals(graph)["set_verification"],
                sources={graph.source_id},
            )
        ).node
    await wb.writes.dismiss(wb.scope, proposal.id)
    indirect = (
        await wb.act("edit_relation_times", proposals(graph)["edit_relation_times"])
    ).node
    await graph.store.delete_source(
        **graph.scope, source_id=graph.source_id, expected_version=await wb.version()
    )
    saved_action = await wb.node(action.id)
    saved_proposal = await wb.node(proposal.id)
    assert saved_action.payload.args == {} and saved_action.payload.reason == REDACTED
    assert (
        saved_action.payload.result == action.payload.result
        and saved_action.payload.inverse == action.payload.inverse
    )
    assert saved_proposal.status == "dismissed" and saved_proposal.payload.args == {}
    assert saved_proposal.payload.preview.title == REDACTED
    assert (await wb.node(indirect.id)).status == "stale"
    rows = await graph.query(
        "MATCH (n:VT_AgentNode {group_id:$group_id,id:$id}) RETURN n.redacted AS redacted",
        id=indirect.id,
    )
    assert rows[0]["redacted"] is False
    session, nodes, _ = await wb.store.agent_session_tree(wb.scope, wb.session_id)
    project_session(session, nodes, proposal.id)
