"""Relation commands and evidence reads [F2][F4][08]."""

from __future__ import annotations

from fastapi import Request

from app.api.gateways import CaseReads
from app.api.http_support import (
    case_group_id,
    mutate,
)
from app.api.routes import (
    CASE_PATH,
    CreatedObject,
    DecisionResult,
    case_router,
)
from app.v2_schemas import (
    CheckRelationConflictsRequest,
    CheckRelationConflictsResponse,
    CreateRelationRequest,
    PatchRelationRequest,
    PatchRelationResponse,
    PatchRelationTimesRequest,
    RelationEvidenceBatch,
    RelationEvidenceBatchRequest,
    RelationEvidenceResponse,
)

router = case_router()


@router.post(
    CASE_PATH + "/relations/evidence-batch", response_model=RelationEvidenceBatch
)
async def relation_evidence_batch(
    reads: CaseReads, body: RelationEvidenceBatchRequest
) -> RelationEvidenceBatch:
    return await reads.get_relations_evidence(body.relation_ids)


_RELATION = CASE_PATH + "/relations/{relation_id}"


@router.post(CASE_PATH + "/relations", status_code=201, response_model=CreatedObject)
async def create_relation(request: Request, case_id: str, body: CreateRelationRequest):
    service = request.app.state.case_service
    if body.auto_complete:
        body = await service.prepare_relation(
            group_id=case_group_id(request, case_id), case_id=case_id, request=body
        )
    return await mutate(request, case_id, service.create_relation, request=body)


@router.patch(_RELATION)
async def patch_relation(
    request: Request, case_id: str, relation_id: str, body: PatchRelationRequest
) -> PatchRelationResponse:
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.patch_relation,
        relation_id=relation_id,
        request=body,
    )


@router.patch(_RELATION + "/times", response_model=DecisionResult)
async def patch_relation_times(
    request: Request, case_id: str, relation_id: str, body: PatchRelationTimesRequest
):
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.patch_relation_times,
        relation_id=relation_id,
        request=body,
    )


@router.post(_RELATION + "/check-conflicts")
async def check_relation_conflicts(
    request: Request,
    case_id: str,
    relation_id: str,
    body: CheckRelationConflictsRequest,
) -> CheckRelationConflictsResponse:
    service = request.app.state.case_service
    case = request.state.case_info
    assessed_versions, conflicts = await service.plan_relation_conflicts(
        group_id=case_group_id(request, case_id),
        case_id=case_id,
        relation_id=relation_id,
        request=body,
        thinking_level=case.settings.thinking.classification,
        case_timezone=case.timezone,
    )
    return await mutate(
        request,
        case_id,
        service.publish_relation_conflicts,
        relation_id=relation_id,
        expected_version=body.version,
        assessed_versions=assessed_versions,
        conflicts=conflicts,
    )


@router.get(_RELATION + "/evidence")
async def relation_evidence(
    reads: CaseReads, relation_id: str, snapshot_version: int | None = None
) -> RelationEvidenceResponse:
    return await reads.get_relation_evidence(
        relation_id, snapshot_version=snapshot_version
    )
