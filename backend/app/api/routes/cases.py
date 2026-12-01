"""Case directory and brief routes [08]."""

from __future__ import annotations

from fastapi import Request, Response
from pydantic import (
    ConfigDict,
    Field,
)

from app.api.access import request_owner_id
from app.api.gateways import (
    CaseReads,
    list_visible_cases,
)
from app.api.http_support import (
    case_command,
    mutate,
    validate_timezone,
)
from app.api.routes import (
    CASE_PATH,
    IdempotencyKey,
    case_router,
)
from app.v2_schemas import (
    CaseBrief,
    CaseInfoV2,
    CaseSummary,
    PatchCaseRequest,
    PatchCaseResponse,
    PatchSettingsRequest,
    PutSettingsRequest,
    RenameCaseRequest,
    UpdateBriefRequest,
    VersionResponse,
)

router = case_router()


class CreateCaseBody(RenameCaseRequest):
    model_config = ConfigDict(extra="forbid")

    timezone: str = "UTC"
    brief: str = Field(default="", max_length=4000)
    known_aliases: list[list[str]] = Field(default_factory=list)


@router.get("/cases")
async def list_cases(request: Request) -> list[CaseSummary]:
    return await list_visible_cases(request)


@router.post("/cases", status_code=201)
async def create_case(
    request: Request, body: CreateCaseBody, idempotency_key: IdempotencyKey = None
) -> CaseInfoV2:
    return await request.app.state.directory.create_case(
        owner_id=request_owner_id(request),
        name=body.name,
        timezone=validate_timezone(body.timezone),
        brief=body.brief,
        known_aliases=body.known_aliases,
        idempotency_key=idempotency_key,
    )


@router.get(CASE_PATH)
async def get_case(reads: CaseReads) -> CaseInfoV2:
    return await reads.get_case()


@router.patch(CASE_PATH)
async def patch_case(
    request: Request, case_id: str, body: RenameCaseRequest | PatchCaseRequest
) -> PatchCaseResponse:
    state = request.app.state
    if isinstance(body, RenameCaseRequest):
        legacy = await mutate(
            request, case_id, state.directory.rename_case, name=body.name
        )
        return PatchCaseResponse(version=legacy.version)

    async with case_command(request, case_id) as cmd:
        result, brief_changed = await state.directory.patch_case(
            case_id, request_owner_id(request), body
        )
        cmd.result = result
        if brief_changed:
            cmd.emit("case.brief_updated", result.brief.model_dump())
    return result


@router.delete(CASE_PATH, status_code=204)
async def delete_case(request: Request, case_id: str) -> Response:
    state = request.app.state
    async with case_command(request, case_id, track_graph=False) as cmd:
        await state.directory.delete_case(
            case_id, request_owner_id(request), state.event_bus, state.agent_service
        )
        state.snapshot_service.evict_case(cmd.group_id, case_id)
    state.case_locks.pop(case_id, None)
    return Response(status_code=204)


@router.put(CASE_PATH + "/settings")
async def put_settings(
    request: Request, case_id: str, body: PutSettingsRequest
) -> VersionResponse:
    return await mutate(
        request,
        case_id,
        request.app.state.directory.update_settings,
        owner_id=request_owner_id(request),
        expected_version=None,
        updates=body.model_dump(),
    )


@router.patch(CASE_PATH + "/settings")
async def patch_settings(
    request: Request, case_id: str, body: PatchSettingsRequest
) -> VersionResponse:
    return await mutate(
        request,
        case_id,
        request.app.state.directory.update_settings,
        owner_id=request_owner_id(request),
        expected_version=body.version,
        updates=body.model_dump(exclude={"version"}),
    )


@router.get(CASE_PATH + "/brief")
async def get_brief(reads: CaseReads) -> CaseBrief:
    return await reads.get_brief()


@router.put(CASE_PATH + "/brief")
async def put_brief(
    request: Request, case_id: str, body: UpdateBriefRequest
) -> CaseBrief:
    state = request.app.state
    async with case_command(request, case_id, track_graph=False) as cmd:
        brief, changed = await state.directory.put_brief(
            case_id,
            request_owner_id(request),
            body.text,
            expected_version=body.expected_version,
        )
        if changed:
            cmd.emit("case.brief_updated", brief.model_dump())
    return brief
