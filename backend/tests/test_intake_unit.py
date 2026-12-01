"""F1 text normalization, chunking and file validation."""

import asyncio
import json
import threading
import unicodedata
from datetime import UTC, datetime
from io import BytesIO
from itertools import groupby, pairwise
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pypdfium2 as pdfium
import pytest
from PIL import Image
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas

from app.config import Settings
from app.errors import AppError
from app.graph.extractor_types import ExtractionResult, RawExtraction
from app.intake import (
    MAX_IMAGE_BYTES,
    MAX_SOURCE_CHARS,
    LocalFileStore,
    chunk_text,
    extract_pdf_text,
    normalize_text,
)
from app.intake import text as intake_text
from app.intake.drafts.vision import format_draft_text
from app.intake.projection import project_draft, project_source
from app.intake.service import IntakeService
from app.intake.tiering import assess_source_metadata
from app.intake.v2_pipeline import V2ChunkIngestionPipeline
from tests.fakes.intake_store import read_image_data_uri


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["committed", "failed", "cancelled"])
async def test_f1_ingestion_stages_are_visible_and_cleared(outcome):
    settings = Settings(case_namespace="stage-test")
    case_id, source_id = "case", "src-1"
    chunk_id = f"{source_id}:0"
    chunk = {
        "id": chunk_id,
        "chunk_index": 0,
        "text": "The survey is complete.",
        "status": "pending",
    }
    source = {
        "case_id": case_id,
        "id": source_id,
        "kind": "document",
        "source_type": "web",
        "title": "Survey",
        "synthetic": False,
        "tier": 3,
        "tier_origin": "pending",
        "reference_time_ts": 1000,
        "reference_time_origin": "manual",
        "status": "queued",
        "current_chunk": 0,
        "chunk_count": 1,
    }

    async def assess_source(**fields):
        source.update(tier=fields["tier"], tier_origin=fields["tier_origin"])
        return dict(source)

    async def update_source(**fields):
        source.update(status=fields["status"], current_chunk=fields["current_chunk"])
        return dict(source)

    async def fail_source(*args, **kwargs):
        source.update(status="failed", error=args[4])
        return None, dict(source)

    async def publish_chunk(**fields):
        if outcome == "failed":
            raise ConnectionError("Publication failed")
        if outcome == "cancelled":
            raise asyncio.CancelledError
        source.update(status="committed", current_chunk=1)
        return {"version": 2}

    store = Mock(
        get_case=AsyncMock(return_value={"timezone": "UTC"}),
        get_source=AsyncMock(side_effect=lambda **_: dict(source)),
        list_sources=AsyncMock(side_effect=lambda **_: [dict(source)]),
        list_chunks=AsyncMock(return_value=[chunk]),
        update_source_assessment=AsyncMock(side_effect=assess_source),
        update_source_progress=AsyncMock(side_effect=update_source),
        fail_v2_chunk=AsyncMock(side_effect=fail_source),
        claim_chunk=AsyncMock(
            side_effect=lambda **_: {
                "version": 1,
                "chunk": chunk,
                "source": dict(source),
            }
        ),
        save_chunk_replay_audit=AsyncMock(return_value=None),
        get_active_root_map=AsyncMock(return_value={}),
        read_publication_projection_context=AsyncMock(return_value=(set(), {}, [])),
        read_publication_entities=AsyncMock(return_value={}),
        publish_chunk_plan=AsyncMock(side_effect=publish_chunk),
    )
    reference_time = datetime.fromtimestamp(source["reference_time_ts"] / 1000, UTC)
    extractor = Mock(
        extract_raw=AsyncMock(
            return_value=RawExtraction(
                group_id=settings.group_id(case_id),
                episode_uuid="episode",
                episode_name=chunk_id,
                content=chunk["text"],
                reference_time=reference_time,
                created_at=reference_time,
                thinking_level="off",
                nodes=[],
                materialized_nodes=[],
                claims=[],
                sentence_spans=[],
                sentence_embeddings=[],
            )
        ),
        resolve=AsyncMock(
            return_value=ExtractionResult(
                "episode", chunk_id, settings.group_id(case_id), [], {}, [], [], []
            )
        ),
    )
    pipeline = V2ChunkIngestionPipeline(
        store=store, extractor=extractor, matcher=None, embedder=None
    )
    observed = []

    async def on_event(case_id, event, payload):
        if event == "source.progress":
            read = await intake.get_source(case_id, source_id)
            [listed] = await intake.list_sources(case_id)
            observed.append(
                (payload["stage"], read.stage, listed.stage, payload["status"])
            )

    intake = IntakeService(
        settings=settings,
        store=store,
        pipeline=pipeline,
        file_store=None,
        event_publisher=on_event,
    )
    assert (await intake.get_source(case_id, source_id)).stage == "queued"
    if outcome == "cancelled":
        with pytest.raises(asyncio.CancelledError):
            await intake._process_source(case_id, source_id)
    else:
        await intake._process_source(case_id, source_id)

    assert all(emitted == read == listed for emitted, read, listed, _ in observed)
    stages = [stage for stage, _ in groupby(row[0] for row in observed)]
    assert stages[:5] == [
        "assessing_metadata",
        "extracting_graph",
        "embedding",
        "matching_conflicts",
        "publishing",
    ]
    if outcome == "cancelled":
        assert len(stages) == 5
    else:
        assert stages[5:] == [None] and observed[-1][3] == outcome
    assert intake._active_stages == {}
    assert (await intake.get_source(case_id, source_id)).stage is None
    extractor.extract_raw.assert_awaited_once()
    extractor.resolve.assert_awaited_once()


def _make_png_bytes() -> bytes:
    return b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


def _make_jpeg_bytes() -> bytes:
    return b"\xff\xd8\xff\xe0" + b"\x00" * 32


def _make_webp_bytes() -> bytes:
    return b"RIFF\x24\x00\x00\x00WEBP" + b"\x00" * 24


def _make_gif_bytes() -> bytes:
    return b"GIF89a" + b"\x00" * 32


def _make_pdf_bytes(pages: list[str]) -> bytes:
    output = BytesIO()
    pdf = Canvas(output)
    for text in pages:
        if text:
            pdf.drawString(72, 720, text)
        pdf.showPage()
    pdf.save()
    return output.getvalue()


def test_normalize_text_nfc_line_breaks_and_limits() -> None:
    # Decomposed NFD + BOM + CR/CRLF + control chars + surrounding whitespace
    raw = "\ufeff  Cafe\u0301\r\n第二行\x00\x07\t保留制表符\r第三行  \n"
    norm = normalize_text(raw)
    assert unicodedata.is_normalized("NFC", norm)
    assert norm == "Café\n第二行\t保留制表符\n第三行"
    assert "\r" not in norm
    assert "\x00" not in norm

    # Empty / control-only text rejected with 422
    for bad in ("", "   \n\t  ", "\x00\x07\ufeff"):
        with pytest.raises(AppError) as exc_info:
            normalize_text(bad)
        assert exc_info.value.status_code == 422

    # 200,000 char boundary
    exact_limit = "甲" * MAX_SOURCE_CHARS
    assert len(normalize_text(exact_limit)) == MAX_SOURCE_CHARS

    with pytest.raises(AppError) as exc_info:
        normalize_text("甲" * (MAX_SOURCE_CHARS + 1))
    assert exc_info.value.status_code == 422
    assert exc_info.value.details["max_chars"] == MAX_SOURCE_CHARS


def test_extract_pdf_text_valid_and_invalid_pdfs() -> None:
    pdf_bytes = _make_pdf_bytes(
        [
            "SEC Form 10-K Filing: Nvidia reported revenue growth in 2024.",
            "Second page executive leadership section.",
        ]
    )
    extracted, _ = extract_pdf_text(pdf_bytes)
    assert "Nvidia reported revenue growth" in extracted
    assert "Second page executive leadership" in extracted

    # Blank / image-only PDF (no text layer) -> 422
    blank_pdf = _make_pdf_bytes(["", "   "])
    with pytest.raises(AppError) as exc_info:
        extract_pdf_text(blank_pdf)
    assert exc_info.value.status_code == 422
    assert exc_info.value.details["reason"] == "pdf_no_text_layer"

    # Corrupted PDF bytes -> 422
    with pytest.raises(AppError) as exc_info:
        extract_pdf_text(b"not-a-pdf-at-all")
    assert exc_info.value.status_code == 422
    assert exc_info.value.details["reason"] == "invalid_pdf"

    # Garbled symbol flood (non-alphanumeric Latin-1 symbols) -> 422
    garbled_pdf = _make_pdf_bytes(["\u00a4\u00a6\u00a7\u00a8" * 25])
    with pytest.raises(AppError) as exc_info:
        extract_pdf_text(garbled_pdf)
    assert exc_info.value.status_code == 422
    assert exc_info.value.details["reason"] == "pdf_garbled_text"


def test_f1_pdf_warns_only_for_image_only_pages() -> None:
    output = BytesIO()
    doc = Canvas(output)
    image = ImageReader(Image.new("RGB", (2, 2), "white"))
    doc.drawImage(image, 0, 0, 50, 50)
    doc.showPage()
    doc.showPage()  # Blank pages do not count.
    doc.drawImage(image, 0, 0, 50, 50)
    doc.drawString(72, 720, "Page with OCR text")
    doc.showPage()
    doc.drawImage(image, 0, 0, 50, 50)
    doc.save()
    assert extract_pdf_text(output.getvalue()) == (
        "Page with OCR text",
        [{"reason": "pdf_image_only_pages", "pages": [1, 4]}],
    )


def test_f1_rejects_scanned_pdf_without_any_text() -> None:
    output = BytesIO()
    doc = Canvas(output)
    doc.drawImage(ImageReader(Image.new("RGB", (2, 2), "white")), 0, 0, 50, 50)
    doc.save()
    with pytest.raises(AppError) as caught:
        extract_pdf_text(output.getvalue())
    assert caught.value.status_code == 422
    assert caught.value.details == {"reason": "pdf_no_text_layer"}


def test_f1_pdf_rejects_more_than_500_pages() -> None:
    with pytest.raises(AppError) as caught:
        extract_pdf_text(_make_pdf_bytes([""] * 501))
    assert caught.value.status_code == 422
    assert caught.value.details == {
        "reason": "pdf_too_many_pages",
        "max_pages": 500,
        "page_count": 501,
    }


def test_f1_pdf_preserves_password_protection_error() -> None:
    output = BytesIO()
    doc = Canvas(output, encrypt="test-password")
    doc.drawString(72, 720, "Protected page")
    doc.save()
    with pytest.raises(AppError) as caught:
        extract_pdf_text(output.getvalue())
    assert caught.value.status_code == 422
    assert caught.value.details == {"reason": "encrypted_pdf"}


def test_f1_raw_document_read_rejects_path_traversal(tmp_path):
    with pytest.raises(AppError) as caught:
        LocalFileStore(tmp_path).read_raw_document("case", "..")
    assert caught.value.status_code == 422


@pytest.mark.parametrize("old_status", ["parsing", "applying_policy"])
def test_f1_projects_legacy_source_status_and_omits_empty_warnings(old_status):
    source = {
        "id": "source",
        "kind": "note",
        "title": "信源",
        "source_type": "note",
        "tier": 2,
        "reference_time_ts": 10,
        "synthetic": False,
        "status": old_status,
        "current_chunk": 0,
        "chunk_count": 1,
        "warnings": [],
    }
    wire = project_source(source).model_dump()
    assert wire["status"] == "extracting"
    assert "warnings" not in wire


def test_f1_draft_projects_legacy_status_and_machine_text():
    images = [
        {
            "image_id": "a",
            "original_text": "原始正文",
            "description_zh": "备注",
            "detected_dates": ["2026-10-01"],
        },
        {
            "image_id": "b",
            "original_text": "第二页",
            "description_zh": "",
            "detected_dates": [],
        },
    ]
    draft = project_draft(
        {"id": "draft", "status": "uploading", "expires_at_ts": 10, "images": images}
    )
    assert draft.status == "transcribing"
    assert draft.machine_text == format_draft_text(images)
    assert (
        "画面描述：备注" in draft.machine_text
        and "识别日期：2026-10-01" in draft.machine_text
    )


@pytest.mark.asyncio
async def test_f1_e07_concurrent_pdf_extraction_uses_one_off_loop_thread(monkeypatch):
    contents = [_make_pdf_bytes([f"Document {i}"]) for i in range(3)]
    thread_ids = set()
    real_open = pdfium.PdfDocument

    def tracked_open(*args, **kwargs):
        thread_ids.add(threading.get_ident())
        return real_open(*args, **kwargs)

    monkeypatch.setattr(pdfium, "PdfDocument", tracked_open)
    results = await asyncio.gather(
        *(intake_text.extract_pdf_with_warnings_async(data) for data in contents)
    )
    assert [text for text, _ in results] == ["Document 0", "Document 1", "Document 2"]
    assert len(thread_ids) == 1 and threading.get_ident() not in thread_ids


def test_chunk_text_preserves_exact_offsets_and_overlaps() -> None:
    paragraphs = [
        f"第{i}段：公司高管张伟于2024年3月{i % 28 + 1}日宣布扩大供应链合作。该合作覆盖晶圆采购与芯片封装业务。"
        for i in range(1, 70)
    ]
    source_text = "\n\n".join(paragraphs)
    chunks = chunk_text(source_text, target_tokens=1500, overlap_tokens=150)

    assert len(chunks) >= 2
    for idx, ch in enumerate(chunks):
        assert ch.index == idx
        assert ch.char_start < ch.char_end
        assert source_text[ch.char_start : ch.char_end] == ch.text
        assert ch.token_estimate <= 1500
        if idx > 0:
            # Overlap means previous chunk ends after or at next chunk's start
            assert chunks[idx - 1].char_end > ch.char_start
            assert chunks[idx - 1].char_start < ch.char_start

    assert chunks[0].char_start == 0
    assert chunks[-1].char_end == len(source_text)

    # Oversized single paragraph split on sentence boundaries still preserves offsets
    huge_para = (
        "。".join([f"句子{i}记录了一笔金额为{i}万元的资金转账" for i in range(250)])
        + "。"
    )
    para_chunks = chunk_text(huge_para, target_tokens=1500, overlap_tokens=150)
    assert len(para_chunks) >= 2
    for ch in para_chunks:
        assert huge_para[ch.char_start : ch.char_end] == ch.text


@pytest.mark.parametrize(
    ("source", "target", "overlap", "expected"),
    [
        (
            "a\n\nbc\n\n\n d\t  ef\n\ng\n\nh\n\ni\n\nj\n\nk\n\nl\n\nm",
            4,
            2,
            [(0, 15, 4), (9, 24, 4), (17, 30, 4), (23, 36, 4)],
        ),
        (
            "甲。 A. 乙！\n\n丙丁\n\n xyz🇹🇼 \n\n戊\t己\n\n庚辛\n\n尾",
            8,
            3,
            [(0, 8, 6), (10, 26, 8), (23, 33, 8)],
        ),
        (
            "a" * 7 + "  " + "b" * 7 + "  " + "甲" * 15 + "   xyz",
            5,
            1,
            [
                (0, 16, 5),
                (9, 16, 2),
                (18, 22, 5),
                (22, 26, 5),
                (26, 30, 5),
                (30, 33, 4),
                (36, 39, 1),
            ],
        ),
    ],
)
def test_f1_chunk_budgets_keep_exact_offsets_across_gaps(
    source, target, overlap, expected
):
    chunks = chunk_text(source, target_tokens=target, overlap_tokens=overlap)
    assert [(c.char_start, c.char_end, c.token_estimate) for c in chunks] == expected
    assert all(source[c.char_start : c.char_end] == c.text for c in chunks)


@pytest.mark.parametrize(
    "source",
    ["甲" * 5000, "a" * 20000, "abcdefghij " * 2000 + "final"],
)
def test_f1_hard_split_preserves_unpunctuated_source_offsets(source):
    chunks = chunk_text(source)
    assert len(chunks) >= 4
    assert chunks[0].char_start == 0 and chunks[-1].char_end == len(source)
    assert all(source[c.char_start : c.char_end] == c.text for c in chunks)
    assert all(c.token_estimate <= 1500 for c in chunks)
    assert all(
        not source[left.char_end : right.char_start].strip()
        for left, right in pairwise(chunks)
    )


def test_f1_chunk_budget_does_not_rescan_paragraphs(monkeypatch):
    source = "\n\n".join(["a"] * 3000)
    classify = intake_text._is_cjk_char
    scanned = 0

    def counted(char):
        nonlocal scanned
        scanned += 1
        return classify(char)

    monkeypatch.setattr(intake_text, "_is_cjk_char", counted)
    assert len(chunk_text(source, target_tokens=100, overlap_tokens=10)) > 1
    assert scanned <= 3 * len(source)


def test_file_store_magic_bytes_size_cap_and_path_traversal(tmp_path: Path) -> None:
    store = LocalFileStore(tmp_path / "storage")

    # All 4 allowed image formats
    for idx, (raw, ext_name, mime) in enumerate(
        [
            (_make_png_bytes(), "a.png", "image/png"),
            (_make_jpeg_bytes(), "b.jpg", "image/jpeg"),
            (_make_webp_bytes(), "c.webp", "image/webp"),
            (_make_gif_bytes(), "d.gif", "image/gif"),
        ]
    ):
        _, saved_mime, digest = store.save_image(
            "case-1", f"img-{idx}", raw, declared_mime=mime, filename=ext_name
        )
        assert saved_mime == mime
        assert len(digest) == 64
        loaded, loaded_mime = store.read_image("case-1", f"img-{idx}")
        assert loaded == raw
        assert loaded_mime == mime
        assert read_image_data_uri(store, "case-1", f"img-{idx}").startswith(
            f"data:{mime};base64,"
        )

    # Spoofed MIME / invalid magic bytes rejected
    with pytest.raises(AppError) as exc_info:
        store.save_image(
            "case-1",
            "bad-img",
            b"<svg>xss</svg>",
            declared_mime="image/png",
            filename="x.png",
        )
    assert exc_info.value.status_code == 422

    # Image > 10 MB rejected
    oversized = _make_png_bytes() + b"\x00" * (MAX_IMAGE_BYTES + 1)
    with pytest.raises(AppError) as exc_info:
        store.save_image("case-1", "big-img", oversized, filename="big.png")
    assert exc_info.value.status_code == 422
    assert exc_info.value.details["reason"] == "image_too_large"

    # Path traversal attempts blocked
    for bad_id in ("../escape", "a/b", "..", "case\\escape"):
        with pytest.raises(AppError) as exc_info:
            store.save_normalized_text(bad_id, "src-1", "hi")
        assert exc_info.value.status_code == 422
        with pytest.raises(AppError) as exc_info:
            store.read_image("case-1", bad_id)
        assert exc_info.value.status_code == 422


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("model_result", "tier", "origin"),
    [
        (
            {"tier": 2, "attribution_line": "撰稿：陈青", "attributed_to": "陈青"},
            2,
            "automatic",
        ),
        ({"tier": 3}, 3, "automatic"),
        (
            {"tier": 2, "attribution_line": "陈青", "attributed_to": "陈青"},
            3,
            "fallback",
        ),
        (
            {"tier": 2, "attribution_line": "撰稿：陈青", "attributed_to": "虚构"},
            3,
            "fallback",
        ),
        ({"tier": 1}, 3, "fallback"),
        ({"tier": True}, 3, "fallback"),
        (json.JSONDecodeError("Invalid provider JSON", "", 0), 3, "fallback"),
    ],
)
async def test_tier_rating_is_grounded_bounded_and_ignores_private_url_components(
    model_result, tier, origin
):
    provider = AsyncMock()
    if isinstance(model_result, Exception):
        provider.classify_json.side_effect = model_result
    else:
        provider.classify_json.return_value = model_result
    source = {
        "title": "题" * 1000,
        "kind": "note",
        "url": "https://example.test/private-path?q=private-query",
    }
    assessment = await assess_source_metadata(
        provider,
        source,
        "撰稿：陈青\n" + "正文。\n" * 2000,
        model="test-model",
        case_timezone="UTC",
        fallback_ts=0,
    )
    reason = assessment.tier_reason
    assert (assessment.tier, assessment.tier_origin) == (tier, origin)
    assert reason and len(reason) < 128
    provider.classify_json.assert_awaited_once()
    request = provider.classify_json.await_args.args[0][-1]["content"]
    details = json.loads(request)
    assert details["url_host"] == "example.test" and "private" not in request
    assert len(details["title"]) <= 240 and len(details["text"]) <= 1600
    if tier == 2:
        assert "撰稿：陈青" in reason
