"""Offline v2.1 contract tests for F1–F6."""

import json
from typing import get_args

import pytest
from fastapi import FastAPI
from pydantic import MISSING, TypeAdapter, ValidationError

from app import v2_schemas as v2
from app.api.v2_fixture import validate_v2_bundle
from tests.fixtures_v2 import build_minimal_v2_fixture

CREATE_RELATION = {
    "version": 4,
    "from_entity": "a",
    "to_entity": "b",
    "relation_type": "LOCATED_AT",
    "predicate": "位于",
    "statement": "站点位于河边。",
    "modality": "stated",
    "valid_at_ts": 1000,
}
ANALYST_RECORD = {
    "id": "analyst-1",
    "statement": "站点位于河边。",
    "modality": "stated",
    "note": "待跟进",
    "created_at_ts": 1000,
}
RESOLVE = {"version": 4, "note": "已复核"}
CONFLICT = {
    "version": 4,
    "conflict_relation_ids": ["r1", "r2"],
    "reason": "证据存在分歧",
}
OBJECT_PREVIEW = {
    "version": 4,
    "can_delete": True,
    "blocked_reason": None,
    "deleted_entity_ids": [],
    "deleted_relation_ids": ["r1"],
    "affected_review_ids": [],
    "affected_merge_ids": [],
}


@pytest.fixture
def wire_bundle(monkeypatch):
    def validate_wire_bundle(snapshot_data, evidence_map):
        # Phase 1B owns upgrading the shared fixture producer.
        if snapshot_data["schema_version"] == "2.0":
            snapshot_data["schema_version"] = "2.1"
            for relation in snapshot_data["relations"]:
                relation.pop("has_new_evidence_hint", None)
                if relation["verification_state"] == "hypothesis":
                    relation["verification_state"] = "unverified"
        return validate_v2_bundle(snapshot_data, evidence_map)

    with monkeypatch.context() as patch:
        patch.setattr("app.api.v2_fixture.validate_v2_bundle", validate_wire_bundle)
        snapshot, evidence_map = build_minimal_v2_fixture()
    return json.loads(snapshot.model_dump_json()), {
        key: json.loads(value.model_dump_json()) for key, value in evidence_map.items()
    }


def assert_openapi(dto):
    app = FastAPI()

    def echo(payload):
        return payload

    echo.__annotations__ = {"payload": dto}
    app.post("/contract", response_model=dto)(echo)
    schema = app.openapi()
    route = schema["paths"]["/contract"]["post"]
    request = route["requestBody"]["content"]["application/json"]["schema"]
    response = route["responses"]["200"]["content"]["application/json"]["schema"]
    if dto is v2.ReviewResolveRequest:
        for item in (request, response):
            assert item["discriminator"]["propertyName"] == "action"
            assert set(item["discriminator"]["mapping"]) == {
                "adjudicate",
                "approve",
                "convert_to_conflict",
                "dismiss",
                "hold",
            }
        for ref in request["discriminator"]["mapping"].values():
            model = schema["components"]["schemas"][ref.rsplit("/", 1)[-1]]
            assert "note" not in model["required"]
            assert {item["type"] for item in model["properties"]["note"]["anyOf"]} == {
                "string",
                "null",
            }
    else:
        components = schema["components"]["schemas"]
        for item in (request, response):
            model = components[item["$ref"].rsplit("/", 1)[-1]]
            if dto is v2.SnapshotV2:
                assert ("timeline" in model["required"]) is (item is response)
                timeline_ref = model["properties"]["timeline"]["$ref"]
                timeline = components[timeline_ref.rsplit("/", 1)[-1]]
                assert set(timeline["properties"]) == {
                    "min_ts",
                    "max_ts",
                    "milestones",
                }


@pytest.mark.parametrize(
    ("dto", "data"),
    [
        (
            v2.CreateRelationRequest,
            CREATE_RELATION | {"tags": ["计划"], "note": "待跟进"},
        ),
        (v2.AnalystRecord, ANALYST_RECORD),
        (
            v2.PatchRelationRequest,
            {"version": 4, "tags": [], "verification_state": None},
        ),
        (v2.PatchRelationTimesRequest, {"version": 4, "valid_at_ts": None}),
        (v2.CheckRelationConflictsRequest, {"version": 4}),
        (
            v2.CheckRelationConflictsResponse,
            {
                "relation_id": "r1",
                "version": 5,
                "created_review_ids": ["review-1"],
                "existing_review_ids": [],
            },
        ),
        (v2.ConflictCreateRequest, CONFLICT),
        (v2.ReviewResolveRequest, RESOLVE | {"action": "hold"}),
        (
            v2.DecisionRecordV2,
            {
                "id": "d1",
                "case_id": "c1",
                "object_type": "relation",
                "object_id": "r1",
                "action": "set_verification",
                "actor": "analyst",
                "inputs": {},
                "before": {"verification_state": "unverified"},
                "after": {"verification_state": "verified"},
                "note": None,
                "caused_by_decision_id": None,
                "undone": False,
                "undone_by_decision_id": None,
                "created_at_ts": 1000,
                "undo": {"eligible": True, "reason": None},
            },
        ),
        (
            v2.SourceDeletionPreviewV2,
            OBJECT_PREVIEW
            | {"retainable_relation_ids": ["r1"], "retained_relation_ids": []},
        ),
        (v2.SourceDeletionRequestV2, {"retain_relation_ids": ["r1"]}),
        (v2.ObjectDeletionPreviewV2, OBJECT_PREVIEW | {"target_versions": {"r1": 4}}),
        (v2.ObjectDeleteTargets, {"entity_ids": ["a"]}),
        (
            v2.ObjectDeletionRequestV2,
            {"expected_target_versions": {"r1": 4}, "relation_ids": ["r1"]},
        ),
        (v2.VersionResponse, {"version": 4}),
        (
            v2.HealthResponse,
            {"status": "ok", "app_mode": "fixture", "auth_required": False},
        ),
        (v2.CaseBrief, {"version": 4, "text": "", "updated_at_ts": 1000}),
        (
            v2.ProviderLLMInfo,
            {"model": "test", "thinking_levels": [], "recipient_hosts": []},
        ),
        (
            v2.ImageDraft,
            {
                "id": "draft1",
                "expires_at_ts": 1000,
                "status": "failed",
                "images": [],
                "machine_text": "",
            },
        ),
        (
            v2.SourceImport,
            {
                "id": "import1",
                "name": "离线来源",
                "created_at_ts": 1000,
                "items": [
                    {
                        "id": "item1",
                        "kind": "document",
                        "paths": ["notes.txt"],
                        "title": "说明",
                        "reference_time_ts": 1000,
                        "notes": None,
                        "reliability_tier": None,
                        "speaker": None,
                        "review": False,
                        "status": "awaiting_upload",
                        "source_id": None,
                        "draft_id": None,
                        "error": None,
                    }
                ],
            },
        ),
        (
            v2.TemplateConfig,
            {
                "id": "general",
                "version": "1.1.0",
                "name": "通用",
                "description": "共享抽取配置",
                "default_granularity": "day",
                "default_timezone": "UTC",
                "entity_subtypes": {},
                "edge_type_map": [],
                "tiers": [{"tier": 1, "label": "T1", "description": "一手证据"}],
                "source_types": [],
                "extraction_instructions": "",
            },
        ),
    ],
)
def test_wire_dto_json_and_openapi(dto, data):
    adapter = TypeAdapter(dto)
    model = adapter.validate_python(data)
    assert adapter.validate_json(adapter.dump_json(model)) == model
    assert_openapi(dto)


@pytest.mark.parametrize(
    "legacy_window", [None, {"start_ts": 100, "end_ts": 500, "coverage_ratio": 0.75}]
)
def test_legacy_exported_timeline_loads_with_current_shape(wire_bundle, legacy_window):
    snapshot_data, evidence = wire_bundle
    legacy_timeline = snapshot_data["timeline"] | {"dense_window": legacy_window}
    snapshot, _ = validate_v2_bundle(
        snapshot_data | {"timeline": legacy_timeline}, evidence
    )
    output = json.loads(snapshot.model_dump_json())["timeline"]
    assert output == snapshot_data["timeline"]
    assert set(output) == {"min_ts", "max_ts", "milestones"}
    with pytest.raises(ValidationError, match="unknown"):
        v2.TimelineSummary.model_validate(legacy_timeline | {"unknown": 1})


def test_fixture_json_and_openapi(wire_bundle):
    snapshot, evidence = validate_v2_bundle(*wire_bundle)
    assert snapshot == v2.SnapshotV2.model_validate_json(snapshot.model_dump_json())
    assert validate_v2_bundle(snapshot, evidence) == (snapshot, evidence)
    assert snapshot.schema_version == "2.1"
    assert get_args(v2.VerificationState) == ("unverified", "verified", "refuted")
    assert get_args(v2.SourceRecordKind) == ("source_excerpt", "analyst_record")
    assert snapshot.case.read_only and snapshot.case.is_sample
    assert snapshot.case.settings.thinking == v2.ThinkingSettings()
    assert len(snapshot.entities) == 3
    assert (
        snapshot.entities[0].merged_members[0].id
        == snapshot.relations[0].raw_from_entity
    )
    assert {relation.verification_state for relation in snapshot.relations} == set(
        get_args(v2.VerificationState)
    )
    automatic_verified = [
        relation
        for relation in snapshot.relations
        if relation.verification_origin == "auto"
        and relation.verification_state == "verified"
    ]
    assert {relation.modality for relation in automatic_verified} == {
        "stated",
        "denied",
    }
    assert all(
        relation.evidences[0].reliability_tier == 1 for relation in automatic_verified
    )
    assert {review.kind for review in snapshot.reviews} == {
        "conflict",
        "timeline_proposal",
    }
    assert snapshot.reviews[1].trigger_relation_id is None
    assert snapshot.reviews[1].trigger_evidence_id is not None
    assert {source.reliability_tier for source in snapshot.sources} == {1, 2}
    for entry in evidence.values():
        assert entry == v2.RelationEvidenceResponse.model_validate_json(
            entry.model_dump_json()
        )
    assert_openapi(v2.SnapshotV2)
    assert_openapi(v2.RelationEvidenceResponse)


def test_canonical_wire_fields(wire_bundle):
    snapshot, evidence_map = wire_bundle
    assert set(snapshot) == {
        "schema_version",
        "case",
        "version",
        "entities",
        "relations",
        "reviews",
        "sources",
        "layout",
        "timeline",
    }
    with pytest.raises(ValidationError, match="schema_version"):
        v2.SnapshotV2.model_validate(snapshot | {"schema_version": "2.0"})
    assert set(snapshot["case"]) == {
        "id",
        "name",
        "template",
        "template_version",
        "timezone",
        "settings",
        "read_only",
        "is_sample",
        "deletion_pending",
    }
    assert set(evidence_map["duty"]) == {"relation_id", "evidences"}
    assert set(v2.EvidenceDetail.model_fields) - set(
        v2.EvidenceSummary.model_fields
    ) == {
        "raw_from_entity",
        "raw_to_entity",
        "statement",
        "modality",
        "asserted_by",
        "auto_tags",
        "valid_at_ts",
        "invalid_at_ts",
        "chunk",
    }
    assert v2.SourceDeletionRequestV2().model_dump() == {"retain_relation_ids": []}
    with pytest.raises(ValidationError, match="Extra inputs"):
        v2.SourceDeletionRequestV2.model_validate({"expected_version": 4})
    with pytest.raises(ValidationError, match="Extra inputs"):
        v2.RelationEvidenceResponse.model_validate(
            evidence_map["duty"] | {"version": 4}
        )
    with pytest.raises(ValidationError, match="Extra inputs"):
        v2.EvidenceDetail.model_validate(
            evidence_map["duty"]["evidences"][0] | {"eligible_for_rule_1a": True}
        )
    assert "null" not in str(v2.EntityV2.model_json_schema()["properties"]["subtype"])
    assert "statement" in v2.Relation.model_json_schema()["required"]


@pytest.mark.parametrize("model", [v2.EvidenceSummary, v2.EvidenceDetail])
def test_source_excerpt_discriminator_and_provenance(wire_bundle, model):
    detail = wire_bundle[1]["duty"]["evidences"][0]
    assert detail["record_kind"] == "source_excerpt"
    data = {key: value for key, value in detail.items() if key in model.model_fields}
    data.pop("record_kind")
    assert model.model_validate(data).record_kind == "source_excerpt"
    with pytest.raises(ValidationError, match="record_kind"):
        model.model_validate(data | {"record_kind": "analyst_record"})
    with pytest.raises(ValidationError, match="source_id"):
        model.model_validate(data | {"source_id": None})


def test_analyst_record_defaults_and_provenance():
    required = {key: ANALYST_RECORD[key] for key in ("id", "statement", "modality")}
    record = v2.AnalystRecord.model_validate(required)
    assert record.record_kind == "analyst_record"
    assert record.note is None and record.created_at_ts is None
    with pytest.raises(ValidationError, match="record_kind"):
        v2.AnalystRecord.model_validate(required | {"record_kind": "source_excerpt"})
    with pytest.raises(ValidationError, match="source_id"):
        v2.AnalystRecord.model_validate(required | {"source_id": "roster"})


def test_relation_analyst_record_and_unsourced_hypothesis(wire_bundle):
    data = dict(wire_bundle[0]["relations"][0])
    data.pop("analyst_record")
    data.pop("is_unsourced_hypothesis")
    relation = v2.Relation.model_validate(data)
    assert relation.analyst_record is None
    assert relation.is_unsourced_hypothesis is False

    manual = next(
        row for row in wire_bundle[0]["relations"] if row["id"] == "alternate-delivery"
    )
    relation = v2.Relation.model_validate(
        manual
        | {
            "verification_state": "unverified",
            "analyst_record": ANALYST_RECORD | {"statement": manual["statement"]},
            "is_unsourced_hypothesis": True,
        }
    )
    assert relation.analyst_record.id == ANALYST_RECORD["id"]
    assert relation.is_unsourced_hypothesis is True
    assert relation.evidence_count == 0 and relation.evidences == []
    assert v2.Relation.model_validate_json(relation.model_dump_json()) == relation


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("verification_state", "hypothesis"),
        ("is_unsourced_hypothesis", "true"),
        ("has_new_evidence_hint", True),
    ],
)
def test_relation_rejects_invalid_v21_fields(wire_bundle, field, value):
    with pytest.raises(ValidationError, match=field):
        v2.Relation.model_validate(wire_bundle[0]["relations"][0] | {field: value})


@pytest.mark.parametrize("tier", [0, 4, True, 1.0, "1", None])
def test_source_tier_is_an_integer_literal(wire_bundle, tier):
    source = wire_bundle[0]["sources"][0]
    with pytest.raises(ValidationError, match="reliability_tier"):
        v2.SourceV2.model_validate(source | {"reliability_tier": tier})


def test_source_tier_read_only_and_optional_fields(wire_bundle):
    data = wire_bundle[0]["sources"][0]
    source = v2.SourceV2.model_validate(data)
    assert v2.SourceV2.model_json_schema()["properties"]["reliability_tier"]["readOnly"]
    with pytest.raises(ValidationError, match="Field is frozen"):
        source.reliability_tier = 2
    assert "speaker" not in source.model_dump()
    with pytest.raises(ValidationError, match="speaker"):
        v2.SourceV2.model_validate(data | {"speaker": None})


@pytest.mark.parametrize("offset", [-1, 0])
def test_relation_interval_uses_display_start(wire_bundle, offset):
    inferred = wire_bundle[0]["relations"][2]
    assert inferred["valid_at_ts"] is None
    with pytest.raises(ValidationError, match="after its effective start"):
        v2.Relation.model_validate(
            inferred | {"invalid_at_ts": inferred["display_valid_at_ts"] + offset}
        )


@pytest.mark.parametrize(
    ("patch", "message"),
    [
        ({"to_entity": "a"}, "endpoints must be distinct"),
        ({"to_entity": "  "}, "to_entity"),
        ({"invalid_at_ts": 1000}, "after its effective start"),
        ({"invalid_at_ts": 999}, "after its effective start"),
    ],
)
def test_create_relation_rejects_invalid_endpoints_and_interval(patch, message):
    with pytest.raises(ValidationError, match=message):
        v2.CreateRelationRequest.model_validate(CREATE_RELATION | patch)


def test_create_relation_defaults_and_analyst_note():
    request = v2.CreateRelationRequest.model_validate(CREATE_RELATION)
    assert request.verification_state == "unverified"
    assert request.note is None
    request = v2.CreateRelationRequest.model_validate(
        CREATE_RELATION | {"verification_state": "verified", "note": "已跟进"}
    )
    assert request.verification_state == "verified"
    assert request.note == "已跟进"


@pytest.mark.parametrize(
    ("model", "data"),
    [
        (v2.CreateRelationRequest, CREATE_RELATION),
        (v2.PatchRelationRequest, {"version": 4}),
    ],
)
def test_wire_models_reject_legacy_verification_state(model, data):
    with pytest.raises(ValidationError, match="verification_state"):
        model.model_validate(data | {"verification_state": "hypothesis"})


def test_check_relation_conflicts_requires_version_and_nonblank_ids():
    with pytest.raises(ValidationError, match="version"):
        v2.CheckRelationConflictsRequest.model_validate({})
    with pytest.raises(ValidationError, match="created_review_ids"):
        v2.CheckRelationConflictsResponse.model_validate(
            {
                "relation_id": "r1",
                "version": 4,
                "created_review_ids": [" "],
                "existing_review_ids": [],
            }
        )


@pytest.mark.parametrize(
    ("model", "fields"),
    [
        (v2.PatchRelationRequest, ("verification_state", "confidence")),
        (v2.PatchRelationTimesRequest, ("valid_at_ts", "invalid_at_ts")),
    ],
)
def test_patch_omitted_and_null_survive_round_trip(model, fields):
    omitted = model(version=4)
    assert set(omitted.model_fields_set) == {"version"}
    assert all(getattr(omitted, field) is MISSING for field in fields)
    assert json.loads(omitted.model_dump_json()) == {"version": 4}
    for field in fields:
        cleared = model.model_validate_json(json.dumps({"version": 4, field: None}))
        other_field = next(item for item in fields if item != field)
        assert getattr(cleared, field) is None
        assert getattr(cleared, other_field) is MISSING
        assert cleared.model_dump() == {"version": 4, field: None}


def test_tags_normalize_and_empty_patch_clears():
    tags = ["  Re\u0301union\u3000Nord  ", "RÉUNION NORD", "设备", "x" * 24]
    expected = ["Réunion Nord", "设备", "x" * 24]
    assert v2.normalize_relation_tags(tags) == expected
    assert (
        v2.CreateRelationRequest.model_validate(CREATE_RELATION | {"tags": tags}).tags
        == expected
    )
    assert v2.PatchRelationRequest(version=4, tags=tags).tags == expected
    assert v2.PatchRelationRequest(version=4, tags=[]).model_dump() == {
        "version": 4,
        "tags": [],
    }
    assert len(v2.normalize_relation_tags([str(i) for i in range(8)])) == 8


@pytest.mark.parametrize(
    "tags",
    [
        [" "],
        ["x" * 25],
        ["line\nfeed"],
        ["del\x7f"],
        ["\ud800"],
        [1],
        list("abcdefghi"),
    ],
)
def test_invalid_tags(tags):
    with pytest.raises(ValueError):
        v2.normalize_relation_tags(tags)
    with pytest.raises(ValidationError):
        v2.CreateRelationRequest.model_validate(CREATE_RELATION | {"tags": tags})
    with pytest.raises(ValidationError):
        v2.PatchRelationRequest.model_validate({"version": 4, "tags": tags})


@pytest.mark.parametrize("field", ["statement", "tags"])
def test_patch_nonnullable_members_reject_explicit_null(field):
    with pytest.raises(ValidationError, match=field):
        v2.PatchRelationRequest.model_validate({"version": 4, field: None})


@pytest.mark.parametrize(
    ("patch", "message"),
    [
        ({"conflict_relation_ids": []}, "at least two distinct"),
        ({"conflict_relation_ids": ["r1"]}, "at least two distinct"),
        ({"conflict_relation_ids": ["r1", "r1"]}, "at least two distinct"),
        ({"target_relation_id": "r1"}, "cannot have a timeline"),
        ({"trigger_relation_id": "r1"}, "cannot have a timeline"),
        ({"trigger_evidence_id": "e1"}, "cannot have a timeline"),
        ({"proposed_invalid_at_ts": 2000}, "cannot have a timeline"),
        ({"suggested_winner_id": "r3"}, "must be a conflict member"),
        ({"stale": True}, "requires a reason"),
    ],
)
def test_invalid_conflict_review(wire_bundle, patch, message):
    with pytest.raises(ValidationError, match=message):
        v2.ReviewItem.model_validate(wire_bundle[0]["reviews"][0] | patch)


@pytest.mark.parametrize(
    ("patch", "message"),
    [
        ({"target_relation_id": None}, "a target and exactly one trigger"),
        ({"target_relation_id": " "}, "target_relation_id"),
        ({"trigger_relation_id": "r1"}, "exactly one trigger"),
        ({"trigger_evidence_id": None}, "exactly one trigger"),
        ({"trigger_evidence_id": " "}, "trigger_evidence_id"),
        ({"conflict_relation_ids": ["r1", "r2"]}, "cannot have conflict members"),
        ({"suggested_winner_id": "r1"}, "cannot have conflict members"),
    ],
)
def test_invalid_timeline_review(wire_bundle, patch, message):
    with pytest.raises(ValidationError, match=message):
        v2.ReviewItem.model_validate(wire_bundle[0]["reviews"][1] | patch)


def test_timeline_review_supports_relation_trigger_and_no_proposed_end(wire_bundle):
    review = v2.ReviewItem.model_validate(
        wire_bundle[0]["reviews"][1]
        | {
            "trigger_relation_id": "delivery",
            "trigger_evidence_id": None,
            "proposed_invalid_at_ts": None,
        }
    )
    assert review.trigger_relation_id == "delivery"
    assert review.proposed_invalid_at_ts is None


@pytest.mark.parametrize(
    "patch",
    [
        {"conflict_relation_ids": ["r1"]},
        {"conflict_relation_ids": ["r1", "r1"]},
        {"reason": "  "},
    ],
)
def test_invalid_conflict_creation(patch):
    with pytest.raises(ValidationError):
        v2.ConflictCreateRequest.model_validate(CONFLICT | patch)


@pytest.mark.parametrize(
    "action_data",
    [
        {
            "action": "adjudicate",
            "verification_states": {"r1": "verified", "r2": "refuted"},
        },
        {"action": "approve"},
        {"action": "approve", "approved_invalid_at_ts": 2000},
        {"action": "convert_to_conflict"},
        {"action": "convert_to_conflict", "counterpart_relation_id": "r1"},
        {"action": "dismiss"},
        {"action": "hold"},
    ],
)
def test_review_resolution_actions(action_data):
    adapter = TypeAdapter(v2.ReviewResolveRequest)
    data = RESOLVE | action_data
    request = adapter.validate_python(data)
    assert json.loads(adapter.dump_json(request)) == data
    assert adapter.validate_json(adapter.dump_json(request)) == request
    pinned = data | {"expected_target_versions": {"r1": 7}}
    assert json.loads(adapter.dump_json(adapter.validate_python(pinned))) == pinned
    with pytest.raises(ValidationError, match="expected_target_versions"):
        adapter.validate_python(data | {"expected_target_versions": {" ": 7}})
    assert adapter.validate_python({"version": 4} | action_data).note is None
    for note in (None, "", " \t\n　"):
        request = adapter.validate_python(data | {"note": note})
        assert request.model_dump()["note"] is None
    assert adapter.validate_python(data | {"note": " 已复核 \t"}).note == "已复核"
    for note in (42, False, [], {}, b"reviewed"):
        with pytest.raises(ValidationError, match="note"):
            adapter.validate_python(data | {"note": note})
    with pytest.raises(ValidationError, match="version"):
        adapter.validate_python({"note": None} | action_data)


@pytest.mark.parametrize(
    "action_data",
    [
        {"action": "adjudicate"},
        {"action": "adjudicate", "verification_states": {"r1": "wrong"}},
        {"action": "adjudicate", "verification_states": {"r1": "hypothesis"}},
        {"action": "approve", "approved_invalid_at_ts": None},
        {"action": "convert_to_conflict", "counterpart_relation_id": None},
        {"action": "convert_to_conflict", "counterpart_relation_id": "  "},
        {"action": "dismiss", "counterpart_relation_id": "r1"},
        {"action": "hold", "approved_invalid_at_ts": 2000},
        {"action": "unknown"},
    ],
)
def test_invalid_review_resolution_actions(action_data):
    with pytest.raises(ValidationError):
        TypeAdapter(v2.ReviewResolveRequest).validate_python(RESOLVE | action_data)


def test_f4_adjudication_end_overrides_are_optional_and_strict():
    adapter = TypeAdapter(v2.ReviewResolveRequest)
    body = RESOLVE | {"action": "adjudicate", "verification_states": {"r1": "verified"}}
    field = "invalid_at_ts_by_relation"
    assert field not in adapter.validate_python(body).model_dump()
    assert field not in adapter.validate_python(body | {field: None}).model_dump()
    for overrides in ({}, {"r1": 2_000}):
        assert (
            adapter.validate_python(body | {field: overrides}).model_dump()[field]
            == overrides
        )
    for invalid in ({" ": 2_000}, {"r1": True}, {"r1": "2000"}):
        with pytest.raises(ValidationError, match=field):
            adapter.validate_python(body | {field: invalid})
    with pytest.raises(ValidationError, match=field):
        adapter.validate_python(RESOLVE | {"action": "approve", field: {"r1": 2_000}})


def test_object_deletion_requires_targets():
    with pytest.raises(ValidationError, match="At least one deletion target"):
        v2.ObjectDeletionRequestV2(expected_target_versions={})
    with pytest.raises(ValidationError, match="expected_target_versions"):
        v2.ObjectDeletionRequestV2(version=4, relation_ids=["r1"])


@pytest.mark.parametrize("coordinate", [float("inf"), float("nan"), "120"])
def test_layout_requires_finite_numeric_coordinates(coordinate):
    with pytest.raises(ValidationError, match="x"):
        v2.LayoutPosition(x=coordinate, y=0)


def test_known_aliases_keep_canonical_name_first():
    settings = v2.CaseSettingsV2(
        thinking=v2.ThinkingSettings(),
        known_aliases=[[" 林遥 ", "小林", "小林", ""], [" "]],
    )
    assert settings.known_aliases == [["林遥", "小林"]]


@pytest.mark.parametrize(
    ("collection", "index", "patch", "message"),
    [
        ("relations", 0, {"from_entity": "missing"}, "Unknown projected endpoint"),
        ("relations", 0, {"raw_from_entity": "missing"}, "Unknown raw endpoint"),
        ("relations", 0, {"open_review_ids": ["missing"]}, "Unknown review"),
        (
            "reviews",
            0,
            {"conflict_relation_ids": ["delivery", "missing"]},
            "Unknown relation",
        ),
        ("reviews", 1, {"target_relation_id": "missing"}, "Unknown relation"),
        ("reviews", 1, {"trigger_evidence_id": "missing"}, "Unknown trigger evidence"),
    ],
)
def test_bundle_rejects_unknown_references(
    wire_bundle, collection, index, patch, message
):
    snapshot, evidence_map = wire_bundle
    snapshot[collection][index].update(patch)
    with pytest.raises(ValueError, match=message):
        validate_v2_bundle(snapshot, evidence_map)


@pytest.mark.parametrize("location", ["summary", "detail"])
def test_bundle_checks_sources_in_summaries_and_details(wire_bundle, location):
    snapshot, evidence_map = wire_bundle
    data = snapshot["relations"][0] if location == "summary" else evidence_map["duty"]
    data["evidences"][0]["source_id"] = "missing"
    with pytest.raises(ValueError, match="Unknown source"):
        validate_v2_bundle(snapshot, evidence_map)


@pytest.mark.parametrize(
    "change",
    [
        {"source_id": "bulletin"},
        {"reliability_tier": 2},
        {"synthetic": True},
        {"located": "none"},
    ],
)
def test_bundle_rejects_summary_provenance_mismatch(wire_bundle, change):
    snapshot, evidence_map = wire_bundle
    snapshot["relations"][0]["evidences"][0].update(change)
    with pytest.raises(ValueError, match="provenance"):
        validate_v2_bundle(snapshot, evidence_map)


@pytest.mark.parametrize("collection", ["entities", "relations", "sources", "reviews"])
def test_bundle_rejects_duplicate_ids(wire_bundle, collection):
    snapshot, evidence_map = wire_bundle
    snapshot[collection].append(snapshot[collection][0])
    with pytest.raises(ValueError, match="Duplicate"):
        validate_v2_bundle(snapshot, evidence_map)


def test_bundle_rejects_duplicate_evidence_ids(wire_bundle):
    snapshot, evidence_map = wire_bundle
    evidence_map["alternate-delivery"]["evidences"].append(
        evidence_map["duty"]["evidences"][0]
    )
    with pytest.raises(ValueError, match="Duplicate evidence"):
        validate_v2_bundle(snapshot, evidence_map)


def test_bundle_requires_trigger_evidence_to_support_the_target(wire_bundle):
    snapshot, evidence_map = wire_bundle
    proposal = next(
        row for row in snapshot["reviews"] if row["kind"] == "timeline_proposal"
    )
    proposal["trigger_evidence_id"] = evidence_map["denial"]["evidences"][0]["id"]
    with pytest.raises(ValueError, match="trigger evidence"):
        validate_v2_bundle(snapshot, evidence_map)


def test_bundle_derives_synthetic_flag_from_details_beyond_preview(wire_bundle):
    snapshot, evidence_map = wire_bundle
    duty = next(row for row in snapshot["relations"] if row["id"] == "duty")
    duty.pop("has_synthetic_evidence")
    details = evidence_map["duty"]["evidences"]
    details.append(details[0] | {"id": "synthetic-extra", "synthetic": True})
    duty["evidence_count"] = len(details)
    validated, _ = validate_v2_bundle(snapshot, evidence_map)
    relation = next(item for item in validated.relations if item.id == "duty")
    assert relation.has_synthetic_evidence
    assert not any(item.synthetic for item in relation.evidences)


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"relation_id": "denial"}, "key does not match"),
        ({"evidences": []}, "Missing evidence detail"),
        ({"evidences": None}, "valid list"),
    ],
)
def test_bundle_evidence_maps_must_match_snapshot(wire_bundle, change, message):
    snapshot, evidence_map = wire_bundle
    evidence_map["duty"].update(change)
    with pytest.raises(ValueError, match=message):
        validate_v2_bundle(snapshot, evidence_map)


def test_bundle_requires_an_entry_for_every_relation(wire_bundle):
    snapshot, evidence_map = wire_bundle
    evidence_map.pop("alternate-delivery")
    with pytest.raises(ValueError, match="one entry per snapshot relation"):
        validate_v2_bundle(snapshot, evidence_map)


def test_bundle_validation_is_strict(wire_bundle):
    snapshot, evidence_map = wire_bundle
    with pytest.raises(ValidationError, match="valid integer"):
        validate_v2_bundle(
            snapshot | {"version": str(snapshot["version"])}, evidence_map
        )
