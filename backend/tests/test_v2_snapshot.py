"""Offline contracts for the published v2 graph, provenance and revisions."""

import asyncio
from collections import deque
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app.api.v2_service import V2CaseService
from app.errors import AppError, not_found, stale_version
from app.snapshot import v2_service
from app.snapshot.v2_builder import RawV2CaseGraph, build_v2_snapshot
from app.snapshot.v2_service import V2SnapshotService
from app.v2_schemas import CaseInfoV2, LayoutState, SnapshotV2, SourceV2

SCOPE = ("snapshot__case", "case")


def entity(entity_id, name, **fields):
    return {"uuid": entity_id, "name": name, "labels": ["Person"], **fields}


def relation(relation_id, start="a", end="z", **fields):
    return {
        "id": relation_id,
        "raw_from_entity": start,
        "raw_to_entity": end,
        "relation_type": "SOCIAL_TIE",
        "predicate": "认识",
        "origin": "extracted",
        "valid_at_ts": 100,
        "version": 1,
        **fields,
    }


def source(source_id="source", tier=1):
    return SourceV2(
        id=source_id,
        kind="document",
        title="访问纪要",
        source_type="document",
        reliability_tier=tier,
        synthetic=False,
        reference_time_ts=100,
        status="committed",
        current_chunk=1,
        chunk_count=1,
    )


def evidence(evidence_id, relation_id, **fields):
    return {
        "id": evidence_id,
        "relation_id": relation_id,
        "source_id": "source",
        "origin_key": "interview",
        "source_tier": 1,
        "chunk_index": 0,
        "episode_id": "episode",
        "raw_from_entity": "a",
        "raw_to_entity": "z",
        "statement": "两人认识。",
        "modality": "stated",
        "auto_tags": ["访谈"],
        "reference_time_ts": 100,
        "located": "auto",
        "eligible_for_rule_1a": True,
        "excerpt": "两人认识。",
        "chunk": {"index": 0, "start": 12, "end": 54},
        **fields,
    }


def review(review_id, kind, **roles):
    return {
        "id": review_id,
        "kind": kind,
        "status": "open",
        "reason": "待核实",
        "created_at_ts": 200,
        "updated_at_ts": 200,
        "version": 1,
        **roles,
    }


def graph(**fields):
    return replace(
        RawV2CaseGraph(
            case=CaseInfoV2(
                id="case",
                name="访谈记录",
                template_version="1.1.0",
                timezone="UTC",
                settings={"thinking": {}, "known_aliases": [["陈青", "小青"]]},
                read_only=False,
                is_sample=False,
                deletion_pending=False,
            ),
            version=1,
            layout=LayoutState(version=0, positions={}),
            entities=[entity("a", "陈青"), entity("z", "罗宁")],
            sources=[source()],
        ),
        **fields,
    )


def test_transitive_merge_overlay_and_reversible_split():
    merges = [
        {"member_id": "b", "parent_id": "a", "merge_id": "merge-b"},
        {"member_id": "c", "parent_id": "b", "merge_id": "merge-c"},
    ]
    raw = graph(
        entities=[
            entity("a", "Chen Qing（陈青）", name_embedding=[0.1]),
            entity("b", "青姐", aliases=["阿青"]),
            entity("c", "陈女士"),
            entity("z", "罗宁"),
        ],
        merges=merges,
        relations=[
            relation("first", "b", valid_at_ts=200, embedding=[0.1]),
            relation("second", "c", valid_at_ts=150),
        ],
        entity_overlays={
            "a": {
                "display_name": " 陈老师 ",
                "hidden": True,
                "first_seen_override_ts": 120,
            },
            "b": {"display_name": "成员改名"},
        },
        layout=LayoutState(version=1, positions={"b": {"x": 20.0, "y": 50.0}}),
    )
    merged = build_v2_snapshot(raw)
    assert SnapshotV2.model_validate_json(merged.model_dump_json()) == merged
    assert "embedding" not in merged.model_dump_json()
    root = merged.entities[0]
    assert root.id == "a"
    assert root.name == "Chen Qing（陈青）"
    assert root.aliases == sorted(
        ["Chen Qing", "陈青", "小青", "青姐", "阿青", "陈女士"]
    )
    assert root.merged_ids == ["b", "c"]
    assert [(m.id, m.name, m.type, m.merge_id) for m in root.merged_members] == [
        ("b", "青姐", "Person", "merge-b"),
        ("c", "陈女士", "Person", "merge-c"),
    ]
    assert root.display_name == "陈老师" and root.hidden
    assert root.first_seen_override_ts == root.first_seen_ts == 120
    assert merged.layout.positions["b"].x == 20.0

    split = build_v2_snapshot(replace(raw, merges=merges[1:]))
    assert build_v2_snapshot(replace(raw, merges=list(merges))) == merged
    assert (
        [(r.id, r.raw_from_entity, r.raw_to_entity) for r in split.relations]
        == [(r.id, r.raw_from_entity, r.raw_to_entity) for r in merged.relations]
        == [("first", "b", "z"), ("second", "c", "z")]
    )
    assert {(r.from_entity, r.to_entity) for r in merged.relations} == {("a", "z")}
    assert {(r.from_entity, r.to_entity) for r in split.relations} == {("b", "z")}
    split_root = next(item for item in split.entities if item.id == "b")
    assert split_root.display_name == "成员改名"
    assert split_root.first_seen_ts == 150


def test_defensive_cycle_uses_same_root_for_members_and_incoming_chain():
    raw = graph(
        entities=[entity("a", "陈青"), entity("b", "王敏"), entity("0", "李明")],
        merges=[
            {"member_id": "a", "parent_id": "b", "merge_id": "ab"},
            {"member_id": "b", "parent_id": "a", "merge_id": "ba"},
            {"member_id": "0", "parent_id": "b", "merge_id": "0b"},
        ],
        first_mention_ts={"a": 99, "0": 90},
    )
    projected = build_v2_snapshot(raw)
    assert build_v2_snapshot(replace(raw, merges=raw.merges[::-1])) == projected
    assert [(e.id, e.merged_ids, e.first_seen_ts) for e in projected.entities] == [
        ("a", ["0", "b"], 90)
    ]


def test_rule_1a_and_independent_confidence_with_analyst_precedence():
    raw = graph(
        relations=[
            relation("denied", tags_override=[]),
            relation(
                "planned", statement_override="分析员修订", asserted_by_override=None
            ),
            relation("suspected"),
            relation(
                "manual",
                origin="manual",
                verification_state="verified",
                verification_origin="manual",
            ),
            relation(
                "unsourced",
                origin="manual",
                verification_state="verified",
                verification_origin="manual",
                derived_from=[{"kind": "source", "id": "source"}],
            ),
            relation(
                "retained",
                origin="manual",
                verification_state="verified",
                verification_origin="manual",
                valid_at_ts=None,
                display_valid_at_ts=100,
                statement="已删除的原文",
                asserted_by="已删除信源的发言人",
                evidence_deleted=True,
            ),
            relation("awaiting_review"),
        ],
        evidences=[
            evidence("ed", "denied", modality="denied"),
            evidence("ep", "planned", modality="planned", asserted_by="发言人"),
            evidence("es", "suspected", modality="suspected"),
            evidence("em", "manual"),
            evidence("ea", "awaiting_review", eligible_for_rule_1a=False),
        ],
    )
    before = {item.id: item for item in build_v2_snapshot(raw).relations}
    for relation_id, state, confidence in (
        ("denied", "verified", "high"),
        ("planned", "verified", "medium"),
        ("suspected", "unverified", "medium"),
        ("awaiting_review", "unverified", "high"),
    ):
        projected = before[relation_id]
        assert (projected.verification_state, projected.confidence) == (
            state,
            confidence,
        )
    assert before["denied"].tags == []
    assert before["planned"].statement == "分析员修订"
    assert before["planned"].asserted_by is None
    assert before["planned"].tags == ["访谈"]
    assert before["unsourced"].confidence is None
    assert before["unsourced"].derived_from[0].id == "source"
    assert before["unsourced"].independent_origin_count == 0
    retained = before["retained"]
    assert retained.evidence_deleted and retained.statement is None
    assert retained.asserted_by is None
    assert retained.confidence is None and retained.evidences == []
    assert retained.valid_at_ts is None and retained.valid_at_inferred
    assert retained.display_valid_at_ts == 100

    conflict = review("c", "conflict", conflict_relation_ids=["denied", "manual"])
    conflicted = replace(raw, reviews=[conflict])
    after = {item.id: item for item in build_v2_snapshot(conflicted).relations}
    assert after["denied"].verification_state == "unverified"
    assert after["denied"].confidence == "high"
    assert after["manual"].verification_state == "verified"
    assert after["manual"].has_open_conflict
    assert build_v2_snapshot(
        replace(conflicted, reviews=[conflict | {"material": False}])
    ).relations == [
        item.model_copy(update={"open_review_ids": ["c"], "has_open_conflict": True})
        if item.id in {"denied", "manual"}
        else item
        for item in before.values()
    ]


def test_automatic_conflict_materiality_is_per_member_and_review_origin():
    record = {"id": "ar-manual", "statement": "调查员原始录入", "modality": "stated"}
    raw = graph(
        relations=[
            relation("fact"),
            relation("manual", origin="manual", analyst_record=record),
            relation(
                "other", origin="manual", analyst_record=record | {"id": "ar-other"}
            ),
        ],
        evidences=[evidence("t1", "fact")],
        reviews=[
            review(
                "c",
                "conflict",
                creation_origin="auto",
                conflict_relation_ids=["manual", "other", "fact"],
            )
        ],
    )

    def projected(raw):
        snapshot = build_v2_snapshot(raw)
        assert snapshot.schema_version == "2.1"
        return {r.id: r for r in snapshot.relations}

    initial = projected(raw)
    assert initial["fact"].has_open_conflict
    assert initial["fact"].verification_state == "verified"
    assert initial["manual"].is_unsourced_hypothesis
    assert initial["manual"].analyst_record.statement == record["statement"]
    assert initial["manual"].evidence_count == 0
    t3 = projected(
        replace(
            raw,
            evidences=[
                *raw.evidences,
                evidence(
                    "t3",
                    "manual",
                    source_tier=3,
                    located="none",
                    eligible_for_rule_1a=False,
                ),
            ],
        )
    )
    assert not t3["manual"].is_unsourced_hypothesis
    assert t3["manual"].evidence_count == 1
    assert t3["fact"].verification_state == "unverified"
    marked = projected(
        replace(raw, reviews=[raw.reviews[0] | {"creation_origin": "manual"}])
    )
    assert marked["fact"].verification_state == "unverified"


@pytest.mark.asyncio
async def test_full_evidence_detail_and_bounded_primary_first_summaries():
    weak, strong = source("weak", 2), source()
    synthetic = source("synthetic", 3).model_copy(update={"synthetic": True})
    observations = [
        evidence(f"weak-{index}", "r", source_id=weak.id, source_tier=2)
        for index in range(5)
    ]
    observations.append(
        evidence(
            "primary",
            "r",
            statement="当事人否认。",
            modality="denied",
            valid_at_ts=120,
            image_id="original-image",
            transcription_origin="reviewed",
        )
    )
    observations.append(
        evidence("simulated", "r", source_id=synthetic.id, source_tier=3)
    )
    raw = graph(
        relations=[relation("r")],
        sources=[weak, strong, synthetic],
        evidences=observations,
    )
    [projected] = build_v2_snapshot(raw).relations
    sources = {item.id: item for item in raw.sources}
    rows = [
        row
        | {
            "title": sources[row["source_id"]].title,
            "synthetic": sources[row["source_id"]].synthetic,
        }
        for row in sorted(observations, key=lambda item: item["id"])
    ]
    store = SimpleNamespace(
        read_relation_evidence_raw=AsyncMock(
            return_value={"version": 1, "evidences": rows}
        )
    )
    detail = await V2CaseService(store).read_relation_evidence(
        group_id=SCOPE[0], case_id=SCOPE[1], relation_id="r", snapshot_version=None
    )
    assert projected.statement == "当事人否认。"
    assert projected.evidence_count == len(detail.evidences) == 7
    assert projected.independent_origin_count == 1
    assert [e.id for e in projected.evidences] == ["primary", "weak-0", "weak-1"]
    assert projected.has_synthetic_evidence
    assert not any(item.synthetic for item in projected.evidences)
    assert detail.evidences[0].id == "primary"
    assert detail.evidences[0].model_dump(
        include={"raw_from_entity", "raw_to_entity", "chunk", "valid_at_ts"}
    ) == {
        "raw_from_entity": "a",
        "raw_to_entity": "z",
        "chunk": {"index": 0, "start": 12, "end": 54},
        "valid_at_ts": 120,
    }
    assert projected.evidences[0].image_id == "original-image"
    assert projected.evidences[0].transcription_origin == "reviewed"


def test_review_flags_and_stale_roles_use_surviving_graph():
    raw = graph(
        entities=[entity("a", "陈青"), entity("b", "小青"), entity("z", "罗宁")],
        relations=[
            relation("r1", hidden=True),
            relation("r2", "b", invalid_at_ts=150),
            relation("r3"),
        ],
        evidences=[evidence("trigger", "r3")],
        reviews=[
            review("conflict", "conflict", conflict_relation_ids=["r1", "r2"]),
            review(
                "already-ended",
                "timeline_proposal",
                target_relation_id="r2",
                trigger_relation_id="r3",
                proposed_invalid_at_ts=160,
            ),
            review(
                "before-start",
                "timeline_proposal",
                target_relation_id="r1",
                trigger_relation_id="r3",
                proposed_invalid_at_ts=100,
            ),
            review(
                "evidence-trigger",
                "timeline_proposal",
                target_relation_id="r3",
                trigger_evidence_id="trigger",
                stale=True,
                stale_reason="relation_time_changed",
            ),
            review(
                "wrong-evidence",
                "timeline_proposal",
                target_relation_id="r2",
                trigger_evidence_id="trigger",
            ),
            review(
                "gone-evidence",
                "timeline_proposal",
                target_relation_id="r1",
                trigger_evidence_id="deleted-observation",
            ),
            review(
                "gone-relation",
                "conflict",
                conflict_relation_ids=["r1", "deleted-relation"],
            ),
            review("missing-member-link", "conflict", conflict_relation_ids=["r1"]),
            review(
                "missing-trigger-link", "timeline_proposal", target_relation_id="r2"
            ),
            review(
                "resolved",
                "conflict",
                conflict_relation_ids=["r1", "r3"],
                status="resolved",
            ),
        ],
    )
    projected = build_v2_snapshot(raw)
    relations = {item.id: item for item in projected.relations}
    assert relations["r1"].hidden
    assert (
        relations["r1"].has_open_conflict and relations["r1"].has_open_timeline_proposal
    )
    assert relations["r1"].open_review_ids == ["before-start", "conflict"]
    assert relations["r3"].open_review_ids == [
        "already-ended",
        "before-start",
        "evidence-trigger",
    ]
    assert not relations["r3"].has_open_conflict
    reviews = {item.id: item for item in projected.reviews}
    assert set(reviews) == {
        "conflict",
        "already-ended",
        "before-start",
        "evidence-trigger",
        "resolved",
    }
    assert {item.id for item in reviews.values() if item.stale} == {
        "before-start",
        "evidence-trigger",
    }
    assert reviews["already-ended"].stale_reason is None
    assert reviews["evidence-trigger"].stale_reason == "relation_time_changed"
    assert all(item.stale_reason for item in reviews.values() if item.stale)

    merged = replace(
        raw,
        merges=[{"member_id": "b", "parent_id": "a", "merge_id": "ab"}],
        reviews=[
            *raw.reviews,
            review(
                "persisted-conflict",
                "conflict",
                conflict_relation_ids=["r1", "r2"],
                stale=True,
                stale_reason="persisted_reason",
            ),
        ],
    )
    folded = next(
        item for item in build_v2_snapshot(merged).reviews if item.id == "conflict"
    )
    assert folded.stale and folded.stale_reason
    assert folded.conflict_relation_ids == ["r1", "r2"]
    split_reviews = {
        item.id: item for item in build_v2_snapshot(replace(merged, merges=[])).reviews
    }
    assert not split_reviews["conflict"].stale
    assert split_reviews["conflict"].stale_reason is None
    assert split_reviews["persisted-conflict"].stale
    assert split_reviews["persisted-conflict"].stale_reason == "persisted_reason"
    assert split_reviews["evidence-trigger"].stale_reason == "relation_time_changed"


@pytest.mark.parametrize(
    ("proposed_end", "recorded_reason", "expected_reason"),
    [
        (140, None, None),
        (160, None, None),
        (150, None, "目标关系已结束"),
        (None, None, "目标关系已结束"),
        (100, None, "建议结束时间必须晚于目标关系的开始时间"),
        (140, "relation_time_changed", "relation_time_changed"),
    ],
)
def test_f4_project_evidence_end_replacement(
    proposed_end, recorded_reason, expected_reason
):
    raw = graph(
        relations=[relation("target", invalid_at_ts=150)],
        evidences=[evidence("trigger", "target")],
        reviews=[
            review(
                "proposal",
                "timeline_proposal",
                target_relation_id="target",
                trigger_evidence_id="trigger",
                proposed_invalid_at_ts=proposed_end,
                stale=recorded_reason is not None,
                stale_reason=recorded_reason,
            )
        ],
    )
    snapshot = build_v2_snapshot(raw)
    [proposal] = snapshot.reviews
    assert proposal.stale is (expected_reason is not None)
    assert proposal.stale_reason == expected_reason
    assert snapshot.relations[0].invalid_at_ts == 150


class ReadPort:
    def __init__(self, raw=None):
        self.raw = raw if raw is not None else graph()
        self.deletion_version = 0
        self.versions = deque()
        self.graphs = deque()
        self.graph_reads = 0

    async def get_case_versions(self, group_id, case_id):
        if case_id != "case":
            raise not_found()
        if self.versions:
            return self.versions.popleft()
        return self.raw.version, self.deletion_version, self.raw.layout.version

    async def read_raw_case_graph(self, group_id, case_id, *, layout):
        self.graph_reads += 1
        raw = self.graphs.popleft() if self.graphs else self.raw
        return replace(raw, layout=layout)

    async def read_snapshot_sources(self, group_id, case_id):
        return self.raw.sources

    async def read_snapshot_layout(self, group_id, case_id):
        return self.raw.layout


@pytest.mark.asyncio
async def test_snapshot_concurrent_cache_misses_share_one_build_per_revision(
    monkeypatch,
):
    build = Mock(wraps=build_v2_snapshot)
    monkeypatch.setattr(v2_service, "build_v2_snapshot", build)
    port = ReadPort()
    read_graph = port.read_raw_case_graph

    async def overlapping_read(*scope, **kwargs):
        await asyncio.sleep(0)
        return await read_graph(*scope, **kwargs)

    port.read_raw_case_graph = overlapping_read
    service = V2SnapshotService(port)
    for version in (1, 2):
        port.raw = graph(version=version)
        entries = await asyncio.gather(
            *(service.get_snapshot_entry(*SCOPE) for _ in range(10))
        )
        assert port.graph_reads == build.call_count == version
        assert all(snapshot.version == version for snapshot, _ in entries)
        assert len({etag for _, etag in entries}) == 1


@pytest.mark.asyncio
async def test_snapshot_discards_a_projection_when_publication_advances(monkeypatch):
    port = ReadPort(graph(relations=[relation("r")], evidences=[evidence("e", "r")]))
    to_thread = asyncio.to_thread

    async def publish_while_building(build, raw):
        if raw.version == 1:
            port.raw = graph(version=2, sources=[])
            port.deletion_version = 1
        return await to_thread(build, raw)

    monkeypatch.setattr(v2_service.asyncio, "to_thread", publish_while_building)
    service = V2SnapshotService(port)
    snapshot = await service.get_snapshot(*SCOPE)
    assert snapshot.version == 2
    assert not snapshot.relations and not snapshot.sources
    assert port.graph_reads == 2
    assert list(service._cache) == [(*SCOPE, 2, 1)]


@pytest.mark.asyncio
async def test_snapshot_cache_keeps_two_revisions_per_case_and_32_total():
    port = ReadPort()
    service = V2SnapshotService(port)
    for version in (1, 2, 3):
        port.raw = graph(version=version)
        await service.get_snapshot(*SCOPE)
    assert list(service._cache) == [(*SCOPE, 2, 0), (*SCOPE, 3, 0)]

    for index in range(30):
        await service.get_snapshot(f"group-{index}__case", "case")
    await service.get_snapshot(*SCOPE)  # Touch revision 3 before exceeding the limit.
    await service.get_snapshot("another__case", "case")
    assert len(service._cache) == 32
    assert (*SCOPE, 2, 0) not in service._cache
    assert (*SCOPE, 3, 0) in service._cache


@pytest.mark.asyncio
async def test_snapshot_retries_publish_and_layout_drift_then_hits_cache(monkeypatch):
    build = Mock(wraps=build_v2_snapshot)
    monkeypatch.setattr(v2_service, "build_v2_snapshot", build)
    port = ReadPort()
    moved = LayoutState(version=1, positions={"a": {"x": 1.0, "y": 2.0}})
    port.versions.extend([(1, 0, 0), (2, 0, 0), (2, 0, 0), (2, 0, 1)])
    port.graphs.extend([graph(), graph(version=2)])
    port.raw = graph(version=2, layout=moved)
    service = V2SnapshotService(port)
    snap, etag = await service.get_snapshot_entry(*SCOPE)
    assert (snap.version, snap.layout.version) == (2, 1)
    assert port.graph_reads == 2
    assert await service.get_snapshot(*SCOPE) is snap
    assert port.graph_reads == 2
    assert await service.get_snapshot("other__case", "case") is not snap
    assert port.graph_reads == 3
    new_layout = LayoutState(version=2, positions={"a": {"x": 4.0, "y": 8.0}})
    port.raw = replace(port.raw, layout=new_layout)
    fresh, fresh_etag = await service.get_snapshot_entry(*SCOPE)
    assert fresh.layout == new_layout
    assert fresh_etag != etag
    assert port.graph_reads == 3
    assert build.call_count == 2  # One projection for each group.


@pytest.mark.asyncio
async def test_snapshot_survives_continuous_layout_drags_on_cold_and_warm_reads():
    port = ReadPort()
    read_versions = port.get_case_versions
    read_layout = port.read_snapshot_layout
    layout_reads = 0

    async def versions_during_drag(*scope):
        revision = await read_versions(*scope)
        step = revision[2] + 1
        port.raw = replace(
            port.raw,
            layout=LayoutState(version=step, positions={"a": {"x": step, "y": 0}}),
        )
        return (*revision[:2], step)

    async def observed_layout(*scope):
        nonlocal layout_reads
        layout_reads += 1
        return await read_layout(*scope)

    port.get_case_versions = versions_during_drag
    port.read_snapshot_layout = observed_layout
    service = V2SnapshotService(port)

    cold, cold_etag = await service.get_snapshot_entry(*SCOPE)
    warm, warm_etag = await service.get_snapshot_entry(*SCOPE)
    assert layout_reads == 4
    assert port.graph_reads == 1
    assert cold.version == warm.version == port.raw.version
    assert 0 < cold.layout.version < warm.layout.version
    assert warm.layout.positions["a"].x == warm.layout.version
    assert warm_etag != cold_etag
    assert warm_etag == v2_service.snapshot_etag(
        warm.version, 0, warm.layout.version, warm.sources
    )


@pytest.mark.asyncio
async def test_snapshot_projects_fresh_sources_at_same_graph_version(monkeypatch):
    build = Mock(wraps=build_v2_snapshot)
    monkeypatch.setattr(v2_service, "build_v2_snapshot", build)
    port = ReadPort()
    service = V2SnapshotService(port)
    previous, etag = await service.get_snapshot_entry(*SCOPE)
    queued = source("new", 3).model_copy(
        update={
            "status": "queued",
            "stage": "queued",
            "current_chunk": 0,
            "reference_time_ts": 500,
        }
    )
    extracting = queued.model_copy(update={"stage": "extracting_graph"})
    rated = extracting.model_copy(update={"reliability_tier": 2})
    failed = rated.model_copy(
        update={"status": "failed", "stage": None, "error": "解析失败"}
    )
    for changed in (queued, extracting, rated, failed):
        port.raw = replace(port.raw, sources=[source(), changed])
        fresh, fresh_etag = await service.get_snapshot_entry(*SCOPE)
        assert fresh.version == previous.version
        assert fresh.sources == [source(), changed]
        assert fresh_etag != etag
        assert fresh.timeline.max_ts == (100 if changed is failed else 500)
        assert await service.get_snapshot(*SCOPE) is fresh
        etag = fresh_etag
    assert port.graph_reads == 1
    build.assert_called_once()


@pytest.mark.asyncio
async def test_source_deletion_evicts_old_cache_and_retry_exhaustion_is_safe():
    old = graph(relations=[relation("r")], evidences=[evidence("e", "r")])
    port = ReadPort(old)
    service = V2SnapshotService(port)
    assert (await service.get_snapshot(*SCOPE)).relations[0].evidence_count == 1
    port.raw = graph(version=3, sources=[])
    port.deletion_version = 2
    port.versions.extend((version, 2, 0) for version in range(2, 8))
    with pytest.raises(AppError) as busy:
        await service.get_snapshot(*SCOPE)
    assert (busy.value.status_code, busy.value.code) == (503, "snapshot_busy")
    assert port.graph_reads == 4
    assert not service._cache
    fresh = await service.get_snapshot(*SCOPE)
    assert not fresh.relations and not fresh.sources


@pytest.mark.asyncio
async def test_snapshot_cache_hit_rechecks_the_deletion_floor_after_reading_sources():
    port = ReadPort(graph(relations=[relation("r")], evidences=[evidence("e", "r")]))
    service = V2SnapshotService(port)
    previous = await service.get_snapshot(*SCOPE)
    assert previous.relations[0].evidence_count == 1
    read_sources = port.read_snapshot_sources

    async def delete_during_source_read(*scope):
        sources = await read_sources(*scope)
        port.raw = graph(version=2, sources=[])
        port.deletion_version = 2
        return sources

    port.read_snapshot_sources = delete_during_source_read
    fresh = await service.get_snapshot(*SCOPE)
    assert fresh.version == 2
    assert not fresh.relations and not fresh.sources
    assert port.graph_reads == 2


@pytest.mark.asyncio
async def test_deletion_floor_lru_preserves_fences_for_pending_reads(monkeypatch):
    monkeypatch.setattr(v2_service, "_MAX_DELETION_FLOORS", 1)
    port = ReadPort()
    ready, release = asyncio.Event(), asyncio.Event()
    read_versions = port.get_case_versions

    async def delayed_version(*scope):
        version = await read_versions(*scope)
        if not ready.is_set():
            ready.set()
            await release.wait()
        return version

    port.get_case_versions = delayed_version
    service = V2SnapshotService(port)
    peer = ("peer__case", "case")
    async with asyncio.timeout(2), asyncio.TaskGroup() as tasks:
        pending = tasks.create_task(service.get_snapshot(*SCOPE))
        await ready.wait()
        port.raw = graph(version=2, sources=[])
        port.deletion_version = 1
        current = await service.get_snapshot(*SCOPE)
        await service.get_snapshot(*peer)
        assert list(service._deletion_floors) == [peer]
        release.set()
    assert pending.result() is current
    assert port.graph_reads == 2
    assert list(service._deletion_floors) == [SCOPE]


@pytest.mark.asyncio
async def test_evidence_rejects_deletion_drift_and_cross_case_ids():
    async def read(group_id, case_id, relation_id, *, snapshot_version):
        if snapshot_version == 1:
            raise stale_version(reason="graph_version_changed", version=2)
        if (group_id, case_id, relation_id) == (*SCOPE, "r"):
            return {"version": 2, "evidences": []}

    service = V2CaseService(SimpleNamespace(read_relation_evidence_raw=read))
    query = {"group_id": SCOPE[0], "case_id": SCOPE[1], "relation_id": "r"}
    with pytest.raises(AppError) as stale:
        await service.read_relation_evidence(**query, snapshot_version=1)
    assert (stale.value.status_code, stale.value.code, stale.value.details) == (
        409,
        "stale_version",
        {"reason": "graph_version_changed", "version": 2},
    )
    assert (
        await service.read_relation_evidence(**query, snapshot_version=2)
    ).evidences == []
    for scope, relation_id in [(SCOPE, "unknown"), (("other__case", "case"), "r")]:
        with pytest.raises(AppError) as missing:
            await service.read_relation_evidence(
                group_id=scope[0],
                case_id=scope[1],
                relation_id=relation_id,
                snapshot_version=2,
            )
        assert (missing.value.status_code, missing.value.code) == (404, "not_found")
