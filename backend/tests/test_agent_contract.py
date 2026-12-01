"""Offline contract checks for the F6 loop, tools, and frontend [08]."""

import json
import re
from functools import reduce
from inspect import Parameter, Signature, signature
from itertools import pairwise
from operator import or_
from pathlib import Path
from types import SimpleNamespace
from typing import Annotated, Literal

import pytest
from fastapi import FastAPI
from pydantic import ConfigDict, Field, TypeAdapter, ValidationError, create_model

from app.agent.reads import build_agent_reads
from app.agent.schemas import (
    MAX_AGENT_TEXT_CHARS,
    ActResult,
    AgentCitations,
    AgentMode,
    AgentNodeSkeleton,
    AgentPathNode,
    AgentSession,
    AgentSessionSummary,
    AgentSourceQuote,
    AgentSSEEvent,
    AgentStoredNode,
    AgentTurnRequest,
    AgentViewHint,
    ConfirmProposalResponse,
    CreateAgentSessionRequest,
    PatchAgentSessionRequest,
    encode_agent_event,
)
from app.agent.tools import (
    ACT_ARGUMENT_SCHEMAS,
    ALL_TOOL_SPECS,
    READ_TOOL_SPECS,
    AgentReads,
    Tool,
    ToolResult,
    tool_specs_for,
)
from app.agent.tools.registry import build_tools, tool_by_name
from app.agent.tree import STORED_NODE, project_session
from app.api.v2_fixture import V2FixtureRepository
from app.api.v2_service import V2CaseService
from app.config import Settings
from app.snapshot.read_port import V2StoreSnapshotReadPort
from app.snapshot.v2_service import V2SnapshotService

GOLDEN = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "fixtures/contracts/agent-turn-golden.json"
    ).read_text(encoding="utf-8")
)
TURNS = (GOLDEN["turn_1"], GOLDEN["turn_2"])
_DOMAIN_TERMS = re.compile(
    r"\b(?:NVIDIA|CEO|Jensen Huang|executive chairman|Rainy Manor)\b"
    r"|英伟达|黄仁勋|董事|雨夜山庄",
    re.IGNORECASE,
)


def _validate_wire(model, value):
    adapter = TypeAdapter(model)
    parsed = adapter.validate_json(json.dumps(value, ensure_ascii=False))
    assert adapter.dump_python(parsed, mode="json") == value
    return parsed


@pytest.mark.parametrize("model", [CreateAgentSessionRequest, PatchAgentSessionRequest])
def test_session_title_length_bound(model):
    assert model(title="x" * 200).title == "x" * 200
    with pytest.raises(ValidationError):
        model(title="x" * 201)


@pytest.mark.parametrize("field", ["as_of_ts", "window_start_ts"])
def test_view_time_signed_64_bit_bounds(field):
    for value in (-(2**63), 2**63 - 1):
        AgentViewHint.model_validate({"selected_ids": [], "as_of_ts": 0, field: value})
    for value in (-(2**63) - 1, 2**63):
        with pytest.raises(ValidationError):
            AgentViewHint.model_validate(
                {"selected_ids": [], "as_of_ts": 0, field: value}
            )


@pytest.mark.asyncio
async def test_deletion_flags_unrelated_answer_and_stales_entity_and_changed_relation(
    monkeypatch,
):
    from app.store import agent_sessions

    rows = [
        {
            "id": "answer",
            "kind": "assistant",
            "status": "done",
            "uses_source": False,
            "payload": json.dumps(
                {
                    "text": "keep",
                    "next_steps": ["keep"],
                    "citations": {
                        "items": [{"relation_id": "gone", "flags": []}],
                        "judgments": [],
                    },
                }
            ),
        },
        *[
            {
                "id": category,
                "kind": "proposal",
                "status": "pending",
                "uses_source": False,
                "payload": json.dumps(
                    {
                        "expected_versions": {
                            "relations": {"changed": 1}
                            if category == "relation"
                            else {},
                            "entities": {"entity": 1} if category == "entity" else {},
                            "reviews": {},
                        }
                    }
                ),
            }
            for category in ("entity", "relation")
        ],
    ]
    updates = []

    async def fake_rows(_tx, _query, **kwargs):
        if "updates" in kwargs:
            updates.extend(kwargs["updates"])
            return []
        return rows

    monkeypatch.setattr(agent_sessions, "_rows", fake_rows)
    await agent_sessions.redact_agent_source(
        None, "group", "source", {"gone"}, set(), {"entity"}, {"changed"}
    )
    by_id = {update["id"]: update for update in updates}
    answer = json.loads(by_id["answer"]["payload"])
    assert answer["text"] == "keep" and answer["next_steps"] == ["keep"]
    assert answer["citations"]["items"][0]["flags"] == ["deleted"]
    assert all(
        by_id[key]["status"] == "stale" and not by_id[key]["redacted"]
        for key in ("entity", "relation")
    )


@pytest.mark.asyncio
async def test_source_watcher_survives_transient_error(monkeypatch, caplog):
    from unittest.mock import AsyncMock, Mock

    from app.agent.service import AgentService
    from app.agent.tree import TurnStopped

    loop = SimpleNamespace(
        store=None,
        check_sources=AsyncMock(
            side_effect=[RuntimeError("private"), TurnStopped("source_deleted")]
        ),
    )
    service = AgentService(loop)
    running = SimpleNamespace(
        turn=SimpleNamespace(sources={"s"}, history_sources=set()), stop=Mock()
    )
    monkeypatch.setattr("app.agent.service.asyncio.sleep", AsyncMock())
    await service._watch_sources(running)
    assert loop.check_sources.await_count == 2
    running.stop.assert_called_once_with("source_deleted")
    assert "RuntimeError" in caplog.text and "private" not in caplog.text


def test_f6_golden_http_nodes_and_receipts():
    _validate_wire(CreateAgentSessionRequest, GOLDEN["create_session_request"])
    _validate_wire(PatchAgentSessionRequest, GOLDEN["patch_session_request"])
    _validate_wire(AgentSession, GOLDEN["session"])
    _validate_wire(AgentSourceQuote, GOLDEN["quote"]["response"])

    for turn in TURNS:
        _validate_wire(AgentTurnRequest, turn["request"])
        _validate_wire(AgentSession, turn["reopened"])
        stored = [
            _validate_wire(AgentStoredNode, node) for node in turn["stored_nodes"]
        ]
        assert stored[0].parent_id == turn["request"]["parent_id"]
        assert [node.seq for node in stored] == list(range(len(stored)))
        for parent, child in pairwise(stored):
            assert child.parent_id == parent.id
            assert child.turn_id == stored[0].id
        assert set(stored[-1].source_ids) == {
            source for node in stored[:-1] for source in node.source_ids
        }

    confirmation = GOLDEN["confirmation"]
    receipt = _validate_wire(ConfirmProposalResponse, confirmation["receipt"])
    assert (
        _validate_wire(ConfirmProposalResponse, confirmation["retry_receipt"])
        == receipt
    )
    node = _validate_wire(AgentStoredNode, confirmation["stored_node"])
    skeleton = _validate_wire(AgentNodeSkeleton, confirmation["reopened_skeleton"])
    visible = _validate_wire(AgentPathNode, confirmation["reopened_node"])
    assert node.status == skeleton.status == "applied"
    assert node.case_version == receipt.version
    assert (
        node.payload.decision_id == visible.payload.decision_id == receipt.decision_id
    )
    _validate_wire(AgentCitations, GOLDEN["citation_validation"]["citations"])


def test_f6_session_openapi_requires_creation_time_on_each_path_node():
    app = FastAPI()
    app.get("/session", response_model=AgentSession)(lambda: None)
    schemas = app.openapi()["components"]["schemas"]
    for kind in ("User", "Assistant", "Step", "Action", "Proposal"):
        schema = schemas[f"Agent{kind}Node"]
        assert "created_at_ts" in schema["required"]
        assert schema["properties"]["created_at_ts"]["type"] == "integer"
    assert "created_at_ts" not in schemas["AgentNodeSkeleton"]["properties"]


def test_f6_legacy_session_validates_without_answer_previews():
    reopened = TURNS[0]["reopened"]
    nodes = [
        {key: value for key, value in node.items() if key != "answer_preview"}
        for node in reopened["nodes"]
    ]
    _validate_wire(AgentSession, reopened | {"nodes": nodes})


@pytest.mark.parametrize(
    ("body", "preview"),
    [
        (
            {"text": "　甲\t\u2003乙\xa0\n" + "丙" * 75 + "🧪尾　"},
            "甲 乙 " + "丙" * 75 + "🧪",
        ),
        ({"text": " \n\u2003"}, None),
        ({}, None),
    ],
    ids=["unicode-boundary", "blank", "legacy-missing-text"],
)
def test_f6_answer_previews_use_only_nonblank_stored_body(body, preview):
    stored = TURNS[0]["stored_nodes"]
    answer = stored[-1]
    payload = {key: value for key, value in answer["payload"].items() if key != "text"}
    nodes = [
        STORED_NODE.validate_json(json.dumps(node))
        for node in [*stored[:-1], answer | {"payload": payload | body}]
    ]
    tree = project_session(GOLDEN["session"], nodes, nodes[0].id).model_dump()
    expected = {"answer_preview": preview} if preview is not None else {}
    assert tree["nodes"][-1] == {
        "id": "a1",
        "parent_id": "st4",
        "kind": "assistant",
        "status": "done",
        **expected,
    }
    assert all("answer_preview" not in node for node in tree["nodes"][:-1])
    assert [node["id"] for node in tree["path"]] == [nodes[0].id]


def test_f6_golden_sse_frames_match_wire_encoding():
    def tokens(frames):
        return "".join(
            frame["data"]["text"] for frame in frames if frame["event"] == "token"
        )

    for turn in TURNS:
        events = [frame["event"] for frame in turn["frames"]]
        assert events[0] == "turn"
        assert [event for event in events if event in {"done", "error"}] == ["done"]
        assert events[-1] == "done"
        assert turn["frames"][-1]["data"]["steps"] == sum(
            len(batch["calls"]) for batch in turn["model_rounds"]
        )
        last_receipt = max(
            index
            for index, event in enumerate(events)
            if event in {"step", "action", "proposal"}
        )
        assert tokens(turn["frames"][:last_receipt]) == "".join(
            batch.get("text", "") for batch in turn["model_rounds"]
        )
        assert tokens(turn["frames"][last_receipt + 1 :]) == turn["model_final"]["text"]

    frames = [frame for turn in TURNS for frame in turn["frames"]]
    frames.append(GOLDEN["error_frame"])
    event_schema = TypeAdapter(AgentSSEEvent).json_schema()
    assert {frame["event"] for frame in frames} == set(
        event_schema["discriminator"]["mapping"]
    )
    for example in frames:
        frame = _validate_wire(AgentSSEEvent, example)
        event, data, end, separator = encode_agent_event(frame).split("\n")
        assert event == f"event: {example['event']}"
        assert json.loads(data.removeprefix("data: ")) == example["data"]
        assert end == separator == ""


def test_f6_mode_and_legacy_payloads():
    request = TURNS[0]["request"]
    for value in ("read_only", "review", "auto_organize"):
        _validate_wire(PatchAgentSessionRequest, {"mode": value})
        _validate_wire(AgentTurnRequest, request | {"expected_mode": value})
    _validate_wire(AgentTurnRequest, request)
    for value in ("admin", None):
        with pytest.raises(ValidationError):
            PatchAgentSessionRequest.model_validate({"mode": value})
        with pytest.raises(ValidationError):
            AgentTurnRequest.model_validate(request | {"expected_mode": value})
    with pytest.raises(ValidationError):
        AgentTurnRequest.model_validate(request | {"mode": "auto_organize"})

    session = GOLDEN["session"].copy()
    del session["mode"]
    assert AgentSession.model_validate(session).mode == "review"
    summary = {k: session[k] for k in ("id", "title", "turn_count", "updated_at_ts")}
    assert AgentSessionSummary.model_validate(summary).mode == "review"
    for model, nodes in (
        (AgentStoredNode, TURNS[0]["stored_nodes"]),
        (AgentPathNode, TURNS[0]["reopened"]["path"]),
    ):
        user, step = nodes[:2]
        payload = user["payload"].copy()
        del payload["mode"]
        parsed = TypeAdapter(model).validate_json(
            json.dumps(user | {"payload": payload})
        )
        assert parsed.model_dump()["payload"]["mode"] == "review"
        payload = step["payload"].copy()
        del payload["batch"], payload["intent"]
        _validate_wire(model, step | {"payload": payload})

    frame = next(f for f in TURNS[0]["frames"] if f["event"] == "step")
    data = frame["data"].copy()
    del data["batch"], data["intent"]
    _validate_wire(AgentSSEEvent, frame | {"data": data})


def test_f6_event_time_scope_wire_and_stored_legacy():
    request = TURNS[0]["request"]
    for value in ("timeline", "full_case"):
        _validate_wire(AgentTurnRequest, request | {"time_scope": value})
    for value in ("unknown", None):
        with pytest.raises(ValidationError):
            AgentTurnRequest.model_validate(request | {"time_scope": value})
    old = TURNS[0]["stored_nodes"][0]
    _validate_wire(
        AgentStoredNode,
        old | {"payload": old["payload"] | {"evidence_cutoff_date": "2024-04-01"}},
    )


def test_f6_golden_modes_and_batches():
    first, second = TURNS
    assert GOLDEN["session"]["mode"] == first["reopened"]["mode"] == "review"
    assert second["reopened"]["mode"] == "auto_organize"
    assert [turn["stored_nodes"][0]["payload"]["mode"] for turn in TURNS] == [
        "review",
        "auto_organize",
    ]
    assert [
        node["payload"]["mode"]
        for node in second["reopened"]["path"]
        if node["kind"] == "user"
    ] == ["review", "auto_organize"]

    intent = first["model_rounds"][0]["text"]
    assert "text" not in first["model_rounds"][1]
    expected = [
        {"batch": 1, "intent": intent},
        {"batch": 1},
        {"batch": 2},
        {"batch": 2},
    ]
    for payloads in (
        [f["data"] for f in first["frames"] if f["event"] == "step"],
        *(
            [n["payload"] for n in nodes if n["kind"] == "step"]
            for nodes in (
                first["stored_nodes"],
                first["reopened"]["path"],
                second["reopened"]["path"],
            )
        ),
    ):
        assert [
            {k: p[k] for k in ("batch", "intent") if k in p} for p in payloads
        ] == expected

    review = GOLDEN["review_hypothesis"]
    assert _validate_wire(AgentMode, review["mode"]) == "review"
    frame = _validate_wire(AgentSSEEvent, review["frame"])
    result = _validate_wire(ActResult, review["result"])
    assert frame.event == "proposal" and frame.data.kind == "create_hypothesis"
    assert result.status == "proposed" and frame.data.node_id == result.node_id


def test_f6_node_undo_confirmation_has_null_decision_id():
    _validate_wire(ConfirmProposalResponse, {"decision_id": None, "version": 9})


def _argument_type(schema):
    """Use Pydantic to check the strict JSON Schema subset used by ToolSpec."""
    if "anyOf" in schema:
        return reduce(or_, (_argument_type(branch) for branch in schema["anyOf"]))
    if "enum" in schema:
        return Literal[tuple(schema["enum"])]

    match schema["type"]:
        case "object":
            assert schema["additionalProperties"] is False
            assert set(schema["required"]) == set(schema["properties"])
            return create_model(
                "ToolArguments",
                __config__=ConfigDict(extra="forbid", strict=True),
                **{
                    name: (_argument_type(value), ...)
                    for name, value in schema["properties"].items()
                },
            )
        case "array":
            return list[_argument_type(schema["items"])]
        case "integer":
            return Annotated[
                int, Field(ge=schema.get("minimum"), le=schema.get("maximum"))
            ]
        case "string":
            return str
        case "boolean":
            return bool
        case unsupported:
            raise AssertionError(f"Unsupported parameter type: {unsupported}")


def test_f6_golden_tool_arguments_and_results():
    adapters = {
        spec.name: TypeAdapter(_argument_type(spec.parameters))
        for spec in ALL_TOOL_SPECS
    }
    for turn in TURNS:
        for batch in turn["model_rounds"]:
            for call in batch["calls"]:
                name, arguments = call["name"], call["arguments"]
                adapters[name].validate_python(arguments, strict=True)
                if name == "act":
                    act_args = ACT_ARGUMENT_SCHEMAS[arguments["kind"]]
                    TypeAdapter(_argument_type(act_args)).validate_python(
                        arguments["args"], strict=True
                    )
                    _validate_wire(ActResult, call["result"])
                else:
                    _validate_wire(ToolResult, call["result"])

    search = TURNS[0]["model_rounds"][0]["calls"][0]["arguments"]
    with pytest.raises(ValidationError):
        adapters["search"].validate_python({**search, "limit": 21}, strict=True)
    with pytest.raises(ValidationError):
        adapters["search"].validate_python({**search, "extra": True}, strict=True)
    with pytest.raises(ValidationError):
        TypeAdapter(_argument_type(ACT_ARGUMENT_SCHEMAS["set_tags"])).validate_python(
            TURNS[1]["model_rounds"][0]["calls"][0]["arguments"]["args"], strict=True
        )


def test_f6_tool_specs_scope_and_strict_schema():
    assert tool_specs_for(False) == READ_TOOL_SPECS
    assert tool_specs_for(True) == (*READ_TOOL_SPECS, ALL_TOOL_SPECS[-1])
    assert tool_specs_for(False, small=True) == ()
    assert [s.name for s in tool_specs_for(True, small=True)] == ["lookup", "act"]
    assert len({spec.name for spec in ALL_TOOL_SPECS}) == 10
    assert all(spec.kind == "read" and spec.name != "act" for spec in READ_TOOL_SPECS)
    assert ALL_TOOL_SPECS[-1].name == "act" and ALL_TOOL_SPECS[-1].kind == "write"
    assert set(ALL_TOOL_SPECS[-1].parameters["properties"]["kind"]["enum"]) == set(
        ACT_ARGUMENT_SCHEMAS
    )
    for spec in ALL_TOOL_SPECS:
        assert not _DOMAIN_TERMS.search(spec.description)
        assert not re.search(
            r'"(?:minLength|maxLength|minItems|maxItems|oneOf)"\s*:',
            json.dumps(spec.parameters),
        )
        _argument_type(spec.parameters)


@pytest.mark.parametrize("kind", ACT_ARGUMENT_SCHEMAS)
def test_f6_slash_command_narrows_only_act(kind):
    specs = tool_specs_for(True, turn_text=f"　/{kind}\t需要整理。\n")
    assert specs[:-1] == READ_TOOL_SPECS
    act = specs[-1]
    assert act.name == "act"
    assert act.parameters["properties"]["kind"]["enum"] == [kind]
    assert act.parameters["properties"]["args"] == ACT_ARGUMENT_SCHEMAS[kind]
    _argument_type(act.parameters)
    assert tool_specs_for(True, turn_text=f"/{kind}　") == READ_TOOL_SPECS


@pytest.mark.parametrize(
    "text",
    [
        "请解释 /set_tags 如何使用",
        "/SET_TAGS 请解释",
        "/ｓet_tags 请解释",
        "/set_tags:请解释",
        "/set_tags/archive 请打开",
        "/set_tags_extra 请解释",
        "https://example.com/set_tags 请打开",
    ],
)
def test_f6_noncommands_keep_ordinary_tool_specs(text):
    assert tool_specs_for(True, turn_text=text) == tool_specs_for(True)


def test_f6_request_nonblank_text_and_view_limit():
    request = TURNS[0]["request"]
    assert AgentTurnRequest.model_validate({**request, "text": " 析 "}).text == "析"
    AgentTurnRequest.model_validate({**request, "text": "析" * MAX_AGENT_TEXT_CHARS})
    for text in ("", "　 ", "析" * (MAX_AGENT_TEXT_CHARS + 1)):
        with pytest.raises(ValidationError):
            AgentTurnRequest.model_validate({**request, "text": text})
    with pytest.raises(ValidationError):
        AgentTurnRequest.model_validate(
            {**request, "view": {**request["view"], "selected_ids": ["e"] * 21}}
        )


def test_f6_tool_assembly_seams():
    assert signature(build_tools, eval_str=True) == Signature(
        [
            Parameter("writable", Parameter.KEYWORD_ONLY, annotation=bool),
            Parameter("small", Parameter.KEYWORD_ONLY, annotation=bool, default=False),
            Parameter(
                "retrieval_candidate",
                Parameter.KEYWORD_ONLY,
                annotation=bool,
                default=False,
            ),
        ],
        return_annotation=list[Tool],
    )
    reads_signature = signature(build_agent_reads, eval_str=True)
    assert reads_signature.return_annotation is AgentReads
    for name, dependency in {
        "settings": Settings,
        "fixtures": V2FixtureRepository,
        "cases": V2CaseService,
        "snapshots": V2SnapshotService,
        "read_port": V2StoreSnapshotReadPort,
    }.items():
        assert reads_signature.parameters[name] == Parameter(
            name, Parameter.KEYWORD_ONLY, annotation=dependency
        )

    overview = SimpleNamespace(spec=READ_TOOL_SPECS[0])
    search = SimpleNamespace(spec=READ_TOOL_SPECS[1])
    assert tool_by_name((overview, search), "search") is search
    assert tool_by_name((overview, search), "act") is None
    assert tool_by_name((), "search") is None
