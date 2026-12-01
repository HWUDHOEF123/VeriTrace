"""Canvas layout reads, updates, and undo routes [F2][08]."""

from __future__ import annotations

from fastapi import Request

from app.api.access import request_owner_id
from app.api.gateways import (
    CaseReads,
)
from app.api.http_support import (
    case_command,
)
from app.api.routes import (
    CASE_PATH,
    case_router,
)
from app.v2_schemas import (
    CaseLayoutState,
    PatchLayoutRequest,
    UndoLayoutRequest,
    UpdateLayoutRequest,
    VersionResponse,
)

router = case_router()


@router.get(CASE_PATH + "/layout")
async def get_layout(reads: CaseReads) -> CaseLayoutState:
    return await reads.get_layout()


async def _layout_operation(
    request: Request, case_id: str, body: UpdateLayoutRequest | UndoLayoutRequest
) -> CaseLayoutState:
    state = request.app.state
    scope = state.directory.deletion_scope(case_id, request_owner_id(request))
    async with case_command(request, case_id, track_graph=False) as cmd:
        layout, changed, graph_version = await state.layout_service.apply(
            case_id, scope, body
        )
        if changed:
            cmd.emit(
                "layout.changed",
                {"layout_version": layout.version, "graph_version": graph_version},
            )
    return layout


@router.patch(CASE_PATH + "/layout")
async def patch_layout(
    request: Request, case_id: str, body: PatchLayoutRequest
) -> CaseLayoutState:
    return await _layout_operation(request, case_id, body)


@router.post(CASE_PATH + "/layout/undo")
async def undo_layout(
    request: Request, case_id: str, body: UndoLayoutRequest
) -> CaseLayoutState:
    return await _layout_operation(request, case_id, body)


@router.put(CASE_PATH + "/layout")
async def update_layout(
    request: Request, case_id: str, body: UpdateLayoutRequest
) -> VersionResponse:
    layout = await _layout_operation(request, case_id, body)
    return VersionResponse(version=layout.version)
