"""Read-tool fixtures over a domain-neutral graph and the official bundle [F6]."""

import json
from dataclasses import dataclass
from unittest.mock import Mock

import pytest

from app.agent.ledger import SessionLedger
from app.agent.reads import build_agent_reads
from app.agent.tools.base import AgentSourceChunk, ToolContext
from app.api.v2_fixture import V2FixtureRepository
from app.config import REPO_DIR, Settings
from app.v2_schemas import (
    EntityV2,
    EvidenceDetail,
    MergedMemberRef,
    Relation,
    SnapshotV2,
    SourceV2,
)
from tests.fixtures_v2 import build_minimal_v2_fixture

_CONTRACTS = REPO_DIR / "fixtures" / "contracts"
_GOLDEN = json.loads((_CONTRACTS / "agent-turn-golden.json").read_text())
_CALLS = {
    call["name"]: call
    for round_ in _GOLDEN["turn_1"]["model_rounds"]
    for call in round_.get("calls", [])
    if "payload" in call["result"]
}
_AT = _GOLDEN["turn_1"]["request"]["view"]["as_of_ts"]
_START = 1783990800000
_SAMPLE_DIR = REPO_DIR / "fixtures" / "nvidia"
_SAMPLE_ID = json.loads((_SAMPLE_DIR / "manifest.json").read_text())["case_id"]


class Ledger(SessionLedger):
    def __init__(self):
        super().__init__([])


@dataclass
class MemoryReads:
    snapshot: SnapshotV2
    evidence: dict
    chunks: dict

    async def get_snapshot(self, case_id, *, group_id, owner_id):
        return self.snapshot

    async def read_relations_evidence_batch(
        self, *, relation_ids, snapshot_version, **scope
    ):
        assert snapshot_version == self.snapshot.version
        return {ref: self.evidence.get(ref, []) for ref in relation_ids}

    async def read_source_chunks(
        self, *, source_id, snapshot_version, start_chunk_index, limit, **scope
    ):
        assert snapshot_version == self.snapshot.version
        rows = self.chunks.get(source_id, [])
        return [row for row in rows if row.chunk_index >= start_chunk_index][:limit]


def _source(key, ref, *, kind="document", tier=2, origin="manual", chunks=1):
    return SourceV2(
        id=key,
        kind=kind,
        title="运行记录 " + key,
        source_type="log",
        status="committed",
        reliability_tier=tier,
        reference_time_origin=origin,
        synthetic=False,
        reference_time_ts=ref,
        current_chunk=chunks,
        chunk_count=chunks,
    )


def _entity(key, name, *, hidden=False):
    return EntityV2(
        id=key,
        name=name,
        display_name=None,
        type="Object",
        unclassified=False,
        aliases=[],
        merged_ids=[],
        merged_members=[],
        summary="设备记录",
        first_seen_ts=_START,
        first_seen_override_ts=None,
        origin="manual",
        manual_notes=None,
        manual_created_at_ts=None,
        manual_metadata=None,
        hidden=hidden,
    )


def _relation(data, **changes):
    return Relation.model_validate(
        {
            **{
                key: value
                for key, value in data.items()
                if key in Relation.model_fields
            },
            "raw_from_entity": data["from_entity"],
            "raw_to_entity": data["to_entity"],
            "predicate": "触发",
            "tags": [],
            "valid_at_ts": _START,
            "confidence": "medium",
            "confidence_origin": "auto",
            "origin": "extracted",
            "evidence_deleted": False,
            "evidence_count": 1,
            "independent_origin_count": 1,
            "evidences": [],
            "derived_from": [],
            "hidden": False,
            **changes,
        }
    )


@pytest.fixture
def neutral():
    empty, _ = build_minimal_v2_fixture()
    entities = [
        _entity("e-stop", "停机").model_copy(
            update={
                "aliases": ["停", "ＡＢＣ"],
                "merged_ids": ["e-merge"],
                "merged_members": [
                    MergedMemberRef(
                        id="e-merge", name="旧名", type="Object", merge_id="m1"
                    )
                ],
            }
        ),
        _entity("e-power", "供电"),
        _entity("e-flow", "流量"),
        _entity("e-hidden", "停机隐藏", hidden=True),
        _entity("e-time", "日志"),
    ]
    row1, row2 = _CALLS["list_relations"]["result"]["payload"]["items"]
    relation1, relation2 = _relation(row1), _relation(row2)
    historic = _relation(
        row2,
        id="r-history",
        from_entity="e-time",
        to_entity="e-power",
        statement="维护记录",
        invalid_at_ts=_AT,
        valid_at_inferred=True,
        valid_at_ts=None,
        has_open_conflict=False,
        open_review_ids=[],
        evidence_count=1,
    )
    future = _relation(
        row2,
        id="r-future",
        from_entity="e-time",
        to_entity="e-power",
        statement="未来计划",
        valid_at_ts=_AT + 1,
        display_valid_at_ts=_AT + 1,
        has_open_conflict=False,
        open_review_ids=[],
        evidence_count=0,
    )
    hidden = _relation(
        row2,
        id="r-hidden",
        from_entity="e-hidden",
        statement="隐藏的停机记录",
        has_open_conflict=True,
        open_review_ids=["rv-hidden"],
        evidence_count=0,
        evidences=[],
    )
    explicit_hidden = historic.model_copy(
        update={
            "id": "r-secret",
            "hidden": True,
            "statement": "秘密停机记录",
            "evidence_count": 0,
            "evidences": [],
        }
    )
    sources = [
        _source("s1", _START + 600_000),
        _source("s2", _START + 1_200_000),
        _source("s-fallback", _START, origin="fallback"),
        _source("s-duplicate", _START, tier=3),
        _source("s-image", _START, kind="image", chunks=0),
        _source("s-empty-image", _START, kind="image", chunks=0),
        _source("s-long", _START, chunks=2),
    ]
    excerpt_rows = {
        call["arguments"]["relation_id"]: call["result"]["payload"]["items"][0]
        for round_ in _GOLDEN["turn_1"]["model_rounds"]
        for call in round_.get("calls", [])
        if call["name"] == "read_evidence"
    }
    evidence = {}
    chunks = {}
    for relation in (relation1, relation2):
        row = excerpt_rows[relation.id]
        excerpt = row["excerpt"]
        detail = EvidenceDetail.model_validate(
            {
                **{
                    key: value
                    for key, value in row.items()
                    if key in EvidenceDetail.model_fields
                },
                "id": row["evidence_id"],
                "origin_key": "shared" if relation.id == "r1" else "other",
                "episode_id": row["evidence_id"],
                "raw_from_entity": relation.from_entity,
                "raw_to_entity": relation.to_entity,
                "statement": relation.statement,
                "modality": relation.modality,
                "asserted_by": row["speaker"],
                "auto_tags": [],
                "valid_at_ts": _START,
                "invalid_at_ts": None,
                "chunk": {"index": 0, "start": 0, "end": len(excerpt)},
            }
        )
        evidence[relation.id] = [detail]
        chunks[detail.source_id] = [AgentSourceChunk(0, excerpt)]
    evidence["r1"].append(
        evidence["r1"][0].model_copy(
            update={
                "id": "ev-duplicate",
                "source_id": "s-duplicate",
                "reliability_tier": 3,
            }
        )
    )
    relation1.evidence_count = 2
    fallback = evidence["r2"][0].model_copy(
        update={
            "id": "ev-fallback",
            "source_id": "s-fallback",
            "reference_time_ts": _START,
        }
    )
    historic.evidences = [fallback]
    evidence[historic.id] = [fallback]
    chunks.update(
        {
            "s-image": [AgentSourceChunk(0, "仓库装置的中文画面描述。")],
            "s-long": [
                AgentSourceChunk(0, "文本" * 2300),
                AgentSourceChunk(1, "下一块"),
            ],
        }
    )
    review = {
        "id": "rv1",
        "kind": "conflict",
        "status": "open",
        "reason": "两条说法",
        "resolution_note": None,
        "created_at_ts": _START,
        "updated_at_ts": _START,
        "resolved_at_ts": None,
        "version": 1,
        "conflict_relation_ids": ["r1", "r2"],
        "target_relation_id": None,
        "trigger_relation_id": None,
        "trigger_evidence_id": None,
        "proposed_invalid_at_ts": None,
        "suggested_winner_id": "r1",
        "stale": False,
        "stale_reason": None,
    }
    case = empty.case.model_dump() | {
        "id": "case-test",
        "timezone": "Asia/Shanghai",
        "read_only": False,
        "is_sample": False,
    }
    snapshot = SnapshotV2.model_validate(
        {
            "case": case,
            "version": 7,
            "entities": entities,
            "relations": [
                relation1,
                relation2,
                historic,
                future,
                hidden,
                explicit_hidden,
            ],
            "sources": sources,
            "reviews": [
                review,
                review
                | {"id": "rv-hidden", "conflict_relation_ids": ["r1", "r-hidden"]},
            ],
            "layout": {"version": 0, "positions": {}},
            "timeline": {
                "min_ts": _START,
                "max_ts": _AT,
                "milestones": [
                    {
                        "ts": _START,
                        "kind": "conflict",
                        "count": 1,
                        "relation_count": 2,
                        "relation_ids": ["r1", "r2"],
                    }
                ],
            },
        }
    )
    reads = MemoryReads(snapshot, evidence, chunks)
    return ToolContext(
        case["id"],
        "test__case-test",
        "owner",
        True,
        "typed",
        _AT,
        case["timezone"],
        Ledger(),
        reads,
    )


@pytest.fixture
def official():
    repo = V2FixtureRepository(case_ids=[_SAMPLE_ID])
    snapshot = repo.get_snapshot(_SAMPLE_ID)
    settings = Settings(
        case_namespace="agent-tests", auth_required=True, app_mode="live"
    )
    reads = build_agent_reads(
        settings=settings,
        fixtures=repo,
        cases=Mock(),
        snapshots=Mock(),
        read_port=Mock(),
    )
    ctx = ToolContext(
        _SAMPLE_ID,
        settings.group_id(_SAMPLE_ID),
        "owner",
        False,
        "typed",
        snapshot.timeline.max_ts,
        snapshot.case.timezone,
        Ledger(),
        reads,
    )
    return ctx, snapshot, repo
