"""Review, decision history, and undo routes [F4][08]."""

from __future__ import annotations

from fastapi import Request

from app.api.gateways import (
    CaseReads,
)
from app.api.http_support import (
    mutate,
)
from app.api.routes import (
    CASE_PATH,
    CreatedObject,
    DecisionResult,
    case_router,
)
from app.v2_schemas import (
    ConflictCreateRequest,
    DecisionRecordV2,
    ReviewResolveRequest,
    UndoDecisionRequest,
    VersionResponse,
)

router = case_router()


@router.get(CASE_PATH + "/decisions")
async def decisions(
    reads: CaseReads,
    object_type: str | None = None,
    object_id: str | None = None,
    action: str | None = None,
    include_layout: bool = True,
) -> list[DecisionRecordV2]:
    filters = {
        key: value
        for key, value in {
            "object_type": object_type,
            "object_id": object_id,
            "action": action,
        }.items()
        if value is not None
    }
    return await reads.list_decisions(filters, include_layout=include_layout)


@router.post(
    CASE_PATH + "/reviews/conflicts", status_code=201, response_model=CreatedObject
)
async def create_conflict(request: Request, case_id: str, body: ConflictCreateRequest):
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.create_manual_conflict,
        request=body,
    )


@router.post(CASE_PATH + "/reviews/{review_id}/resolve", response_model=DecisionResult)
async def resolve_review(
    request: Request, case_id: str, review_id: str, body: ReviewResolveRequest
):
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.resolve_review,
        review_id=review_id,
        request=body,
        expected_target_versions=body.expected_target_versions,
    )


@router.post(CASE_PATH + "/decisions/{decision_id}/undo")
async def undo_decision(
    request: Request,
    case_id: str,
    decision_id: str,
    body: UndoDecisionRequest | None = None,
) -> VersionResponse:
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.undo_decision,
        decision_id=decision_id,
    )
