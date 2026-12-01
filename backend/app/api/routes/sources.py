"""Source intake, reads, and Rule 2A deletion [F1][08]."""

from __future__ import annotations

from fastapi import Query, Request
from pydantic import (
    ValidationError,
)
from python_multipart.multipart import parse_options_header
from starlette.datastructures import UploadFile

from app.api.gateways import (
    CaseReads,
    read_bare_source,
)
from app.api.http_support import (
    case_command,
    case_group_id,
    mutate,
)
from app.api.multipart import (
    bounded_json,
    upload_form,
)
from app.api.routes import (
    CASE_PATH,
    IdempotencyKey,
    case_router,
)
from app.errors import (
    AppError,
)
from app.intake.files import MAX_DOCUMENT_BYTES
from app.v2_schemas import (
    CreateSourceRequest,
    CreateSourceResponse,
    CreateUrlSourceRequest,
    PatchSourceTitleRequest,
    ReimportSourceRequest,
    ReimportSourceResponse,
    SourceContentResponse,
    SourceDeletePreviewRequest,
    SourceDeletionPreviewV2,
    SourceDeletionRequestV2,
    SourceUploadFields,
    SourceV2,
    VersionResponse,
)

router = case_router()


_SOURCE = CASE_PATH + "/sources/{source_id}"


_SOURCE_SCHEMA = CreateSourceRequest.model_json_schema()


_SOURCE_OPENAPI = {
    "requestBody": {
        "required": True,
        "content": {
            "application/json": {"schema": _SOURCE_SCHEMA},
            "multipart/form-data": {
                "schema": {
                    "type": "object",
                    "required": ["file"],
                    "properties": {
                        **SourceUploadFields.model_json_schema()["properties"],
                        "file": {"type": "string", "format": "binary"},
                        "reference_time": {"type": "string"},
                    },
                }
            },
        },
    }
}


@router.post(CASE_PATH + "/sources", status_code=202, openapi_extra=_SOURCE_OPENAPI)
async def create_source(
    request: Request, case_id: str, idempotency_key: IdempotencyKey = None
) -> CreateSourceResponse:
    intake = request.app.state.intake_service
    try:
        media_type, _ = parse_options_header(request.headers.get("content-type"))
        if media_type != b"multipart/form-data":
            body = CreateSourceRequest.model_validate(
                await bounded_json(request, 1024 * 1024)
            )
            return await intake.create_source(
                case_id, body, idempotency_key=idempotency_key
            )

        async with upload_form(request, MAX_DOCUMENT_BYTES, max_files=1) as form:
            upload = form.get("file")
            if not isinstance(upload, UploadFile):
                raise AppError(422, "invalid_state", "Expected a multipart file")
            data = await upload.read(MAX_DOCUMENT_BYTES + 1)
            if len(data) > MAX_DOCUMENT_BYTES:
                raise AppError(413, "invalid_state", "Document exceeds 20 MiB")
            inputs = dict(form)
            inputs.pop("file")
            inputs.setdefault("kind", "document")
            reference_time = inputs.pop("reference_time", None)
            for field in ("reference_time_ts", "reliability_tier"):
                if field in inputs:
                    inputs[field] = int(inputs[field])
            if reference_time is not None and not isinstance(reference_time, str):
                raise ValueError("reference_time must be a string")
            if "synthetic" in inputs:
                raw = inputs["synthetic"]
                if raw not in ("true", "false"):
                    raise ValueError("synthetic must be true or false")
                inputs["synthetic"] = raw == "true"
            body = SourceUploadFields.model_validate(inputs)
            return await intake.create_source_from_upload(
                case_id,
                filename=upload.filename or "upload.txt",
                content=data,
                content_type=upload.content_type,
                idempotency_key=idempotency_key,
                reference_time=reference_time,
                tier=body.reliability_tier,
                **body.model_dump(exclude={"reliability_tier"}),
            )
    except (ValueError, TypeError, ValidationError) as exc:
        raise AppError(422, "invalid_state", "Invalid source request") from exc


@router.post(CASE_PATH + "/sources/url", status_code=202)
async def create_url_source(
    request: Request,
    case_id: str,
    body: CreateUrlSourceRequest,
    idempotency_key: IdempotencyKey = None,
) -> CreateSourceResponse:
    intake = request.app.state.intake_service
    return await intake.create_source_from_url(
        case_id, body, idempotency_key=idempotency_key
    )


@router.get(CASE_PATH + "/sources")
async def list_sources(reads: CaseReads) -> list[SourceV2]:
    return await reads.list_sources()


@router.get(_SOURCE + "/content")
async def get_source_content(reads: CaseReads, source_id: str) -> SourceContentResponse:
    return await reads.get_source_content(source_id)


@router.get("/sources/{source_id}")
async def get_source(request: Request, source_id: str) -> SourceV2:
    return await read_bare_source(request, source_id)


@router.patch(_SOURCE + "/title")
async def patch_source_title(
    request: Request, case_id: str, source_id: str, body: PatchSourceTitleRequest
) -> VersionResponse:
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.patch_source_title,
        source_id=source_id,
        request=body,
    )


@router.post("/sources/{source_id}/resume", status_code=202)
async def resume_source(request: Request, source_id: str) -> CreateSourceResponse:
    case_id = request.state.resource_case
    await request.app.state.intake_service.resume_source(case_id, source_id)
    return CreateSourceResponse(source_id=source_id)


@router.post(_SOURCE + "/delete-preview")
async def preview_source_deletion(
    request: Request,
    case_id: str,
    source_id: str,
    body: SourceDeletePreviewRequest | None = None,
) -> SourceDeletionPreviewV2:
    return await request.app.state.case_service.preview_source_deletion(
        group_id=case_group_id(request, case_id),
        case_id=case_id,
        source_id=source_id,
        request=body,
    )


async def _cleanup_removed_source(intake, case_id: str, group_id: str, source_id: str):
    intake.discard_source(case_id, source_id)
    await intake.cleanup_deleted_sources(case_id, group_id)


@router.post(_SOURCE + "/cancel")
async def cancel_source(
    request: Request, case_id: str, source_id: str
) -> VersionResponse:
    state = request.app.state
    async with case_command(request, case_id) as cmd:
        result = await state.case_service.cancel_source(
            group_id=cmd.group_id,
            case_id=case_id,
            source_id=source_id,
        )
        cmd.result = result
        await _cleanup_removed_source(
            state.intake_service, case_id, cmd.group_id, source_id
        )
    return result


@router.post(_SOURCE + "/reimport", status_code=202)
async def reimport_source(
    request: Request,
    case_id: str,
    source_id: str,
    body: ReimportSourceRequest,
    idempotency_key: IdempotencyKey = None,
) -> ReimportSourceResponse:
    return await request.app.state.intake_service.reimport_source(
        case_id, source_id, body, idempotency_key=idempotency_key
    )


@router.delete(_SOURCE)
async def delete_source(
    request: Request,
    case_id: str,
    source_id: str,
    expected_version: int = Query(ge=0),
    body: SourceDeletionRequestV2 | None = None,
) -> VersionResponse:
    state = request.app.state
    async with case_command(request, case_id) as cmd:
        result = await state.case_service.delete_source(
            group_id=cmd.group_id,
            case_id=case_id,
            source_id=source_id,
            expected_version=expected_version,
            request=body,
        )
        cmd.result = result
        await _cleanup_removed_source(
            state.intake_service, case_id, cmd.group_id, source_id
        )
    return result
