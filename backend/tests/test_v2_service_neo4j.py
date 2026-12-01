"""F1/F2/F4 v2 analyst workflows against real, case-scoped Neo4j."""

import json
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
import pytest_asyncio

from app.api.decisions import graph_decision_records
from app.api.layout import LayoutService
from app.api.sse import CaseEventBus
from app.api.v2_service import V2CaseService
from app.config import get_settings
from app.errors import AppError
from app.neo4j_store import Neo4jStore
from app.review.matcher import RelationMatcher
from app.store import base, reads
from app.v2_schemas import (
    CheckRelationConflictsRequest,
    CreateRelationRequest,
    PatchLayoutRequest,
    SourceDeletionRequestV2,
    UpdateLayoutRequest,
)
from app.v2_store import V2Neo4jStore
from tests.test_v2_store_neo4j import Case, entity, evidence, relation

pytestmark = [pytest.mark.neo4j, pytest.mark.asyncio]


@pytest_asyncio.fixture
async def cases():
    settings = get_settings()
    store = V2Neo4jStore.from_settings(settings)
    opened = []

    async def create():
        namespace = f"v2svc_{uuid4().hex[:8]}"
        case_id = f"case-{uuid4().hex[:8]}"
        group_id = settings.model_copy(update={"case_namespace": namespace}).group_id(
            case_id
        )
        case = Case(store, group_id, case_id)
        opened.append(case)
        await case.query(
            """
            CREATE (:IG_Case {group_id:$group_id,id:$case_id,namespace:$namespace,
                              version:1,source_deletion_version:0,schema_version:'2.0'})
            """,
            namespace=namespace,
        )
        return case

    try:
        await store.ensure_v2_schema()
        yield V2CaseService(store), create
    finally:
        try:
            for case in opened:
                await case.query("MATCH (n {group_id:$group_id}) DETACH DELETE n")
                assert await case.query(
                    "MATCH (n {group_id:$group_id}) RETURN count(n) AS n"
                ) == [{"n": 0}]
        finally:
            await store.close()


def supported_evidence(identity, target, *, start=None, origin="报道来源", tier=1):
    return evidence(identity, target) | {
        "source_tier": tier,
        "origin_key": origin,
        "reference_time_ts": 10,
        "statement": "一方认识另一方",
        "located": "auto",
        "eligible_for_rule_1a": True,
        "auto_tags": ["相识"],
        "valid_at_ts": start,
    }


def supported_relation(identity, *, manual=False, start=None):
    return relation(
        identity,
        verification_state="verified",
        verification_origin="manual" if manual else "auto",
        confidence="high",
        confidence_origin="auto",
        valid_at_ts=start,
        valid_at_inferred=start is None,
    )


async def publish(case, *, relations=(), evidences=(), reviews=(), source=None):
    source = source or case.source_id
    await case.source(source)
    await case.query(
        """
        MATCH (s:IG_Source {group_id:$group_id,id:$source_id}),
              (ch:IG_Chunk {group_id:$group_id,source_id:$source_id})
        SET s.title='来源标题', s.synthetic=false, s.kind='note',
            ch.start=0, ch.end=4
        """,
        source_id=source,
    )
    return await case.publish(
        case.plan(
            source,
            entities=[
                entity("X") | {"name_embedding": [1.0, 0.0]},
                entity("Y"),
                entity("Z"),
            ],
            relations=relations,
            evidences=evidences,
            reviews=reviews,
        ),
        source,
    )


def manual_relation(case, version, state="unverified", **fields):
    return CreateRelationRequest(
        version=version,
        from_entity=case.key("X"),
        to_entity=case.key("Z"),
        relation_type="RELATED_TO",
        predicate="认识",
        statement="可能认识",
        modality="stated",
        valid_at_ts=10,
        verification_state=state,
        tags=["相识"],
        **fields,
    )


async def test_f2_manual_completion_pins_scope_and_preserves_supplied_fields(cases):
    _, create = cases
    case = await create()
    await publish(case)
    await case.query(
        "MATCH (c:IG_Case {group_id:$group_id}) "
        "SET c.timezone='Asia/Taipei', c.created_at_ts=500"
    )
    provider = AsyncMock()
    provider.classify_json.return_value = {
        "relation_type": "AFFILIATED_WITH",
        "predicate": "任职于",
        "modality": "planned",
        "valid_at": "2024-06-01",
        "invalid_at": "2024-07-01",
        "tags": ["计划任职"],
        "asserted_by": "陈青",
    }
    service = V2CaseService(case.store, classifier_provider=provider, llm_model="small")
    request = {
        "version": 2,
        "from_entity": case.key("X"),
        "to_entity": case.key("Z"),
        "statement": "陈青称 X 计划于六月一日在 Z 任职。",
        "auto_complete": True,
        "relation_type": "RELATED_TO",
        "predicate": "计划加入",
        "invalid_at_ts": 1,
        "tags": ["分析员标签"],
        "asserted_by": "值班员",
    }
    prepared = await service.prepare_relation(
        **case.scope, request=CreateRelationRequest.model_validate(request)
    )
    result = await service.create_relation(**case.scope, request=prepared)
    row = await case.props("VT_Relation", result["id"])
    assert row["valid_at_ts"] == 1717171200000
    assert row["modality"] == "planned" and row.get("invalid_at_ts") is None
    for field in ("relation_type", "predicate", "tags", "asserted_by"):
        assert row[field] == request[field]
    provider.classify_json.assert_awaited_once()
    prompt = json.loads(provider.classify_json.await_args.args[0][-1]["content"])
    assert prompt["from_entity"] == "X" and prompt["to_entity"] == "Z"
    assert prompt["case_timezone"] == "Asia/Taipei"
    with pytest.raises(AppError) as exc:
        await service.prepare_relation(
            **case.scope,
            request=CreateRelationRequest.model_validate(
                request | {"to_entity": "missing"}
            ),
        )
    assert (exc.value.status_code, exc.value.code, exc.value.details) == (
        409,
        "stale_version",
        {"reason": "graph_version_changed", "version": result["version"]},
    )
    with pytest.raises(AppError, match="endpoint") as exc:
        await service.prepare_relation(
            **case.scope,
            request=CreateRelationRequest.model_validate(
                request | {"to_entity": "missing", "version": result["version"]}
            ),
        )
    assert (exc.value.status_code, exc.value.code) == (404, "not_found")
    provider.classify_json.assert_awaited_once()

    fallback_service = V2CaseService(case.store)
    prepared = await fallback_service.prepare_relation(
        **case.scope,
        request=CreateRelationRequest(
            version=result["version"],
            from_entity=case.key("X"),
            to_entity=case.key("Z"),
            statement="X 认识 Z。",
            auto_complete=True,
        ),
    )
    fallback = await fallback_service.create_relation(**case.scope, request=prepared)
    row = await case.props("VT_Relation", fallback["id"])
    assert (
        row["relation_type"],
        row["predicate"],
        row["modality"],
        row["valid_at_ts"],
    ) == (
        "RELATED_TO",
        "关联",
        "stated",
        500,
    )


async def test_manual_relations_and_projection_resets(cases):
    service, create = cases
    case = await create()
    excerpt = "证" * 250
    await publish(
        case,
        relations=[supported_relation("r")],
        evidences=[supported_evidence("e", "r") | {"excerpt": excerpt}],
    )
    hypothesis = await service.create_relation(
        **case.scope,
        request=manual_relation(
            case,
            2,
            note="原始录入说明",
            derived_from=[
                {"kind": "relation", "id": "r"},
                {"kind": "source", "id": case.source_id},
            ],
        ),
    )
    manual = await service.create_relation(
        **case.scope, request=manual_relation(case, 3, "verified", confidence="high")
    )
    h = await case.props("VT_Relation", hypothesis["id"])
    assert (h["origin"], h["verification_origin"], h["verification_state"]) == (
        "manual",
        "auto",
        "unverified",
    )
    m = await case.props("VT_Relation", manual["id"])
    assert (m["verification_state"], m.get("confidence"), m["evidence_count"]) == (
        "verified",
        "high",
        0,
    )
    edited = await service.patch_relation(
        **case.scope,
        relation_id="r",
        hidden=True,
        request={
            "version": 1,
            "statement": "分析员修订",
            "tags": [],
            "verification_state": "refuted",
            "confidence": "low",
        },
    )
    assert edited.version == 5
    reset = await service.patch_relation(
        **case.scope,
        relation_id="r",
        request={"version": 2, "verification_state": None, "confidence": None},
    )
    assert reset.version == 6
    row = await case.props("VT_Relation", "r")
    assert row["statement"] == row["statement_override"] == "分析员修订"
    assert row["tags"] == row["tags_override"] == []
    assert row["hidden"]
    assert (row["verification_state"], row["verification_origin"]) == (
        "verified",
        "auto",
    )
    assert (row["confidence"], row["confidence_origin"]) == ("high", "auto")
    with pytest.raises(AppError) as stale:
        await service.patch_relation(
            **case.scope, relation_id="r", request={"version": 2}
        )
    assert (stale.value.status_code, stale.value.code) == (409, "stale_version")
    assert (
        await service.patch_relation(
            **case.scope, relation_id="r", request={"version": 3, "tags": []}
        )
    ).version == reset.version
    graph = await case.store.read_case_graph_raw(case.group_id, case.case_id)
    raw = next(row for row in graph["relations"] if row["id"] == hypothesis["id"])
    assert raw["is_unsourced_hypothesis"]
    assert raw["analyst_record"] == {
        "id": f"ar-{hypothesis['id']}",
        "record_kind": "analyst_record",
        "statement": "可能认识",
        "modality": "stated",
        "note": "原始录入说明",
        "created_at_ts": h["created_at_ts"],
    }
    assert (
        await service.read_relation_evidence(
            **case.scope, relation_id=hypothesis["id"], snapshot_version=None
        )
    ).evidences == []
    assert graph["derived_from"] == [
        {"relation_id": hypothesis["id"], "id": "r", "kind": "relation"},
        {"relation_id": hypothesis["id"], "id": case.source_id, "kind": "source"},
    ]
    assert all("embedding" not in r for r in graph["relations"])
    assert all("name_embedding" not in e for e in graph["entities"])
    assert graph["evidences"][0]["excerpt"] == excerpt[:240]
    assert (
        await service.read_relation_evidence(
            **case.scope, relation_id="r", snapshot_version=reset.version
        )
    ).evidences[0].excerpt == excerpt
    with pytest.raises(AppError) as stale_pin:
        await service.read_relation_evidence(
            **case.scope, relation_id="r", snapshot_version=5
        )
    assert stale_pin.value.code == "stale_version"
    result = await service.patch_relation(
        **case.scope,
        relation_id=manual["id"],
        request={"version": 1, "verification_state": None},
    )
    assert result.version == reset.version + 1
    m = await case.props("VT_Relation", manual["id"])
    assert (m["verification_state"], m["verification_origin"]) == ("unverified", "auto")
    assert m["confidence"] == "high"


@pytest.mark.parametrize(
    ("patch", "field", "value"),
    [
        ({"verification_state": "verified"}, "verification_state", "verified"),
        ({"verification_state": "refuted"}, "verification_state", "refuted"),
        ({"verification_state": None}, "verification_origin", "auto"),
        ({"statement": "核对后的陈述"}, "statement_override", "核对后的陈述"),
        ({"tags": ["待补证"]}, "tags_override", ["待补证"]),
    ],
)
async def test_relation_patch_records_undoable_manual_edits(cases, patch, field, value):
    service, create = cases
    case = await create()
    await publish(case)
    created = await service.create_relation(
        **case.scope, request=manual_relation(case, 2)
    )
    relation_id = created["id"]
    if patch == {"verification_state": None}:
        await service.patch_relation(
            **case.scope,
            relation_id=relation_id,
            request={"version": 1, "verification_state": "refuted"},
        )
    before = await case.props("VT_Relation", relation_id)
    result = await service.patch_relation(
        **case.scope,
        relation_id=relation_id,
        request={"version": before["version"], **patch},
    )
    assert result.decision_id
    repeat = await service.patch_relation(
        **case.scope,
        relation_id=relation_id,
        request={"version": before["version"] + 1, **patch},
    )
    assert repeat.version == result.version and repeat.decision_id is None
    audit = next(
        d
        for d in await service.list_decisions(**case.scope)
        if d.id == result.decision_id
    )
    assert (audit.action, audit.object_type, audit.object_id) == (
        "patch_relation",
        "relation",
        relation_id,
    )
    assert audit.undo.eligible and audit.undo.reason is None
    assert audit.before["relations"][relation_id][field] == before.get(field)
    assert audit.after["relations"][relation_id][field] == value
    undone = await service.undo_decision(**case.scope, decision_id=audit.id)
    assert undone.version == result.version + 1
    current = await case.props("VT_Relation", relation_id)
    assert current == before | {"version": before["version"] + 2}


async def test_conflict_check_preserves_manual_reviews_dedupes_automatic_and_checks_cas(
    cases,
):
    service, create = cases
    case = await create()
    await publish(
        case,
        relations=[supported_relation("r")],
        evidences=[supported_evidence("t1", "r")],
    )
    new = await service.create_relation(**case.scope, request=manual_relation(case, 2))
    relation_id = new["id"]
    manual = await service.create_manual_conflict(
        **case.scope,
        request={
            "version": new["version"],
            "conflict_relation_ids": [relation_id, "r"],
            "reason": "人工",
        },
    )

    class Classifier:
        async def classify_pairs(self, claim, candidates):
            assert claim.source_tier is None
            assert [row.id for row in candidates] == ["r"]
            return {
                "pairs": [{"candidate_id": "r", "label": "CONFLICT", "reason": "模型"}]
            }

    service = V2CaseService(
        case.store,
        RelationMatcher(Classifier(), model_version="script", prompt_version="1"),
    )

    async def plan_check(version):
        return await service.plan_relation_conflicts(
            **case.scope,
            relation_id=relation_id,
            request=CheckRelationConflictsRequest(version=version),
        )

    async def commit_check(version, assessed, conflicts):
        return await service.publish_relation_conflicts(
            **case.scope,
            relation_id=relation_id,
            expected_version=version,
            assessed_versions=assessed,
            conflicts=conflicts,
        )

    version = manual["version"]
    assessed, conflicts = await plan_check(version)
    await case.query(
        "MATCH (r:VT_Relation {group_id:$group_id,id:'r'}) SET r.version=r.version+1"
    )
    with pytest.raises(AppError) as stale:
        await commit_check(version, assessed, conflicts)
    assert stale.value.code == "stale_version"
    assert await case.query(
        "MATCH (r:VT_ReviewItem {group_id:$group_id}) RETURN count(r) AS count"
    ) == [{"count": 1}]

    created = await commit_check(version, *(await plan_check(version)))
    [auto_id] = created.created_review_ids
    assert created.existing_review_ids == [] and created.version == version + 1
    auto = await case.props("VT_ReviewItem", auto_id)
    assert auto["creation_origin"] == "auto" and "suggested_winner_id" not in auto
    with pytest.raises(AppError) as stale:
        await commit_check(version, assessed, conflicts)
    assert stale.value.code == "stale_version"
    replay = await commit_check(created.version, *(await plan_check(created.version)))
    assert replay.created_review_ids == [] and replay.existing_review_ids == [auto_id]
    assert replay.version == created.version


@pytest.mark.parametrize("statement_override", [None, "调查员修订后的主张"])
async def test_conflict_check_reads_retained_effective_statement(
    cases, statement_override
):
    service, create = cases
    case = await create()
    await publish(
        case,
        relations=[
            supported_relation("retained", manual=True)
            | {"statement_override": statement_override}
        ],
        evidences=[supported_evidence("original", "retained")],
    )
    deleted = await service.delete_source(
        **case.scope,
        source_id=case.source_id,
        expected_version=2,
        request={"retain_relation_ids": ["retained"]},
    )
    neighbor = await service.create_relation(
        **case.scope, request=manual_relation(case, deleted.version)
    )
    assert "statement" not in (await case.props("VT_Relation", "retained"))

    class Classifier:
        async def classify_pairs(self, claim, candidates):
            [candidate] = candidates
            assert claim.source_tier is None
            if claim.id == "retained":
                assert claim.statement == (statement_override or "")
            else:
                assert candidate.id == "retained"
                assert candidate.statement == statement_override
            return {"pairs": [{"candidate_id": candidate.id, "label": "CONFLICT"}]}

    service = V2CaseService(
        case.store,
        RelationMatcher(Classifier(), model_version="script", prompt_version="1"),
    )
    for relation_id in (neighbor["id"], "retained"):
        assessed, [conflict] = await service.plan_relation_conflicts(
            **case.scope,
            relation_id=relation_id,
            request=CheckRelationConflictsRequest(version=neighbor["version"]),
        )
        assert (
            set(conflict.member_relation_ids)
            == set(assessed)
            == {
                neighbor["id"],
                "retained",
            }
        )


async def test_f6_batched_evidence_matches_single_reads_and_enforces_pin(
    cases, monkeypatch
):
    service, create = cases
    case, foreign = await create(), await create()
    excerpt = "证" * 250
    published = await publish(
        case,
        relations=[supported_relation(key) for key in ("r", "next", "unsourced")],
        evidences=[
            supported_evidence("e1", "r") | {"excerpt": excerpt},
            supported_evidence("e2", "r"),
            supported_evidence("e3", "next"),
        ],
    )
    await publish(
        foreign,
        relations=[supported_relation("foreign")],
        source=foreign.key("foreign-source"),
    )
    ids = ["next", "unsourced", "r"]
    pinned = case.scope | {"snapshot_version": published["version"]}
    expected = {
        key: (await service.read_relation_evidence(**pinned, relation_id=key)).evidences
        for key in ids
    }
    assert expected["unsourced"] == []
    assert [item.id for item in expected["r"]] == ["e1", "e2"]
    assert expected["r"][0].excerpt == excerpt

    rows = AsyncMock(wraps=base._rows)
    with monkeypatch.context() as patch:
        patch.setattr(base, "_rows", rows)
        patch.setattr(reads, "_rows", rows)
        assert (
            await service.read_relations_evidence_batch(
                **pinned, relation_ids=[*ids, "r"]
            )
            == expected
        )
    before, evidence, after = rows.await_args_list
    assert before.args[0] is evidence.args[0] is after.args[0]
    assert evidence.kwargs["relation_ids"] == ids

    with pytest.raises(AppError) as missing:
        await service.read_relations_evidence_batch(
            **pinned, relation_ids=["r", "foreign"]
        )
    assert (missing.value.status_code, missing.value.code) == (404, "not_found")

    read_versions = case.store._case_versions
    preview = await service.preview_source_deletion(
        **case.scope, source_id=case.source_id
    )

    async def delete_after_first_check(*args, **kwargs):
        versions = await read_versions(*args, **kwargs)
        if versions[0] == published["version"]:
            await service.delete_source(
                **case.scope, source_id=case.source_id, expected_version=preview.version
            )
        return versions

    monkeypatch.setattr(case.store, "_case_versions", delete_after_first_check)
    for reason in ("deletion_version_changed", "graph_version_changed"):
        with pytest.raises(AppError) as stale:
            await service.read_relations_evidence_batch(**pinned, relation_ids=ids)
        assert (stale.value.status_code, stale.value.code) == (409, "stale_version")
        assert stale.value.details == {
            "reason": reason,
            "version": published["version"] + 1,
        }


async def test_graph_decision_filters_keep_legacy_records(cases):
    service, create = cases
    case = await create()
    await publish(case, relations=[supported_relation("r"), supported_relation("s")])
    edits = {}
    for relation_id in ("r", "s"):
        result = await service.patch_relation_times(
            **case.scope,
            relation_id=relation_id,
            request={"version": 1, "valid_at_ts": 21},
        )
        edits[relation_id] = result["decision_id"]
        saved = await case.props("IG_Decision", result["decision_id"])
        assert (saved["object_type"], saved["object_id"]) == ("relation", relation_id)

    await case.query(
        "MATCH (d:IG_Decision {group_id:$group_id,id:$id}) REMOVE d.object_type, d.object_id",
        id=edits["r"],
    )
    rows = await case.store.read_filtered_graph_decisions(
        **case.scope,
        filters={
            "object_type": "relation",
            "object_id": "r",
            "action": "patch_relation_times",
        },
        limit=None,
    )
    [record] = graph_decision_records(rows, case.case_id)
    assert (record.id, record.object_type, record.object_id) == (
        edits["r"],
        "relation",
        "r",
    )


async def test_time_edit_staleness_explicit_null_and_cas_undo(cases):
    service, create = cases
    case = await create()
    await publish(
        case,
        relations=[supported_relation("r"), supported_relation("trigger")],
        evidences=[supported_evidence("e", "r")],
        reviews=[
            {
                "id": "proposal",
                "kind": "timeline_proposal",
                "target_relation_id": "r",
                "trigger_relation_id": "trigger",
                "proposed_invalid_at_ts": 20,
            }
        ],
    )
    with pytest.raises(AppError) as invalid:
        await service.patch_relation_times(
            **case.scope, relation_id="r", request={"version": 1, "invalid_at_ts": 10}
        )
    assert (invalid.value.status_code, invalid.value.code) == (422, "invalid_state")
    edited = await service.patch_relation_times(
        **case.scope,
        relation_id="r",
        request={"version": 1, "valid_at_ts": 21, "invalid_at_ts": 30},
    )
    assert (await case.props("VT_ReviewItem", "proposal"))[
        "stale_reason"
    ] == "relation_time_changed"
    [decision] = await service.list_decisions(**case.scope)
    assert decision.id == edited["decision_id"]
    assert decision.before["relations"]["r"]["display_valid_at_ts"] == 10
    reverted = await service.undo_decision(
        **case.scope, decision_id=decision.id, expected_version=edited["version"]
    )
    original = await case.props("VT_Relation", "r")
    assert original["valid_at_inferred"] and original["display_valid_at_ts"] == 10
    assert "invalid_at_ts" not in original and "valid_at_ts" not in original
    assert not (await case.props("VT_ReviewItem", "proposal")).get("stale", False)
    with pytest.raises(AppError) as already_undone:
        await service.undo_decision(
            **case.scope, decision_id=decision.id, expected_version=reverted.version
        )
    assert already_undone.value.code == "not_undoable"

    first = await service.patch_relation_times(
        **case.scope,
        relation_id="r",
        request={"version": 3, "valid_at_ts": 10, "invalid_at_ts": 20},
    )
    assert not (await case.props("VT_Relation", "r"))["valid_at_inferred"]
    await service.patch_relation_times(
        **case.scope,
        relation_id="r",
        request={"version": 4, "valid_at_ts": None, "invalid_at_ts": None},
    )
    assert (await case.props("VT_Relation", "r"))["valid_at_inferred"]
    aba = await service.patch_relation_times(
        **case.scope,
        relation_id="r",
        request={"version": 5, "valid_at_ts": 10, "invalid_at_ts": 20},
    )
    with pytest.raises(AppError) as stale:
        await service.undo_decision(
            **case.scope,
            decision_id=first["decision_id"],
            expected_version=aba["version"],
        )
    assert (stale.value.status_code, stale.value.code) == (409, "stale_version")


@pytest_asyncio.fixture
async def layout_service(cases):
    service, _ = cases
    metadata = Neo4jStore.from_settings(get_settings())
    try:
        yield LayoutService(metadata, service._store, CaseEventBus())
    finally:
        await metadata.close()


async def test_manual_entity_overlay_merge_split_and_layout(cases, layout_service):
    service, create = cases
    case = await create()
    x_id, y_id, manual_id = map(case.key, ("X", "Y", "manual"))
    await publish(case, relations=[relation("r", "Y", "Z")])
    data = {"name": "成员", "type": "Person", "aliases": ["笔名"], "notes": "核实"}
    created = await service.create_manual_entity(
        **case.scope, entity_id=manual_id, request=data
    )
    assert (
        await service.create_manual_entity(
            **case.scope, entity_id=manual_id, request=data
        )
    ).version == created.version
    overlay = await service.patch_entity_overlay(
        **case.scope,
        entity_id=manual_id,
        expected_version=created.version,
        display_name=" 昵称 ",
        hidden=True,
        first_seen_override_ts=15,
    )
    layout_scope = case.scope | {"owner_id": None}
    layout = await layout_service.command(
        case.case_id,
        layout_scope,
        PatchLayoutRequest(
            layout_version=0,
            snapshot_version=overlay.version,
            operation="anchor",
            positions={
                manual_id: {"x": 2, "y": 3},
                x_id: {"x": 4, "y": 5},
            },
        ),
    )
    assert layout.version == 1
    merged = await service.merge_entities(
        **case.scope,
        member_id=manual_id,
        target_id=x_id,
        expected_version=overlay.version,
    )
    merged = await service.merge_entities(
        **case.scope,
        member_id=y_id,
        target_id=x_id,
        expected_version=merged.version,
    )
    layout = await layout_service.command(
        case.case_id,
        layout_scope,
        UpdateLayoutRequest(layout_version=1, positions={x_id: {"x": 6, "y": 7}}),
    )
    assert layout.positions[manual_id].x == 2
    split = await service.split_entity_member(
        **case.scope, member_id=manual_id, expected_version=merged.version
    )
    assert await case.store.get_case_versions(case.group_id, case.case_id) == (
        split.version,
        0,
        2,
    )
    graph = await case.store.read_case_graph_raw(case.group_id, case.case_id)
    [manual] = [e for e in graph["entities"] if e["uuid"] == manual_id]
    assert manual["vt_manual_aliases"] == ["笔名"]
    [props] = graph["entity_overlays"]
    assert (
        props["display_name"],
        props["hidden"],
        props["first_seen_override_ts"],
    ) == ("昵称", True, 15)
    assert [row["member_id"] for row in graph["merges"]] == [y_id]
    assert graph["relations"][0]["raw_from_entity"] == y_id
    assert graph["layout"]["positions"][manual_id] == {"x": 2, "y": 3}


async def test_multi_entity_merge_preserves_groups_and_records_one_undo(cases):
    service, create = cases
    case = await create()
    m_id, n_id, u_id, v_id, w_id, x_id, y_id = map(
        case.key, ("M", "N", "U", "V", "W", "X", "Y")
    )
    await case.source()
    await case.publish(
        case.plan(
            entities=[entity(i) for i in ("X", "Y", "W", "M", "N", "U", "V", "Z")],
            relations=[relation("internal", "N", "W"), relation("external", "N", "Z")],
            evidences=[evidence("observation", "external", "N", "Z")],
            reviews=[
                {
                    "id": "conflict",
                    "kind": "conflict",
                    "conflict_relation_ids": ["internal", "external"],
                }
            ],
        )
    )
    version = 2
    for member, parent in (
        (m_id, y_id),
        (n_id, m_id),
        (v_id, u_id),
    ):
        merged = await service.merge_entities(
            **case.scope, member_id=member, target_id=parent, expected_version=version
        )
        version = merged.version
    version = (
        await service.patch_entity_overlay(
            **case.scope,
            entity_id=x_id,
            expected_version=version,
            display_name="原显示名",
            hidden=True,
        )
    ).version
    await case.query(
        "CREATE (:IG_Layout {group_id:$group_id,id:$case_id,version:1,positions_json:$positions})",
        positions=json.dumps({n_id: {"x": 3, "y": 4}, x_id: {"x": 1, "y": 2}}),
    )
    before = await case.store.read_case_graph_raw(**case.scope)
    old_decisions = await service.list_decisions(**case.scope)
    old_roots = await case.store.get_active_root_map(case.group_id)
    assert old_roots[n_id] == y_id
    aliases = [w_id, y_id]
    merged = await service.merge_entities(
        **case.scope,
        member_ids=aliases,
        target_id=x_id,
        canonical_name=" 统一名称 ",
        expected_version=version,
    )
    assert merged.version == version + 1
    after = await case.store.read_case_graph_raw(**case.scope)
    before_links = {row["member_id"]: row for row in before["merges"]}
    links = {row["member_id"]: row for row in after["merges"]}
    assert {i: links[i] for i in before_links} == before_links
    assert [links[i]["parent_id"] for i in aliases] == [x_id, x_id]
    for key in ("layout", "relations", "evidences", "reviews"):
        assert before[key] == after[key]
    old_versions = {row["uuid"]: row["version"] for row in before["entities"]}
    expected_versions = {
        i: v
        + (
            i
            in {
                x_id,
                y_id,
                w_id,
                m_id,
                n_id,
            }
        )
        for i, v in old_versions.items()
    }
    assert {
        row["uuid"]: row["version"] for row in after["entities"]
    } == expected_versions
    [overlay] = after["entity_overlays"]
    assert overlay["display_name"] == "统一名称" and overlay["hidden"]
    [canonical] = [row for row in after["entities"] if row["uuid"] == x_id]
    assert canonical["name"] == "X"

    decisions = await service.list_decisions(**case.scope)
    [decision] = [
        item for item in decisions if item.id not in {d.id for d in old_decisions}
    ]
    assert (decision.action, decision.object_type, decision.object_id) == (
        "merge_entities",
        "entity",
        x_id,
    )
    merge_ids = [links[i]["merge_id"] for i in aliases]
    assert len(set(merge_ids) | {row["merge_id"] for row in before_links.values()}) == 5
    assert decision.inputs == {
        "canonical_id": x_id,
        "alias_ids": aliases,
        "merge_ids": merge_ids,
        "target_revisions": [
            {"label": "Entity", "id": i, "version": expected_versions[i]}
            for i in (
                m_id,
                n_id,
                w_id,
                x_id,
                y_id,
            )
        ],
    }
    assert decision.before["parents"] == {
        i: {"parent": None, "link": None} for i in aliases
    }
    assert [
        decision.after["parents"][i]["link"]["merge_id"] for i in aliases
    ] == merge_ids
    assert decision.before["display_name"] == "原显示名"
    assert decision.after["display_name"] == "统一名称"
    undone = await service.undo_decision(
        **case.scope, decision_id=decision.id, expected_version=merged.version
    )
    assert undone.version == merged.version + 1
    assert await case.store.get_active_root_map(case.group_id) == old_roots
    restored = await case.store.read_case_graph_raw(**case.scope)
    assert restored["merges"] == before["merges"]
    [overlay] = restored["entity_overlays"]
    assert overlay["display_name"] == "原显示名" and overlay["hidden"]
    [inverse] = [
        row
        for row in await service.list_decisions(**case.scope)
        if row.caused_by_decision_id == decision.id
    ]
    assert (inverse.object_type, inverse.object_id, inverse.action) == (
        "entity",
        x_id,
        "undo:merge_entities",
    )
    assert inverse.inputs == decision.inputs
    remerged = await service.merge_entities(
        **case.scope,
        member_ids=aliases,
        target_id=x_id,
        expected_version=undone.version,
    )
    await service.split_entity_member(
        **case.scope, member_id=y_id, expected_version=remerged.version
    )
    roots = await case.store.get_active_root_map(case.group_id)
    assert roots == old_roots | {w_id: x_id}


@pytest.mark.parametrize("change", ["rename", "delete"])
async def test_multi_entity_merge_undo_rejects_dependent_change(cases, change):
    service, create = cases
    case = await create()
    x_id = case.key("X")
    await publish(case)
    merged = await case.store.merge_entities(
        **case.scope,
        member_ids=[case.key("Y"), case.key("Z")],
        target_id=x_id,
        expected_version=2,
    )
    if change == "rename":
        edited = await service.patch_entity_overlay(
            **case.scope,
            entity_id=x_id,
            display_name="改名",
            expected_version=merged["version"],
        )
        code = "stale_version"
    else:
        targets = {"entity_ids": [x_id], "relation_ids": []}
        preview = await service.preview_object_deletion(**case.scope, request=targets)
        edited = await service.delete_objects(
            **case.scope,
            request=targets | {"expected_target_versions": preview.target_versions},
        )
        code = "not_undoable"
    with pytest.raises(AppError) as rejected:
        await service.undo_decision(
            **case.scope,
            decision_id=merged["decision_id"],
            expected_version=edited.version,
        )
    assert rejected.value.code == code
    if change == "rename":
        assert rejected.value.details == {"reason": "target_revision_changed"}
    assert (await case.store.get_case_versions(**case.scope))[0] == edited.version


@pytest.mark.parametrize(
    ("convert_note", "expected_note"),
    [({}, None), ({"note": " 转为冲突 "}, "转为冲突")],
    ids=["no-note", "written-note"],
)
async def test_manual_conflict_review_actions_and_undo(
    cases, convert_note, expected_note
):
    service, create = cases
    case = await create()
    await publish(
        case,
        relations=[supported_relation("r"), supported_relation("m", manual=True)],
        evidences=[supported_evidence("e", "r")],
        reviews=[
            {
                "id": "timeline",
                "kind": "timeline_proposal",
                "target_relation_id": "r",
                "trigger_evidence_id": "e",
                "proposed_invalid_at_ts": 20,
            }
        ],
    )
    conflict = await service.create_manual_conflict(
        **case.scope,
        request={"version": 2, "conflict_relation_ids": ["r", "m"], "reason": "冲突"},
    )
    assert (await case.props("VT_Relation", "r"))["verification_state"] == "unverified"
    assert (await case.props("VT_Relation", "m"))["verification_state"] == "verified"
    held = await service.resolve_review(
        **case.scope,
        review_id=conflict["id"],
        request={"version": 1, "action": "hold", "note": "保留"},
    )
    open_review = await case.props("VT_ReviewItem", conflict["id"])
    assert (open_review["status"], open_review["resolution_note"]) == ("open", "保留")
    dismissed = await service.resolve_review(
        **case.scope,
        review_id=conflict["id"],
        request={"version": 2, "action": "dismiss"},
        expected_version=held["version"],
    )
    assert "resolution_note" not in await case.props("VT_ReviewItem", conflict["id"])
    assert (await case.props("VT_Relation", "r"))["verification_state"] == "verified"
    await service.undo_decision(
        **case.scope,
        decision_id=dismissed["decision_id"],
        expected_version=dismissed["version"],
    )
    assert (await case.props("VT_Relation", "r"))["verification_state"] == "unverified"
    restored = await case.props("VT_ReviewItem", conflict["id"])
    assert (restored["status"], restored["resolution_note"]) == ("open", "保留")
    adjudicated = await service.resolve_review(
        **case.scope,
        review_id=conflict["id"],
        request={
            "version": 4,
            "action": "adjudicate",
            "note": "复核",
            "verification_states": {"r": "verified", "m": "refuted"},
        },
    )
    assert (await case.props("VT_Relation", "r"))["verification_origin"] == "manual"
    approved = await service.resolve_review(
        **case.scope,
        review_id="timeline",
        expected_version=adjudicated["version"],
        request={
            "version": 1,
            "action": "approve",
            "note": None,
            "approved_invalid_at_ts": 30,
        },
    )
    assert (await case.props("VT_Relation", "r"))["invalid_at_ts"] == 30
    reopened = await service.undo_decision(
        **case.scope,
        decision_id=approved["decision_id"],
        expected_version=approved["version"],
    )
    assert "invalid_at_ts" not in await case.props("VT_Relation", "r")
    held_timeline = await service.resolve_review(
        **case.scope,
        review_id="timeline",
        expected_version=reopened.version,
        request={"version": 3, "action": "hold", "note": "待补证"},
    )
    target = await case.props("VT_Relation", "r")
    counterpart = await case.props("VT_Relation", "m")
    original_conflict = await case.props("VT_ReviewItem", conflict["id"])
    converted = await service.resolve_review(
        **case.scope,
        review_id="timeline",
        expected_version=held_timeline["version"],
        request={
            "version": 4,
            "action": "convert_to_conflict",
            "counterpart_relation_id": "m",
        }
        | convert_note,
    )
    graph = await case.store.read_case_graph_raw(case.group_id, case.case_id)
    [new_conflict] = [r for r in graph["reviews"] if r["status"] == "open"]
    assert new_conflict["conflict_relation_ids"] == ["m", "r"]
    assert new_conflict["reason"] == (expected_note or "")
    assert await case.props("VT_Relation", "r") == target
    assert await case.props("VT_Relation", "m") == counterpart

    decisions = {row.id: row for row in await service.list_decisions(**case.scope)}
    assert decisions[held["decision_id"]].note == "保留"
    assert decisions[adjudicated["decision_id"]].note == "复核"
    dismissal = decisions[dismissed["decision_id"]]
    assert dismissal.note is None and dismissal.undone
    assert dismissal.before["review"]["resolution_note"] == "保留"
    assert dismissal.after["review"]["resolution_note"] is None
    approval = decisions[approved["decision_id"]]
    assert approval.note is None and approval.undone
    assert approval.before["relations"]["r"]["invalid_at_ts"] is None
    assert approval.after["relations"]["r"]["invalid_at_ts"] == 30

    conversion = decisions[converted["decision_id"]]
    assert (conversion.object_type, conversion.object_id, conversion.action) == (
        "review",
        "timeline",
        "convert_to_conflict",
    )
    assert conversion.note == expected_note
    assert conversion.before["review_id"] == conversion.after["review_id"] == "timeline"
    assert conversion.before["review"]["resolution_note"] == "待补证"
    assert conversion.after["review"]["resolution_note"] == expected_note
    assert conversion.before["review"]["status"] == "open"
    assert conversion.after["review"]["status"] == "resolved"
    assert conversion.before["relations"] == conversion.after["relations"] == {}
    assert conversion.after["created_review_id"] == new_conflict["id"]
    assert {
        (row["label"], row["id"]): row["version"]
        for row in conversion.inputs["target_revisions"]
    } == {
        ("VT_ReviewItem", "timeline"): 5,
        ("VT_ReviewItem", new_conflict["id"]): new_conflict["version"],
        ("VT_Relation", "r"): target["version"],
        ("VT_Relation", "m"): counterpart["version"],
        ("VT_Evidence", "e"): (await case.props("VT_Evidence", "e"))["version"],
    }
    await service.undo_decision(
        **case.scope,
        decision_id=converted["decision_id"],
        expected_version=converted["version"],
    )
    assert await case.props("VT_ReviewItem", new_conflict["id"]) is None
    assert await case.props("VT_ReviewItem", conflict["id"]) == original_conflict
    timeline = await case.props("VT_ReviewItem", "timeline")
    assert (timeline["status"], timeline["resolution_note"]) == ("open", "待补证")


@pytest.mark.parametrize("retain", [False, True])
async def test_rule_2a_deletion_preview_and_execute(cases, retain):
    service, create = cases
    case = await create()
    await publish(
        case,
        relations=[supported_relation("r", manual=True), supported_relation("auto")],
        evidences=[
            supported_evidence("r-e", "r"),
            supported_evidence("auto-e", "auto"),
        ],
    )
    preview = await service.preview_source_deletion(
        **case.scope, source_id=case.source_id
    )
    assert preview.can_delete and preview.version == 2
    assert preview.deleted_relation_ids == [
        "auto",
        "r",
    ] and preview.retainable_relation_ids == ["r"]
    with pytest.raises(AppError) as ineligible:
        await service.delete_source(
            **case.scope,
            source_id=case.source_id,
            expected_version=2,
            request={"retain_relation_ids": ["auto"]},
        )
    assert (ineligible.value.status_code, ineligible.value.code) == (
        422,
        "invalid_state",
    )
    assert await case.props("IG_Source", case.source_id) is not None
    deleted = await service.delete_source(
        **case.scope,
        source_id=case.source_id,
        expected_version=2,
        request=SourceDeletionRequestV2(retain_relation_ids=["r"] if retain else []),
    )
    assert deleted.version == 3
    assert await case.props("IG_Source", case.source_id) is None
    assert await case.props("VT_Relation", "auto") is None
    assert await case.props("VT_Evidence", "r-e") is None
    assert await case.store.get_case_versions(case.group_id, case.case_id) == (3, 3, 0)
    row = await case.props("VT_Relation", "r")
    if retain:
        assert row["origin"] == "manual" and row["evidence_deleted"]
        assert "confidence" not in row and "statement" not in row
    else:
        assert row is None


async def test_permanent_object_deletion_expands_merge_and_preserves_sources(cases):
    service, create = cases
    case = await create()
    x_id, y_id, z_id = map(case.key, ("X", "Y", "Z"))
    await publish(
        case,
        relations=[supported_relation("r"), supported_relation("other")],
        evidences=[supported_evidence("e", "r")],
        reviews=[
            {
                "id": "conflict",
                "kind": "conflict",
                "conflict_relation_ids": ["r", "other"],
            }
        ],
    )
    merged = await service.merge_entities(
        **case.scope,
        member_id=x_id,
        target_id=y_id,
        expected_version=2,
    )
    targets = {"entity_ids": [y_id]}
    preview = await service.preview_object_deletion(**case.scope, request=targets)
    assert preview.can_delete and preview.version == merged.version
    assert preview.deleted_entity_ids == [x_id, y_id]
    assert preview.deleted_relation_ids == ["other", "r"]
    assert (
        preview.affected_review_ids == ["conflict"]
        and len(preview.affected_merge_ids) == 1
    )
    result = await service.delete_objects(
        **case.scope,
        request=targets | {"expected_target_versions": preview.target_versions},
    )
    assert result.version == merged.version + 1
    deletion = next(
        d
        for d in await service.list_decisions(**case.scope)
        if d.action == "delete_objects"
    )
    assert deletion.undo.model_dump() == {"eligible": False, "reason": "irreversible"}
    assert deletion.after["relations"] == [{"id": "other"}, {"id": "r"}]
    assert await case.props("VT_Relation", "r") is None
    assert await case.props("VT_Evidence", "e") is None
    assert await case.props("VT_ReviewItem", "conflict") is None
    assert await case.props("IG_Source", case.source_id) is not None
    assert await case.query(
        """
        MATCH (ep:Episodic {group_id:$group_id,name:$episode})
        OPTIONAL MATCH (ep)-[:MENTIONS]->(e:Entity {group_id:$group_id})
        RETURN collect(e.uuid) AS mentions
        """,
        episode=case.key("s:0"),
    ) == [{"mentions": [z_id]}]


async def test_object_deletion_ignores_queue_and_unrelated_publication_but_blocks_processing_entities(
    cases,
):
    service, create = cases
    case = await create()
    unrelated_id = case.key("unrelated")
    await publish(case, relations=[supported_relation("r"), supported_relation("s")])
    await case.source(case.key("waiting"))
    await case.query(
        "MATCH (s:IG_Source {group_id:$group_id,id:'waiting'}) SET s.status='queued'"
    )
    targets = {"relation_ids": ["r"]}
    preview = await service.preview_object_deletion(**case.scope, request=targets)
    assert preview.can_delete and preview.target_versions == {"r": 1}
    await case.source(unrelated_id)
    published = await case.publish(
        case.plan(unrelated_id, entities=[entity("W")]), unrelated_id
    )
    deleted = await service.delete_objects(
        **case.scope,
        request=targets
        | {
            "expected_target_versions": preview.target_versions,
            "version": preview.version,
        },
    )
    assert deleted.version == published["version"] + 1
    ent = {"entity_ids": [case.key("X")]}
    assert (await service.preview_object_deletion(**case.scope, request=ent)).can_delete
    await case.store.claim_chunk(**case.attempt(case.key("waiting")))
    blocked = await service.preview_object_deletion(**case.scope, request=ent)
    assert not blocked.can_delete and blocked.blocked_reason == "source_busy"
    with pytest.raises(AppError) as busy:
        await service.delete_objects(
            **case.scope,
            request=ent | {"expected_target_versions": blocked.target_versions},
        )
    assert (busy.value.status_code, busy.value.code, busy.value.details) == (
        409,
        "invalid_state",
        {"reason": "source_busy"},
    )
    rel = {"relation_ids": ["s"]}
    available = await service.preview_object_deletion(**case.scope, request=rel)
    assert available.can_delete
    await service.delete_objects(
        **case.scope,
        request=rel | {"expected_target_versions": available.target_versions},
    )
    assert await case.props("VT_Relation", "s") is None
    assert (await case.props("IG_Chunk", case.key("waiting:0")))[
        "status"
    ] == "processing"


@pytest.mark.parametrize("drift", ["version", "missing", "set"])
async def test_object_deletion_stale_target_cas(cases, drift):
    service, create = cases
    case = await create()
    await publish(case, relations=[supported_relation("r")])
    targets = (
        {"entity_ids": [case.key("X")]} if drift == "set" else {"relation_ids": ["r"]}
    )
    preview = await service.preview_object_deletion(**case.scope, request=targets)
    if drift == "version":
        await service.patch_relation(
            **case.scope, relation_id="r", request={"version": 1, "tags": ["更新"]}
        )
    elif drift == "missing":
        await service.delete_objects(
            **case.scope,
            request=targets | {"expected_target_versions": preview.target_versions},
        )
    else:
        await service.create_relation(
            **case.scope, request=manual_relation(case, preview.version)
        )
    version = (await case.store.get_case_versions(**case.scope))[0]
    with pytest.raises(AppError) as stale:
        await service.delete_objects(
            **case.scope,
            request=targets | {"expected_target_versions": preview.target_versions},
        )
    assert (stale.value.status_code, stale.value.code, stale.value.details) == (
        409,
        "stale_version",
        {"reason": "target_revision_changed"},
    )
    assert (await case.store.get_case_versions(**case.scope))[0] == version


async def test_cross_case_references_fail_with_404(cases):
    service, create = cases
    local, other = await create(), await create()
    await publish(local)
    await publish(
        other,
        source=other.key("foreign-source"),
        relations=[supported_relation("foreign")],
    )
    for call in (
        lambda: service.create_relation(
            **local.scope,
            request=manual_relation(
                local, 2, derived_from=[{"kind": "relation", "id": "foreign"}]
            ),
        ),
        lambda: service.patch_relation(
            **local.scope, relation_id="foreign", request={"version": 1}
        ),
        lambda: service.read_relation_evidence(
            **local.scope, relation_id="foreign", snapshot_version=None
        ),
        lambda: service.preview_object_deletion(
            **local.scope, request={"relation_ids": ["foreign"]}
        ),
    ):
        with pytest.raises(AppError) as missing:
            await call()
        assert (missing.value.status_code, missing.value.code) == (404, "not_found")
    assert (await other.props("VT_Relation", "foreign"))["version"] == 1
