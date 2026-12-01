"""Keep the hand-maintained VeriTrace [08] API types aligned with wire models."""

import json
import shutil
import subprocess
from copy import deepcopy
from pathlib import Path
from typing import get_args

import pytest
from fastapi import FastAPI
from pydantic import MISSING, TypeAdapter

from app import v2_schemas as s
from app.agent import schemas as agent
from app.api import v2_routes as r
from app.errors import ErrorCode

RESP, REQ = "serialization", "validation"
MODELS = {
    "ThinkingSettings": (s.ThinkingSettings, RESP),
    "CaseInfo": (s.CaseInfoV2, RESP),
    "CaseSummary": (s.CaseSummary, RESP),
    "TimelineMilestone": (s.TimelineMilestone, RESP),
    "TimelineSummary": (s.TimelineSummary, RESP),
    "Snapshot": (s.SnapshotV2, RESP),
    "MergedMemberRef": (s.MergedMemberRef, RESP),
    "Entity": (s.EntityV2, RESP),
    "DerivedFromRef": (s.DerivedFromRef, RESP),
    "Relation": (s.Relation, RESP),
    "ReviewItem": (s.ReviewItem, RESP),
    "Source": (s.SourceV2, RESP),
    "SourceWarning": (s.SourceWarning, RESP),
    "LayoutPosition": (s.LayoutPosition, RESP),
    "LayoutState": (s.LayoutState, RESP),
    "CaseLayoutState": (s.CaseLayoutState, RESP),
    "ChunkSpan": (s.ChunkSpan, RESP),
    "EvidenceSummary": (s.EvidenceSummary, RESP),
    "EvidenceDetail": (s.EvidenceDetail, RESP),
    "RelationEvidenceResponse": (s.RelationEvidenceResponse, RESP),
    "RelationEvidenceBatchRequest": (s.RelationEvidenceBatchRequest, REQ),
    "RelationEvidenceBatch": (s.RelationEvidenceBatch, RESP),
    "AnalystRecord": (s.AnalystRecord, RESP),
    "ImageDraft": (s.ImageDraft, RESP),
    "SourceImportItem": (s.SourceImportItem, RESP),
    "SourceImport": (s.SourceImport, RESP),
    "HealthResponse": (s.HealthResponse, RESP),
    "ProviderLLMInfo": (s.ProviderLLMInfo, RESP),
    "CaseBrief": (s.CaseBrief, RESP),
    "VersionResponse": (s.VersionResponse, RESP),
    "PatchCaseResponse": (s.PatchCaseResponse, RESP),
    "TemplateConfig": (s.TemplateConfig, RESP),
    "DecisionRecord": (s.DecisionRecordV2, RESP),
    "CheckRelationConflictsResponse": (s.CheckRelationConflictsResponse, RESP),
    "SourceDeletionPreview": (s.SourceDeletionPreviewV2, RESP),
    "ObjectDeletionPreview": (s.ObjectDeletionPreviewV2, RESP),
    "CreatedObject": (r.CreatedObject, RESP),
    "DecisionResult": (r.DecisionResult, RESP),
    "CreateSourceResponse": (s.CreateSourceResponse, RESP),
    "ReimportSourceResponse": (s.ReimportSourceResponse, RESP),
    "CreateImageDraftResponse": (s.CreateImageDraftResponse, RESP),
    "ErrorResponse": (s.ErrorResponse, RESP),
    "SSESourceProgressPayload": (s.SSESourceProgressPayload, RESP),
    "SSELayoutChangedPayload": (s.SSELayoutChangedPayload, RESP),
    "SSEHelloPayload": (s.SSEHelloPayload, RESP),
    "SSEResyncPayload": (s.SSEResyncPayload, RESP),
    "SSEGraphChangedPayload": (s.SSEGraphChangedPayload, RESP),
    "SSEDraftProgressPayload": (s.SSEDraftProgressPayload, RESP),
    "SSECaseDeletedPayload": (s.SSECaseDeletedPayload, RESP),
    "SSECaseDeletionPendingPayload": (s.SSECaseDeletionPendingPayload, RESP),
    # Requests
    "Credentials": (s.Credentials, REQ),
    "RegisterRequest": (s.RegisterRequest, REQ),
    "ChangePasswordRequest": (s.ChangePasswordRequest, REQ),
    "CreateRelationRequest": (s.CreateRelationRequest, REQ),
    "PatchRelationRequest": (s.PatchRelationRequest, REQ),
    "RelationPatchBody": (r.RelationPatchBody, REQ),
    "PatchRelationTimesRequest": (s.PatchRelationTimesRequest, REQ),
    "CheckRelationConflictsRequest": (s.CheckRelationConflictsRequest, REQ),
    "ConflictCreateRequest": (s.ConflictCreateRequest, REQ),
    "SourceDeletionRequest": (s.SourceDeletionRequestV2, REQ),
    "SourceDeletePreviewRequest": (s.SourceDeletePreviewRequest, REQ),
    "ReimportSourceRequest": (s.ReimportSourceRequest, REQ),
    "PatchSourceTitleRequest": (s.PatchSourceTitleRequest, REQ),
    "ObjectDeleteTargets": (s.ObjectDeleteTargets, REQ),
    "ObjectDeletionRequest": (s.ObjectDeletionRequestV2, REQ),
    "CreateCaseRequest": (r.CreateCaseBody, REQ),
    "PatchCaseRequest": (s.PatchCaseRequest, REQ),
    "RenameCaseRequest": (s.RenameCaseRequest, REQ),
    "CreateSourceImportItem": (s.CreateSourceImportItem, REQ),
    "CreateSourceImportRequest": (s.CreateSourceImportRequest, REQ),
    "ManualEntityInput": (s.PutManualEntityRequest, REQ),
    "UpdateManualEntityRequest": (s.UpdateManualEntityRequest, REQ),
    "VisibilityTarget": (s.VisibilityTarget, REQ),
    "UpdateVisibilityRequest": (s.UpdateVisibilityRequest, REQ),
    "UpdateBriefRequest": (s.UpdateBriefRequest, REQ),
    "CreateSourceRequest": (s.CreateSourceRequest, REQ),
    "CreateUrlSourceRequest": (s.CreateUrlSourceRequest, REQ),
    "UpdateImageDraftRequest": (s.UpdateImageDraftRequest, REQ),
    "ConfirmImageDraftRequest": (s.ConfirmImageDraftRequest, REQ),
    "PatchEntityOverlayRequest": (r.EntityOverlayBody, REQ),
    "SplitMergeRequest": (r.CaseRevision, REQ),
    "UpdateLayoutRequest": (s.UpdateLayoutRequest, REQ),
    "PatchLayoutRequest": (s.PatchLayoutRequest, REQ),
    "UndoLayoutRequest": (s.UndoLayoutRequest, REQ),
    **{
        name: (getattr(agent, name), REQ)
        for name in (
            "AgentTurnRequest",
            "AgentViewHint",
            "AgentDetailHint",
            "CreateAgentSessionRequest",
            "PatchAgentSessionRequest",
        )
    },
    **{
        name: (getattr(agent, name), RESP)
        for name in (
            "UserPayload",
            "AgentSessionSummary",
            "AgentNodeSkeleton",
            "RelationTag",
            "SourceTag",
            "AgentCitationItem",
            "AgentJudgment",
            "AgentCitations",
            "AgentPreviewChange",
            "AgentPreview",
            "AssistantPayload",
            "StepPayload",
            "ActionPayload",
            "ProposalPayload",
            "AgentSession",
            "AgentSourceQuote",
            "ConfirmProposalResponse",
            "ActAppliedResult",
            "ActProposedResult",
            "AgentUserNode",
            "AgentAssistantNode",
            "AgentStepNode",
            "AgentActionNode",
            "AgentProposalNode",
            "AgentTurnEvent",
            "AgentReasoningEvent",
            "AgentTokenEvent",
            "AgentStepEvent",
            "AgentActionEvent",
            "AgentProposalEvent",
            "AgentCitationsEvent",
            "AgentDoneEvent",
            "AgentErrorEvent",
        )
    },
}

# The TS client accepts legacy snapshots and omits null for these request values.
NULLABLE_REQUEST_FIELDS = {
    ("CreateRelationRequest", "relation_type"),
    ("CreateRelationRequest", "predicate"),
    ("CreateRelationRequest", "modality"),
    ("CreateRelationRequest", "valid_at_ts"),
    ("UpdateBriefRequest", "expected_version"),
}

ROUTE_REQUESTS = {
    "ReviewResolveRequest": (("post", "/reviews/{review_id}/resolve"),),
    "CreateMergeRequest": (("post", "/merges"),),
    "UpdateCaseSettingsRequest": (("put", "/settings"), ("patch", "/settings")),
    "UndoDecisionRequest": (("post", "/decisions/{decision_id}/undo"),),
}

# For these optional fields, explicit null is equivalent to omission on the server.
ROUTE_NULLABLE_REQUEST_FIELDS = {
    ("CreateMergeRequest", "canonical_name"),
    ("ReviewResolveRequest", "expected_target_versions"),
    ("ReviewResolveRequest", "invalid_at_ts_by_relation"),
}


@pytest.fixture(scope="module")
def ts_shapes():
    frontend = Path(__file__).resolve().parents[2] / "frontend"
    node = shutil.which("node")
    if node is None or not (frontend / "node_modules/typescript").is_dir():
        pytest.skip("API contract parity requires Node and frontend dependencies")
    output = subprocess.check_output(
        [node, frontend / "scripts" / "dump-api-shapes.cjs"], text=True, timeout=30
    )
    return json.loads(output)


def test_agent_tool_names_parity(ts_shapes):
    schema = TypeAdapter(agent.AgentToolName).json_schema()
    assert set(ts_shapes["AgentToolName"]["alias"]["literals"]) == {
        name for part in schema["anyOf"] for name in part["enum"]
    }


def _variants(schema, defs):
    if "$ref" in schema:
        yield from _variants(defs[schema["$ref"].rsplit("/", 1)[1]], defs)
    elif options := schema.get("anyOf") or schema.get("oneOf"):
        for option in options:
            yield from _variants(option, defs)
    else:
        yield schema


@pytest.fixture(scope="module")
def route_openapi():
    app = FastAPI()
    app.include_router(r.router)
    return app.openapi()


def _assert_route_request_parity(openapi, ts_shape, name):
    defs = openapi["components"]["schemas"]
    expected = []
    allow_empty = name == "UndoDecisionRequest"
    for method, suffix in ROUTE_REQUESTS[name]:
        body = openapi["paths"]["/api/v1/cases/{case_id}" + suffix][method][
            "requestBody"
        ]
        assert body.get("required", False) == (not allow_empty)
        schema = body["content"]["application/json"]["schema"]
        alternatives = list(_variants(schema, defs))
        assert any(part.get("type") == "null" for part in alternatives) == allow_empty
        for alternative in alternatives:
            if alternative.get("type") == "null":
                continue
            assert alternative["additionalProperties"] is False
            required = set(alternative.get("required", ()))
            if name == "UpdateCaseSettingsRequest":
                assert ("version" in required) == (method == "patch")
            fields = {}
            for field, prop in alternative["properties"].items():
                options = list(_variants(prop, defs))
                literals = {part["const"] for part in options if "const" in part}
                for part in options:
                    literals.update(part.get("enum", ()))
                optional = field not in required
                nullable = any(part.get("type") == "null" for part in options)
                if (name, field) in ROUTE_NULLABLE_REQUEST_FIELDS:
                    assert optional
                    nullable = False
                fields[field] = {
                    "optional": optional,
                    "nullable": nullable,
                    "literals": sorted(literals, key=str),
                }
            expected.append(fields)

    variants = ts_shape.get("union", [ts_shape])
    assert not any(part["allowsExtraFields"] for part in variants)
    actual = [
        {
            field: data | {"literals": sorted(data["literals"], key=str)}
            for field, data in part["props"].items()
        }
        for part in variants
    ]

    def variant_key(fields):
        return json.dumps(fields, sort_keys=True)

    assert sorted(actual, key=variant_key) == sorted(expected, key=variant_key)


@pytest.mark.parametrize("name", ROUTE_REQUESTS)
def test_route_request_parity(route_openapi, ts_shapes, name):
    _assert_route_request_parity(route_openapi, ts_shapes[name], name)


def test_route_request_parity_detects_wrong_branch_fields(route_openapi, ts_shapes):
    merge = deepcopy(ts_shapes["CreateMergeRequest"])
    single = next(
        part["props"] for part in merge["union"] if "alias_id" in part["props"]
    )
    single["alias_ids"] = {"optional": True, "nullable": False, "literals": []}
    with pytest.raises(AssertionError):
        _assert_route_request_parity(route_openapi, merge, "CreateMergeRequest")


def test_route_request_parity_detects_relaxed_branch_requirement(
    route_openapi, ts_shapes
):
    review = deepcopy(route_openapi)
    adjudicate = review["components"]["schemas"]["AdjudicateReviewRequest"]
    adjudicate["required"].remove("verification_states")
    with pytest.raises(AssertionError):
        _assert_route_request_parity(
            review, ts_shapes["ReviewResolveRequest"], "ReviewResolveRequest"
        )


@pytest.mark.parametrize("name", MODELS)
def test_wire_model_parity(ts_shapes, name):
    model, mode = MODELS[name]
    schema = model.model_json_schema(mode=mode)
    ts_shape = ts_shapes[name]
    assert not ts_shape["allowsExtraFields"]
    ts_fields = ts_shape["props"]
    py_fields = schema.get("properties", {})
    assert ts_fields.keys() == py_fields.keys()

    expected = {}
    required = set(schema.get("required", []))
    for field, prop in py_fields.items():
        if mode == RESP:
            model_field = model.model_fields[field]
            optional = (
                model_field.default is MISSING or model_field.exclude_if is not None
            )
            assert optional == (field not in required), (
                f"{name}.{field} OpenAPI optionality"
            )
        else:
            optional = field not in required
        variants = list(_variants(prop, schema.get("$defs", {})))
        nullable = any(variant.get("type") == "null" for variant in variants)
        literals = {variant["const"] for variant in variants if "const" in variant}
        for variant in variants:
            literals.update(variant.get("enum", []))
        # The TS client also accepts old user nodes without a frozen mode.
        if (name, field) == ("UserPayload", "mode"):
            assert not optional and model.model_fields[field].default == "review"
            optional = True
        # Older provider payloads lack the embedding model ID.
        if (name, field) == ("ProviderLLMInfo", "embedding_model"):
            assert not optional and model.model_fields[field].default is None
            optional = True
        if (name, field) == ("Snapshot", "timeline"):
            optional = True
        if mode == REQ and (name, field) in NULLABLE_REQUEST_FIELDS:
            nullable = False
        expected[field] = {
            "optional": optional,
            "nullable": nullable,
            "literals": sorted(literals, key=str),
        }
    assert expected == {
        field: data | {"literals": sorted(data["literals"], key=str)}
        for field, data in ts_fields.items()
    }


def test_wire_literal_aliases(ts_shapes):
    assert set(ts_shapes["ErrorCode"]["alias"]["literals"]) == {
        *get_args(ErrorCode),
        "network_error",
        "unknown",
    }
    assert set(ts_shapes["SSEResyncReason"]["alias"]["literals"]) == set(
        get_args(s.SSEResyncReason)
    )


@pytest.mark.parametrize(
    "name",
    [
        "AgentMode",
        "AgentTurnOrigin",
        "AgentNodeKind",
        "AgentUserStatus",
        "AgentStepStatus",
        "AgentActionStatus",
        "AgentProposalStatus",
        "AgentNodeStatus",
        "AgentActionKind",
        "AgentProposalKind",
        "AgentTurnErrorCode",
        "AgentCitationFlag",
    ],
)
def test_agent_literal_aliases(ts_shapes, name):
    schema = TypeAdapter(getattr(agent, name)).json_schema()
    expected = set()
    for variant in _variants(schema, {}):
        expected.update(variant.get("enum", ()))
        if "const" in variant:
            expected.add(variant["const"])
    assert set(ts_shapes[name]["alias"]["literals"]) == expected
