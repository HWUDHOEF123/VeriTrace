"""Snapshot timeline summary and cache representation contracts [F3][05][08]."""

from dataclasses import replace
from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from app.api.v2_fixture import (
    V2FixtureRepository,
    validate_v2_bundle,
)
from app.config import Settings
from app.snapshot.timeline import build_timeline_summary
from app.snapshot.v2_builder import build_v2_snapshot
from app.snapshot.v2_service import V2SnapshotService
from app.v2_main import create_v2_app
from app.v2_schemas import TimelineSummary
from tests.fixtures_v2 import build_minimal_v2_fixture
from tests.test_v2_snapshot import SCOPE, ReadPort, evidence, graph, relation

MINUTE = 60_000
HOUR = 60 * MINUTE


@pytest.fixture(scope="module")
def sample():
    return build_minimal_v2_fixture()[0]


def event(sample, event_id, ts, **fields):
    return sample.relations[0].model_copy(
        update={
            "id": event_id,
            "valid_at_ts": ts,
            "display_valid_at_ts": ts,
            "invalid_at_ts": None,
            "has_open_conflict": False,
            "has_open_timeline_proposal": False,
            **fields,
        }
    )


def source(sample, source_id, ts, **fields):
    return sample.sources[0].model_copy(
        update={
            "id": source_id,
            "reference_time_ts": ts,
            "reliability_tier": 1,
            **fields,
        }
    )


@pytest.mark.parametrize("starts, instant", [([], None), ([7], 7), ([7] * 4, 7)])
def test_empty_and_zero_span(sample, starts, instant):
    relations = [event(sample, str(i), ts) for i, ts in enumerate(starts)]
    assert build_timeline_summary([], relations, [], "UTC") == TimelineSummary(
        min_ts=instant, max_ts=instant
    )


@pytest.mark.parametrize(
    "starts",
    [
        [0, 100, 100, 100],
        [0, 900, 901, 910, 914],
        [0] + [100] * 8,
        [0, 20, 40, 60, 80],
    ],
)
def test_relation_starts_define_the_span(sample, starts):
    relations = [event(sample, str(i), ts) for i, ts in enumerate(starts)]
    summary = build_timeline_summary([], relations, [], "UTC")
    assert (summary.min_ts, summary.max_ts) == (min(starts), max(starts))


def test_hidden_objects_and_failed_sources_are_excluded(sample):
    entities = [
        sample.entities[0].model_copy(update={"first_seen_ts": 25}),
        sample.entities[1].model_copy(
            update={"id": "hidden", "hidden": True, "first_seen_ts": -9 * HOUR}
        ),
    ]
    relations = [
        event(sample, "visible", 100, invalid_at_ts=200, has_open_conflict=True),
        event(sample, "hidden-relation", -HOUR, hidden=True, has_open_conflict=True),
        event(sample, "hidden-from", 105, from_entity="hidden", has_open_conflict=True),
        event(sample, "hidden-to", 110, to_entity="hidden", invalid_at_ts=9 * HOUR),
    ]
    failed = source(sample, "failed", 8 * HOUR, status="failed")
    t2 = source(sample, "t2", 300, reliability_tier=2)
    summary = build_timeline_summary(entities, relations, [failed, t2], "UTC")
    assert (summary.min_ts, summary.max_ts) == (25, 300)
    [milestone] = summary.milestones
    assert (milestone.kind, milestone.ts, milestone.count) == ("conflict", 100, 1)
    assert milestone.relation_ids == ["visible"] and milestone.source_ids == []
    assert build_timeline_summary(entities, relations, [failed], "UTC").max_ts == 200


def test_milestone_priority_order_capacity_and_sorted_ids(sample):
    relations = [
        event(sample, f"peak-{i}", MINUTE + i) for i in reversed(range(10))
    ] + [
        event(sample, "t1-event", 2 * MINUTE + 10),
        event(sample, "proposal", 3 * MINUTE, has_open_timeline_proposal=True),
        event(sample, "proposal-context", 3 * MINUTE + 2),
        event(
            sample,
            "conflict",
            4 * MINUTE,
            has_open_conflict=True,
            has_open_timeline_proposal=True,
        ),
    ]
    sources = [
        source(sample, f"t1-{i}", 2 * MINUTE + 20 + i) for i in reversed(range(10))
    ] + [
        source(sample, "proposal-source", 3 * MINUTE + 5),
        source(sample, "conflict-source", 4 * MINUTE + 1),
    ]
    summary = build_timeline_summary([], relations, sources, "UTC")
    peak, t1, proposal, conflict = summary.milestones
    assert [(item.kind, item.ts, item.count) for item in summary.milestones] == [
        ("peak", MINUTE + 9, 10),
        ("t1", 2 * MINUTE + 29, 10),
        ("timeline_proposal", 3 * MINUTE + 5, 1),
        ("conflict", 4 * MINUTE + 1, 1),
    ]
    assert peak.relation_ids == [f"peak-{i}" for i in range(8)]
    assert t1.source_ids == [f"t1-{i}" for i in range(8)]
    assert proposal.relation_ids == ["proposal", "proposal-context"]
    assert conflict.source_ids == ["conflict-source"]
    assert [item.relation_count for item in summary.milestones] == [10, 1, 2, 1]
    assert set(peak.model_dump()) == {
        "ts",
        "kind",
        "count",
        "relation_count",
        "relation_ids",
        "source_ids",
    }

    sources.extend(source(sample, f"extra-{i}", i * MINUTE) for i in range(5, 18))
    relations.append(event(sample, "extra-context", 5 * MINUTE))
    entities = [
        entity.model_copy(update={"first_seen_ts": i})
        for i, entity in enumerate(sample.entities)
    ]
    capped = build_timeline_summary(entities, relations, sources, "UTC")
    assert [item.ts for item in capped.milestones] == [
        t1.ts,
        proposal.ts,
        conflict.ts,
        *(i * MINUTE for i in range(9, 18)),
    ]
    assert all(capped.min_ts <= item.ts <= capped.max_ts for item in capped.milestones)
    assert capped == build_timeline_summary(
        entities[::-1], relations[::-1], sources[::-1], "UTC"
    )


def test_fallback_starts_keep_review_milestones_and_exclude_fallback_peaks(sample):
    fallback_ts = 8 * MINUTE
    fallback = source(
        sample,
        "fallback",
        fallback_ts,
        reliability_tier=2,
        reference_time_origin="fallback",
    )
    inferred = (
        sample.relations[0]
        .evidences[0]
        .model_copy(
            update={
                "source_id": fallback.id,
                "reference_time_ts": fallback_ts,
            }
        )
    )
    relations = [
        event(sample, str(i), ts)
        for i, ts in enumerate([0, MINUTE, MINUTE, MINUTE + 10])
    ] + [
        event(
            sample,
            f"fallback-{i}",
            ts,
            valid_at_ts=None,
            valid_at_inferred=True,
            evidences=[inferred],
        )
        for i, ts in enumerate([fallback_ts] * 8 + [5 * MINUTE])
    ]
    relations.append(event(sample, "explicit", fallback_ts, evidences=[inferred]))
    summary = build_timeline_summary([], relations, [fallback], "UTC")
    assert summary.max_ts == fallback_ts
    [peak] = summary.milestones
    assert (peak.kind, peak.ts, peak.count, peak.relation_count) == (
        "peak",
        MINUTE + 10,
        3,
        3,
    )

    relations[-2] = relations[-2].model_copy(
        update={"display_valid_at_ts": fallback_ts, "has_open_conflict": True}
    )
    _, conflict = build_timeline_summary([], relations, [fallback], "UTC").milestones
    assert (conflict.kind, conflict.count, conflict.relation_count) == (
        "conflict",
        1,
        1,
    )


@pytest.mark.asyncio
async def test_snapshot_recomputes_milestones_when_only_reference_origin_changes():
    raw = graph(
        relations=[relation(str(i), valid_at_ts=None) for i in range(4)],
        evidences=[evidence(f"e{i}", str(i)) for i in range(4)],
    )
    raw.sources.append(
        raw.sources[0].model_copy(update={"id": "later", "reference_time_ts": MINUTE})
    )
    port = ReadPort(raw)
    service = V2SnapshotService(port)
    before, etag = await service.get_snapshot_entry(*SCOPE)
    assert before.timeline.milestones[0].relation_count == 4

    updated = raw.sources[0].model_copy(update={"reference_time_origin": "fallback"})
    port.raw = replace(raw, sources=[updated, raw.sources[1]])
    after, updated_etag = await service.get_snapshot_entry(*SCOPE)
    assert after.version == before.version and port.graph_reads == 1
    assert updated_etag != etag
    assert after.timeline.milestones[0].relation_count == 0


def epoch_ms(iso):
    return int(datetime.fromisoformat(iso).timestamp()) * 1000


@pytest.mark.parametrize(
    "timezone, count",
    [
        ("Asia/Kathmandu", 1),
        ("UTC+05:45", 1),
        ("+05:45", 1),
        ("UTC+06", 1),
        ("invalid/timezone", 2),
    ],
)
def test_day_buckets_follow_the_case_timezone(sample, timezone, count):
    first = epoch_ms("2025-01-01T18:20:00+00:00")
    second = epoch_ms("2025-01-02T00:20:00+00:00")
    sources = [
        source(sample, "earlier", first - 4 * 24 * HOUR, reliability_tier=2),
        source(sample, "a", first),
        source(sample, "b", second),
    ]
    summary = build_timeline_summary([], [], sources, timezone)
    assert len(summary.milestones) == count
    assert summary.milestones[-1].ts == second
    assert summary.milestones[-1].count == (2 if count == 1 else 1)


@pytest.mark.parametrize("span_hours, second_minute", [(1, 15), (4, 45)])
def test_calendar_buckets_keep_the_latest_instant_across_dst_fold(
    sample, span_hours, second_minute
):
    first = epoch_ms("2024-11-03T05:15:00+00:00")
    second = epoch_ms(f"2024-11-03T06:{second_minute}:00+00:00")
    sources = [
        source(sample, "a", first),
        source(sample, "b", second),
        source(sample, "earlier", second - span_hours * HOUR, reliability_tier=2),
    ]
    [folded] = build_timeline_summary([], [], sources, "America/New_York").milestones
    assert (folded.ts, folded.count, folded.source_ids) == (second, 2, ["a", "b"])


def test_out_of_calendar_timestamp_keeps_snapshot_readable(sample):
    ts = 10**18
    summary = build_timeline_summary([], [], [source(sample, "source", ts)], "UTC")
    assert summary.min_ts == summary.max_ts == summary.milestones[0].ts == ts


def test_live_builder_and_fixture_loader_populate_timeline():
    raw = graph(relations=[relation("timed", valid_at_ts=200, invalid_at_ts=500)])
    live = build_v2_snapshot(raw).timeline
    assert (live.min_ts, live.max_ts) == (100, 500)
    [milestone] = live.milestones
    assert (milestone.ts, milestone.source_ids, milestone.relation_ids) == (
        200,
        ["source"],
        ["timed"],
    )

    case_id = "scenario-a-nvidia"
    fixture = V2FixtureRepository(case_ids=[case_id]).get_snapshot(case_id)
    assert fixture.timeline.min_ts < fixture.timeline.max_ts
    assert fixture.timeline.milestones

    snapshot, evidence = build_minimal_v2_fixture()
    stale = snapshot.model_copy(update={"timeline": TimelineSummary()})
    refreshed, _ = validate_v2_bundle(stale, evidence)
    assert refreshed.timeline == snapshot.timeline
    assert refreshed.timeline.milestones


def test_snapshot_etag_refreshes_earlier_timeline_representations(tmp_path):
    app = create_v2_app(Settings(app_mode="fixture"), fixtures_dir=tmp_path)
    url = "/api/v1/cases/minimal-v2/snapshot"
    with TestClient(app, base_url="http://127.0.0.1") as client:
        snapshot = client.get(url)
        assert snapshot.status_code == 200
        etag = snapshot.headers["etag"]
        assert etag.endswith('-t3"')
        old = etag.removesuffix('-t3"')
        for previous_etag in (old + '"', old + '-t1"', old + '-t2"'):
            refreshed = client.get(url, headers={"If-None-Match": previous_etag})
            assert refreshed.status_code == 200
            assert refreshed.headers["etag"] == etag
            timeline = refreshed.json()["timeline"]
            assert set(timeline) == {"min_ts", "max_ts", "milestones"}
            assert timeline["milestones"]
        cached = client.get(url, headers={"If-None-Match": etag})
        assert cached.status_code == 304
        assert cached.headers["etag"] == etag and cached.content == b""
