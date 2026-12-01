"""Bounded batch source import routes [F1][08]."""

from __future__ import annotations

import json
from typing import Annotated

from fastapi import Header, Request
from pydantic import (
    ValidationError,
)
from starlette.requests import ClientDisconnect

from app.api.gateways import (
    CaseReads,
)
from app.api.http_support import (
    case_group_id,
)
from app.api.multipart import (
    FILES_OPENAPI,
    bounded_json,
    read_upload_files,
)
from app.api.routes import (
    CASE_PATH,
    case_router,
)
from app.errors import (
    AppError,
)
from app.intake.files import MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES
from app.v2_schemas import (
    CreateSourceImportRequest,
    SourceImport,
    SourceImportItem,
)

router = case_router()


_IMPORT = CASE_PATH + "/source-imports"


_IMPORT_ITEM = _IMPORT + "/{import_id}/items/{item_id}"


# FastAPI no longer infers the schema when the route streams its request body.
_IMPORT_SCHEMA = CreateSourceImportRequest.model_json_schema()
_IMPORT_SCHEMA["properties"]["items"]["items"] = _IMPORT_SCHEMA.pop("$defs")[
    "CreateSourceImportItem"
]


@router.post(
    _IMPORT,
    status_code=201,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"application/json": {"schema": _IMPORT_SCHEMA}},
        }
    },
)
async def create_source_import(
    request: Request,
    case_id: str,
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> SourceImport:
    media_type = (
        request.headers.get("content-type", "").partition(";")[0].strip().lower()
    )
    if not media_type.startswith("application/") or not media_type.endswith(
        ("/json", "+json")
    ):
        raise AppError.validation_failed(
            [{"loc": ("body",), "type": "model_attributes_type"}]
        )
    try:
        payload = await bounded_json(request, 512 * 1024)
        if payload is None:
            raise AppError.validation_failed([{"loc": ("body",), "type": "missing"}])
        body = CreateSourceImportRequest.model_validate(payload)
    except json.JSONDecodeError as exc:
        error = (
            {"loc": ("body", exc.pos), "type": "json_invalid"}
            if exc.doc
            else {"loc": ("body",), "type": "missing"}
        )
        raise AppError.validation_failed([error]) from exc
    except ValidationError as exc:
        raise AppError.validation_failed(
            [
                {"loc": ("body", *error["loc"]), "type": error["type"]}
                for error in exc.errors()
            ]
        ) from exc
    except (UnicodeDecodeError, ClientDisconnect) as exc:
        raise AppError(422, "invalid_state", "Invalid import manifest request") from exc
    return await request.app.state.import_service.create(case_id, body, idempotency_key)


@router.get(_IMPORT)
async def list_source_imports(reads: CaseReads) -> list[SourceImport]:
    return await reads.list_source_imports()


@router.get(_IMPORT + "/{import_id}")
async def get_source_import(reads: CaseReads, import_id: str) -> SourceImport:
    return await reads.get_source_import(import_id)


@router.put(_IMPORT_ITEM + "/files", openapi_extra=FILES_OPENAPI)
async def put_source_import_files(
    request: Request,
    case_id: str,
    import_id: str,
    item_id: str,
) -> SourceImportItem:
    from app.intake.imports import MAX_SANITIZED_IMAGE_BYTES

    service = request.app.state.import_service
    row = await service.item(case_group_id(request, case_id), import_id, item_id)
    image = row["kind"] == "image"
    limit = MAX_IMAGE_BYTES if image else MAX_DOCUMENT_BYTES
    try:
        files = await read_upload_files(
            request,
            limit,
            len(row["paths"]),
            MAX_SANITIZED_IMAGE_BYTES if image else limit,
        )
        manifest = await service.put(case_id, import_id, item_id, files)
    except AppError as exc:
        if exc.status_code in (413, 422):
            await service.record_rejected_request(case_id, import_id, item_id, exc)
        raise
    return next(item for item in manifest.items if item.id == item_id)


@router.post(_IMPORT_ITEM + "/retry")
async def retry_source_import_item(
    request: Request,
    case_id: str,
    import_id: str,
    item_id: str,
) -> SourceImportItem:
    manifest = await request.app.state.import_service.retry(case_id, import_id, item_id)
    return next(item for item in manifest.items if item.id == item_id)
