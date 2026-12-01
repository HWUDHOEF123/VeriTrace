"""F1 regressions for scheduling, local files, and source metadata."""

import asyncio
import threading
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock
from zipfile import ZipFile

import pytest

from app.errors import AppError
from app.intake.docx import extract_docx_text
from app.intake.drafts.vision import format_draft_text
from app.intake.files import LocalFileStore, validate_image_bytes
from app.intake.imports import SourceImportService, item_error
from app.intake.sources import SourceRegistrar, write_registration_files
from app.intake.tiering import assess_source_metadata
from app.intake.worker import CaseWorkerPool, _PrefetchWindow


@pytest.mark.asyncio
async def test_f1_enqueue_during_worker_close_runs_after_teardown(monkeypatch):
    closing, allow_close = asyncio.Event(), asyncio.Event()
    finished = []

    async def close(self):
        if pool._prefetch.get("case") is self:
            return
        closing.set()
        await allow_close.wait()

    async def run(case_id, source_id, **kwargs):
        finished.append(source_id)

    monkeypatch.setattr(_PrefetchWindow, "close", close)
    pool = CaseWorkerPool(SimpleNamespace(prefetch_depth=1, run=run))
    await pool.enqueue("case", "first")
    await asyncio.wait_for(closing.wait(), timeout=1)
    await pool.enqueue("case", "second")
    assert finished == ["first"]
    allow_close.set()
    await asyncio.wait_for(pool.drain("case"), timeout=1)
    assert finished == ["first", "second"]
    assert not pool._case_workers


@pytest.mark.asyncio
async def test_f1_discard_cancels_running_job_and_keeps_fifo_moving():
    started = asyncio.Event()
    finished = []

    async def run(case_id, source_id, **kwargs):
        if source_id == "first":
            started.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.Event().wait()
            finished.append("cancelled")
            raise asyncio.CancelledError
        finished.append(source_id)

    pool = CaseWorkerPool(SimpleNamespace(prefetch_depth=0, run=run))
    await pool.enqueue("case", "first")
    await asyncio.wait_for(started.wait(), timeout=1)
    await pool.enqueue("case", "second")
    pool.discard("case", "first")
    try:
        await asyncio.wait_for(pool.drain("case"), timeout=1)
        assert finished == ["cancelled", "second"]
    finally:
        tasks = pool.stop()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def _webp(*chunks):
    payload = b"WEBP" + b"".join(
        kind + len(data).to_bytes(4, "little") + data + b"\x00" * (len(data) % 2)
        for kind, data in chunks
    )
    return b"RIFF" + len(payload).to_bytes(4, "little") + payload


@pytest.mark.parametrize(
    "image",
    [
        _webp((b"VP8 ", b"abc"), (b"EXIF", b"private")),
        _webp((b"VP8 ", b"abc"), (b"XMP ", b"private")),
        b"\xff\xd8\xff\xfe\x00\x09private\xff\xd9",
    ],
)
def test_f1_images_with_metadata_are_rejected(image):
    with pytest.raises(AppError) as caught:
        validate_image_bytes(image)
    assert caught.value.details == {"reason": "image_not_sanitized"}


def test_f1_webp_does_not_scan_inside_image_payload():
    assert validate_image_bytes(_webp((b"VP8 ", b"EXIF-XMP "))) == (
        "image/webp",
        ".webp",
    )


def test_f1_reserved_auth_directory_cannot_hold_case_files(tmp_path):
    with pytest.raises(AppError) as caught:
        LocalFileStore(tmp_path).save_normalized_text("AuTh", "src-test", "file")
    assert caught.value.code == "invalid_state"
    assert not list(tmp_path.iterdir())


def test_f1_registration_cleanup_removes_only_own_files(tmp_path):
    files = LocalFileStore(tmp_path)
    own = files.save_normalized_text("case", "src-aborted", "file")
    raw = files.save_raw_document("case", "src-aborted", b"raw", ".txt")
    other = files.save_normalized_text("case", "src-live", "other file")
    other_raw = files.save_raw_document("case", "src-live", b"raw", ".txt")
    SourceRegistrar._discard_registration_files([own, raw, other_raw])
    assert not own.parent.exists()
    assert other.exists() and not other_raw.exists()


@pytest.mark.asyncio
async def test_f1_cancelled_registration_waits_for_file_write(tmp_path):
    loop = asyncio.get_running_loop()
    started, release = asyncio.Event(), threading.Event()
    path = tmp_path / "upload"

    def write():
        loop.call_soon_threadsafe(started.set)
        assert release.wait(timeout=2)
        path.write_bytes(b"content")

    task = asyncio.create_task(write_registration_files(write))
    try:
        await asyncio.wait_for(started.wait(), timeout=1)
        for _ in range(2):
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=1)
    assert path.read_bytes() == b"content"


@pytest.mark.asyncio
async def test_f1_confirmation_error_survives_async_event_failure():
    publish = AsyncMock(side_effect=OSError("event sink down"))
    service = SourceImportService(
        SimpleNamespace(group_id=lambda case: f"test__{case}"), None, None, publish
    )
    service._record_error = AsyncMock()
    error = item_error("upload_failed", "failed")
    await service._record_confirmation_error(
        "case",
        "import",
        {"id": "item", "draft_id": "draft", "draft_status": "awaiting_review"},
        error,
    )
    service._record_error.assert_awaited_once_with(
        "test__case", "import", "item", error
    )
    publish.assert_awaited_once_with(
        "case", "draft.progress", {"draft_id": "draft", "status": "awaiting_review"}
    )


def test_f1_docx_extracts_ordered_content_controls_and_nested_tables():
    docx = BytesIO()
    with ZipFile(docx, "w") as archive:
        archive.writestr(
            "word/document.xml",
            """<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:body>
              <w:sdt><w:sdtContent><w:p><w:r><w:t>Intro</w:t></w:r></w:p></w:sdtContent></w:sdt>
              <w:tbl><w:tr><w:tc>
                <w:p><w:r><w:t>Before table</w:t></w:r></w:p>
                <w:tbl><w:tr>
                  <w:tc><w:p><w:r><w:t>Left</w:t></w:r></w:p></w:tc>
                  <w:sdt><w:sdtContent><w:tc><w:p><w:r><w:t>Right</w:t></w:r></w:p></w:tc></w:sdtContent></w:sdt>
                </w:tr></w:tbl>
                <w:p><w:r><w:t>After table</w:t></w:r></w:p>
              </w:tc></w:tr></w:tbl>
            </w:body></w:document>""",
        )
    assert extract_docx_text(docx.getvalue()) == (
        "Intro\nBefore table\nLeft | Right\nAfter table"
    )


@pytest.mark.parametrize(
    ("dates", "expected"),
    [
        ("2024-05-01", "原文转录：\n正文\n识别日期：2024-05-01"),
        ({"date": "2024-05-01"}, "原文转录：\n正文"),
    ],
)
def test_f1_vision_dates_are_formatted_as_complete_dates(dates, expected):
    assert format_draft_text([{"original_text": "正文", "detected_dates": dates}]) == (
        expected
    )


@pytest.mark.asyncio
async def test_f1_short_tail_first_line_can_ground_tier():
    provider = SimpleNamespace(
        classify_json=AsyncMock(
            return_value={
                "tier": 2,
                "attribution_line": "Author: Li Chen",
                "attributed_to": "Li Chen",
            }
        )
    )
    result = await assess_source_metadata(
        provider,
        {"kind": "document"},
        "The opening section begins here.",
        model="test",
        case_timezone="UTC",
        fallback_ts=0,
        tail_text="Author: Li Chen\nEnd of document.",
    )
    assert result.tier == 2
