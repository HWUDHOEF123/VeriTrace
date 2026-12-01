"""Offline checks for the opt-in original-passage selector [F6]."""

from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.agent.dossier import build_dossier_blocks, build_timeline_dossier
from app.agent.ledger import SessionLedger
from app.agent.prompt import estimate_tokens
from app.agent.tools.base import AgentSourceChunk
from app.agent.tools.search import SearchTool
from app.v2_schemas import EvidenceDetail
from tests.test_agent_dossier import context, narrative, timeline_context, view
from tests.test_v2_snapshot import entity, evidence, graph, relation, review, source


async def dossier(ctx, question, *, full=0, budget=300, candidate=True):
    return await build_dossier_blocks(
        ctx.reads.snapshot,
        replace(ctx, ledger=SessionLedger([])),
        question,
        view(),
        full,
        budget,
        retrieval_candidate=candidate,
    )


@pytest.mark.asyncio
async def test_default_raw_dossier_bounds_reads_without_relations():
    sources = [source(f"s{i:03}") for i in range(40)]
    ctx = context(
        graph(sources=sources), {s.id: ["回执已入册。"] * 100 for s in sources}
    )
    ctx.reads.read_source_chunks = AsyncMock(wraps=ctx.reads.read_source_chunks)
    blocks, result = await dossier(ctx, "回执", candidate=False)
    assert 0 < ctx.reads.read_source_chunks.await_count <= 64
    assert "回执已入册。" in blocks.text
    assert result.quotes


@pytest.mark.asyncio
async def test_default_graph_dossier_caps_and_coalesces_contiguous_evidence_reads():
    ctx = context(
        graph(
            relations=[relation("r")],
            evidences=[
                evidence(str(i), "r", chunk_index=i, excerpt=f"回执 {i} 已入册。")
                for i in range(80)
            ],
        ),
        {"source": [f"回执 {i} 已入册。" for i in range(80)]},
    )
    read_chunks = ctx.reads.read_source_chunks = AsyncMock(
        wraps=ctx.reads.read_source_chunks
    )
    blocks, result = await dossier(ctx, "陈青", candidate=False)
    pages = [call.kwargs for call in read_chunks.await_args_list]
    assert 0 < sum(page["limit"] for page in pages) <= 64
    assert len(pages) < 8
    assert all(page["snapshot_version"] == ctx.reads.snapshot.version for page in pages)
    assert "回执 0 已入册。" in blocks.text and result.quotes


@pytest.mark.asyncio
async def test_unseeded_lexical_witness_and_material_date_coverage_at_equal_budget():
    sources = [
        source(key).model_copy(update={"reference_time_ts": day * 86_400_000})
        for key, day in (("early", 1), ("copy", 1), ("middle", 2), ("late", 3))
    ]
    text = {
        "early": ["转运登记于黎明开始。\n第一车出发。\nCT-4129 入册。"],
        "copy": ["转运登记于黎明开始。"],
        "middle": ["中途改走东门。"],
        "late": ["归档编号 ＣＴ-４１２。\n回执已到现场。"],
    }
    ctx = context(graph(sources=sources, relations=[relation("unrelated")]), text)
    baseline, released = await dossier(ctx, "CT-412", candidate=False)
    selected, candidate = await dossier(ctx, "CT-412")
    assert estimate_tokens(baseline.text) <= 300
    assert estimate_tokens(selected.text) <= 300
    assert not released.quotes
    assert next(iter(candidate.quotes.values())) == "归档编号 ＣＴ-４１２。"
    assert {"middle", "late"} <= set(candidate.source_ids)
    assert {"early", "copy"} & set(candidate.source_ids)
    assert list(candidate.quotes.values()).count("转运登记于黎明开始。") == 1
    found = await SearchTool(retrieval_candidate=True).run(
        ctx, {"query": "CT-412", "kinds": ["text"]}
    )
    assert found.payload["items"][0]["line"] == next(iter(candidate.quotes.values()))
    for result in (candidate, found):
        for tag in result.issued_tags:
            start, end = tag.char_range
            assert (
                text[tag.source_id][tag.chunk_index][start:end]
                == result.quotes[tag.tag]
            )


@pytest.mark.asyncio
async def test_candidate_small_case_keeps_all_original_text_and_large_case_pairs_review():
    small, question, _ = narrative(False)
    blocks, result = await dossier(small, question, full=12_000)
    assert len(result.quotes) == 3 and "[R" not in blocks.text
    assert set(result.quotes.values()) == {
        rows[0].text for rows in small.reads.chunks.values()
    }
    large, _, _ = narrative(True)
    blocks, result = await dossier(large, "南廊", budget=430)
    assert any("亲手把" in quote for quote in result.quotes.values())
    assert any("没有在南廊" in quote for quote in result.quotes.values())
    assert "冲突复核：" in blocks.text
    assert estimate_tokens(blocks.text) <= 430
    _, packed = await dossier(large, "南廊", budget=150)
    assert any("亲手把" in quote for quote in packed.quotes.values()) == any(
        "没有在南廊" in quote for quote in packed.quotes.values()
    )


@pytest.mark.asyncio
async def test_search_bounded_scan_and_empty_partial_and_failed_reads():
    sources = [source(f"s{i:03}") for i in range(200)]
    ctx = context(graph(sources=sources), {s.id: ["无关。"] * 30 for s in sources})
    ctx.reads.read_source_chunks = AsyncMock(wraps=ctx.reads.read_source_chunks)
    tool = SearchTool(retrieval_candidate=True)
    args = {"query": "CT-412", "kinds": ["text"]}
    no_match = await tool.run(ctx, args)
    assert 0 < ctx.reads.read_source_chunks.await_count <= 64
    assert no_match.payload["items"] == []
    assert "部分" in no_match.summary_zh
    for call in ctx.reads.read_source_chunks.await_args_list:
        assert call.kwargs["owner_id"] == ctx.owner_id
        assert call.kwargs["group_id"] == ctx.group_id
        assert call.kwargs["case_id"] == ctx.case_id
        assert call.kwargs["snapshot_version"] == ctx.reads.snapshot.version
        assert call.kwargs["limit"] <= 4
    ctx.reads.read_source_chunks.reset_mock()
    _, preload = await dossier(ctx, "CT-412")
    assert preload.quotes and 0 < ctx.reads.read_source_chunks.await_count <= 64

    partial = source().model_copy(
        update={"status": "partial", "current_chunk": 1, "chunk_count": 3}
    )
    ctx = context(graph(sources=[partial]), {"source": ["\nCT-412 已入册。"]})
    hit = await tool.run(ctx, args)
    assert hit.issued_tags[0].char_range == (1, 1 + len("CT-412 已入册。"))
    ctx.reads.chunks.clear()
    empty = await tool.run(ctx, args)
    assert empty.payload["items"] == []
    assert "没有可读取的原文" in empty.summary_zh
    ctx.reads.read_source_chunks = AsyncMock(side_effect=RuntimeError("read failed"))
    with pytest.raises(RuntimeError, match="read failed"):
        await tool.run(ctx, args)


@pytest.mark.asyncio
@pytest.mark.parametrize("cap", ["source", "chunk", "span", "characters"])
async def test_zero_text_hits_report_partial_coverage_at_each_scan_cap(cap):
    witness = "CT-412 才是所找记录。"
    sources = [source()]
    chunks = {"source": ["无关。"]}
    if cap == "source":
        sources = [source(f"s{i:02}") for i in range(33)]
        # Evenly sampling 32 of 33 equally dated sources skips index 31.
        chunks = {"s31": [witness]}
    elif cap == "chunk":
        sources = [source().model_copy(update={"current_chunk": 9, "chunk_count": 9})]
        chunks["source"] = ["无关。"] * 8 + [witness]
    elif cap == "characters":
        chunks["source"] = [" " * 8192 + witness]
    ctx = context(graph(sources=sources), chunks)
    if cap == "span":
        ctx.reads.read_source_chunks = AsyncMock(
            return_value=[
                AgentSourceChunk(0, "无关。", char_start=i * 20, full_chunk=False)
                for i in range(8)
            ]
            + [AgentSourceChunk(0, witness, char_start=160, full_chunk=False)]
        )
    args = {"query": "CT-412", "kinds": ["text"]}
    result = await SearchTool(retrieval_candidate=True).run(ctx, args)
    assert result.payload == {"items": []}
    assert "部分" in result.summary_zh and "未找到" in result.summary_zh
    assert "没有可读取的原文" not in result.summary_zh


@pytest.mark.asyncio
async def test_exhaustive_readable_text_reports_no_matching_wording():
    ctx = context(graph(sources=[source()]), {"source": ["无关。"]})
    result = await SearchTool(retrieval_candidate=True).run(
        ctx, {"query": "CT-412", "kinds": ["text"]}
    )
    assert result.payload == {"items": []}
    assert "未找到" in result.summary_zh and "部分" not in result.summary_zh


def test_timeline_passages_rank_without_source_dates_and_keep_whole_ranges():
    first = "CT-412 由𠮷东门收取。"
    second = "CT-412 送至值班台。"
    oversized = "CT-412 附记：" + "甲" * 800
    original = {"a": "前缀" + first + oversized, "b": "前情：" + second, "c": first}
    raw = graph(
        sources=[source("a"), source("b"), source("c")],
        relations=[relation("r"), relation("duplicate")],
        evidences=[
            evidence("first", "r", source_id="a", excerpt=first),
            evidence("second", "r", source_id="b", excerpt=second),
            evidence("long", "r", source_id="a", excerpt=oversized),
            evidence("reprint", "r", source_id="c", excerpt=first),
            evidence("shared", "duplicate", source_id="a", excerpt=first),
        ],
    )
    ctx = context(raw, {})
    snapshot = ctx.reads.snapshot.model_copy(
        update={
            "relations": [
                rel.model_copy(
                    update={"evidences": ctx.reads.evidence.get(rel.id, rel.evidences)}
                )
                for rel in ctx.reads.snapshot.relations
            ]
        }
    )
    excerpts = {}
    for rel in snapshot.relations:
        for ev in rel.evidences:
            text = original[ev.source_id]
            start = text.index(ev.excerpt)
            detail = EvidenceDetail(
                **ev.model_dump(),
                raw_from_entity="a",
                raw_to_entity="z",
                statement="原文记载移送。",
                modality="stated",
                asserted_by=None,
                auto_tags=[],
                valid_at_ts=100,
                invalid_at_ts=None,
                chunk={"index": 0, "start": 0, "end": len(text)},
            )
            excerpts[ev.id] = (detail, start, start + len(ev.excerpt))
    observed = []
    for dates in ((30_000_000, 1, 15), (1, 30_000_000, 15)):
        dates_snapshot = snapshot.model_copy(
            update={
                "sources": [
                    s.model_copy(update={"reference_time_ts": d})
                    for s, d in zip(snapshot.sources, dates, strict=True)
                ]
            }
        )
        reads = SimpleNamespace(snapshot=dates_snapshot, excerpts=excerpts)
        blocks, preload = build_timeline_dossier(
            replace(ctx, reads=reads, ledger=SessionLedger([])),
            "CT-412",
            view(ids=("r",)),
            470,
        )
        bindings = [tag for tag in preload.issued_tags if tag.tag.startswith("S")]
        assert len(bindings) == 2
        assert blocks.text.count(first) == 1 and second in blocks.text
        assert "甲" * 50 not in blocks.text
        assert "同源摘录" in blocks.text
        assert "[R1]" in blocks.text and "[R2]" in blocks.text
        observed.append(
            [
                (tag.source_id, tag.char_range, preload.quotes[tag.tag])
                for tag in bindings
            ]
        )
        for tag in bindings:
            start, end = tag.char_range
            assert original[tag.source_id][start:end] == preload.quotes[tag.tag]
    assert observed[0] == observed[1]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "question", ["是否曾断电？", "report", "小甲"], ids=["excerpt", "source", "alias"]
)
async def test_timeline_question_ranks_denial_before_newer_backup_under_budget(
    question,
):
    denial = "值班员否认曾断电。" + "夜班附表尚待补录。" * 50
    backup = "机房切换至备用供电。" + "备用回路清楚可辨。" * 50
    assert estimate_tokens(denial + backup) > 800
    raw = graph(
        sources=[
            source("report").model_copy(update={"title": "report"}),
            source("operations"),
        ],
        entities=[
            entity("a", "甲", aliases=["小甲"]),
            entity("z", "乙"),
            entity("ups", "备用机"),
        ],
        relations=[
            relation("denial", valid_at_ts=50),
            relation("backup", "ups", "z"),
        ],
        evidences=[
            evidence(
                "outage",
                "denial",
                source_id="report",
                excerpt=denial,
                modality="denied",
            ),
            evidence(
                "switch",
                "backup",
                source_id="operations",
                excerpt=backup,
                raw_from_entity="ups",
            ),
        ],
        reviews=[
            review(
                "proposal",
                "timeline_proposal",
                target_relation_id="backup",
                trigger_evidence_id="switch",
                proposed_invalid_at_ts=200,
            ),
            review(
                "dismissed-proposal",
                "timeline_proposal",
                status="dismissed",
                target_relation_id="backup",
                trigger_evidence_id="switch",
                proposed_invalid_at_ts=300,
            ),
        ],
    )
    ctx = await timeline_context(raw, {"report": denial, "operations": backup})
    for hint, expected in (
        (view(), denial),
        (view(ids=("backup",)), backup),
        (view(ids=("ups",)), backup),
        (view(open_detail={"kind": "review", "id": "proposal"}), backup),
        (view(open_detail={"kind": "review", "id": "dismissed-proposal"}), backup),
    ):
        fresh = replace(ctx, ledger=SessionLedger([]))
        blocks, result = build_timeline_dossier(fresh, question, hint, 800)
        assert estimate_tokens(blocks.text) <= 800
        [binding] = [tag for tag in result.issued_tags if tag.tag.startswith("S")]
        assert result.quotes[binding.tag] == expected
        assert binding.char_range == (0, len(expected))
