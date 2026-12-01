"""Production turn and citation acceptance on the frozen F6 dev witnesses [11]."""

import re
from dataclasses import dataclass
from datetime import datetime
from unittest.mock import AsyncMock, Mock
from zoneinfo import ZoneInfo

import pytest

from app.agent.loop import AgentLoop
from app.agent.prompt import estimate_tokens
from app.agent.schemas import CreateAgentSessionRequest, PatchAgentSessionRequest
from app.agent.service import AgentService
from app.agent.tools.base import AgentSourceChunk
from app.agent.tools.registry import build_tools
from app.agent.tree import AgentScope
from app.config import Settings
from app.intake.files import LocalFileStore, compute_sha256_text
from app.snapshot.v2_builder import build_v2_snapshot
from app.v2_main import create_v2_app
from app.v2_schemas import EvidenceDetail
from tests.agent_context_quality import visible
from tests.agent_context_quality_cases import CASES, CUTOFF, materials
from tests.fakes.agent import TURN_BODY, MemoryAgentStore, frames, turn_request
from tests.test_agent_golden import CASE, make_app
from tests.test_agent_loop import RecordingProvider, collect
from tests.test_agent_material_reads import CapturedReads
from tests.test_agent_quote_range import _client
from tests.test_v2_snapshot import entity, evidence, graph, relation, source
from tests.test_v2_store_neo4j import cases as neo4j_cases

cases = neo4j_cases
pytestmark = pytest.mark.asyncio
ZONE = ZoneInfo("Asia/Shanghai")
EARLY = "2024-03-05"
ANSWER = "材料仍需逐项核对。"
PASSAGE = re.compile(r"(?m)^\[(S\d+)\] ([^\n]*)\n(> [^\n]*(?:\n> [^\n]*)*)")
SUBJECTS = {
    "dev-planetarium": ("天象厅", "VX-731"),
    "dev-acoustic": ("留声舱", "杏雨匣"),
    "dev-letterpress": ("红边套印", "红边套印"),
    "dev-captioning": ("换行修订", "换行修订"),
}


def stamp(day):
    return int(datetime.fromisoformat(day).replace(tzinfo=ZONE).timestamp() * 1000)


def settings(**overrides):
    return Settings(
        _env_file=None,
        **(
            {
                "app_mode": "live",
                "auth_required": False,
                "case_namespace": "f6-cutoff-acceptance",
                "live_sample_case_ids": (),
                "agent_provider": "default",
                "agent_fulltext_budget": 12_000,
                "agent_dossier_budget": 6_000,
                "llm_base_url": "http://127.0.0.1:1/v1",
                "embedding_base_url": "http://127.0.0.1:1/v1",
                "llm_api_key": "scripted-test",
                "embedding_api_key": "scripted-test",
            }
            | overrides
        ),
    )


def material_source(sid, title, day, chunks=1):
    return source(sid).model_copy(
        update={
            "title": title,
            "reference_time_ts": stamp(day or EARLY),
            "reference_time_origin": "manual" if day else "fallback",
            "current_chunk": chunks,
            "chunk_count": chunks,
        }
    )


def raw_reads(case, docs):
    primary, secondary = SUBJECTS[case.cluster]
    raw = graph(version=7)
    sources = [material_source(sid, doc.title, doc.date) for sid, doc in docs.items()]
    chunks = {sid: [AgentSourceChunk(0, doc.text)] for sid, doc in docs.items()}
    relations, rows, details = [], [], {}
    for index, doc in enumerate(case.materials, 1):
        sid = f"D{index}"
        # Model raw ingestion, including later claims and the undated material.
        for line_no, excerpt in enumerate(doc.text.splitlines()):
            if not excerpt or excerpt[0].isdigit():
                continue
            rid = f"claim-{sid}-{line_no}"
            anchor = "secondary" if index == 2 else "primary"
            relations.append(relation(rid, anchor, "record", valid_at_ts=stamp(EARLY)))
            row = evidence(
                f"evidence-{rid}",
                rid,
                source_id=sid,
                origin_key=sid,
                raw_from_entity=anchor,
                raw_to_entity="record",
                statement=excerpt,
                excerpt=excerpt,
                reference_time_ts=stamp(doc.date or EARLY),
                valid_at_ts=stamp(EARLY),
                chunk={"index": 0, "start": 0, "end": len(doc.text)},
            )
            rows.append(row)
            details[rid] = [
                EvidenceDetail.model_validate(
                    {key: row[key] for key in EvidenceDetail.model_fields if key in row}
                    | {
                        "reliability_tier": 1,
                        "title": doc.title,
                        "synthetic": False,
                        "asserted_by": None,
                        "invalid_at_ts": None,
                    }
                )
            ]
    snapshot = build_v2_snapshot(
        graph(
            version=raw.version,
            case=raw.case.model_copy(update={"timezone": ZONE.key}),
            entities=[
                entity("primary", primary),
                entity("secondary", secondary),
                entity("record", "记录事项"),
            ],
            sources=sources,
            relations=relations,
            evidences=rows,
        )
    )
    captures = {
        sid: (doc.text, stamp(doc.date)) for sid, doc in docs.items() if doc.date
    }
    return CapturedReads(snapshot, details, chunks, captures)


def question(text, **fields):
    return (
        TURN_BODY
        | {"text": text, "view": TURN_BODY["view"] | {"as_of_ts": stamp(EARLY)}}
        | fields
    )


async def run_turn(reads, provider, body):
    cfg = settings()
    store = MemoryAgentStore(version=reads.snapshot.version)
    agent = AgentService(
        AgentLoop(cfg, provider, reads, store, build_tools, now=lambda: stamp(EARLY))
    )
    case = reads.snapshot.case
    scope = AgentScope(case.id, cfg.group_id(case.id), "owner", False)
    session = await agent.create_session(scope, CreateAgentSessionRequest())
    await agent.patch_session(
        scope, session.id, PatchAgentSessionRequest(mode="read_only")
    )
    running = await agent.start_turn(
        scope,
        session.id,
        case,
        turn_request(**body),
        sample_version=0,
        get_brief=AsyncMock(return_value=""),
    )
    events = await collect(running)
    assert events[-1]["event"] == "done", events[-1]
    reopened = await agent.read_session(scope, session.id)
    return reopened.model_dump(mode="json")


def passages(messages):
    return [
        (tag, heading, re.sub(r"(?m)^> ", "", quote))
        for tag, heading, quote in PASSAGE.findall(messages[2]["content"])
    ]


@dataclass(frozen=True)
class Delivered:
    source_id: str
    chunk_index: int
    start: int
    end: int
    text: str


def captured_passages(messages, session, chunks, *, titles=None):
    bindings = {
        entry["tag"]: (node["id"], entry)
        for node in session["path"]
        if node["kind"] == "step"
        for entry in node["payload"]["issued_tags"]
        if "source_id" in entry
    }
    captured = {}
    for tag, heading, quoted in passages(messages):
        assert tag not in captured, tag
        _, binding = bindings[tag]
        sid = binding["source_id"]
        index = binding["chunk_index"]
        start, end = binding["char_range"]
        raw = chunks[sid][index]
        if titles is not None:
            assert titles[sid] in heading
        assert 0 <= start < end <= len(raw), binding
        assert raw[start:end] == quoted, binding
        captured[tag] = Delivered(sid, index, start, end, quoted)
    return captured, bindings


def witness_ranks(case, delivered):
    return [
        next(
            (
                rank
                for rank, item in enumerate(delivered, 1)
                if item.source_id == sid and witness in item.text
            ),
            None,
        )
        for sid, witness in case.required
    ]


def leaks(provider, case, docs):
    forbidden = [text for _, text in case.forbidden]
    for doc in docs.values():
        forbidden.extend(
            line for line in doc.text[len(visible(doc)) :].splitlines() if line.strip()
        )
        if not visible(doc):
            forbidden.append(doc.title)
    return {
        f"round {round_no} message {index} ({msg['role']})": hits
        for round_no, (messages, _) in enumerate(provider.requests, 1)
        for index, msg in enumerate(messages, 1)
        if (
            hits := [
                text
                for text in dict.fromkeys(forbidden)
                if text in (msg.get("content") or "")
            ]
        )
    }


def assert_full_coverage(docs, delivered, *, cutoff):
    expected = {sid: visible(doc) if cutoff else doc.text for sid, doc in docs.items()}
    for sid, prefix in expected.items():
        ranges = sorted(
            (item.start, item.end) for item in delivered if item.source_id == sid
        )
        assert bool(ranges) == bool(prefix), (sid, ranges)
        cursor = 0
        for start, end in ranges:
            assert start >= cursor and not prefix[cursor:start].strip(), (
                sid,
                cursor,
                start,
            )
            # The line break before the next entry may belong to either boundary.
            assert not docs[sid].text[len(prefix) : end].strip(), (sid, start, end)
            cursor = end
        assert not prefix[cursor:].strip(), (sid, cursor)


@pytest.mark.parametrize("case", CASES, ids=lambda case: case.cluster)
async def test_f6_full_case_evidence_at_the_model_boundary(case, record_property):
    docs = materials(case)
    assert sum(estimate_tokens(doc.text) for doc in docs.values()) <= 12_000
    provider = RecordingProvider(ANSWER)
    session = await run_turn(raw_reads(case, docs), provider, question(case.question))
    messages, request = provider.requests[0]
    delivered, bindings = captured_passages(
        messages,
        session,
        {sid: [doc.text] for sid, doc in docs.items()},
        titles={sid: doc.title for sid, doc in docs.items()},
    )
    assert not request["tools"]
    assert delivered.keys() == bindings.keys()
    ranks = witness_ranks(case, list(delivered.values()))
    record_property("dossier_witness_ranks", ranks)
    assert_full_coverage(docs, list(delivered.values()), cutoff=False)
    assert all(ranks), ranks
    for sid, forbidden in case.forbidden:
        assert any(
            item.source_id == sid and forbidden in item.text
            for item in delivered.values()
        )


@pytest.mark.parametrize(
    "fields",
    [{"evidence_cutoff_date": CUTOFF}, {"time_scope": "day"}],
    ids=["retired-cutoff", "unknown-scope"],
)
async def test_f6_http_rejects_retired_cutoff_and_unknown_scope(fields):
    store = MemoryAgentStore()
    provider = RecordingProvider()
    app = make_app(store, settings(), provider)
    async with _client(app) as client:
        sessions = f"{CASE}/agent/sessions"
        created = (await client.post(sessions, json={})).raise_for_status().json()
        uri = f"{sessions}/{created['id']}"
        response = await client.post(f"{uri}/turns", json=question("请复核", **fields))
        assert response.status_code == 422, response.text
        if "evidence_cutoff_date" in fields:
            assert "刷新" in response.text or "refresh" in response.text.lower()
        assert not provider.requests
        reopened = (await client.get(uri)).raise_for_status().json()
        assert reopened["path"] == []


PREFIX = "2024-03-08\n前置条目🧪尚未开放。\n"
OVERLAP_START = len("2024-03-08\n")
LONG_LINE = "留声舱🧭  复听逐项记录。"
PERMITTED = CUTOFF + "\n" + LONG_LINE * 65
AFTER = "\n2024-03-07\n相邻条目仅供后续复核。"
ORIGINAL = PREFIX + PERMITTED + AFTER


class QuoteProvider(RecordingProvider):
    async def stream_agent(self, messages, **kwargs):
        tag = next(
            (tag for tag, _, text in passages(messages) if LONG_LINE in text), None
        )
        self.completions = iter([f"复听有逐项记录。[{tag}]" if tag else ANSWER])
        async for item in super().stream_agent(messages, **kwargs):
            yield item


@pytest.mark.neo4j
async def test_http_issued_citation_reopens_exact_original_range(cases, tmp_path):
    case = await cases(case_id="case")
    sid = case.source_id
    src = material_source(sid, "送检长日志", EARLY, chunks=2)
    texts = [PREFIX, ORIGINAL[OVERLAP_START:]]
    await case.query(
        """
        MATCH (c:IG_Case {group_id:$group_id, id:$case_id})
        SET c.name='送检记录', c.template='general', c.template_version='2.0.0',
            c.timezone=$timezone, c.created_at_ts=1
        """,
        timezone=ZONE.key,
    )
    await case.source(chunks=2)
    await case.query(
        """
        MATCH (s:IG_Source {group_id:$group_id, id:$source_id})
        SET s += $source_props
        WITH s UNWIND $chunks AS row
        MATCH (ch:IG_Chunk {group_id:$group_id, source_id:s.id, chunk_index:row.index})
        SET ch += row.props
        """,
        source_id=sid,
        source_props=src.model_dump(exclude={"current_chunk", "status", "stage"}),
        chunks=[
            {
                "index": i,
                "props": {"start": start, "end": start + len(text), "text": text},
            }
            for i, (start, text) in enumerate(
                zip((0, OVERLAP_START), texts, strict=True)
            )
        ],
    )
    await case.publish(case.plan())
    await case.publish(case.plan(index=1), index=1)
    provider = QuoteProvider()
    cfg = settings(case_namespace=case.group_id.removesuffix("__case"))
    original_path = LocalFileStore(tmp_path).save_normalized_text(
        case.case_id, sid, ORIGINAL
    )
    source_record = {
        **src.model_dump(),
        "case_id": case.case_id,
        "normalized_text_path": str(original_path),
        "content_hash": compute_sha256_text(ORIGINAL),
        "created_at_ts": stamp(EARLY),
    }
    case_info = {
        "group_id": case.group_id,
        "id": case.case_id,
        "namespace": cfg.namespace,
        "name": "送检记录",
        "template": "general",
        "template_version": "2.0.0",
        "timezone": ZONE.key,
        "created_at_ts": 1,
    }
    app = create_v2_app(
        cfg,
        store=case.store,
        llm_client=provider,
        case_data_dir=tmp_path,
        directory_store=Mock(
            get_case=AsyncMock(return_value=case_info),
            get_layout=AsyncMock(return_value=None),
            get_latest_brief=AsyncMock(return_value=None),
            get_source=AsyncMock(return_value=source_record),
            execute_query_scoped=AsyncMock(return_value=[{"props": src.model_dump()}]),
        ),
    )
    async with _client(app) as client:
        sessions = f"{CASE}/agent/sessions"
        created = (await client.post(sessions, json={})).raise_for_status().json()
        uri = f"{sessions}/{created['id']}"
        body = question("留声舱的复听记录是什么？")
        response = (await client.post(f"{uri}/turns", json=body)).raise_for_status()
        events = frames(response.text)
        assert events[-1]["event"] == "done", events[-1]
        reopened = (await client.get(uri)).raise_for_status().json()
        items = reopened["path"][-1]["payload"]["citations"]["items"]
        (citation,) = items
        assert citation["source_id"] == sid and not citation["flags"], citation
        tag = citation["tag"]
        messages = provider.requests[0][0]
        delivered, bindings = captured_passages(
            messages,
            reopened,
            {sid: texts},
            titles={sid: src.title},
        )
        issuing_node, _ = bindings[tag]
        passage = delivered[tag]
        assert passage.chunk_index == 1 and len(passage.text) > 600
        quote_uri = f"{CASE}/agent/nodes/{issuing_node}/quote/{tag}"
        preview = (await client.get(quote_uri)).raise_for_status().json()
        full = (
            (await client.get(quote_uri, params={"full_range": "true"}))
            .raise_for_status()
            .json()
        )
        assert preview == {"text": passage.text[:600]}
        assert full == {"text": passage.text}
        assert "相邻条目仅供后续复核。" in full["text"]
