"""Source intake, file storage, normalization/chunking, image drafts, and FIFO ingestion."""

from __future__ import annotations

from app.intake.docx import extract_docx_text, extract_docx_text_async
from app.intake.files import (
    MAX_DOCUMENT_BYTES,
    MAX_IMAGE_BYTES,
    MAX_IMAGES_PER_DRAFT,
    LocalFileStore,
    compute_sha256_bytes,
    compute_sha256_text,
    detect_image_mime,
    to_data_uri,
    validate_document_bytes,
    validate_image_bytes,
)
from app.intake.text import (
    DEFAULT_OVERLAP_TOKENS,
    DEFAULT_TARGET_TOKENS,
    MAX_SOURCE_CHARS,
    Chunk,
    chunk_text,
    estimate_tokens,
    extract_pdf_text,
    normalize_text,
)

__all__ = [
    "DEFAULT_OVERLAP_TOKENS",
    "DEFAULT_TARGET_TOKENS",
    "MAX_DOCUMENT_BYTES",
    "MAX_IMAGES_PER_DRAFT",
    "MAX_IMAGE_BYTES",
    "MAX_SOURCE_CHARS",
    "Chunk",
    "LocalFileStore",
    "chunk_text",
    "compute_sha256_bytes",
    "compute_sha256_text",
    "detect_image_mime",
    "estimate_tokens",
    "extract_docx_text",
    "extract_docx_text_async",
    "extract_pdf_text",
    "normalize_text",
    "to_data_uri",
    "validate_document_bytes",
    "validate_image_bytes",
]
