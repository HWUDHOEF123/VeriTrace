"""Read-tool behavior and timing over live-shaped and bundled data [F6][05][09]."""

import json
from dataclasses import replace
from statistics import quantiles
from time import perf_counter
from unittest.mock import AsyncMock

import pytest

from app.agent.dossier import build_dossier
from app.agent.ledger import SessionLedger
from app.agent.schemas import AgentViewHint
from app.agent.tools._common import (
    NO_RESULTS,
    RESULT_TOKENS,
    estimate_tokens,
    format_case_time,
    json_text,
)
from app.agent.tools.base import AgentSourceChunk, ToolError, ToolResult
from app.agent.tools.registry import build_tools, tool_by_name
from app.agent.tools.specs import READ_TOOL_SPECS, tool_specs_for
from app.agent.tree import STORED_NODE
from app.api.v2_fixture import V2FixtureRepository
from app.config import REPO_DIR
from app.errors import AppError
from tests import agent_read_fixtures
from tests.agent_read_fixtures import (
    _AT,
    _CALLS,
    _CONTRACTS,
    _SAMPLE_DIR,
    Ledger,
    _entity,
)
from tests.fakes.agent import GOLDEN
from tests.test_agent_dossier import timeline_context
from tests.test_v2_snapshot import evidence, graph, relation, source

neutral = agent_read_fixtures.neutral
official = agent_read_fixtures.official


@pytest.mark.asyncio
async def test_small_lookup_returns_only_visible_write_handles(neutral):
    from app.agent.calls import Call
    from app.agent.tools.lookup import LookupTool

    tool = LookupTool()
    result = await tool.run(neutral, {"query": "停机", "kinds": []})
    items = result.payload["items"]
    assert {item["kind"] for item in items} == {"entity", "relation", "review"}
    assert all(set(item) == {"kind", "handle", "name"} for item in items)
    assert all(" → " in item["name"] for item in items if item["kind"] == "relation")
    assert all("隐藏" not in item["name"] for item in items)
    assert result.excluded_hidden_count > 0
    assert not result.issued_tags and not result.quotes and not result.source_ids
    assert (await tool.run(neutral, {"query": "停机"})).payload == result.payload
    review = next(i["handle"] for i in items if i["kind"] == "review")
    call = Call("call", "act", {"args": {"review_id": review, "note": review}}, None)
    assert tool.resolve(call).args["args"] == {"review_id": "rv1", "note": review}
    wrong_kind = Call("call", "act", {"args": {"relation_id": review}}, None)
    assert tool.resolve(wrong_kind).error.code == "invalid_arguments"
    assert LookupTool().resolve(call).error.code == "invalid_arguments"

    neutral.reads.snapshot.entities.extend(
        _entity(f"new-{i}", "近似对象") for i in range(15)
    )
    limited = await tool.run(neutral, {"query": "近似对象", "kinds": ["entity"]})
    assert len(limited.payload["items"]) == 10


@pytest.mark.asyncio
async def test_fulltext_support_tracks_actual_overlap_in_all_three_tools(neutral):
    reads = neutral.reads
    snapshot = reads.snapshot
    text = "前文" * 310 + "甲乙丙丁戊。另句。重复。重复。"
    reads.chunks["s1"] = [AgentSourceChunk(0, text)]
    reads.read_source_chunks = AsyncMock(wraps=reads.read_source_chunks)
    _, loaded = await build_dossier(
        snapshot,
        neutral,
        "",
        AgentViewHint(selected_ids=[], as_of_ts=_AT),
        20_000,
        6000,
    )
    tag = next(
        b.tag
        for b in loaded.issued_tags
        if b.tag.startswith("S") and b.source_id == "s1"
    )
    calls = reads.read_source_chunks.await_count
    ev = reads.evidence["r1"][0]
    for rel, quote in zip(
        snapshot.relations[:3], ("甲乙丙", "丙丁戊", "另句。"), strict=True
    ):
        rel.evidences = [ev.model_copy(update={"excerpt": quote, "id": rel.id})]
        rel.evidence_count = 1
    for name, args in (
        ("list_relations", {}),
        ("get", {"ids": ["r1", "r2", "r-history", "rv1"]}),
        ("list_reviews", {}),
    ):
        result = await _run(neutral, name, **args)
        assert result.summary_zh.startswith(
            "标记相同 shared_quote 的关系出自同一句原话，不构成相互独立的支持"
        )
        assert result.source_ids == ["s1"]
        assert all(t.tag.startswith("R") for t in result.issued_tags)
        rows = [
            member
            for item in result.payload["items"]
            for member in item.get("members", [item])
        ]
        for row in rows:
            assert row["support"] == [tag]
            if row["id"] == "r-history":
                assert "shared_quote" not in row
            else:
                assert row["shared_quote"] == 1
    snapshot.relations[1].evidences[0].excerpt = "重复。"
    result = await _run(neutral, "list_reviews")
    first, second = result.payload["items"][0]["members"]
    assert first["support"] == [tag] and second["support"] == []
    assert "shared_quote" not in first and "shared_quote" not in second
    assert reads.read_source_chunks.await_count == calls


@pytest.mark.asyncio
async def test_support_excludes_siblings_stale_versions_and_unissued_chunks(neutral):
    nodes = [
        STORED_NODE.validate_json(json_text(node))
        for node in GOLDEN["turn_1"]["stored_nodes"]
    ]
    active = [
        node for node in nodes if node.kind == "step" and node.payload.quotes.get("S1")
    ]
    reads = neutral.reads
    reads.read_source_chunks = AsyncMock(
        side_effect=AssertionError("unexpected chunk read")
    )
    for path, wanted in (([], []), (active, ["S1"])):
        ctx = replace(neutral, ledger=SessionLedger(nodes, path))
        result = await _run(ctx, "list_reviews")
        a, b = result.payload["items"][0]["members"]
        assert (a["support"], b["support"]) == (wanted, [])
        assert result.source_ids == (["s1"] if wanted else [])
        reads.read_source_chunks.assert_not_awaited()
    reads.snapshot.version += 1
    result = await _run(ctx, "get", ids=["r1"])
    assert result.payload["items"][0]["support"] == [] and result.source_ids == []
    reads.read_source_chunks.assert_not_awaited()


@pytest.mark.asyncio
async def test_single_relation_with_many_exact_tags_advances_page(neutral):
    neutral.reads.snapshot.relations = neutral.reads.snapshot.relations[:2]
    rel = neutral.reads.snapshot.relations[0]
    evidence = neutral.reads.evidence["r1"][0]
    rel.evidences = [evidence]
    rel.evidence_count = 1
    text = evidence.excerpt + "尾" * 2400
    for end in range(len(evidence.excerpt), len(text) + 1):
        neutral.ledger.issue_source(
            "s1",
            chunk_index=0,
            char_range=(0, end),
            version=7,
            quote=text[:end],
            full_chunk=end == len(text),
        )
    page = await _run(neutral, "list_relations", limit=1)
    row = page.payload["items"][0]
    assert row["id"] == rel.id and row["support_omitted"] > 0
    assert len(row["support"]) + row["support_omitted"] == 2401
    assert page.payload["next_cursor"] and page.source_ids == ["s1"]


@pytest.mark.asyncio
async def test_truncated_support_and_empty_rows_add_no_source_dependency(neutral):
    reads = neutral.reads
    await build_dossier(
        reads.snapshot,
        neutral,
        "",
        AgentViewHint(selected_ids=[], as_of_ts=_AT),
        20_000,
        6000,
    )
    template = reads.snapshot.relations[0]
    rows = []
    for i in range(8):
        evidence = reads.evidence["r2" if i == 7 else "r1"][0]
        rows.append(
            template.model_copy(
                update={
                    "id": f"r{i}",
                    "evidences": [evidence] if i else [],
                    "evidence_count": int(bool(i)),
                    "statement": "长" * 1000,
                }
            )
        )
    reads.snapshot.relations = rows
    reads.read_source_chunks = AsyncMock(
        side_effect=AssertionError("unexpected chunk read")
    )
    first = await _run(neutral, "list_relations")
    assert first.payload["items"][0]["support"] == []
    assert first.source_ids == ["s1"]
    assert first.payload["next_cursor"] and len(first.payload["items"]) < len(rows)
    assert len(first.issued_tags) == len(first.payload["items"])
    page = first
    while page.payload["next_cursor"]:
        page = await _run(neutral, "list_relations", cursor=page.payload["next_cursor"])
    assert page.payload["items"][-1]["id"] == "r7" and "s2" in page.source_ids
    reads.read_source_chunks.assert_not_awaited()


async def _run(ctx, name, **args) -> ToolResult:
    tool = tool_by_name(build_tools(writable=ctx.writable), name)
    assert tool is not None
    result = await tool.run(ctx, {"include_hidden": False, **args})
    assert isinstance(result, ToolResult), result
    assert result.summary_zh
    visible = result.payload | {
        "summary_zh": result.summary_zh,
        "version": result.version,
        "excluded_hidden_count": result.excluded_hidden_count,
    }
    assert estimate_tokens(json_text(visible)) <= RESULT_TOKENS
    return result


@pytest.mark.asyncio
@pytest.mark.parametrize("data", ["neutral", "official"])
@pytest.mark.parametrize("name", [spec.name for spec in READ_TOOL_SPECS])
async def test_seven_tools_run_in_both_case_backends(request, data, name):
    item = request.getfixturevalue(data)
    ctx, snapshot = item[:2] if data == "official" else (item, item.reads.snapshot)
    relation = next(row for row in snapshot.relations if row.evidence_count)
    source = snapshot.sources[0]
    args = {
        "case_overview": {},
        "search": {"query": snapshot.entities[0].name, "kinds": ["entity"]},
        "get": {
            "ids": [
                snapshot.entities[0].id,
                relation.id,
                source.id,
                snapshot.reviews[0].id,
            ]
        },
        "list_relations": {},
        "read_evidence": {"relation_id": relation.id},
        "read_source": {"source_id": source.id},
        "list_reviews": {},
        "find_path": {
            "from_entity_id": snapshot.entities[0].id,
            "to_entity_id": snapshot.entities[0].id,
        },
    }
    result = await _run(ctx, name, **args[name])
    assert result.version == snapshot.version
    assert result.excluded_hidden_count >= 0
    if name == "case_overview":
        from app.agent.tools._common import Scope
        from app.snapshot.timeline import build_timeline_summary

        scope = Scope(snapshot, False)
        expected = (
            build_timeline_summary(
                [
                    row
                    for row in snapshot.entities
                    if row.id not in scope.hidden_entities
                ],
                [
                    row
                    for row in snapshot.relations
                    if row.id not in scope.hidden_relations
                ],
                snapshot.sources,
                snapshot.case.timezone,
            )
            if scope.hidden_entities or scope.hidden_relations
            else snapshot.timeline
        )
        timeline = result.payload["timeline"]
        assert set(timeline) == {"min_ts", "min", "max_ts", "max", "milestones"}
        assert timeline["min_ts"] == expected.min_ts
        assert timeline["max_ts"] == expected.max_ts
        assert [row["ts"] for row in timeline["milestones"]] == [
            row.ts for row in expected.milestones[:12]
        ]
    elif name == "read_source":
        assert (
            result.payload["text"]
            and result.issued_tags[0].tag == result.payload["tag"]
        )
    elif name == "find_path":
        assert result.payload["found"] and len(result.payload["entity_ids"]) == 1
    else:
        assert result.payload["items"]


def _shape(actual, expected):
    assert type(actual) is type(expected)
    if isinstance(expected, dict):
        assert actual.keys() == expected.keys()
        for key in expected:
            _shape(actual[key], expected[key])
    elif isinstance(expected, list):
        for value, golden in zip(actual, expected, strict=True):
            _shape(value, golden)


@pytest.mark.asyncio
async def test_tool_golden_payload_shapes_and_tag_reuse(neutral):
    first_evidence = await _run(neutral, "read_evidence", relation_id="r1")
    assert first_evidence.issued_tags[0].tag == "S1"
    assert all(
        row["title"] in first_evidence.summary_zh
        for row in first_evidence.payload["items"]
    )
    for name in ("search", "list_relations", "read_evidence"):
        example = _CALLS[name]
        result = await _run(neutral, name, **example["arguments"])
        expected = example["result"]
        if name == "list_relations":
            items = [
                row | {"support": ["S1"] if row["id"] == "r1" else []}
                for row in expected["payload"]["items"]
            ]
            expected = expected | {
                "payload": expected["payload"] | {"items": items},
                "source_ids": ["s1"],
            }
        _shape(result.model_dump(mode="json"), expected)
        assert (
            result.issued_tags
            == (await _run(neutral, name, **example["arguments"])).issued_tags
        )
        if name in {"search", "list_relations"}:
            assert [tag.tag for tag in result.issued_tags] == ["R1", "R2"]
        else:
            assert result.source_ids == ["s2"]
            assert result.quotes["S2"] == result.payload["items"][0]["excerpt"]

    dedup = await _run(neutral, "read_evidence", relation_id="r1")
    assert dedup.payload["omitted_count"] == 1
    assert dedup.source_ids == ["s1"]
    assert dedup.issued_tags[0].char_range == (0, len(dedup.quotes["S1"]))
    assert dedup.issued_tags[0].evidence_id == "ev1"
    assert dedup.payload["items"][0]["speaker"] == "青岑运维组"


@pytest.mark.asyncio
async def test_timeline_read_evidence_uses_projected_chains_and_actual_attribution():
    sources = [
        source(key).model_copy(update={"speaker": "材料提供方"})
        for key in ("a", "b", "c")
    ]
    texts = {"a": "值班员否认断电。", "b": "值班员否认断电。", "c": "电表附记。"}
    rows = [
        evidence(
            key,
            "r",
            source_id=key,
            origin_key=key,
            excerpt=quote,
            asserted_by="值班员" if key != "c" else None,
        )
        for key, quote in texts.items()
    ]
    ctx = await timeline_context(
        graph(sources=sources, relations=[relation("r")], evidences=rows), texts
    )
    ctx.reads.snapshot._evidence_chains = {"r": {"a": "a", "b": "a"}}
    result = await _run(ctx, "read_evidence", relation_id="r")
    assert result.payload["omitted_count"] == 1
    assert [
        (row["evidence_id"], row["speaker"], row["excerpt"])
        for row in result.payload["items"]
    ] == [("a", "值班员", texts["a"]), ("c", None, texts["c"])]
    for tag in result.issued_tags:
        assert texts[tag.source_id][slice(*tag.char_range)] == result.quotes[tag.tag]


@pytest.mark.asyncio
async def test_hidden_filter_across_tools_and_review_references(neutral):
    total = await _run(neutral, "case_overview")
    assert total.excluded_hidden_count == 4
    assert total.payload["open_review_counts"] == {
        "conflict": 1,
        "timeline_proposal": 0,
        "material_conflict": 1,
    }
    details = await _run(
        neutral, "get", ids=["e-hidden", "r-hidden", "r-secret", "rv-hidden", "e-merge"]
    )
    assert details.excluded_hidden_count == 4
    assert [row["id"] for row in details.payload["items"]] == ["e-stop"]
    assert details.payload["items"][0]["merged_members"][0]["id"] == "e-merge"
    source = (await _run(neutral, "get", ids=["s1"])).payload["items"][0]
    assert (source["relation_count"], source["evidence_count"]) == (1, 1)
    assert (await _run(neutral, "list_reviews")).excluded_hidden_count == 1
    assert (await _run(neutral, "list_relations")).excluded_hidden_count == 2
    assert (
        await _run(neutral, "search", query="停机", kinds=["relation"])
    ).excluded_hidden_count == 2
    evidence = await _run(neutral, "read_evidence", relation_id="r-hidden")
    assert evidence.excluded_hidden_count == 1 and not evidence.issued_tags
    assert (await _run(neutral, "list_reviews", include_hidden=True)).payload[
        "total"
    ] == 2


@pytest.mark.asyncio
async def test_overview_does_not_expose_hidden_timeline(neutral):
    from app.snapshot.timeline import build_timeline_summary

    snapshot = neutral.reads.snapshot
    hidden = next(row for row in snapshot.relations if row.hidden)
    hidden.display_valid_at_ts = 4000000000000
    snapshot.timeline = build_timeline_summary(
        snapshot.entities, snapshot.relations, snapshot.sources, snapshot.case.timezone
    )
    snapshot.timeline.max_ts = hidden.display_valid_at_ts
    visible = await _run(neutral, "case_overview")
    assert visible.payload["timeline"]["max_ts"] < hidden.display_valid_at_ts
    assert all(
        hidden.id not in item["relation_ids"]
        for item in visible.payload["timeline"]["milestones"]
    )
    included = await _run(neutral, "case_overview", include_hidden=True)
    assert included.payload["timeline"]["max_ts"] >= hidden.display_valid_at_ts


@pytest.mark.asyncio
async def test_relation_filters_facets_half_open_window_and_snapshot_cursor(neutral):
    args = {"entity_ids": ["e-merge"], "limit": 1}
    first = await _run(neutral, "list_relations", **args)
    assert first.payload["total"] == 2
    assert (
        first.payload["facets"]
        == _CALLS["list_relations"]["result"]["payload"]["facets"]
    )
    assert estimate_tokens(json_text(first.payload["facets"])) <= 150
    assert first.payload["items"][0]["id"] == "r1"
    cursor = first.payload["next_cursor"]
    second = await _run(neutral, "list_relations", cursor=cursor, **args)
    assert [row["id"] for row in second.payload["items"]] == ["r2"]
    assert "facets" not in second.payload
    tool = tool_by_name(build_tools(writable=True), "list_relations")
    assert isinstance(
        await tool.run(neutral, args | {"cursor": cursor, "order": "strength"}),
        ToolError,
    )
    neutral.reads.snapshot = neutral.reads.snapshot.model_copy(update={"version": 8})
    drift = await _run(neutral, "list_relations", cursor=cursor, **args)
    assert drift.payload["items"][0]["id"] == "r1"
    assert "图谱已从 v7 更新到 v8" in drift.summary_zh
    assert drift.payload["cursor_restarted_from_version"] == 7
    assert drift.issued_tags == first.issued_tags

    time_rows = await _run(neutral, "list_relations", include_future=True)
    rows = {row["id"]: row for row in time_rows.payload["items"]}
    assert rows["r-future"]["temporal_status"] == "future"
    assert rows["r-history"]["temporal_status"] == "expired"
    assert (
        rows["r-history"]["display_valid_at"] == "≈ 2026-07-14 09:00（起点为导入时间）"
    )
    window = await _run(
        neutral, "list_relations", window={"start": _AT, "end": _AT + 1}
    )
    assert {row["id"] for row in window.payload["items"]} == {"r1", "r2"}
    sources = await _run(neutral, "list_relations", source_ids=["s-duplicate"])
    assert [row["id"] for row in sources.payload["items"]] == ["r1"]
    assert not sources.source_ids
    neutral.reads.snapshot.relations[0].version += 1
    changed = await _run(neutral, "list_relations", **args)
    assert changed.issued_tags[0].tag != first.issued_tags[0].tag


@pytest.mark.asyncio
async def test_search_single_hanzi_merged_alias_nfkc_and_original_line(neutral):
    for alias in ("停", "aBc", "旧名"):
        found = await _run(neutral, "search", query=alias, kinds=["entity"])
        assert found.payload["items"][0]["id"] == "e-stop"
    found = await _run(neutral, "search", query="ＡＢＣ　停", kinds=["entity"])
    assert found.payload["items"][0]["id"] == "e-stop"
    none = await _run(neutral, "search", query="xyz不存在", kinds=[])
    assert none.payload["items"] == [] and none.summary_zh == NO_RESULTS
    text = await _run(neutral, "search", query="上游供电波动", kinds=["text"])
    assert text.source_ids == ["s1", "s2"]
    row = text.payload["items"][0]
    assert "上游供电波动" in row["line"]
    assert text.quotes[row["tag"]] == row["line"]


@pytest.mark.asyncio
async def test_source_page_offset_version_and_image_description(neutral):
    first = await _run(neutral, "read_source", source_id="s-long")
    assert first.source_ids == ["s-long"]
    assert first.payload["char_end"] == 3000
    assert len(first.quotes[first.payload["tag"]]) == 600
    assert first.payload["title"] in first.summary_zh
    second = await _run(
        neutral, "read_source", source_id="s-long", cursor=first.payload["next_cursor"]
    )
    assert second.payload["char_start"] == 3000
    assert second.payload["text"] == "文本" * 800
    third = await _run(
        neutral, "read_source", source_id="s-long", cursor=second.payload["next_cursor"]
    )
    assert third.payload["chunk_index"] == 1
    assert third.payload["next_cursor"] == ""
    neutral.reads.snapshot = neutral.reads.snapshot.model_copy(update={"version": 8})
    drift = await _run(
        neutral, "read_source", source_id="s-long", cursor=first.payload["next_cursor"]
    )
    assert "图谱已从 v7 更新到 v8" in drift.summary_zh
    assert drift.payload["cursor_restarted_from_version"] == 7
    assert first.payload["tag"] != drift.payload["tag"]
    image = await _run(neutral, "read_source", source_id="s-image")
    assert image.payload["text"].endswith("画面描述。")
    missing = await _run(neutral, "read_source", source_id="s-empty-image")
    assert missing.payload["status"] == "no_text_chunks"
    assert not missing.source_ids


@pytest.mark.parametrize(
    ("directory", "case_id", "expected_count"),
    [("nvidia", "scenario-a-nvidia", 67), ("lk99", "scenario-b-lk99", 38)],
)
def test_all_official_evidence_offsets_match_rebuilt_chunks(
    directory, case_id, expected_count
):
    repo = V2FixtureRepository(case_ids=(case_id,))
    snapshot = repo.get_snapshot(case_id)
    evidence = json.loads(
        (REPO_DIR / "fixtures" / directory / "evidence.json").read_text()
    )
    total = 0
    for response in evidence.values():
        for detail in response["evidences"]:
            chunks = repo.read_source_chunks(
                snapshot.case.id, detail["source_id"], snapshot_version=snapshot.version
            )
            index = detail["chunk_index"]
            chunk = chunks[index]
            assert {
                "index": index,
                "start": chunk.char_start,
                "end": chunk.char_end,
            } == detail["chunk"]
            assert chunk.index == index
            assert detail["excerpt"] in chunk.text, detail["id"]
            total += 1
    assert total == expected_count


@pytest.mark.asyncio
async def test_official_reads_require_case_scope_and_version(official):
    ctx, snapshot, _ = official
    with pytest.raises(AppError) as denied:
        await ctx.reads.get_snapshot(
            ctx.case_id, group_id="wrong", owner_id=ctx.owner_id
        )
    assert denied.value.code == "not_found"
    with pytest.raises(AppError) as error:
        await ctx.reads.read_source_chunks(
            case_id=ctx.case_id,
            group_id=ctx.group_id,
            owner_id=ctx.owner_id,
            source_id=snapshot.sources[0].id,
            snapshot_version=snapshot.version + 1,
        )
    assert error.value.code == "stale_version"


@pytest.mark.asyncio
async def test_official_agent_snapshot_has_private_chains_without_mutating_fixture(
    official,
):
    ctx, original, repo = official
    snapshot = await ctx.reads.get_snapshot(
        ctx.case_id, group_id=ctx.group_id, owner_id=ctx.owner_id
    )
    assert snapshot.model_dump(mode="json") == original.model_dump(mode="json")
    assert snapshot._evidence_chains
    assert snapshot._rule_1a_sources is None
    assert not repo.get_snapshot(ctx.case_id)._evidence_chains
    for relation_id, members in snapshot._evidence_chains.items():
        evidence_ids = {
            item.id
            for item in repo.get_relation_evidence(ctx.case_id, relation_id).evidences
        }
        assert set(members) <= evidence_ids
        assert set(members.values()) <= evidence_ids


@pytest.mark.parametrize(
    "vector", json.loads((_CONTRACTS / "time-display-vectors.json").read_text())
)
def test_agent_tool_time_matches_shared_display_vectors(vector):
    assert format_case_time(
        vector["ts"],
        vector["timezone"],
        inferred=vector["inferred"],
        fallback_reference_start=vector["fallbackReferenceStart"],
    ) == vector.get("agentExpected", vector["expected"])


def test_tools_are_domain_agnostic_and_registered_in_schema_order():
    assert [tool.spec for tool in build_tools(writable=False)] == list(READ_TOOL_SPECS)
    assert [tool.spec for tool in build_tools(writable=True)] == list(
        tool_specs_for(True)
    )
    for writable in (False, True):
        assert [t.spec for t in build_tools(writable=writable, small=True)] == list(
            tool_specs_for(writable, small=True)
        )
    for path in (REPO_DIR / "backend/app/agent/tools").glob("*.py"):
        content = path.read_text().casefold()
        assert _SAMPLE_DIR.name not in content
        assert "英伟达" not in content


@pytest.mark.asyncio
async def test_large_snapshot_result_budget_and_read_performance(neutral):
    snapshot = neutral.reads.snapshot
    snapshot.entities.extend(
        _entity(f"e-{i}", f"设备 {i}") for i in range(600 - len(snapshot.entities))
    )
    prototype = snapshot.relations[0]
    snapshot.relations.extend(
        prototype.model_copy(
            update={"id": f"r-large-{i:04}", "statement": "测试长陈述" * 220}
        )
        for i in range(2000 - len(snapshot.relations))
    )
    calls = {
        "case_overview": {},
        "search": {"query": "测试", "kinds": ["relation", "entity", "text"]},
        "get": {"ids": [f"e-{i}" for i in range(9)] + ["r1"]},
        "list_relations": {"include_future": True},
        "read_evidence": {"relation_id": "r1"},
        "read_source": {"source_id": "s-long"},
        "list_reviews": {},
    }
    for name, args in calls.items():
        start = perf_counter()
        first = await _run(replace(neutral, ledger=Ledger()), name, **args)
        cold_ms = (perf_counter() - start) * 1000
        samples = []
        for _ in range(20):
            start = perf_counter()
            await _run(neutral, name, **args)
            samples.append((perf_counter() - start) * 1000)
        p95_ms = quantiles(samples, n=100, method="inclusive")[94]
        print(f"{name}: initial={cold_ms:.2f} ms, warm p95={p95_ms:.2f} ms")
        if name != "read_source":
            assert p95_ms <= 200
        if name == "list_relations":
            assert first.payload["total"] == 1998
            assert len(first.payload["items"]) < 40
            assert first.payload["next_cursor"]
            assert len(first.issued_tags) == len(first.payload["items"])
