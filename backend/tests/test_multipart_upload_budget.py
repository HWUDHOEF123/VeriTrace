"""[F1][M2] Bound multipart reads and close temporary files on every upload path."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from starlette import formparsers

from app.api.routes import drafts, sources
from app.api.routes import imports as import_routes
from app.config import Settings
from app.main import create_app
from app.v2_schemas import CreateImageDraftResponse, CreateSourceResponse, SourceImport
from tests.test_case_access import OfflineDirectory
from tests.test_intake_unit import _make_png_bytes


def _make_live_app():
    from contextlib import asynccontextmanager

    app = create_app(
        Settings(app_mode="live", auth_required=False, live_sample_case_ids=()),
        store=object(),
        directory_store=OfflineDirectory(),
        llm_client=object(),
    )
    lifespan = app.router.lifespan_context

    @asynccontextmanager
    async def configure(instance):
        async with lifespan(instance):
            instance.state.intake_service = SimpleNamespace(
                create_source_from_upload=AsyncMock(
                    return_value=CreateSourceResponse(source_id="source")
                ),
                create_image_draft=AsyncMock(
                    return_value=CreateImageDraftResponse(draft_id="draft")
                ),
            )
            yield

    app.router.lifespan_context = configure
    return app


CAP = 256 * 1024
FRAME_ALLOWANCE = 128 * 1024
CHUNK = b"x" * (32 * 1024)
HEADERS = {"Content-Type": "multipart/form-data; boundary=test-boundary"}


@pytest.fixture
def spools(monkeypatch):
    opened = []
    original = formparsers.SpooledTemporaryFile

    def track_spool(**kwargs):
        file = original(**kwargs)
        opened.append(file)
        return file

    monkeypatch.setattr(formparsers, "SpooledTemporaryFile", track_spool)
    monkeypatch.setattr(formparsers.MultiPartParser, "spool_max_size", 16)
    return opened


async def _case(client):
    response = await client.post("/api/v1/cases", json={"name": "Upload budget"})
    assert response.status_code == 201
    return f"/api/v1/cases/{response.json()['id']}"


def _file_header(field):
    return (
        f'--test-boundary\r\nContent-Disposition: form-data; name="{field}"; '
        'filename="file.txt"\r\nContent-Type: text/plain\r\n\r\n'
    ).encode()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("target", "method", "field"),
    [
        ("sources", "POST", "file"),
        ("image-drafts", "POST", "files"),
        ("source-imports/batch/items/item/files", "PUT", "files"),
    ],
)
async def test_chunked_upload_stops_near_budget_and_closes_spool(
    monkeypatch, spools, target, method, field
):
    monkeypatch.setattr(sources, "MAX_DOCUMENT_BYTES", CAP)
    monkeypatch.setattr(drafts, "MAX_IMAGE_BYTES", CAP)
    monkeypatch.setattr(import_routes, "MAX_DOCUMENT_BYTES", CAP)
    app = _make_live_app()
    imports = SimpleNamespace(
        item=AsyncMock(return_value={"paths": ["file.txt"], "kind": "document"}),
        put=AsyncMock(),
        record_rejected_request=AsyncMock(),
    )
    bytes_read = 0

    async def body():
        nonlocal bytes_read
        header = _file_header(field)
        bytes_read += len(header)
        yield header
        for _ in range(30):
            bytes_read += len(CHUNK)
            yield CHUNK
        yield b"\r\n--test-boundary--\r\n"

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        app.state.import_service = imports
        case = await _case(client)
        headers = {**HEADERS, "Content-Length": "1"} if method == "PUT" else HEADERS
        response = await client.request(
            method, f"{case}/{target}", headers=headers, content=body()
        )
        assert response.status_code == 413
        assert response.json()["code"] == "invalid_state"
        assert response.json()["details"] == {"max_bytes": CAP}
        assert CAP + FRAME_ALLOWANCE < bytes_read <= CAP + FRAME_ALLOWANCE + len(CHUNK)
        assert len(spools) == 1 and spools[0].closed
        imports.put.assert_not_awaited()
        if method == "PUT":
            imports.record_rejected_request.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("target", "limit"), [("sources", 1024 * 1024), ("source-imports", 512 * 1024)]
)
async def test_f1_json_upload_stops_reading_before_end_of_body(target, limit):
    app = _make_live_app()
    bytes_read = 0

    async def body():
        nonlocal bytes_read
        for _ in range(3 * limit // len(CHUNK)):
            bytes_read += len(CHUNK)
            yield CHUNK

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        case = await _case(client)
        response = await client.post(
            f"{case}/{target}",
            headers={"Content-Type": "application/json", "Idempotency-Key": "json"},
            content=body(),
        )
    assert response.status_code == 413
    assert response.json()["code"] == "invalid_state"
    assert response.json()["details"] == {
        "reason": "request_too_large",
        "max_bytes": limit,
    }
    assert bytes_read == limit + len(CHUNK)


@pytest.mark.asyncio
async def test_f1_manifest_accepts_exact_limit_and_keeps_validation_details():
    app = _make_live_app()
    manifest = {
        "name": "Batch",
        "items": [
            {"id": "doc", "kind": "document", "paths": ["a.txt"], "title": "Doc"}
        ],
    }
    create = AsyncMock(
        return_value=SourceImport(id="batch", name="Batch", created_at_ts=1, items=[])
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        app.state.import_service = SimpleNamespace(create=create)
        path = f"{await _case(client)}/source-imports"
        headers = {"Idempotency-Key": "manifest", "Content-Type": "application/json"}
        valid = await client.post(
            path,
            headers=headers,
            content=json.dumps(manifest).encode().ljust(512 * 1024),
        )
        invalid = await client.post(path, headers=headers, json={"name": "Batch"})
    assert valid.status_code == 201, valid.text
    assert create.await_count == 1
    assert create.await_args.args[1].items[0].paths == ["a.txt"]
    assert invalid.status_code == 422
    assert invalid.json()["details"] == {
        "errors": [{"loc": ["body", "items"], "type": "missing"}]
    }


@pytest.mark.asyncio
async def test_direct_uploads_close_files_on_success_and_validation_failure(spools):
    app = _make_live_app()
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        case = await _case(client)
        document = {
            "file": ("document.txt", b"A valid document with plain text.", "text/plain")
        }
        rejected = await client.post(
            f"{case}/sources", files=document, data={"reference_time_ts": "invalid"}
        )
        assert rejected.status_code == 422
        assert rejected.json()["code"] == "invalid_state"
        assert len(spools) == 1 and spools[0].closed
        accepted = await client.post(
            f"{case}/sources", files=document, data={"reference_time_ts": "1000"}
        )
        assert accepted.status_code == 202, accepted.text
        assert len(spools) == 2 and spools[1].closed

        accepted = await client.post(
            f"{case}/sources", files=document, data={"exif_capture_time": "2024-06-01"}
        )
        assert accepted.status_code == 202, accepted.text
        upload = app.state.intake_service.create_source_from_upload.await_args.kwargs
        assert upload["reference_time_ts"] is None
        assert upload["title"] is None
        assert upload["exif_capture_time"] == "2024-06-01"
        assert len(spools) == 3 and spools[2].closed

        png = _make_png_bytes()
        accepted = await client.post(
            f"{case}/image-drafts", files={"files": ("sanitized.png", png, "image/png")}
        )
        assert accepted.status_code == 202, accepted.text
        assert len(spools) == 4 and spools[3].closed


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["parse", "read"])
async def test_cancelled_direct_upload_closes_spool(monkeypatch, spools, stage):
    app = _make_live_app()

    async def interrupted_body():
        yield _file_header("file") + CHUNK
        raise asyncio.CancelledError

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        case = await _case(client)
        if stage == "parse":
            upload = client.post(
                f"{case}/sources", headers=HEADERS, content=interrupted_body()
            )
        else:
            read = AsyncMock(side_effect=asyncio.CancelledError)
            monkeypatch.setattr(formparsers.UploadFile, "read", read)
            upload = client.post(
                f"{case}/sources", files={"file": ("file.txt", CHUNK, "text/plain")}
            )
        with pytest.raises(asyncio.CancelledError):
            await upload
        assert len(spools) == 1 and spools[0].closed
