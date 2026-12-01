"""F6 projection and scope checks using only graph and read fixtures."""

from dataclasses import dataclass, replace
from unittest.mock import AsyncMock

import pytest

from app.agent.material_reads import project_material_reads
from app.agent.schemas import AgentViewHint
from app.agent.tools.base import AgentSourceChunk
from app.agent.tools.case_overview import CaseOverviewTool
from app.agent.tools.get import GetTool
from app.agent.tools.list_relations import ListRelationsTool
from app.agent.tools.read_evidence import ReadEvidenceTool
from app.agent.tools.read_source import ReadSourceTool
from app.agent.tools.search import SearchTool
from app.api.v2_service import _evidence_details
from app.snapshot.v2_service import V2SnapshotService
from app.v2_schemas import AnalystRecord, ChunkSpan, LayoutState
from tests import agent_read_fixtures
from tests.test_v2_snapshot import ReadPort, evidence, graph, relation, review, source

neutral = agent_read_fixtures.neutral
official = agent_read_fixtures.official


@dataclass
class CapturedReads(agent_read_fixtures.MemoryReads):
    originals: dict[str, tuple[str, int | None]]

    async def read_material_original(self, *, source_id, snapshot_version, **scope):
        assert snapshot_version == self.snapshot.version
        return self.originals.get(source_id, ("", None))


@pytest.mark.asyncio
async def test_retro_search_does_not_filter_on_canvas_event_hint(neutral):
    ctx = replace(neutral, reference_ts=0)
    found = await SearchTool().run(ctx, {"query": "上游供电波动", "kinds": ["text"]})
    assert any("上游供电波动" in row["line"] for row in found.payload["items"])


@pytest.mark.asyncio
async def test_timeline_projection_uses_event_cursor_and_exact_linked_excerpts(neutral):
    snapshot = neutral.reads.snapshot
    cursor = neutral.reference_ts
    raw = neutral.reads
    projection = await project_material_reads(
        raw,
        snapshot,
        case_id=neutral.case_id,
        group_id=neutral.group_id,
        owner_id=neutral.owner_id,
        as_of_ts=cursor,
    )
    assert {rel.id for rel in projection.snapshot.relations} == {
        "r1",
        "r2",
        "r-history",
        "r-hidden",
        "r-secret",
    }
    assert "s-long" not in {source.id for source in projection.snapshot.sources}
    assert projection.excerpts
    first = raw.evidence["r1"][0]
    assert projection.snapshot._evidence_chains["r1"] == {
        first.id: first.id,
        "ev-duplicate": first.id,
    }
    assert (
        next(
            r for r in projection.snapshot.relations if r.id == "r1"
        ).independent_origin_count
        == 1
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("overrides", "expected"),
    [
        ({"statement_override": "未来陈述"}, ("未来陈述", "当前证人", ["当前标签"])),
        ({"asserted_by_override": None, "tags_override": []}, ("当前陈述", None, [])),
    ],
)
async def test_timeline_preserves_explicit_fields_and_rebuilds_retained_chains(
    overrides, expected
):
    cursor = 100
    quote = "设备交付。"

    def observation(key, rid, sid, origin, tier=2, **changes):
        return (
            evidence(
                key,
                rid,
                source_id=sid,
                origin_key=origin,
                source_tier=tier,
                excerpt=quote,
                valid_at_ts=cursor,
                statement="当前陈述",
                asserted_by="当前证人",
                auto_tags=["当前标签"],
                chunk={"index": 0, "start": 0, "end": len(quote)},
            )
            | changes
        )

    def future(key, rid):
        return observation(
            key,
            rid,
            "successor",
            "other",
            1,
            lineage_id="first",
            valid_at_ts=cursor + 1,
            statement="未来陈述",
            asserted_by="未来证人",
            auto_tags=[],
        )

    rows = [
        observation("a1", "authored", "first", "first", lineage_id="first"),
        observation(
            "a2", "authored", "successor", "z-different", 1, lineage_id="first"
        ),
        observation("b1", "authored", "other", "other"),
        observation("denial", "authored", "other", "different", modality="denied"),
        observation(
            "blocked", "authored", "other", "first", eligible_for_rule_1a=False
        ),
        observation("deleted", "authored", "deleted", "other"),
        future("bridge", "authored"),
        observation("auto", "automatic", "first", "first"),
        future("future-auto", "automatic"),
        future("future-only", "masked"),
    ]
    raw = graph(
        sources=[source("first", 2), source("successor", 1), source("other", 2)],
        relations=[
            relation(
                "authored",
                valid_at_ts_override=cursor,
                **overrides,
            ),
            relation("automatic", valid_at_ts_override=cursor),
            relation("masked", valid_at_ts_override=cursor),
        ],
        evidences=rows,
        merges=[{"member_id": "z", "parent_id": "a", "merge_id": "merge"}],
        reviews=[
            review("check", "conflict", conflict_relation_ids=["authored", "automatic"])
        ],
    )
    port = ReadPort(raw)
    snapshots = V2SnapshotService(port)
    await snapshots.get_snapshot("group", "case")
    port.raw = replace(raw, layout=LayoutState(version=1, positions={}))
    snapshot = await snapshots.get_snapshot("group", "case")
    assert (port.graph_reads, snapshot.layout.version) == (1, 1)
    assert "_authored_fields" not in snapshot.model_dump_json()
    assert "_rule_1a_sources" not in snapshot.model_dump_json()
    by_relation = {}
    for row in rows:
        if row["source_id"] == "deleted":
            continue
        by_relation.setdefault(row["relation_id"], []).extend(
            _evidence_details([row | {"title": "原文", "synthetic": False}])
        )
    reads = agent_read_fixtures.MemoryReads(
        snapshot,
        by_relation,
        {s.id: [AgentSourceChunk(0, quote)] for s in snapshot.sources},
    )
    result = await project_material_reads(
        reads,
        snapshot,
        case_id="case",
        group_id="group",
        owner_id="owner",
        as_of_ts=cursor,
    )
    relations = {r.id: r for r in result.snapshot.relations}
    authored, automatic, masked = (
        relations[k] for k in ("authored", "automatic", "masked")
    )
    assert (authored.statement, authored.asserted_by, authored.tags) == expected
    assert (automatic.statement, automatic.asserted_by, automatic.tags) == (
        "当前陈述",
        "当前证人",
        ["当前标签"],
    )
    assert (masked.statement, masked.asserted_by, masked.tags) == (None, None, [])
    assert authored.modality == "denied"
    assert authored.independent_origin_count == 1
    assert authored.best_source_tier == 1
    original = next(r for r in snapshot.relations if r.id == authored.id)
    assert original.statement == "未来陈述"
    assert original.independent_origin_count == 1
    assert (authored.verification_state, authored.confidence) == (
        original.verification_state,
        original.confidence,
    )
    assert result.snapshot._evidence_chains["authored"] == {
        "a1": "a2",
        "a2": "a2",
        "b1": "b1",
        "denial": "denial",
    }
    assert "blocked" in result.excerpts
    assert not {"deleted", "bridge"}.intersection(result.excerpts)
    assert not result.missing_focus(
        AgentViewHint(
            selected_ids=["z", "check"],
            as_of_ts=cursor,
            open_detail={"kind": "review", "id": "check"},
        )
    )
    assert result.missing_focus(
        AgentViewHint(
            selected_ids=[],
            as_of_ts=cursor,
            open_detail={"kind": "source", "id": "check"},
        )
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("irregular", [False, True])
async def test_timeline_batches_only_contiguous_chunks_and_checks_each_index(
    neutral, irregular
):
    raw = neutral.reads
    prior = raw.evidence["r1"][0]
    wanted = range(100) if not irregular else (0, 1, 2, 5, 6, 12, 13)

    def quote(i):
        return f"断言 {i}。"

    raw.evidence["r1"] = [
        prior.model_copy(
            update={
                "id": str(i),
                "chunk_index": i,
                "excerpt": quote(i),
                "chunk": ChunkSpan(index=i, start=0, end=len(quote(i))),
            }
        )
        for i in wanted
    ]
    raw.snapshot = raw.snapshot.model_copy(
        update={
            "relations": [
                raw.snapshot.relations[0].model_copy(
                    update={"evidence_count": len(wanted)}
                )
            ]
        }
    )

    async def read_chunks(*, start_chunk_index, limit, **_):
        i = start_chunk_index
        if irregular and i == 0 and limit == 3:
            return [
                AgentSourceChunk(j, quote(j) if j != 5 else "来自错误页面")
                for j in (2, 3, 0, 5)
            ]
        if irregular and i == 5 and limit == 2:
            return [
                AgentSourceChunk(5, quote(5)),
                AgentSourceChunk(6, quote(6), source_start=99),
            ]
        if irregular and i == 12 and limit == 2:
            return [AgentSourceChunk(j, quote(j)) for j in (12, 13, 13)]
        return [AgentSourceChunk(j, quote(j)) for j in range(i, i + limit)]

    raw.read_source_chunks = AsyncMock(side_effect=read_chunks)
    result = await project_material_reads(
        raw,
        raw.snapshot,
        case_id=neutral.case_id,
        group_id=neutral.group_id,
        owner_id=neutral.owner_id,
        as_of_ts=neutral.reference_ts,
    )
    assert set(result.excerpts) == {
        str(i) for i in ((0, 2, 5, 12) if irregular else wanted)
    }
    assert result.omitted is irregular
    assert [
        (call.kwargs["start_chunk_index"], call.kwargs["limit"])
        for call in raw.read_source_chunks.await_args_list
    ] == (
        [(0, 3), (5, 2), (12, 2)]
        if irregular
        else [*((i, 8) for i in range(0, 96, 8)), (96, 4)]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("candidate", [False, True])
async def test_timeline_tools_share_full_passages_and_keep_record_attribution(
    neutral, candidate, monkeypatch
):
    raw = neutral.reads
    base = raw.snapshot
    cursor = neutral.reference_ts
    prior = raw.evidence["r1"][0]
    excerpt = "设备𠮷已交付。" + "验收记录" * 160
    prefix = "无关联的独立未来断言。"
    later = "只在未来觅得"
    body = prefix + excerpt + later
    other_excerpt = "设备𠮷已交付。"
    span = ChunkSpan(index=0, start=42, end=42 + len(body))
    prior = prior.model_copy(
        update={
            "excerpt": excerpt,
            "statement": "交付记录",
            "asserted_by": "记录员",
            "valid_at_ts": cursor,
            "reference_time_ts": cursor + 99_999,
            "chunk": span,
        }
    )
    future = prior.model_copy(
        update={
            "id": "future-evidence",
            "excerpt": later,
            "statement": later,
            "asserted_by": "未来证人",
            "auto_tags": [later],
            "valid_at_ts": cursor + 1,
        }
    )
    related = prior.model_copy(update={"id": "overlap", "excerpt": other_excerpt})
    duplicate = prior.model_copy(
        update={
            "id": "same-origin",
            "source_id": "s-duplicate",
            "reliability_tier": 3,
            "chunk": ChunkSpan(index=0, start=0, end=len(excerpt)),
        }
    )
    raw.evidence["r1"] = [prior, future, related, duplicate]
    raw.chunks[prior.source_id] = [AgentSourceChunk(0, body, source_start=42)]
    raw.chunks[duplicate.source_id] = [AgentSourceChunk(0, excerpt)]
    manual = base.relations[0].model_copy(
        update={
            "id": "manual",
            "origin": "manual",
            "statement": "仅分析师记录",
            "evidence_count": 0,
            "evidences": [],
            "display_valid_at_ts": cursor,
            "analyst_record": AnalystRecord(
                id="manual-record",
                statement="仅分析师记录",
                modality="stated",
                created_at_ts=cursor + 500,
            ),
        }
    )
    corrected = base.entities[-1].model_copy(
        update={"first_seen_ts": cursor + 1, "first_seen_override_ts": cursor}
    )
    raw.snapshot = base.model_copy(
        update={
            "sources": [
                source.model_copy(update={"reference_time_ts": cursor + 999_999})
                if source.id == prior.source_id
                else source
                for source in base.sources
            ],
            "entities": [*base.entities[:-1], corrected],
            "relations": [
                base.relations[0].model_copy(
                    update={
                        "statement": later,
                        "asserted_by": "未来证人",
                        "tags": [later],
                        "evidence_count": 4,
                        "display_valid_at_ts": cursor,
                        "invalid_at_ts": cursor + 20,
                    }
                ),
                *base.relations[1:],
                manual,
            ],
        }
    )
    raw.read_source_chunks = AsyncMock(wraps=raw.read_source_chunks)
    raw.read_relations_evidence_batch = AsyncMock(
        wraps=raw.read_relations_evidence_batch
    )
    scope = {
        "case_id": neutral.case_id,
        "group_id": neutral.group_id,
        "owner_id": neutral.owner_id,
    }
    projected = await project_material_reads(
        raw, raw.snapshot, **scope, as_of_ts=cursor
    )
    assert projected.snapshot._evidence_chains["r1"] == {
        ev.id: prior.id for ev in (prior, related, duplicate)
    }
    assert raw.read_relations_evidence_batch.await_args.kwargs["relation_ids"] == [
        "r1",
        "r2",
        "r-history",
    ]
    assert {
        call.kwargs["source_id"] for call in raw.read_source_chunks.await_args_list
    } == {
        "s1",
        "s2",
        "s-duplicate",
        "s-fallback",
    }
    assert not projected.missing_focus(
        AgentViewHint(selected_ids=["manual", corrected.id], as_of_ts=cursor)
    )
    assert projected.missing_focus(
        AgentViewHint(selected_ids=["r-future"], as_of_ts=cursor)
    )

    ctx = replace(neutral, reads=projected, reference_ts=cursor - 1)
    flags = {"include_hidden": True}
    got = await GetTool().run(
        ctx, {"ids": ["r1", "r-future", "r-hidden", "manual"], **flags}
    )
    rows = {row["id"]: row for row in got.payload["items"]}
    assert set(rows) == {"r1", "manual", "r-hidden"}
    hidden_default = await GetTool().run(
        ctx, {"ids": ["r-hidden"], "include_hidden": False}
    )
    assert hidden_default.payload["items"] == []
    assert hidden_default.excluded_hidden_count > 0
    assert rows["r1"]["statement"] == "交付记录"
    assert rows["r1"]["asserted_by"] == "记录员"
    assert rows["r1"]["temporal_status"] == "active"
    assert rows["r1"]["invalid_at_ts"] == cursor + 20
    assert rows["manual"]["origin"] == "manual"

    ev_result = await ReadEvidenceTool().run(ctx, {"relation_id": "r1"})
    assert [item["excerpt"] for item in ev_result.payload["items"]] == [excerpt]
    assert ev_result.payload["items"][0]["event_start_ts"] == cursor
    assert ev_result.payload["items"][0]["modality"] == prior.modality
    binding = ev_result.issued_tags[0]
    start = len(prefix)
    end = start + len(excerpt)
    assert binding.char_range == (start, end)
    assert projected.allows_source_range(prior.source_id, 0, start, end)
    assert not projected.allows_source_range(prior.source_id, 0, start + 1, end)
    assert projected.allows_source_tag(binding, ev_result.quotes[binding.tag])
    assert not projected.allows_source_tag(
        binding.model_copy(update={"char_range": (start, end - 1)})
    )

    find = SearchTool(retrieval_candidate=candidate)
    found = await find.run(ctx, {"query": "验收记录", "kinds": ["text"]})
    assert found.payload["items"][0]["line"] == excerpt
    for term in ("独立未来断言", later):
        absent = await find.run(
            ctx, {"query": term, "kinds": ["text", "relation"], **flags}
        )
        assert absent.payload["items"] == []

    reader = ReadSourceTool()
    source_args = {"source_id": prior.source_id}
    page = await reader.run(ctx, source_args)
    assert page.payload["text"] == other_excerpt
    following = await reader.run(
        ctx, source_args | {"cursor": page.payload["next_cursor"]}
    )
    assert following.payload["text"] == excerpt
    assert following.payload["next_cursor"] == ""
    assert following.issued_tags[0].char_range == (start, end)
    assert (await reader.run(ctx, {"source_id": "s-long"})).payload[
        "status"
    ] == "not_found"

    listed = await ListRelationsTool().run(
        ctx, {"include_history": True, "include_future": True, **flags}
    )
    statuses = {item["id"]: item["temporal_status"] for item in listed.payload["items"]}
    assert statuses == {
        "r1": "active",
        "r2": "active",
        "r-history": "expired",
        "manual": "active",
        "r-hidden": "active",
        "r-secret": "expired",
    }
    assert rows["r1"]["modality"] == next(
        row["modality"] for row in listed.payload["items"] if row["id"] == "r1"
    )
    overview = await CaseOverviewTool().run(ctx, flags)
    assert sum(overview.payload["relation_counts"].values()) == 6

    monkeypatch.setattr("app.agent.tools._common.RESULT_TOKENS", 600)
    oversized = await reader.run(
        ctx, source_args | {"cursor": page.payload["next_cursor"]}
    )
    assert oversized.payload["status"] == "text_unavailable"
    assert not oversized.issued_tags


@pytest.mark.asyncio
async def test_official_projection_quotes_committed_material(official):
    official, _, _ = official
    raw = official.reads
    scope = {
        "case_id": official.case_id,
        "group_id": official.group_id,
        "owner_id": official.owner_id,
    }
    snapshot = await raw.get_snapshot(**scope)
    cursor = max(rel.display_valid_at_ts for rel in snapshot.relations)
    projection = await project_material_reads(raw, snapshot, **scope, as_of_ts=cursor)
    assert projection.excerpts
    ev, start, end = next(iter(projection.excerpts.values()))
    args = dict(
        **scope,
        source_id=ev.source_id,
        snapshot_version=snapshot.version,
        start_chunk_index=ev.chunk_index,
    )
    chunk = (await raw.read_source_chunks(**args, limit=1))[0]
    assert chunk.text[start:end] == ev.excerpt


@pytest.mark.asyncio
async def test_timeline_unlocated_evidence_counts_without_exposing_text(neutral):
    reads = neutral.reads
    relation = reads.snapshot.relations[0]
    original = reads.evidence[relation.id][0]
    unlocated = original.model_copy(
        update={"id": "unlocated", "located": "none", "excerpt": "不得暴露的文字"}
    )
    duplicate = original.model_copy(update={"id": "ambiguous", "excerpt": "重复"})
    reads.evidence[relation.id] = [unlocated, duplicate]
    reads.chunks[original.source_id] = [AgentSourceChunk(0, "重复、重复")]
    entity = reads.snapshot.entities[0].model_copy(update={"summary": "保留摘要"})
    reads.snapshot = reads.snapshot.model_copy(
        update={
            "entities": [entity, *reads.snapshot.entities[1:]],
            "relations": [
                relation.model_copy(update={"evidence_count": 2}),
                *reads.snapshot.relations[1:],
            ],
        }
    )
    projected = await project_material_reads(
        reads,
        reads.snapshot,
        case_id=neutral.case_id,
        group_id=neutral.group_id,
        owner_id=neutral.owner_id,
        as_of_ts=neutral.reference_ts,
    )
    item = next(r for r in projected.snapshot.relations if r.id == relation.id)
    assert item.evidence_count == 2
    assert item.independent_origin_count == 1
    assert (
        "unlocated" not in projected.excerpts and "ambiguous" not in projected.excerpts
    )
    assert (
        next(e for e in projected.snapshot.entities if e.id == entity.id).summary
        == "保留摘要"
    )
