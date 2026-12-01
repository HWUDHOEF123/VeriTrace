"""F6 model-boundary checks with four public originals in a private-like case."""

import hashlib
import json
from datetime import datetime
from unittest.mock import AsyncMock, Mock

import pytest

from app.agent.schemas import CreateAgentSessionRequest, PatchAgentSessionRequest
from app.agent.tree import STORED_NODE, AgentScope
from app.agent.wiring import build_agent_service
from app.api.v2_fixture import V2FixtureRepository
from app.config import REPO_DIR
from app.intake.files import LocalFileStore, compute_sha256_text
from app.intake.projection import project_source
from app.intake.text import chunk_text, normalize_text
from app.snapshot.v2_builder import build_v2_snapshot
from app.v2_schemas import EvidenceDetail
from tests.fakes.agent import MemoryAgentStore, turn_request
from tests.test_agent_cutoff_acceptance import (
    ANSWER,
    ZONE,
    captured_passages,
    passages,
    question,
    settings,
    stamp,
)
from tests.test_agent_loop import RecordingProvider, collect
from tests.test_v2_snapshot import entity, evidence, graph, relation

pytestmark = pytest.mark.asyncio
DAY = "2001-08-26"
WITNESSES = {
    "L0": "自 1998 年 3 月起担任",
    "L1": "管理层坚决否认 LJM2 Co-Investment（LJM2）关联交易存在隐瞒表外债务",
    "L2": "关于 LJM2 与 Raptor 表外实体会计处理缺陷的紧急预警",
    "L3": "立即执行事务所“文档保留与清理政策”的紧急指令",
}
GRAPH_ID = {"L1": "denial-relation", "L2": "unsupported-relation"}


@pytest.fixture
def enron(tmp_path):
    root = REPO_DIR / "fixtures" / "archive" / "legal_enron"
    entries = json.loads((root / "manifest.json").read_bytes())["sources"][:4]
    assert tuple(entry["id"] for entry in entries) == tuple(WITNESSES)
    case_id = "private-f6-material-day"
    rows, chunks, details, evidence_rows = {}, {}, {}, []
    for entry in entries:
        sid = entry["id"]
        raw = (root / entry["file"]).read_bytes()
        assert hashlib.sha256(raw).hexdigest() == entry["sha256"]
        text = normalize_text(raw.decode("utf-8"))
        committed = chunk_text(text)
        assert len(committed) == 1 and committed[0].text == text
        chunks[sid] = [text]
        date = datetime.fromisoformat(entry["reference_time"])
        # The date in the extraction metadata is automatic. The actual original
        # carries its own filing/statement/memo date in its preamble.
        rows[sid] = {
            "id": sid,
            "case_id": case_id,
            "kind": entry["kind"],
            "title": entry["title"],
            "source_type": entry["source_type"],
            "speaker": entry.get("speaker"),
            "tier": entry["tier"],
            "synthetic": False,
            "status": "committed",
            "current_chunk": 1,
            "chunk_count": 1,
            "reference_time_ts": int(date.timestamp() * 1000),
            "reference_time_origin": "automatic",
            "created_at_ts": stamp("2026-11-29"),
            "normalized_text_path": str(
                LocalFileStore(tmp_path).save_normalized_text(case_id, sid, text)
            ),
            "content_hash": compute_sha256_text(text),
        }
        if sid in GRAPH_ID:
            rid = GRAPH_ID[sid]
            anchor = "denial-speaker" if sid == "L1" else "late-speaker"
            excerpt = next(line for line in text.splitlines() if WITNESSES[sid] in line)
            event_start = stamp("2001-08-20" if sid == "L1" else "2001-10-15")
            row = evidence(
                f"evidence-{sid}",
                rid,
                source_id=sid,
                source_tier=entry["tier"],
                raw_from_entity=anchor,
                raw_to_entity="transaction",
                excerpt=excerpt,
                statement=entry["title"],
                reference_time_ts=rows[sid]["reference_time_ts"],
                modality="denied" if sid == "L1" else "stated",
                valid_at_ts=event_start,
                chunk={"index": 0, "start": 0, "end": len(text)},
            )
            evidence_rows.append(row)
            details[rid] = [
                EvidenceDetail.model_validate(
                    {key: row[key] for key in EvidenceDetail.model_fields if key in row}
                    | {
                        "reliability_tier": entry["tier"],
                        "title": entry["title"],
                        "synthetic": False,
                        "asserted_by": entry.get("speaker"),
                        "valid_at_ts": event_start,
                        "invalid_at_ts": None,
                    }
                )
            ]

    raw_graph = graph(version=7)
    snapshot = build_v2_snapshot(
        graph(
            version=raw_graph.version,
            case=raw_graph.case.model_copy(
                update={"id": case_id, "timezone": ZONE.key}
            ),
            entities=[
                entity(
                    "denial-speaker", "Jeffrey Skilling", aliases=["事后更新的别名"]
                ),
                entity("late-speaker", "Sherron Watkins"),
                entity("transaction", "LJM2"),
            ],
            sources=[project_source(row) for row in rows.values()],
            relations=[
                relation(
                    rid,
                    anchor,
                    "transaction",
                    statement=details[rid][0].statement,
                    valid_at_ts=details[rid][0].valid_at_ts,
                    modality=details[rid][0].modality,
                    asserted_by=details[rid][0].asserted_by,
                )
                for rid, anchor in zip(
                    GRAPH_ID.values(), ("denial-speaker", "late-speaker"), strict=True
                )
            ],
            evidences=evidence_rows,
        )
    )

    def state(cfg):
        async def read_chunks(*, source_id, snapshot_version, start_chunk_index, **_):
            assert snapshot_version == snapshot.version
            assert source_id in rows
            return [(0, 0, chunks[source_id][0])] if start_chunk_index == 0 else []

        async def read_evidence(*, relation_ids, snapshot_version, **_):
            assert snapshot_version == snapshot.version
            return {rid: details[rid] for rid in relation_ids}

        return Mock(
            fixture_repo=V2FixtureRepository(case_ids=()),
            snapshot_service=Mock(get_snapshot=AsyncMock(return_value=snapshot)),
            case_service=Mock(
                read_committed_chunks=AsyncMock(side_effect=read_chunks),
                read_relations_evidence_batch=AsyncMock(side_effect=read_evidence),
            ),
            read_port=Mock(
                get_case_versions=AsyncMock(return_value=(snapshot.version, 0, 0)),
                directory_store=Mock(
                    get_case=AsyncMock(
                        return_value={
                            "namespace": cfg.namespace,
                            "template": "general",
                            "owner_id": "owner",
                        }
                    ),
                    get_source=AsyncMock(
                        side_effect=lambda source_id, **_: rows[source_id]
                    ),
                ),
            ),
        )

    return snapshot, rows, chunks, state


class CiteDenial(RecordingProvider):
    async def stream_agent(self, messages, **kwargs):
        tag = next(
            (tag for tag, _, quote in passages(messages) if WITNESSES["L1"] in quote),
            None,
        )
        self.completions = iter([f"见原文。[{tag}]" if tag else ANSWER])
        async for item in super().stream_agent(messages, **kwargs):
            yield item


async def open_case(enron, provider, *, candidate=False):
    snapshot, _, _, state = enron
    cfg = settings(auth_required=True, agent_retrieval_candidate=candidate)
    scope = AgentScope(snapshot.case.id, cfg.group_id(snapshot.case.id), "owner", False)
    store = MemoryAgentStore(version=snapshot.version)
    agent = build_agent_service(cfg, state(cfg), store, provider)
    session = await agent.create_session(scope, CreateAgentSessionRequest())
    await agent.patch_session(
        scope, session.id, PatchAgentSessionRequest(mode="read_only")
    )
    return agent, scope, session.id


async def ask(agent, scope, session_id, snapshot, *, text="材料记载了什么？", **fields):
    body = question(
        text,
        **({"view": {"selected_ids": [], "as_of_ts": stamp(DAY)}} | fields),
    )
    running = await agent.start_turn(
        scope,
        session_id,
        snapshot.case,
        turn_request(**body),
        sample_version=0,
        get_brief=AsyncMock(return_value="事后简报里的结论"),
    )
    events = await collect(running)
    assert events[-1]["event"] == "done", events[-1]
    return (await agent.read_session(scope, session_id)).model_dump(mode="json")


def assert_originals(messages, session, chunks, expected):
    delivered, bindings = captured_passages(messages, session, chunks)
    assert sorted(item.source_id for item in delivered.values()) == sorted(expected)
    headings = {tag: heading for tag, heading, _ in passages(messages)}
    for tag, item in delivered.items():
        assert (item.chunk_index, item.start, item.end) == (
            0,
            0,
            len(chunks[item.source_id][0]),
        )
        assert WITNESSES[item.source_id] in item.text
        if item.source_id in ("L0", "L1"):
            date = {"L0": "2001-03-15", "L1": "2001-08-20"}[item.source_id]
            assert date in headings[tag]
        if item.source_id == "L1":
            assert "发言人：Jeffrey Skilling" in item.text
            assert "没有任何撤换 CFO 的计划" in item.text
    return delivered, bindings


@pytest.mark.parametrize("candidate", [False, True], ids=["released", "candidate"])
async def test_f6_full_case_to_timeline_keeps_denial_attributed(enron, candidate):
    snapshot, rows, chunks, _ = enron
    historical_answer = f"事后回答：{WITNESSES['L2']}"
    historical_question = f"这份事后原文可靠吗？{WITNESSES['L3']}"
    provider = RecordingProvider(historical_answer)
    agent, scope, sid = await open_case(enron, provider, candidate=candidate)
    retro = await ask(agent, scope, sid, snapshot)
    delivered, bindings = assert_originals(
        provider.requests[-1][0], retro, chunks, rows
    )
    parent = retro["path"][-1]["id"]

    # Persist using the legacy representation as it would have been read from Neo4j.
    legacy_day = "2001-08-25"
    nodes = agent.store.nodes[scope.group_id, sid]
    raw = nodes[0].model_dump(mode="json")
    raw["payload"].pop("time_scope", None)
    raw["payload"]["evidence_cutoff_date"] = legacy_day
    raw["payload"]["text"] = historical_question
    nodes[0] = STORED_NODE.validate_python(raw)
    legacy = (await agent.read_session(scope, sid)).model_dump(mode="json")
    assert legacy["path"][0]["payload"]["evidence_cutoff_date"] == legacy_day
    tag = next(tag for tag, quote in delivered.items() if quote.source_id == "L2")
    node_id, _ = bindings[tag]
    assert (
        await agent.quote(scope, node_id, tag, full_range=True) == delivered[tag].text
    )

    expected = {
        item.source_id: item.excerpt
        for relation_row in snapshot.relations
        if relation_row.display_valid_at_ts <= stamp(DAY)
        for item in relation_row.evidences
    }
    digests = []
    for imported in ("2001-08-25", "2026-11-29"):
        for row in rows.values():
            row["created_at_ts"] = stamp(imported)
        provider.completions = iter([f"历史引文待核对。[{tag}]"])
        session = await ask(
            agent, scope, sid, snapshot, time_scope="timeline", parent_id=parent
        )
        messages, request = provider.requests[-1]
        assert "act" not in {tool["function"]["name"] for tool in request["tools"]}
        delivered, _ = captured_passages(messages, session, chunks)
        assert {item.source_id: item.text for item in delivered.values()} == expected
        dossier = messages[2]["content"]
        assert "Jeffrey Skilling" in dossier
        assert WITNESSES["L1"] in dossier
        assert WITNESSES["L2"] not in dossier
        assert WITNESSES["L3"] not in dossier
        assert all("事后简报里的结论" not in message["content"] for message in messages)
        digests.append(messages[3]["content"])
        submitted = next(
            node for node in reversed(session["path"]) if node["kind"] == "user"
        )
        assert submitted["payload"]["time_scope"] == "timeline"
        assert submitted["payload"]["view"]["as_of_ts"] == stamp(DAY)
        [citation] = session["path"][-1]["payload"]["citations"]["items"]
        assert citation["tag"] == tag and "invalid" in citation["flags"]

    for digest in digests:
        assert historical_question in digest and historical_answer in digest
        assert legacy_day in digest
        evidence_index = digest.replace(historical_question, "").replace(
            historical_answer, ""
        )
        assert WITNESSES["L2"] not in evidence_index
        assert WITNESSES["L3"] not in evidence_index


@pytest.mark.parametrize(
    "selected",
    ["denial-relation", "denial-speaker", "unsupported-relation"],
    ids=["supported-relation", "supported-entity", "future-relation"],
)
async def test_f6_timeline_selection_keeps_quote_reopenable(enron, selected):
    snapshot, _, chunks, _ = enron
    provider = CiteDenial()
    agent, scope, sid = await open_case(enron, provider)
    view = {"selected_ids": [selected], "as_of_ts": stamp(DAY)}
    session = await ask(agent, scope, sid, snapshot, time_scope="timeline", view=view)
    assert session["path"][0]["payload"]["view"]["selected_ids"] == [selected]
    delivered, bindings = captured_passages(provider.requests[0][0], session, chunks)
    [citation] = session["path"][-1]["payload"]["citations"]["items"]
    tag = citation["tag"]
    assert citation["source_id"] == "L1" and not citation["flags"]
    issuing_node, _ = bindings[tag]
    assert (
        await agent.quote(scope, issuing_node, tag, full_range=True)
        == delivered[tag].text
    )
