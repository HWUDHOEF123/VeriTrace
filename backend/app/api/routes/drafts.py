"""Image draft and stored image routes [F1][08]."""

from __future__ import annotations

from fastapi import Request, Response

from app.api.gateways import (
    CaseReads,
    read_bare_draft,
)
from app.api.multipart import (
    FILES_OPENAPI,
    read_upload_files,
)
from app.api.routes import (
    CASE_PATH,
    IdempotencyKey,
    case_router,
)
from app.intake.files import MAX_IMAGE_BYTES, MAX_IMAGES_PER_DRAFT
from app.v2_schemas import (
    ConfirmImageDraftRequest,
    CreateImageDraftResponse,
    CreateSourceResponse,
    ImageDraft,
    UpdateImageDraftRequest,
)

router = case_router()


_DRAFT = "/image-drafts/{draft_id}"


@router.post(CASE_PATH + "/image-drafts", status_code=202, openapi_extra=FILES_OPENAPI)
async def create_image_draft(
    request: Request, case_id: str
) -> CreateImageDraftResponse:
    files = await read_upload_files(
        request, MAX_IMAGE_BYTES, MAX_IMAGES_PER_DRAFT, MAX_IMAGE_BYTES
    )
    return await request.app.state.intake_service.create_image_draft(case_id, files)


@router.get(CASE_PATH + "/image-drafts")
async def list_image_drafts(reads: CaseReads) -> list[ImageDraft]:
    return await reads.list_image_drafts()


@router.post(CASE_PATH + _DRAFT + "/retry")
async def retry_image_draft(
    request: Request, case_id: str, draft_id: str
) -> ImageDraft:
    return await request.app.state.intake_service.retry_image_draft(
        case_id, draft_id, standalone_only=True
    )


@router.get(_DRAFT)
async def get_image_draft(request: Request, draft_id: str) -> ImageDraft:
    return await read_bare_draft(request, draft_id)


@router.put(_DRAFT)
async def update_image_draft(
    request: Request, draft_id: str, body: UpdateImageDraftRequest
) -> ImageDraft:
    case_id = request.state.resource_case
    return await request.app.state.intake_service.update_image_draft(
        case_id, draft_id, body
    )


@router.post(_DRAFT + "/confirm", status_code=202)
async def confirm_image_draft(
    request: Request,
    draft_id: str,
    body: ConfirmImageDraftRequest,
    idempotency_key: IdempotencyKey = None,
) -> CreateSourceResponse:
    case_id = request.state.resource_case
    return await request.app.state.import_service.confirm_review(
        case_id, draft_id, body, idempotency_key
    )


@router.get(CASE_PATH + "/images/{image_id}")
async def get_image(reads: CaseReads, image_id: str) -> Response:
    data, mime = await reads.get_image_bytes(image_id)
    return Response(content=data, media_type=mime)
