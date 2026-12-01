"""Retrieval and write-target regression checks [F6]."""

from unittest.mock import AsyncMock

import pytest

from app.agent.passages import _SCAN_CHARS_PER_SPAN, _lines, _Query
from app.agent.tools.base import AgentSourceChunk
from app.agent.tools.get import GetTool
from app.agent.tools.list_relations import ListRelationsTool
from app.agent.tools.lookup import LookupTool
from app.agent.tools.search import SearchTool
from app.v2_schemas import AnalystRecord, DerivedFromRef
from tests.test_agent_dossier import context
from tests.test_v2_snapshot import graph, source

pytest_plugins = ["tests.agent_read_fixtures"]


@pytest.mark.asyncio
async def test_lookup_tolerates_missing_relation_endpoint(neutral):
    snapshot = neutral.reads.snapshot
    relation = snapshot.relations[0]
    snapshot.entities = [e for e in snapshot.entities if e.id != relation.to_entity]
    items = (
        await LookupTool().run(
            neutral, {"query": relation.relation_type, "kinds": ["relation", "review"]}
        )
    ).payload["items"]
    assert items and any(item["kind"] == "relation" for item in items)


@pytest.mark.asyncio
async def test_default_text_search_caps_each_span_and_marks_coverage_partial():
    title = "回执 K753 已入册。"
    text = title + "\n" + "长" * _SCAN_CHARS_PER_SPAN + "\n回执 M924 已入册。"
    ctx = context(graph(sources=[source()]), {"source": [text]})
    tool = SearchTool()
    hit = await tool.run(ctx, {"query": "K753", "kinds": ["text"]})
    assert hit.payload["items"][0]["line"] == title
    assert hit.issued_tags[0].char_range == (0, len(title))
    assert "仅覆盖部分范围" in hit.summary_zh
    missed = await tool.run(ctx, {"query": "M924", "kinds": ["text"]})
    assert not missed.payload["items"]
    assert "仅覆盖部分范围" in missed.summary_zh


@pytest.mark.asyncio
async def test_lookup_parallel_relations_and_handle_reset(neutral):
    rows = neutral.reads.snapshot.relations
    first = rows[0]
    rows.append(
        first.model_copy(
            update={
                "id": "parallel",
                "predicate": "修复",
                "relation_type": "REPAIRS",
                "statement": "特别措辞",
            }
        )
    )
    tool = LookupTool()
    for query in ("修复", "REPAIRS", "特别措辞"):
        items = (
            await tool.run(neutral, {"query": query, "kinds": ["relation"]})
        ).payload["items"]
        assert any("（修复）" in item["name"] for item in items)
        assert all(set(item) == {"kind", "name", "handle"} for item in items)
    assert tool.handles
    tool.objects.clear()
    assert not tool.handles
    rows[-1].predicate = " "
    rows[-1].analyst_record = AnalystRecord(
        id="note", statement="补充论断", modality="stated"
    )
    items = (
        await tool.run(neutral, {"query": "补充论断", "kinds": ["relation"]})
    ).payload["items"]
    assert any("（REPAIRS）" in item["name"] for item in items)


@pytest.mark.asyncio
async def test_search_metadata_and_provenance(neutral):
    relation = neutral.reads.snapshot.relations[0]
    relation.statement = None
    relation.analyst_record = AnalystRecord(
        id="note", statement="人工观察", modality="stated"
    )
    relation.predicate = "测试谓词"
    relation.asserted_by = "陈述者"
    relation.is_unsourced_hypothesis = True
    relation.evidence_deleted = True
    relation.derived_from = [DerivedFromRef(kind="source", id="s1")]
    neutral.reads.snapshot.sources[0].speaker = "材料签名"
    search = SearchTool()
    for query in ("人工观察", "测试谓词", "陈述者"):
        items = (
            await search.run(neutral, {"query": query, "kinds": ["relation"]})
        ).payload["items"]
        assert any(
            row["id"] == relation.id and row["statement"] == "人工观察" for row in items
        )
    items = (
        await search.run(neutral, {"query": "材料签名", "kinds": ["source"]})
    ).payload["items"]
    assert items[0]["id"] == "s1"
    row = (await GetTool().run(neutral, {"ids": [relation.id]})).payload["items"][0]
    assert row["evidence_deleted"] is True and row["derived_from"] == [
        {"kind": "source", "id": "s1"}
    ]
    rows = (await ListRelationsTool().run(neutral, {})).payload["items"]
    row = next(row for row in rows if row["id"] == relation.id)
    assert row["evidence_deleted"] is True and row["is_unsourced_hypothesis"] is True
    assert all(
        "evidence_deleted" not in r and "is_unsourced_hypothesis" not in r
        for r in rows
        if r["id"] != relation.id
    )


def test_cjk_name_rank_and_identifier_boost():
    query = _Query("黄仁勋什么时候访问中国")
    assert query.rank("黄仁勋", exact=True)[0] == 1
    assert query.rank("仁勋", exact=False)[0] == 2
    assert _Query("黄仁勋").rank("黄仁勋", exact=True) == (0, 0)
    for token in ("H20", "S9", "8-K", "K-7", "A1"):
        assert next(_lines("s", AgentSourceChunk(0, token), _Query(token))).rank == (
            0,
            0,
        )
    for token in ("a", "1"):
        assert next(_lines("s", AgentSourceChunk(0, token), _Query(token))).rank != (
            0,
            0,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [64, 65])
async def test_default_text_scan_chunk_limit(count):
    ctx = context(graph(sources=[source()]), {"source": ["无关"] * count})
    ctx.reads.read_source_chunks = AsyncMock(wraps=ctx.reads.read_source_chunks)
    result = await SearchTool().run(ctx, {"query": "目标", "kinds": ["text"]})
    assert ("部分" in result.summary_zh) == (count > 64)
    assert ctx.reads.read_source_chunks.await_count <= 3


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [64, 65])
async def test_default_text_scan_source_limit(count):
    sources = [source(f"s{i:03}") for i in range(count)]
    ctx = context(graph(sources=sources), {})
    ctx.reads.read_source_chunks = AsyncMock(wraps=ctx.reads.read_source_chunks)
    result = await SearchTool().run(ctx, {"query": "目标", "kinds": ["text"]})
    assert ("部分" in result.summary_zh) == (count > 64)
    assert ctx.reads.read_source_chunks.await_count == 64


@pytest.mark.asyncio
async def test_default_text_scan_counts_sparse_chunk_indexes():
    ctx = context(graph(sources=[source()]), {})
    ctx.reads.chunks["source"] = [AgentSourceChunk(i * 10, "无关") for i in range(50)]
    result = await SearchTool().run(ctx, {"query": "目标", "kinds": ["text"]})
    assert "部分" not in result.summary_zh
