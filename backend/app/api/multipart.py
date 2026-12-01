"""Shared request-stream budgets for intake uploads [F1][M2]."""

import json
from collections.abc import AsyncGenerator
from contextlib import aclosing, asynccontextmanager

from python_multipart.multipart import parse_options_header
from starlette.datastructures import FormData, UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect, Request

from app.errors import AppError

_MULTIPART_OVERHEAD_BYTES = 128 * 1024


class MultipartBodyTooLarge(MultiPartException):
    pass


async def _bounded_body(request: Request, limit: int) -> AsyncGenerator[bytes, None]:
    received = 0
    async with aclosing(request.stream()) as stream:
        async for chunk in stream:
            received += len(chunk)
            if received > limit:
                raise MultipartBodyTooLarge("Upload exceeds the request byte limit")
            yield chunk


async def bounded_json(request: Request, limit: int) -> object:
    body = bytearray()
    try:
        async with aclosing(_bounded_body(request, limit)) as stream:
            async for chunk in stream:
                body.extend(chunk)
    except MultipartBodyTooLarge as exc:
        raise AppError(
            413,
            "invalid_state",
            "JSON body exceeds the request byte limit",
            {"reason": "request_too_large", "max_bytes": limit},
        ) from exc
    except ClientDisconnect as exc:
        raise AppError(
            422, "invalid_state", "Client disconnected during JSON upload"
        ) from exc
    return json.loads(body)


@asynccontextmanager
async def bounded_multipart_form(
    request: Request,
    payload_limit: int,
    *,
    max_files: int = 1000,
    max_fields: int = 1000,
) -> AsyncGenerator[FormData, None]:
    media_type, _ = parse_options_header(request.headers.get("Content-Type"))
    if media_type != b"multipart/form-data":
        yield FormData()
        return

    async with aclosing(
        _bounded_body(request, payload_limit + _MULTIPART_OVERHEAD_BYTES)
    ) as stream:
        # Starlette closes partial spools if parsing raises, including cancellation.
        form = await MultiPartParser(
            request.headers, stream, max_files=max_files, max_fields=max_fields
        ).parse()
        try:
            yield form
        finally:
            # These are local temporary files. Close without a cancellation point.
            for _, part in form.multi_items():
                if isinstance(part, UploadFile):
                    part.file.close()


_MULTIPLE_FILES_SCHEMA = {
    "type": "object",
    "required": ["files"],
    "properties": {
        "files": {"type": "array", "items": {"type": "string", "format": "binary"}}
    },
}


FILES_OPENAPI = {
    "requestBody": {
        "required": True,
        "content": {"multipart/form-data": {"schema": _MULTIPLE_FILES_SCHEMA}},
    }
}


@asynccontextmanager
async def upload_form(request: Request, limit: int, *, max_files: int):
    try:
        async with bounded_multipart_form(
            request, limit, max_files=max_files, max_fields=20
        ) as form:
            yield form
    except MultipartBodyTooLarge as exc:
        raise AppError(
            413,
            "invalid_state",
            "Upload exceeds the request byte limit",
            {"max_bytes": limit},
        ) from exc
    except (MultiPartException, ClientDisconnect) as exc:
        raise AppError(422, "invalid_state", "Invalid multipart upload") from exc


async def read_upload_files(
    request: Request, limit: int, max_files: int, per_file: int
):
    async with upload_form(request, limit, max_files=max_files) as form:
        files = form.getlist("files")
        if not files or not all(isinstance(file, UploadFile) for file in files):
            raise AppError(422, "invalid_state", "Expected multipart files")
        payload = []
        total = 0
        for file in files:
            data = await file.read(per_file + 1)
            total += len(data)
            if len(data) > per_file or total > limit:
                raise AppError(
                    413, "invalid_state", "Upload exceeds the file or group byte limit"
                )
            payload.append((file.filename or "", data, file.content_type))
        return payload
