"""ASGI golden replay and read-only route checks for F6 writes."""

import json
from dataclasses import replace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from app.agent.prompt import json_text
from app.agent.scripted import ScriptedAgentProvider
from app.agent.tools.base import AgentSourceChunk
from app.agent.tools.specs import ACT_ARGUMENT_SCHEMAS
from app.agent.tree import REDACTED, STORED_NODE, AgentScope
from app.config import REPO_DIR, Settings, get_settings
from app.store.base import _now
from app.v2_main import create_v2_app
from tests.fakes.agent import GOLDEN, TURN_BODY, frames
from tests.test_agent_golden import golden_snapshot, make_app
from tests.test_agent_loop import RecordingProvider
from tests.test_v2_store_neo4j import cases as neo4j_cases
from tests.test_v2_store_neo4j import entity, relation

cases = neo4j_cases
pytestmark = [pytest.mark.neo4j, pytest.mark.asyncio]
GOLDEN_TURN = GOLDEN["turn_2"]


@pytest.mark.parametrize(
    ("shown_mode", "changed_mode", "origin"),
    [("review", "auto_organize", "typed"), ("auto_organize", "review", "suggested")],
)
async def test_two_tab_mode_precondition_at_admission(
    cases, shown_mode, changed_mode, origin
):
    case = await cases(case_id="case")
    cfg = Settings(
        _env_file=None,
        app_mode="live",
        auth_required=False,
        live_sample_case_ids=(),
        case_namespace=case.group_id.removesuffix("__case"),
    )
    provider = RecordingProvider("原问题的回答。", "重发后的回答。")
    app = make_app(case.store, cfg, provider)
    transport = httpx.ASGITransport(app=app)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as first,
        httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as second,
    ):
        app.state.agent_service.loop.reads = Mock(
            get_snapshot=AsyncMock(return_value=golden_snapshot()),
            read_source_chunks=AsyncMock(return_value=[]),
            read_material_original=AsyncMock(return_value=("", None)),
        )
        root = "/api/v1/cases/case/agent/sessions"
        session = (await first.post(root, json={})).raise_for_status().json()
        path = f"{root}/{session['id']}"
        (await second.patch(path, json={"mode": shown_mode})).raise_for_status()
        old = await first.post(path + "/turns", json=TURN_BODY)
        parent = frames(old.raise_for_status().text)[-1]["data"]["assistant_node_id"]
        shown = (await first.get(path)).raise_for_status().json()
        assert shown["mode"] == shown_mode
        assert shown["path"][0]["payload"]["mode"] == shown_mode

        changed = (
            (await second.patch(path, json={"mode": changed_mode}))
            .raise_for_status()
            .json()
        )
        version = await case.store.get_case_versions(**case.scope)
        request = TURN_BODY | {
            "text": "按当前材料记录一个待核实假设。",
            "origin": origin,
            "parent_id": parent,
            "time_scope": "full_case",
        }
        rejected = await first.post(
            path + "/turns", json=request | {"expected_mode": shown_mode}
        )
        assert rejected.status_code == 409, rejected.text
        assert rejected.json()["code"] == "invalid_state"
        assert rejected.json()["details"] == {"reason": "session_mode_changed"}
        assert len(provider.requests) == 1 and not app.state.agent_service.active
        assert (await first.get(path)).raise_for_status().json() == changed
        assert await case.store.get_case_versions(**case.scope) == version

        resent = await first.post(
            path + "/turns", json=request | {"expected_mode": changed_mode}
        )
        assert frames(resent.raise_for_status().text)[-1]["event"] == "done"
        reopened = (await first.get(path)).raise_for_status().json()
        users = [node for node in reopened["path"] if node["kind"] == "user"]
        assert (
            len(users) == 2
            and reopened["turn_count"] == 2
            and len(provider.requests) == 2
        )
        assert (
            next(node for node in reopened["nodes"] if node["id"] == users[1]["id"])[
                "parent_id"
            ]
            == parent
        )
        assert users[0]["payload"]["mode"] == shown_mode
        assert users[1]["payload"] == {
            "text": request["text"],
            "origin": origin,
            "view": request["view"],
            "time_scope": request["time_scope"],
            "mode": changed_mode,
        }


async def test_fulltext_tags_reopen_quote_and_redact_in_live_asgi(cases):
    case = await cases(case_id="case")
    s1, s2 = case.key("s1"), case.key("s2")
    await case.source(source_id=s1)
    await case.source(source_id=s2)
    cfg = Settings(
        _env_file=None,
        auth_required=False,
        case_namespace=case.group_id.removesuffix("__case"),
        live_sample_case_ids=(),
    )
    provider = ScriptedAgentProvider(
        {
            "model_rounds": [],
            "model_final": {"text": "见原文 [S1][S2]。", "finish_reason": "stop"},
        }
    )
    app = make_app(case.store, cfg, provider)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        service = app.state.agent_service
        reads = Mock(
            get_snapshot=AsyncMock(return_value=golden_snapshot(source_ids=(s1, s2))),
            read_source_chunks=AsyncMock(
                side_effect=lambda **kw: [
                    AgentSourceChunk(0, "原话 " + kw["source_id"])
                ]
            ),
        )
        service.loop.reads = reads
        root = "/api/v1/cases/case/agent"
        session = (
            (await client.post(root + "/sessions", json={})).raise_for_status().json()
        )
        path = f"{root}/sessions/{session['id']}"
        leaf = None
        nodes = []
        for question in ("第一问", "第二问"):
            response = await client.post(
                path + "/turns",
                json=GOLDEN["turn_1"]["request"]
                | {"text": question, "parent_id": leaf},
            )
            turn = frames(response.raise_for_status().text)
            assert [e["event"] for e in turn] == [
                "turn",
                "step",
                "token",
                "citations",
                "done",
            ]
            step = turn[1]["data"]
            assert step["name"] == "read_source"
            tags = [t["tag"] for t in step["issued_tags"]]
            assert tags == ["S1", "S2"]
            assert turn[-2]["data"]["items"] == [
                {"tag": "S1", "source_id": s1, "chunk_index": 0, "flags": []},
                {"tag": "S2", "source_id": s2, "chunk_index": 0, "flags": []},
            ]
            assert turn[-1]["data"]["steps"] == 0
            leaf = turn[-1]["data"]["assistant_node_id"]
            nodes.append(step["node_id"])
        result = await client.get(f"{root}/nodes/{nodes[0]}/quote/S1")
        assert result.raise_for_status().json() == {"text": f"原话 {s1}"}
        await case.store.delete_source(**case.scope, source_id=s1, expected_version=1)
        for node_id in nodes:
            redacted = await client.get(f"{root}/nodes/{node_id}/quote/S1")
            assert redacted.raise_for_status().json() == {"text": REDACTED}
        reopened = (
            (await client.get(path, params={"leaf": leaf})).raise_for_status().json()
        )
        assert reopened["path"][-1]["payload"]["citations"]["items"][0]["flags"] == [
            "deleted"
        ]


@pytest.mark.parametrize(
    ("slash", "mode", "origin"),
    [
        (False, "review", "typed"),
        (True, "review", "typed"),
        (True, "auto_organize", "suggested"),
    ],
)
async def test_small_lookup_then_create_hypothesis_proposal(cases, slash, mode, origin):
    case = await cases(case_id="case")
    await case.query(
        "MATCH (c:IG_Case {group_id:$group_id, id:$case_id}) "
        "SET c.name='小案件', c.template='general', c.template_version='2.0.0', "
        "c.timezone='UTC', c.owner_id='local', c.created_at_ts=1"
    )
    cfg = get_settings().model_copy(
        update={
            "auth_required": False,
            "case_namespace": case.group_id.removesuffix("__case"),
            "live_sample_case_ids": (),
        }
    )
    script = json.loads(
        (REPO_DIR / "fixtures/contracts/agent-small-lookup.json").read_text()
    )
    provider = ScriptedAgentProvider(script)
    app = create_v2_app(cfg, store=case.store, llm_client=provider)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1",
        ) as client,
    ):
        for key, name in (("a", "甲组"), ("b", "乙组")):
            (
                await client.put(
                    "/api/v1/cases/case/manual-entities/" + case.key(key),
                    json={"name": name, "type": "Organization"},
                )
            ).raise_for_status()
        stream = provider.stream_agent

        async def inspect(messages, **options):
            assert [t["function"]["name"] for t in options["tools"]] == [
                "lookup",
                "act",
            ]
            if slash:
                fields = options["tools"][1]["function"]["parameters"]["properties"]
                assert fields["kind"]["enum"] == ["create_hypothesis"]
                assert fields["args"] == ACT_ARGUMENT_SCHEMAS["create_hypothesis"]
            async for event in stream(messages, **options):
                yield event

        provider.stream_agent = inspect
        root = "/api/v1/cases/case/agent/sessions"
        sid = (await client.post(root, json={})).raise_for_status().json()["id"]
        path = f"{root}/{sid}"
        (await client.patch(path, json={"mode": mode})).raise_for_status()
        body = GOLDEN["turn_1"]["request"] | script["request"] | {"origin": origin}
        if slash:
            body["text"] = "/create_hypothesis " + body["text"]
        answer = await client.post(path + "/turns", json=body)
        events = frames(answer.raise_for_status().text)
        assert events[-1]["event"] == "done"
        assert [e["data"]["kind"] for e in events if e["event"] == "proposal"] == [
            "create_hypothesis"
        ]
        tree = (await client.get(path)).raise_for_status().json()
        proposal = next(n for n in tree["path"] if n["kind"] == "proposal")
        assert proposal["payload"]["args"]["from_entity"] == case.key("a")
        assert proposal["payload"]["args"]["to_entity"] == case.key("b")


async def test_golden_second_turn_asgi_real_act_and_neo4j(cases):
    case = await cases(case_id="case")
    golden_call, golden_proposal = GOLDEN_TURN["model_rounds"][0]["calls"]
    vector = golden_call["arguments"]["args"]
    third = case.key("third")
    await case.source()
    await case.publish(
        # The golden frames pin these UUIDs; a global Entity.uuid constraint can collide across runs.
        replace(
            case.plan(),
            entities=[
                entity(i) for i in (vector["from_entity"], vector["to_entity"], third)
            ],
            relations=[
                relation("r1", vector["from_entity"], vector["to_entity"]),
                relation("r2", third, vector["to_entity"]),
            ],
            reviews=[
                {
                    "id": golden_proposal["arguments"]["args"]["review_id"],
                    "kind": "conflict",
                    "reason": GOLDEN_TURN["frames"][2]["data"]["preview"]["title"]
                    .removeprefix("将")
                    .removesuffix("保留为待定"),
                    "conflict_relation_ids": ["r1", "r2"],
                }
            ],
        )
    )
    await case.query(
        """MATCH (c:IG_Case {group_id:$group_id,id:$case_id}),
                 (r1:VT_Relation {group_id:$group_id,id:'r1'}),
                 (r2:VT_Relation {group_id:$group_id,id:'r2'}),
                 (v:VT_ReviewItem {group_id:$group_id,id:'rv1'})
           SET c.version=7, r1.version=3, r2.version=2, v.version=2"""
    )
    cfg = Settings(
        _env_file=None,
        app_mode="live",
        auth_required=False,
        llm_model="scripted-model",
        case_namespace=case.group_id.removesuffix("__case"),
        live_sample_case_ids=(),
    )
    app = make_app(case.store, cfg, ScriptedAgentProvider(GOLDEN))
    async with app.router.lifespan_context(app):
        service = app.state.agent_service
        scope = AgentScope(case.case_id, case.group_id, "local", False)
        session = GOLDEN["session"]
        store = service.store
        await store.agent_create_session(
            scope, session["id"], session["created_at_ts"], session["title"]
        )
        first, *rest = [
            STORED_NODE.validate_json(json_text(item))
            for item in GOLDEN["turn_1"]["stored_nodes"]
        ]
        await store.agent_begin_turn(
            scope, first.model_copy(update={"status": "running"}), 0, _now() + 60_000
        )
        for node in rest:
            await store.agent_append_node(scope, node, 0, set(node.source_ids), set())
        await store.agent_patch_session(
            scope, session["id"], {"mode": "auto_organize"}, _now()
        )
        ids = iter(node["id"] for node in GOLDEN_TURN["stored_nodes"])
        times = iter(node["created_at_ts"] for node in GOLDEN_TURN["stored_nodes"])
        service.loop.new_id = lambda: next(ids)
        service.writes.now = service.loop.now = lambda: next(times)
        service.loop.reads = Mock(
            get_snapshot=AsyncMock(return_value=golden_snapshot()),
            read_source_chunks=AsyncMock(return_value=[]),
        )
        root = "/api/v1/cases/case/agent"
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client:
            response = await client.post(
                f"{root}/sessions/{session['id']}/turns", json=GOLDEN_TURN["request"]
            )
            assert response.status_code == 200, response.text
            assert [
                event
                for event in frames(response.text)
                if event["event"] in {"action", "proposal"}
            ] == [
                event
                for event in GOLDEN_TURN["frames"]
                if event["event"] in {"action", "proposal"}
            ]
            _, nodes, _ = await store.agent_session_tree(scope, session["id"])
            act, proposal = [
                n
                for n in nodes
                if n.turn_id == "u2" and n.kind in {"action", "proposal"}
            ]
            expected_action, expected_proposal = GOLDEN_TURN["stored_nodes"][1:3]
            actual = act.model_dump(mode="json")
            identity = actual["payload"]["result"]["relation_id"]
            actual["payload"]["result"]["relation_id"] = "r3"
            actual["payload"]["inverse"]["relation_id"] = "r3"
            assert actual == expected_action
            assert await case.props("VT_Relation", identity)
            assert proposal.model_dump(mode="json") == expected_proposal
            url = f"{root}/proposals/{proposal.id}/confirm"
            applied = await client.post(url)
            assert applied.status_code == 200, applied.text
            receipt = applied.json()
            assert (await client.post(url)).json() == receipt
            assert receipt | {"decision_id": "d1"} == GOLDEN["confirmation"]["receipt"]
            _, confirmed_nodes, _ = await store.agent_session_tree(scope, session["id"])
            [saved] = [
                n.model_dump(mode="json")
                for n in confirmed_nodes
                if n.id == proposal.id
            ]
            assert saved["payload"]["decision_id"] == receipt["decision_id"]
            saved["payload"]["decision_id"] = "d1"
            assert saved == GOLDEN["confirmation"]["stored_node"]
            reopened = await client.get(f"{root}/sessions/{session['id']}")
            [visible] = [
                node for node in reopened.json()["path"] if node["id"] == proposal.id
            ]
            assert visible["payload"]["decision_id"] == receipt["decision_id"]
            visible["payload"]["decision_id"] = "d1"
            assert visible == GOLDEN["confirmation"]["reopened_node"]

            undo = await client.post(
                f"/api/v1/cases/case/decisions/{receipt['decision_id']}/undo"
            )
            assert undo.status_code == 200, undo.text
            assert undo.json()["version"] == receipt["version"] + 1
            assert (await client.post(url)).json() == receipt
            tree = (
                (await client.get(f"{root}/sessions/{session['id']}"))
                .raise_for_status()
                .json()
            )
            [saved_status] = [
                node["status"] for node in tree["nodes"] if node["id"] == proposal.id
            ]
            assert saved_status == "undone"
            assert await case.store.get_case_versions(**case.scope) == (
                undo.json()["version"],
                0,
                0,
            )


@pytest.mark.parametrize("mode", ["fixture", "live"])
async def test_fixture_and_official_sample_reject_write_routes(cases, mode):
    case_id = "scenario-a-nvidia"
    if mode == "live":
        case = await cases(case_id=case_id)
        cfg = Settings(
            _env_file=None,
            app_mode=mode,
            auth_required=False,
            case_namespace=case.group_id.removesuffix("__" + case_id),
        )
        provider = RecordingProvider("这是只读样例。")
        app = make_app(case.store, cfg, provider)
    else:
        app = create_v2_app(Settings(_env_file=None, app_mode=mode))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1",
        ) as client,
    ):
        if mode == "live":
            path = f"/api/v1/cases/{case_id}/agent/sessions"
            session = (await client.post(path, json={})).raise_for_status().json()
            assert session["mode"] == "read_only"
            for setting in ("review", "auto_organize"):
                response = await client.patch(
                    path + "/" + session["id"], json={"mode": setting}
                )
                assert (
                    response.status_code == 501
                    and response.json()["code"] == "fixture_read_only"
                )
            assert (
                await client.patch(
                    path + "/" + session["id"], json={"mode": "read_only"}
                )
            ).is_success
            # A legacy stored preference must not override the effective sample mode.
            await case.query(
                "MATCH (s:VT_AgentSession {group_id:$group_id,id:$id,owner_id:'local'}) "
                "SET s.mode='auto_organize'",
                id=session["id"],
            )
            route = f"{path}/{session['id']}"
            rejected = await client.post(
                route + "/turns", json=TURN_BODY | {"expected_mode": "auto_organize"}
            )
            assert rejected.status_code == 409, rejected.text
            assert rejected.json()["details"] == {"reason": "session_mode_changed"}
            assert not provider.requests
            assert (await client.get(route)).raise_for_status().json()["nodes"] == []
            app.state.agent_service.loop.reads = Mock(
                get_snapshot=AsyncMock(return_value=golden_snapshot()),
                read_source_chunks=AsyncMock(return_value=[]),
            )
            accepted = await client.post(
                route + "/turns", json=TURN_BODY | {"expected_mode": "read_only"}
            )
            assert frames(accepted.raise_for_status().text)[-1]["event"] == "done"
            assert provider.requests[0][1]["tools"] == []
            view = (await client.get(route)).raise_for_status().json()
            assert view["mode"] == view["path"][0]["payload"]["mode"] == "read_only"
        for suffix in (
            "proposals/missing/confirm",
            "proposals/missing/dismiss",
            "actions/missing/undo",
        ):
            response = await client.post(f"/api/v1/cases/{case_id}/agent/{suffix}")
            assert response.status_code == 501, response.text
            assert response.json()["code"] == "fixture_read_only"
