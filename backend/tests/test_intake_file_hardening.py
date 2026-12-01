"""File parsing at the F1 intake boundary."""

from base64 import b64decode
from io import BytesIO
from unittest.mock import AsyncMock, Mock
from zlib import crc32

import pytest
from PIL import Image

from app.config import Settings
from app.errors import AppError
from app.intake import files
from app.intake.imports import SourceImportService
from app.intake.service import IntakeService

_GIF = b64decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")


def _image(fmt):
    output = BytesIO()
    Image.new("RGB", (1, 1), "white").save(output, format=fmt.upper())
    return output.getvalue()


@pytest.mark.parametrize(
    "payload",
    [
        b"Exif\x00\x00II*\x00\x08\x00\x00\x00\x00\x00\x00\x00\x00\x00",
        b"http://ns.adobe.com/xap/1.0/\x00<x:xmpmeta/>",
        b"http://ns.adobe.com/xmp/extension/\x00extended",
    ],
)
def test_f1_rejects_jpeg_app1_metadata(payload):
    jpeg = _image("jpeg")
    segment = b"\xff\xe1" + (len(payload) + 2).to_bytes(2, "big") + payload
    _assert_unsanitized(jpeg[:2] + segment + jpeg[2:])


@pytest.mark.parametrize("chunk_type", [b"eXIf", b"tEXt", b"iTXt", b"zTXt"])
def test_f1_rejects_png_metadata_chunks(chunk_type):
    png = _image("png")
    payload = b"Comment\x00private metadata"
    chunk = (
        len(payload).to_bytes(4, "big")
        + chunk_type
        + payload
        + crc32(chunk_type + payload).to_bytes(4, "big")
    )
    _assert_unsanitized(png[:33] + chunk + png[33:])


def test_f1_rejects_gif_comment_extension():
    _assert_unsanitized(_GIF[:-1] + b"\x21\xfe\x07private\x00" + _GIF[-1:])


def _assert_unsanitized(image):
    with pytest.raises(AppError) as caught:
        files.validate_image_bytes(image)
    assert caught.value.status_code == 422
    assert caught.value.to_payload()["code"] == "invalid_state"
    assert caught.value.details == {"reason": "image_not_sanitized"}


@pytest.mark.parametrize("fmt", ["png", "jpeg", "gif"])
def test_f1_accepts_clean_images(fmt):
    clean_image = _GIF if fmt == "gif" else _image(fmt)
    assert files.validate_image_bytes(clean_image)[0] == f"image/{fmt}"


@pytest.mark.parametrize(
    ("text", "bom", "codec", "detected"),
    [
        ("Plain ASCII", b"", "ascii", "utf-8"),
        ("中文信源", b"", "utf-8", "utf-8"),
        ("中文信源", b"\xef\xbb\xbf", "utf-8", "utf-8-sig"),
        ("中文信源𠀀", b"", "gb18030", "gb18030"),
        ("中文信源 ASCII", b"\xff\xfe", "utf-16-le", "utf-16-le"),
        ("中文信源 ASCII", b"\xfe\xff", "utf-16-be", "utf-16-be"),
    ],
)
def test_f1_decodes_document_text_and_reports_encoding(text, bom, codec, detected):
    content = bom + text.encode(codec)
    assert files.validate_document_bytes(content, filename="source.txt") == (
        "txt",
        ".txt",
    )
    assert files.decode_document_text(content) == (text, detected)


@pytest.mark.parametrize(
    ("content", "reason"),
    [(b"\xff", "unsupported_encoding"), (b"binary\x00data", "binary_text_rejected")],
)
def test_f1_rejects_unsupported_encodings_and_binary_text(content, reason):
    with pytest.raises(AppError) as caught:
        files.validate_document_bytes(content, filename="source.txt")
    assert caught.value.status_code == 422
    assert caught.value.details == {"reason": reason}


@pytest.mark.asyncio
async def test_f1_single_and_batch_upload_normalize_detected_text(monkeypatch):
    settings = Settings(case_namespace="file-hardening-test")
    item = {"kind": "document", "paths": ["source.txt"], "title": "Source"}
    store = Mock(
        get_case=AsyncMock(return_value={"timezone": "UTC"}),
        find_source_by_idempotency_key=AsyncMock(return_value=None),
        find_source_by_content_hash=AsyncMock(return_value=None),
        read_source_imports=AsyncMock(return_value=[{"items": [item]}]),
        reserve_import_upload=AsyncMock(return_value="reserved"),
    )
    intake = IntakeService(
        settings=settings, store=store, pipeline=None, file_store=None
    )
    persist = AsyncMock(return_value={"id": "source"})
    monkeypatch.setattr(intake._sources, "persist", persist)
    imports = SourceImportService(settings, store, intake, Mock())
    monkeypatch.setattr(imports, "get", AsyncMock())

    text = "第一行\n第二行"
    single = text.replace("\n", "\r\n").encode("gb18030")
    batch = text.encode("utf-16")
    await intake.create_source_from_upload(
        "case", filename="source.txt", content=single
    )
    await imports.put("case", "batch", "item", [("source.txt", batch, "text/plain")])

    assert [call.kwargs["normalized_text"] for call in persist.await_args_list] == [
        text,
        text,
    ]
    assert [call.kwargs["raw_bytes"] for call in persist.await_args_list] == [
        (single, ".txt"),
        (batch, ".txt"),
    ]
