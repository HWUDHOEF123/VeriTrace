"""F6 timeline acceptance at the pinned graph and scripted model boundaries."""

import re
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from app.agent.material_reads import MaterialReads, project_material_reads
from app.agent.prompt import estimate_tokens
from app.agent.schemas import AgentViewHint, SourceTag
from app.agent.tools.base import AgentSourceChunk
from app.errors import AppError
from app.snapshot.v2_builder import build_v2_snapshot
from app.v2_schemas import EvidenceDetail
from tests.agent_read_fixtures import MemoryReads
from tests.test_agent_cutoff_acceptance import (
    ANSWER,
    ZONE,
    captured_passages,
    material_source,
    passages,
    stamp,
)
from tests.test_agent_cutoff_loop import call
from tests.test_agent_loop import RecordingProvider
from tests.test_agent_retrieval_acceptance import replay, replies
from tests.test_v2_snapshot import entity, evidence, graph, relation

pytestmark = pytest.mark.asyncio
START = stamp("2024-03-05T13:27")
CHANGE = stamp("2024-03-05T14:00")
MIXED = (
    "值班员否认13:27曾断电，并称14:00后才确认联锁故障；预计夜班复测。"
    + "附件读数由夜班补录，仪表时间尚未同步。" * 24
)
LATE_ASSERTION = "第二份独立记录：14:00出现电压突降。"
FUTURE = "14:00主泵停转，安全阀开启。"
OTHER = "🧭 机房13:27切换至备用供电。" + "备用回路编号清晰可辨。" * 40
HIDDEN = "封存记录：旁路参数为乙十七。"


@pytest.fixture
def case():
    relations = [
        relation(
            "denial",
            statement="值班员否认曾断电。",
            modality="denied",
            asserted_by="值班员",
            valid_at_ts=START,
            invalid_at_ts=CHANGE,
        ),
        relation(
            "backup",
            statement="切换至备用供电。",
            valid_at_ts=START - 60_000,
            valid_at_ts_override=START,
        ),
        relation("incident", "pump", "z", statement=FUTURE, valid_at_ts=CHANGE),
        relation("sealed", statement=HIDDEN, valid_at_ts=START, hidden=True),
        relation("graph-only", statement="巡检窗口已建立。", valid_at_ts=START),
    ]
    inputs = [
        ("report", "denial", MIXED, START, "dispatch", "denied"),
        ("reprint", "denial", MIXED, START, "dispatch", "denied"),
        ("independent", "denial", LATE_ASSERTION, CHANGE, "voltage", "denied"),
        ("report", "incident", FUTURE, CHANGE, "dispatch", "stated"),
        ("operations", "backup", OTHER, None, "control", "stated"),
        ("sealed-source", "sealed", HIDDEN, START, "sealed", "stated"),
    ]
    texts = {
        sid: "\n".join(
            ["发布日期：2024-06-10", "附录：前后文未经核实。"]
            + [quote for key, _, quote, *_ in inputs if key == sid]
        )
        for sid, *_ in inputs
    }
    sources = [material_source(key, key, "2024-06-10") for key in texts]
    rows = []
    for index, (sid, rid, quote, at, origin, modality) in enumerate(inputs):
        raw = evidence(
            f"ev-{index}",
            rid,
            source_id=sid,
            origin_key=origin,
            excerpt=quote,
            statement=next(row["statement"] for row in relations if row["id"] == rid),
            modality=modality,
            asserted_by="值班员" if modality == "denied" else None,
            valid_at_ts=at,
            reference_time_ts=sources[0].reference_time_ts,
            chunk={"index": 0, "start": 0, "end": len(texts[sid])},
            raw_from_entity="pump" if rid == "incident" else "a",
        )
        rows.append(raw)
    return (
        timeline_reads(
            relations,
            rows,
            sources,
            texts=texts,
            entities=[
                entity("a", "值班员"),
                entity("z", "机房"),
                entity("pump", "主泵"),
            ],
        ),
        texts,
    )


async def project(reads, when, **scope):
    return await project_material_reads(
        reads,
        reads.snapshot,
        as_of_ts=when,
        **(
            {
                "case_id": reads.snapshot.case.id,
                "group_id": "qa__case",
                "owner_id": "owner",
            }
            | scope
        ),
    )


async def test_f6_pinned_projection_keeps_true_event_times_and_exact_ranges(case):
    reads, texts = case
    before = await project(reads, START - 1)
    assert not before.snapshot.relations
    projected = await project(reads, START)
    assert isinstance(projected, MaterialReads)
    assert projected.snapshot.version == reads.snapshot.version
    edges = {row.id: row for row in projected.snapshot.relations}
    assert {"denial", "backup", "graph-only"} <= edges.keys()
    assert "incident" not in edges
    assert "pump" not in {row.id for row in projected.snapshot.entities}
    denial = edges["denial"]
    assert (denial.display_valid_at_ts, denial.invalid_at_ts, denial.modality) == (
        START,
        CHANGE,
        "denied",
    )
    assert denial.asserted_by == "值班员"
    assert {row.id for row in denial.evidences} == {"ev-0", "ev-1"}
    assert edges["graph-only"].evidence_count == 0
    detail, start, end = projected.excerpts["ev-0"]
    assert texts[detail.source_id][start:end] == detail.excerpt == MIXED
    assert "ev-2" not in projected.excerpts and "ev-3" not in projected.excerpts
    assert "ev-4" in projected.excerpts  # An undated assertion uses its relation start.
    assert not projected.missing_focus(
        AgentViewHint(as_of_ts=START, selected_ids=["backup"])
    )
    assert projected.missing_focus(
        AgentViewHint(as_of_ts=START, selected_ids=["incident"])
    )
    binding = SourceTag(
        tag="S1",
        evidence_id=detail.id,
        source_id=detail.source_id,
        chunk_index=0,
        char_range=(start, end),
        read_version=7,
    )
    assert projected.allows_source_range(detail.source_id, 0, start, end)
    assert projected.allows_source_tag(binding, MIXED)
    for a, b in [(start - 1, end), (start, end - 1)]:
        assert not projected.allows_source_range(detail.source_id, 0, a, b)
        assert not projected.allows_source_tag(
            binding.model_copy(update={"char_range": (a, b)})
        )
    with pytest.raises(AppError) as foreign:
        await projected.get_snapshot("case", group_id="qa__case", owner_id="stranger")
    assert foreign.value.code == "not_found"
    with pytest.raises(AppError) as stale:
        await projected.read_source_chunks(
            case_id="case",
            group_id="qa__case",
            owner_id="owner",
            source_id=detail.source_id,
            snapshot_version=8,
        )
    assert stale.value.code == "stale_version"

    after = await project(reads, CHANGE)
    assert {"denial", "backup", "incident", "graph-only"} <= {
        row.id for row in after.snapshot.relations
    }
    assert {"ev-0", "ev-2", "ev-3"} <= after.excerpts.keys()

    current = reads.snapshot.model_copy(update={"version": 8})
    reads.get_snapshot = AsyncMock(return_value=current)
    with pytest.raises(AppError) as drift:
        await project(reads, START)
    assert drift.value.code == "stale_version"


class CiteToolEvidence(RecordingProvider):
    async def stream_agent(self, messages, **kwargs):
        if self.requests:
            results = replies((messages, kwargs))
            edge = next(
                row for row in results["edges"]["items"] if row["id"] == "denial"
            )
            [excerpt] = results["evidence"]["items"]
            self.completions = iter(
                [f"值班员否认曾断电。[{edge['tag']}][{excerpt['tag']}]"]
            )
        async for item in super().stream_agent(messages, **kwargs):
            yield item


@pytest.mark.parametrize("candidate", [False, True], ids=["released", "candidate"])
async def test_f6_timeline_tools_and_dossier_agree_despite_source_clocks(
    case, monkeypatch, candidate
):
    reads, texts = case
    monkeypatch.setenv("AGENT_RETRIEVAL_CANDIDATE", str(candidate).lower())
    calls = [
        call(
            "list_relations",
            "edges",
            entity_ids=[],
            other_entity_ids=[],
            source_ids=[],
            types=[],
            verification_states=[],
            modalities=[],
            has_open_review="any",
            at_ts="reference",
            window="none",
            include_history=True,
            include_future=True,
            order="time",
            cursor="",
            limit=40,
            include_hidden=False,
        ),
        call(
            "read_evidence",
            "evidence",
            relation_id="denial",
            limit=5,
            include_hidden=False,
        ),
        call(
            "read_source",
            "report",
            source_id="report",
            chunk_index=0,
            cursor="",
            include_hidden=False,
        ),
        call(
            "search",
            "future",
            query="主泵停转",
            kinds=["text"],
            limit=20,
            include_hidden=False,
        ),
        call("get", "source", ids=["report", "sealed"], include_hidden=False),
    ]
    captures = []
    early, late = "2024-02-01", "2024-11-30"
    for date, other_date in ((early, late), (late, early)):
        dates = {
            sid: other_date if sid in {"operations", "reprint"} else date
            for sid in texts
        }
        sources = {
            row.id: row.model_copy(update={"reference_time_ts": stamp(dates[row.id])})
            for row in reads.snapshot.sources
        }
        shifted = replace(
            reads,
            snapshot=reads.snapshot.model_copy(
                update={"sources": list(sources.values())}
            ),
            evidence={
                rid: [
                    ev.model_copy(
                        update={"reference_time_ts": stamp(dates[ev.source_id])}
                    )
                    for ev in details
                ]
                for rid, details in reads.evidence.items()
            },
            chunks={
                sid: [AgentSourceChunk(0, text.replace("2024-06-10", dates[sid]))]
                for sid, text in texts.items()
            },
        )
        provider = CiteToolEvidence(calls)
        session, _ = await replay(
            shifted,
            provider,
            time_scope="timeline",
            text="核对切换前后的记录。",
            agent_fulltext_budget=0,
            view={"as_of_ts": START, "selected_ids": [], "window_start_ts": START},
        )
        messages = provider.requests[0][0]
        delivered, bindings = captured_passages(
            messages,
            session,
            {sid: [rows[0].text] for sid, rows in shifted.chunks.items()},
        )
        assert sorted(item.text for item in delivered.values()) == sorted(
            [MIXED, OTHER]
        )
        results = replies(provider.requests[1])
        assert {
            row["id"]: row["temporal_status"] for row in results["edges"]["items"]
        } == {
            "denial": "active",
            "backup": "active",
            "graph-only": "active",
        }
        [source_row] = results["source"]["items"]
        assert source_row["reference_time_ts"] == stamp(date)
        [excerpt] = results["evidence"]["items"]
        assert excerpt["excerpt"] == MIXED
        assert excerpt["speaker"] == "值班员"
        page = results["report"]
        assert page["status"] == "ok" and page["text"] == MIXED
        _, binding = bindings[page["tag"]]
        assert binding["source_id"] == "report" and binding["chunk_index"] == 0
        assert binding["char_range"] == [page["char_start"], page["char_end"]]
        assert shifted.chunks["report"][0].text[slice(*binding["char_range"])] == MIXED
        assert results["future"]["items"] == []
        assert all(
            leak not in (message["content"] or "")
            for batch, _ in provider.requests
            for message in batch
            if message["role"] != "assistant"
            for leak in (LATE_ASSERTION, FUTURE, HIDDEN, "前后文未经核实")
        )
        [relation_citation, source_citation] = session["path"][-1]["payload"][
            "citations"
        ]["items"]
        assert relation_citation["relation_id"] == "denial"
        assert source_citation["source_id"] in {"reprint", "report"}
        assert not relation_citation["flags"] and not source_citation["flags"]
        captures.append(list(delivered.values()))
    assert captures[0] == captures[1]

    provider = RecordingProvider([calls[0]], ANSWER)
    await replay(
        reads,
        provider,
        time_scope="timeline",
        text="核对变更时刻。",
        agent_fulltext_budget=0,
        view={"as_of_ts": CHANGE, "selected_ids": []},
    )
    edges = replies(provider.requests[1])["edges"]["items"]
    assert {row["id"]: row["temporal_status"] for row in edges} == {
        "denial": "expired",
        "backup": "active",
        "graph-only": "active",
        "incident": "active",
    }


@pytest.mark.parametrize(
    "focus",
    [
        {"selected_ids": ["backup"]},
        {
            "selected_ids": [],
            "open_detail": {"kind": "relation", "id": "backup"},
        },
    ],
)
async def test_f6_focus_prioritizes_whole_linked_quotes_under_budget(case, focus):
    reads, texts = case
    budget = 800
    assert estimate_tokens(MIXED + OTHER) > budget
    provider = RecordingProvider(ANSWER)
    session, _ = await replay(
        reads,
        provider,
        time_scope="timeline",
        text="值班员如何解释停电？",
        agent_dossier_budget=budget,
        view={"as_of_ts": START, **focus},
    )
    messages = provider.requests[0][0]
    delivered, _ = captured_passages(
        messages, session, {sid: [text] for sid, text in texts.items()}
    )
    assert next(iter(delivered.values())).text == OTHER
    assert all(quote.text in {OTHER, MIXED} for quote in delivered.values())
    assert estimate_tokens(messages[2]["content"]) <= budget


async def test_f6_direct_question_prioritizes_denial_without_focus(case):
    reads, texts = case
    budget = 800
    provider = RecordingProvider(ANSWER)
    session, _ = await replay(
        reads,
        provider,
        time_scope="timeline",
        text="是否曾断电？",
        agent_dossier_budget=budget,
        view={"as_of_ts": START, "selected_ids": []},
    )
    messages = provider.requests[0][0]
    delivered, _ = captured_passages(
        messages, session, {sid: [text] for sid, text in texts.items()}
    )
    assert [quote.text for quote in delivered.values()] == [MIXED]
    assert estimate_tokens(messages[2]["content"]) <= budget


def timeline_reads(relations, rows, sources, *, texts=None, entities=None):
    raw = graph(version=7)
    if texts is None:
        quotes = {}
        for row in rows:
            quotes.setdefault(row["source_id"], {})[row["excerpt"]] = None
        texts = {sid: "\n".join(excerpts) for sid, excerpts in quotes.items()}
    by_id = {source.id: source for source in sources}
    details = {}
    for row in rows:
        source = by_id[row["source_id"]]
        details.setdefault(row["relation_id"], []).append(
            EvidenceDetail.model_validate(
                {key: row[key] for key in EvidenceDetail.model_fields if key in row}
                | {
                    "reliability_tier": source.reliability_tier,
                    "title": source.title,
                    "synthetic": source.synthetic,
                    "asserted_by": row.get("asserted_by"),
                    "valid_at_ts": row.get("valid_at_ts"),
                    "invalid_at_ts": row.get("invalid_at_ts"),
                    "chunk": {"index": 0, "start": 0, "end": len(texts[source.id])},
                }
            )
        )
    snapshot = build_v2_snapshot(
        replace(
            raw,
            case=raw.case.model_copy(update={"timezone": ZONE.key}),
            entities=entities
            if entities is not None
            else [entity("a", "联络组"), entity("z", "活动室")],
            sources=sources,
            relations=relations,
            evidences=rows,
        )
    )
    return MemoryReads(
        snapshot,
        details,
        {sid: [AgentSourceChunk(0, text)] for sid, text in texts.items()},
    )


async def test_f6_shared_passage_preserves_assertion_speakers_and_analyst_record():
    source = material_source("minutes", "会议纪要", "2024-06-10").model_copy(
        update={"speaker": "纪要撰写人"}
    )
    quote = "会议纪要：许委员提出暂缓开放，韩委员则确认已经开放。"
    reads = timeline_reads(
        [
            relation("delay", valid_at_ts=START, asserted_by_override="周审阅员"),
            relation(
                "opening",
                origin="manual",
                valid_at_ts=START,
                asserted_by_override="郑协调员",
                analyst_record={
                    "id": "analyst-opening",
                    "statement": "分析师记录了开放情况。",
                    "modality": "stated",
                    "note": "分析师私有备注",
                },
            ),
        ],
        [
            evidence(
                rid,
                rid,
                source_id=source.id,
                excerpt=quote,
                statement=statement,
                asserted_by=speaker,
                modality=modality,
                valid_at_ts=START,
            )
            for rid, speaker, statement, modality in [
                ("delay", "许委员", "活动室拟暂缓开放。", "planned"),
                ("opening", "韩委员", "活动室已经开放。", "stated"),
            ]
        ],
        [source],
    )
    provider = RecordingProvider(
        [
            call("get", "relations", ids=["delay", "opening"], include_hidden=False),
            *[
                call(
                    "read_evidence", rid, relation_id=rid, limit=5, include_hidden=False
                )
                for rid in ("delay", "opening")
            ],
        ],
        ANSWER,
    )
    session, _ = await replay(
        reads,
        provider,
        time_scope="timeline",
        text="分别是谁提出暂缓和确认开放？",
        view={"as_of_ts": START, "selected_ids": []},
    )
    messages = provider.requests[0][0]
    delivered, bindings = captured_passages(messages, session, {source.id: [quote]})
    [(passage_tag, original)] = delivered.items()
    assert original.text == quote
    results = replies(provider.requests[1])
    relation_rows = {row["id"]: row for row in results["relations"]["items"]}
    dossier = messages[2]["content"]
    speaker_checks = {}
    for rid, relation_speaker, speaker, modality in [
        ("delay", "周审阅员", "许委员", "planned"),
        ("opening", "郑协调员", "韩委员", "stated"),
    ]:
        [item] = results[rid]["items"]
        assert (item["excerpt"], item["speaker"], item["modality"]) == (
            quote,
            speaker,
            modality,
        )
        _, binding = bindings[item["tag"]]
        assert (
            binding["source_id"],
            binding["chunk_index"],
            binding["char_range"],
        ) == (original.source_id, original.chunk_index, [original.start, original.end])
        assert relation_rows[rid]["asserted_by"] == relation_speaker
        tag = relation_rows[rid]["tag"]
        speaker_checks[speaker] = any(
            not line.startswith(">")
            and (f"[{tag}]" in line or f"[{passage_tag}]" in line)
            and speaker in line
            for line in dossier.splitlines()
        )
    assert relation_rows["opening"]["origin"] == "manual"
    assert not relation_rows["opening"]["is_unsourced_hypothesis"]
    [(_, heading, _)] = passages(messages)
    manual_tag = relation_rows["opening"]["tag"]
    assert {
        "source-author-as-assertion-speaker": bool(
            re.search(r"陈述者\s*[:：]\s*纪要撰写人", heading)
        ),
        "assertion-speakers": speaker_checks,
        "analyst-record-marked": any(
            f"[{manual_tag}]" in line and re.search(r"分析师(?:记录|录入)", line)
            for line in dossier.splitlines()
        ),
    } == {
        "source-author-as-assertion-speaker": False,
        "assertion-speakers": {"许委员": True, "韩委员": True},
        "analyst-record-marked": True,
    }
    assert "分析师私有备注" not in dossier


async def test_f6_explicit_corrections_survive_without_future_automatic_values():
    early = material_source("early", "开放登记", "2024-06-10").model_copy(
        update={"reliability_tier": 3}
    )
    late = material_source("late", "闭馆登记", "2024-06-10")
    earlier_quote = "周记录员登记活动室可用。"
    future_quote = "吴记录员否认活动室仍可用。"
    corrected_statement = "活动室拟在核验后开放。"
    reads = timeline_reads(
        [
            relation("automatic", valid_at_ts_override=START),
            relation(
                "corrected",
                valid_at_ts_override=START,
                invalid_at_ts_override=CHANGE,
                statement_override=corrected_statement,
                asserted_by_override="陈联络员",
                modality_override="planned",
                tags_override=[],
                verification_state="refuted",
                verification_origin="manual",
            ),
        ],
        [
            evidence(
                f"{rid}-{source.id}",
                rid,
                source_id=source.id,
                source_tier=source.reliability_tier,
                excerpt=quote,
                statement=quote,
                asserted_by=speaker,
                modality=modality,
                valid_at_ts=when,
                auto_tags=tags,
            )
            for rid in ("automatic", "corrected")
            for source, quote, speaker, modality, when, tags in (
                (early, earlier_quote, "周记录员", "stated", START, ["开放登记"]),
                (late, future_quote, "吴记录员", "denied", CHANGE, ["闭馆复查"]),
            )
        ],
        [early, late],
    )
    published = {row.id: row for row in reads.snapshot.relations}
    assert published["automatic"].verification_state == "verified"
    assert published["automatic"].statement == future_quote
    assert published["automatic"].tags == ["闭馆复查"]
    assert published["corrected"].statement == corrected_statement
    provider = RecordingProvider(
        [
            call(
                "get", "relations", ids=["automatic", "corrected"], include_hidden=False
            ),
            *[
                call(
                    "read_evidence", rid, relation_id=rid, limit=5, include_hidden=False
                )
                for rid in published
            ],
        ],
        ANSWER,
    )
    await replay(
        reads,
        provider,
        time_scope="timeline",
        text="开放情况如何？",
        view={"as_of_ts": START, "selected_ids": []},
    )
    results = replies(provider.requests[1])
    rows = {row["id"]: row for row in results["relations"]["items"]}
    assert rows.keys() == published.keys()
    assert (rows["automatic"]["modality"], rows["automatic"]["verification_state"]) == (
        "stated",
        "unverified",
    )
    assert (rows["corrected"]["modality"], rows["corrected"]["verification_state"]) == (
        "planned",
        "refuted",
    )
    for rid, row in rows.items():
        for key in (
            "verification_origin",
            "confidence",
            "confidence_origin",
        ):
            assert row[key] == getattr(published[rid], key)
        [item] = results[rid]["items"]
        assert (item["excerpt"], item["speaker"], item["modality"]) == (
            earlier_quote,
            "周记录员",
            "stated",
        )
    assert (
        rows["corrected"]["display_valid_at_ts"],
        rows["corrected"]["invalid_at_ts"],
    ) == (START, CHANGE)
    dossier = provider.requests[0][0][2]["content"]
    assert earlier_quote in dossier
    assert future_quote not in dossier and "吴记录员" not in dossier
    projected = await project(reads, START)
    tags = {row.id: row.tags for row in projected.snapshot.relations}
    assert {
        rid: (row["statement"], row["asserted_by"], tags[rid])
        for rid, row in rows.items()
    } == {
        "corrected": (corrected_statement, "陈联络员", []),
        "automatic": (earlier_quote, "周记录员", ["开放登记"]),
    }
    assert corrected_statement in dossier


async def test_f6_timeline_tools_use_pinned_chains_without_ineligible_bridge():
    original = material_source("01-original", "原始登记", "2024-06-10").model_copy(
        update={"reliability_tier": 2}
    )
    revision = material_source("02-revision", "登记修订", "2024-06-10").model_copy(
        update={"reliability_tier": 2, "replaces_source_id": original.id}
    )
    independent = material_source(
        "03-independent", "独立登记", "2024-06-10"
    ).model_copy(update={"reliability_tier": 2})
    later = material_source("04-later", "后续登记", "2024-06-10")
    reads = timeline_reads(
        [relation("opening", valid_at_ts_override=START)],
        [
            evidence(
                key,
                "opening",
                source_id=source.id,
                source_tier=source.reliability_tier,
                origin_key=origin,
                lineage_id=lineage,
                excerpt=quote,
                valid_at_ts=when,
                eligible_for_rule_1a=eligible,
            )
            for key, source, origin, lineage, quote, when, eligible in [
                (
                    "original",
                    original,
                    "primary",
                    original.id,
                    "登记显示活动室已开放。",
                    START,
                    True,
                ),
                (
                    "revision",
                    revision,
                    "revision",
                    original.id,
                    "修订后仍记为开放。",
                    START,
                    True,
                ),
                (
                    "independent",
                    independent,
                    "second",
                    None,
                    "另有值守记录显示开放。",
                    START,
                    True,
                ),
                (
                    "bridge",
                    revision,
                    "second",
                    original.id,
                    "未经校订的转述也提及开放。",
                    START,
                    False,
                ),
                (
                    "later",
                    later,
                    "later",
                    None,
                    "下一时点再次核查开放情况。",
                    CHANGE,
                    True,
                ),
            ]
        ],
        [original, revision, independent, later],
    )
    [published] = reads.snapshot.relations
    assert published.independent_origin_count == 3
    provider = RecordingProvider(
        [
            call("get", "relation", ids=["opening"], include_hidden=False),
            call(
                "read_evidence",
                "evidence",
                relation_id="opening",
                limit=5,
                include_hidden=False,
            ),
        ],
        ANSWER,
    )
    await replay(
        reads,
        provider,
        time_scope="timeline",
        text="有哪些材料支持活动室开放？",
        view={"as_of_ts": START, "selected_ids": []},
    )
    results = replies(provider.requests[1])
    [row] = results["relation"]["items"]
    projected = await project(reads, START)
    [relation_row] = projected.snapshot.relations
    assert {
        "excerpt_count": row["evidence_count"],
        "independent_count": relation_row.independent_origin_count,
        "verification_state": row["verification_state"],
        "representatives": {
            item["evidence_id"] for item in results["evidence"]["items"]
        },
        "omitted_count": results["evidence"]["omitted_count"],
    } == {
        "excerpt_count": 4,
        "independent_count": 2,
        "verification_state": "verified",
        "representatives": {"original", "independent", "bridge"},
        "omitted_count": 1,
    }


async def test_timeline_hidden_excerpts_require_explicit_scope(case):
    reads, _ = case
    provider = RecordingProvider(
        [
            call(
                "search",
                "hidden-default",
                query=HIDDEN,
                kinds=["text"],
                limit=20,
                include_hidden=False,
            ),
            call(
                "search",
                "hidden-included",
                query=HIDDEN,
                kinds=["text"],
                limit=20,
                include_hidden=True,
            ),
            call(
                "read_source",
                "source-default",
                source_id="sealed-source",
                chunk_index=0,
                cursor="",
                include_hidden=False,
            ),
            call(
                "read_source",
                "source-included",
                source_id="sealed-source",
                chunk_index=0,
                cursor="",
                include_hidden=True,
            ),
        ],
        ANSWER,
    )
    await replay(
        reads,
        provider,
        time_scope="timeline",
        text="检查记录",
        view={"as_of_ts": START, "selected_ids": []},
    )
    results = replies(provider.requests[1])
    assert results["hidden-default"]["items"] == []
    assert results["hidden-included"]["items"][0]["line"] == HIDDEN
    assert results["source-default"]["status"] == "text_unavailable"
    assert results["source-included"]["text"] == HIDDEN
