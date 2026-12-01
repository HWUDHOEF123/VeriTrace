"""Validate source bytes, MIME, metadata, and text encodings [F1]."""

from __future__ import annotations

from codecs import BOM_UTF8, BOM_UTF16_BE, BOM_UTF16_LE
from pathlib import Path

from app.errors import AppError
from app.intake.docx import validate_docx_archive

MAX_IMAGES_PER_DRAFT = 10
MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB per image & per draft total
MAX_DOCUMENT_BYTES = 20 * 1024 * 1024

_IMAGE_MIME_TO_EXT: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}
_EXT_TO_IMAGE_MIME: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}
_DOC_EXTENSIONS: frozenset[str] = frozenset(
    {".txt", ".md", ".markdown", ".pdf", ".docx"}
)
_DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
_DOC_MIME_TO_KIND: dict[str, str] = {
    "text/plain": "txt",
    "text/markdown": "md",
    "text/x-markdown": "md",
    "application/pdf": "pdf",
    _DOCX_MIME: "docx",
}


def detect_image_mime(data: bytes) -> str | None:
    """Inspect magic bytes for PNG, JPEG, WebP, or GIF."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    return None


def _jpeg_has_metadata(data: bytes) -> bool:
    offset = 2  # Skip SOI.
    while (marker_start := data.find(b"\xff", offset)) != -1:
        offset = marker_start + 1
        while offset < len(data) and data[offset] == 0xFF:
            offset += 1
        if offset == len(data):
            break
        marker = data[offset]
        offset += 1
        if marker == 0xD9:  # EOI
            break
        if marker == 0xFE:  # COM
            return True
        # Entropy-coded data uses byte stuffing and standalone restart markers.
        if marker in (0x00, 0x01) or 0xD0 <= marker <= 0xD8:
            continue
        size = int.from_bytes(data[offset : offset + 2], "big")
        if size < 2:
            break
        if marker == 0xE1 and data.startswith(
            (
                b"Exif\x00\x00",
                b"http://ns.adobe.com/xap/1.0/\x00",
                b"http://ns.adobe.com/xmp/extension/\x00",
            ),
            offset + 2,
            offset + size,
        ):
            return True
        offset += size
    return False


def _png_has_metadata(data: bytes) -> bool:
    offset = 8  # Skip PNG signature.
    while offset + 8 <= len(data):
        kind = data[offset + 4 : offset + 8]
        if kind in (b"eXIf", b"tEXt", b"iTXt", b"zTXt"):
            return True
        if kind == b"IEND":
            break
        offset += 12 + int.from_bytes(data[offset : offset + 4], "big")
    return False


def _webp_has_metadata(data: bytes) -> bool:
    offset = 12  # Skip the RIFF header and WEBP form type.
    while offset + 8 <= len(data):
        if data[offset : offset + 4] in (b"EXIF", b"XMP "):
            return True
        size = int.from_bytes(data[offset + 4 : offset + 8], "little")
        offset += 8 + size + size % 2
    return False


def _gif_color_table_size(flags: int) -> int:
    return 3 * (2 << (flags & 0b111)) if flags & 0x80 else 0


def _gif_has_comment(data: bytes) -> bool:
    if len(data) < 13:
        return False
    offset = 13 + _gif_color_table_size(data[10])
    while offset + 1 < len(data):
        block = data[offset]
        offset += 1
        if block == 0x21:  # Extension label, followed by data sub-blocks.
            if data[offset] == 0xFE:
                return True
            offset += 1
        elif block == 0x2C and offset + 8 < len(data):  # Image descriptor.
            offset += 10 + _gif_color_table_size(data[offset + 8])
        else:
            break
        while offset < len(data):
            size = data[offset]
            offset += 1
            if not size:
                break
            offset += size
    return False


_IMAGE_METADATA_CHECKS = {
    "image/jpeg": _jpeg_has_metadata,
    "image/png": _png_has_metadata,
    "image/gif": _gif_has_comment,
    "image/webp": _webp_has_metadata,
}


def validate_image_bytes(
    data: bytes,
    *,
    declared_mime: str | None = None,
    filename: str | None = None,
    max_bytes: int = MAX_IMAGE_BYTES,
) -> tuple[str, str]:
    """Validate image size, type, and absence of disallowed metadata."""
    if not data:
        raise AppError(
            422,
            "invalid_state",
            "Image file is empty / 图片文件为空",
            details={"reason": "empty_image"},
        )
    if len(data) > max_bytes:
        raise AppError(
            422,
            "invalid_state",
            (
                f"Image exceeds maximum allowed size of {max_bytes // (1024 * 1024)} MB / "
                f"图片大小超过 {max_bytes // (1024 * 1024)} MB 上限"
            ),
            details={
                "reason": "image_too_large",
                "max_bytes": max_bytes,
                "actual_bytes": len(data),
            },
        )

    detected_mime = detect_image_mime(data)
    if detected_mime is None:
        raise AppError(
            422,
            "invalid_state",
            "Unsupported or invalid image format (allowed: png, jpeg, webp, gif) / 不支持或无效的图片格式（仅支持 png、jpeg、webp、gif）",
            details={"reason": "invalid_image_magic"},
        )

    if declared_mime:
        normalized_mime = declared_mime.split(";", 1)[0].strip().lower()
        if normalized_mime == "image/jpg":
            normalized_mime = "image/jpeg"
        if (
            normalized_mime
            and normalized_mime != "application/octet-stream"
            and (
                normalized_mime not in _IMAGE_MIME_TO_EXT
                or normalized_mime != detected_mime
            )
        ):
            raise AppError(
                422,
                "invalid_state",
                (
                    f"Declared image MIME '{declared_mime}' does not match detected '{detected_mime}' / "
                    "声明的图片 MIME 类型与文件内容不匹配"
                ),
                details={
                    "declared_mime": declared_mime,
                    "detected_mime": detected_mime,
                },
            )

    if filename:
        ext = Path(filename).suffix.lower()
        if ext and ext not in _EXT_TO_IMAGE_MIME:
            raise AppError(
                422,
                "invalid_state",
                f"Unsupported image file extension '{ext}' / 不支持的图片扩展名 '{ext}'",
                details={"filename": filename},
            )

    check_metadata = _IMAGE_METADATA_CHECKS.get(detected_mime)
    if check_metadata is not None and check_metadata(data):
        raise AppError(
            422,
            "invalid_state",
            "Image contains metadata that must be removed before upload",
            details={"reason": "image_not_sanitized"},
        )

    return detected_mime, _IMAGE_MIME_TO_EXT[detected_mime]


def decode_document_text(data: bytes) -> tuple[str, str]:
    """Return decoded document text and the encoding that was detected."""
    encodings = [("utf-8", "utf-8"), ("gb18030", "gb18030")]
    for bom, codec, detected in (
        (BOM_UTF8, "utf-8-sig", "utf-8-sig"),
        (BOM_UTF16_LE, "utf-16", "utf-16-le"),
        (BOM_UTF16_BE, "utf-16", "utf-16-be"),
    ):
        if data.startswith(bom):
            encodings.insert(0, (codec, detected))
            break

    for codec, detected in encodings:
        try:
            text = data.decode(codec)
        except UnicodeDecodeError:
            continue
        if "\x00" not in text:
            return text, detected
        break
    else:
        if encodings[0][0] == "utf-16" or b"\x00" not in data:
            raise AppError(
                422,
                "invalid_state",
                "Unsupported document text encoding",
                details={"reason": "unsupported_encoding"},
            )

    raise AppError(
        422,
        "invalid_state",
        "Binary content is not valid as document text",
        details={"reason": "binary_text_rejected"},
    )


def validate_document_bytes(
    data: bytes,
    *,
    declared_mime: str | None = None,
    filename: str | None = None,
    max_bytes: int = MAX_DOCUMENT_BYTES,
) -> tuple[str, str]:
    """Validate uploaded document bytes and return ``(kind, ext)``."""
    ext = Path(filename).suffix.lower() if filename else ""
    norm_mime = declared_mime.split(";", 1)[0].strip().lower() if declared_mime else ""
    is_docx = ext == ".docx" or norm_mime == _DOCX_MIME
    if ext == ".doc" or data.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        raise AppError(
            422,
            "invalid_state",
            "暂不支持旧版 .doc 格式，请先另存为 .docx 或 .pdf 后导入。",
            details={"reason": "legacy_doc_unsupported"},
        )
    if not data and not is_docx:
        raise AppError(
            422,
            "invalid_state",
            "Uploaded document is empty / 上传的文档为空",
            details={"reason": "empty_document"},
        )
    if len(data) > max_bytes:
        raise AppError(
            422,
            "invalid_state",
            (
                f"Document exceeds maximum allowed size of {max_bytes // (1024 * 1024)} MB / "
                f"文档大小超过 {max_bytes // (1024 * 1024)} MB 上限"
            ),
            details={
                "reason": "document_too_large",
                "max_bytes": max_bytes,
                "actual_bytes": len(data),
            },
        )

    if ext and ext not in _DOC_EXTENSIONS:
        raise AppError(
            422,
            "invalid_state",
            f"Unsupported document extension '{ext}' (allowed: .txt, .md, .markdown, .pdf, .docx) / 不支持的文档格式 '{ext}'（仅支持 .txt、.md、.markdown、.pdf、.docx）",
            details={"reason": "unsupported_document_type", "extension": ext},
        )

    if (
        norm_mime
        and norm_mime != "application/octet-stream"
        and norm_mime not in _DOC_MIME_TO_KIND
    ):
        raise AppError(
            422,
            "invalid_state",
            f"Unsupported document MIME '{declared_mime}' / 不支持的文档 MIME 类型 '{declared_mime}'",
            details={"reason": "unsupported_document_type", "mime": declared_mime},
        )

    if is_docx:
        validate_docx_archive(data)
        return "docx", ".docx"

    is_pdf_magic = data[:1024].lstrip().startswith(b"%PDF-")
    if ext == ".pdf" or norm_mime == "application/pdf":
        if not is_pdf_magic:
            raise AppError(
                422,
                "invalid_state",
                "Invalid PDF header magic bytes / 无效的 PDF 文件头",
                details={"reason": "invalid_pdf_magic"},
            )
        return "pdf", ".pdf"

    if is_pdf_magic:
        if ext in (".txt", ".md", ".markdown"):
            raise AppError(
                422,
                "invalid_state",
                "PDF binary uploaded with text extension / 文件内容为 PDF 但扩展名为纯文本",
                details={"reason": "document_mime_mismatch"},
            )
        return "pdf", ".pdf"

    decode_document_text(data)

    if ext in (".md", ".markdown") or norm_mime in ("text/markdown", "text/x-markdown"):
        return "md", ".md"
    return "txt", ".txt"
