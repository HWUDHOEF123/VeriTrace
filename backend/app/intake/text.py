"""Text normalization, PDF extraction, and offset-preserving chunking for source intake [F1]."""

from __future__ import annotations

import asyncio
import math
import re
import unicodedata
from array import array
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import dataclass
from typing import Literal, TypedDict

import pypdfium2 as pdfium

from app.errors import AppError

MAX_SOURCE_CHARS = 200_000
MAX_PDF_PAGES = 500
DEFAULT_TARGET_TOKENS = 1_500
DEFAULT_OVERLAP_TOKENS = 150

_PARAGRAPH_SEP_RE = re.compile(r"\n{2,}")
_SENTENCE_SPLIT_RE = re.compile(
    r"(?<=[。！？；])(?![”’\"')）\]】])\s*"
    r"|(?<=[。！？；][”’\"')）\]】])\s*"
    r"|(?<=[.!?])(?![”’\"')）\]】])\s+"
    r"|(?<=[.!?][”’\"')）\]】])\s+"
    r"|\n+"
)
_WHITESPACE_SEP_RE = re.compile(r"\s+")
_PDF_EXECUTOR = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pdfium")
_SpanEstimator = Callable[[int, int], int]


@dataclass(frozen=True, slots=True)
class Chunk:
    """Offset-preserving slice of normalized source text."""

    index: int
    text: str
    char_start: int
    char_end: int
    token_estimate: int


def _is_cjk_char(ch: str) -> bool:
    code = ord(ch)
    return (
        0x4E00 <= code <= 0x9FFF
        or 0x3400 <= code <= 0x4DBF
        or 0xF900 <= code <= 0xFAFF
        or 0x3000 <= code <= 0x303F
        or 0xFF00 <= code <= 0xFFEF
    )


def estimate_tokens(text: str) -> int:
    """Deterministic CJK/Latin-aware token count estimate (no external tokenizer required)."""
    if not text:
        return 0
    cjk_chars = 0
    other_non_space = 0
    whitespace_chars = 0
    for ch in text:
        if ch.isspace():
            whitespace_chars += 1
        elif _is_cjk_char(ch):
            cjk_chars += 1
        else:
            other_non_space += 1
    return _estimate_counts(cjk_chars, other_non_space, whitespace_chars)


def _estimate_counts(cjk: int, other: int, spaces: int) -> int:
    estimated = cjk * 1.2 + other / 3.5 + spaces / 4.0
    return max(1, math.ceil(estimated))


def _span_estimator(text: str) -> _SpanEstimator:
    # Count character classes before rounding so estimates include separators exactly.
    cjk, spaces = array("I", [0]), array("I", [0])
    cjk_count = space_count = 0
    for char in text:
        if char.isspace():
            space_count += 1
        elif _is_cjk_char(char):
            cjk_count += 1
        cjk.append(cjk_count)
        spaces.append(space_count)

    def estimate(start: int, end: int) -> int:
        cjk_count = cjk[end] - cjk[start]
        space_count = spaces[end] - spaces[start]
        return _estimate_counts(
            cjk_count, end - start - cjk_count - space_count, space_count
        )

    return estimate


def normalize_text(text: str) -> str:
    """Normalize source text to Unicode NFC, standardize line breaks, and enforce length cap."""
    if not isinstance(text, str):
        raise AppError(
            422,
            "invalid_state",
            "Source text must be a string / 来源文本必须为字符串",
        )
    normalized = unicodedata.normalize("NFC", text)
    normalized = normalized.replace("\r\n", "\n").replace("\r", "\n")

    cleaned_chars: list[str] = []
    for ch in normalized:
        if ch == "\ufeff":
            continue
        if ch in ("\n", "\t") or unicodedata.category(ch) != "Cc":
            cleaned_chars.append(ch)
    cleaned = "".join(cleaned_chars).strip()

    if not cleaned:
        raise AppError(
            422,
            "invalid_state",
            "Source text is empty after normalization / 规范化后的来源文本为空",
            details={"reason": "empty_text"},
        )
    if len(cleaned) > MAX_SOURCE_CHARS:
        raise AppError(
            422,
            "invalid_state",
            (
                f"Source text exceeds maximum length of {MAX_SOURCE_CHARS} characters "
                f"(got {len(cleaned)}) / 来源文本长度（{len(cleaned)} 字符）超过上限 {MAX_SOURCE_CHARS} 字符"
            ),
            details={
                "reason": "exceeds_max_chars",
                "max_chars": MAX_SOURCE_CHARS,
                "actual_chars": len(cleaned),
            },
        )
    return cleaned


def _looks_garbled(text: str) -> bool:
    """Detect replacement-character floods or unreadable PDF extraction output."""
    non_ws = [ch for ch in text if not ch.isspace()]
    if not non_ws:
        return True
    replacement_count = sum(1 for ch in non_ws if ch == "\ufffd")
    if replacement_count >= 5 and (replacement_count / len(non_ws)) > 0.15:
        return True

    meaningful = 0
    for ch in non_ws:
        cat = unicodedata.category(ch)
        if (
            cat[0] in ("L", "N")
            or _is_cjk_char(ch)
            or ch in ".,;:!?()[]{}'\"-_/\\@#$%&*+=<>~`·，。！？；：、（）【】《》“”‘’—…"
        ):
            meaningful += 1
    return len(non_ws) >= 20 and (meaningful / len(non_ws)) < 0.25


class PDFSourceWarning(TypedDict):
    reason: Literal["pdf_image_only_pages"]
    pages: list[int]


def extract_pdf_text(
    data: bytes, max_pages: int = MAX_PDF_PAGES
) -> tuple[str, list[PDFSourceWarning]]:
    """Extract normalized text and report image-only pages in a mixed PDF."""
    if not data:
        raise AppError(
            422,
            "invalid_state",
            "Uploaded PDF file is empty / 上传的 PDF 文件为空",
            details={"reason": "empty_pdf"},
        )
    try:
        doc = pdfium.PdfDocument(data)
    except pdfium.PdfiumError as exc:
        if exc.err_code == pdfium.raw.FPDF_ERR_PASSWORD:
            raise AppError(
                422,
                "invalid_state",
                "Encrypted PDF files are not supported / 不支持加密的 PDF 文件",
                details={"reason": "encrypted_pdf"},
            ) from exc
        raise AppError(
            422,
            "invalid_state",
            "Invalid or corrupted PDF file / 无效或已损坏的 PDF 文件",
            details={"reason": "invalid_pdf"},
        ) from exc

    try:
        if len(doc) == 0:
            raise AppError(
                422,
                "invalid_state",
                "PDF contains no pages / PDF 不包含任何页面",
                details={"reason": "empty_pdf"},
            )
        if len(doc) > max_pages:
            raise AppError(
                422,
                "invalid_state",
                f"PDF exceeds maximum allowed page count of {max_pages} / PDF 页数超过 {max_pages} 页上限",
                details={
                    "reason": "pdf_too_many_pages",
                    "max_pages": max_pages,
                    "page_count": len(doc),
                },
            )
        pages_text: list[str] = []
        image_only_pages: list[int] = []
        total_chars = 0
        for page_number, page in enumerate(doc, start=1):
            with closing(page), closing(page.get_textpage()) as textpage:
                stripped = textpage.get_text_bounded(errors="replace").strip()
                stripped = stripped.replace("\r\n", "\n").replace("\r", "\n")
                if (
                    not stripped
                    and next(
                        page.get_objects(filter=[pdfium.raw.FPDF_PAGEOBJ_IMAGE]), None
                    )
                    is not None
                ):
                    image_only_pages.append(page_number)
            if stripped:
                sep_len = 2 if pages_text else 0
                total_chars += sep_len + len(stripped)
                if total_chars > MAX_SOURCE_CHARS:
                    raise AppError(
                        422,
                        "invalid_state",
                        (
                            f"PDF extracted text exceeds maximum length of {MAX_SOURCE_CHARS} characters "
                            f"/ PDF 提取文本长度超过上限 {MAX_SOURCE_CHARS} 字符"
                        ),
                        details={
                            "reason": "source_too_long",
                            "max_chars": MAX_SOURCE_CHARS,
                        },
                    )
                pages_text.append(stripped)
    finally:
        doc.close()

    combined = "\n\n".join(pages_text)
    if not combined.strip():
        raise AppError(
            422,
            "invalid_state",
            (
                "PDF contains no extractable text layer (scanned or image-only PDF; "
                "please upload via image draft) / PDF 未包含可提取文本层（可能是扫描件或纯图片 PDF，请改用图片草稿上传）"
            ),
            details={"reason": "pdf_no_text_layer"},
        )

    if _looks_garbled(combined):
        raise AppError(
            422,
            "invalid_state",
            (
                "PDF extracted text appears garbled or unreadable / "
                "PDF 提取文本存在乱码或无法识别字符，请检查原文件或改用图片草稿上传"
            ),
            details={"reason": "pdf_garbled_text"},
        )

    warnings: list[PDFSourceWarning] = []
    if image_only_pages:
        warnings.append({"reason": "pdf_image_only_pages", "pages": image_only_pages})
    return normalize_text(combined), warnings


async def extract_pdf_with_warnings_async(
    data: bytes,
) -> tuple[str, list[PDFSourceWarning]]:
    # PDFium calls must be serialized even for separate documents.
    return await asyncio.get_running_loop().run_in_executor(
        _PDF_EXECUTOR, extract_pdf_text, data
    )


def sentence_spans(
    text: str, start: int = 0, end: int | None = None
) -> list[tuple[int, int]]:
    return _split_by_regex_spans(
        text, start, len(text) if end is None else end, _SENTENCE_SPLIT_RE
    )


def _trim_span(source_text: str, start: int, end: int) -> tuple[int, int] | None:
    while start < end and source_text[start].isspace():
        start += 1
    while end > start and source_text[end - 1].isspace():
        end -= 1
    return (start, end) if start < end else None


def _split_by_regex_spans(
    source_text: str,
    start: int,
    end: int,
    sep_re: re.Pattern[str],
) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    cursor = start
    sub = source_text[start:end]
    for match in sep_re.finditer(sub):
        part = _trim_span(source_text, cursor, start + match.start())
        if part is not None:
            spans.append(part)
        cursor = start + match.end()
    tail = _trim_span(source_text, cursor, end)
    if tail is not None:
        spans.append(tail)
    return spans


def _hard_split_span(
    source_text: str,
    start: int,
    end: int,
    target_tokens: int,
    estimate_span: _SpanEstimator,
) -> list[tuple[int, int]]:
    """Fallback split for oversized unpunctuated spans, trying whitespace first then char windows."""
    ws_parts = _split_by_regex_spans(source_text, start, end, _WHITESPACE_SEP_RE)
    if len(ws_parts) > 1:
        refined: list[tuple[int, int]] = []
        for ws_start, ws_end in ws_parts:
            if estimate_span(ws_start, ws_end) <= target_tokens:
                refined.append((ws_start, ws_end))
            else:
                refined.extend(
                    _char_window_split(
                        source_text, ws_start, ws_end, target_tokens, estimate_span
                    )
                )
        return refined
    return _char_window_split(source_text, start, end, target_tokens, estimate_span)


def _char_window_split(
    source_text: str,
    start: int,
    end: int,
    target_tokens: int,
    estimate_span: _SpanEstimator,
) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    cur = start
    while cur < end:
        lo = cur + 1
        hi = end
        best = lo
        while lo <= hi:
            mid = (lo + hi) // 2
            if estimate_span(cur, mid) <= target_tokens:
                best = mid
                lo = mid + 1
            else:
                hi = mid - 1
        trimmed = _trim_span(source_text, cur, best)
        if trimmed is not None:
            spans.append(trimmed)
        cur = best
    return spans


def _build_atomic_units(
    source_text: str,
    target_tokens: int,
    estimate_span: _SpanEstimator,
) -> list[tuple[int, int]]:
    """Decompose ``source_text`` into paragraph/sentence spans <= ``target_tokens``."""
    paragraphs = _split_by_regex_spans(
        source_text, 0, len(source_text), _PARAGRAPH_SEP_RE
    )
    units: list[tuple[int, int]] = []
    for p_start, p_end in paragraphs:
        if estimate_span(p_start, p_end) <= target_tokens:
            units.append((p_start, p_end))
            continue
        sentences = sentence_spans(source_text, p_start, p_end)
        if not sentences:
            sentences = [(p_start, p_end)]
        for s_start, s_end in sentences:
            if estimate_span(s_start, s_end) <= target_tokens:
                units.append((s_start, s_end))
            else:
                units.extend(
                    _hard_split_span(
                        source_text, s_start, s_end, target_tokens, estimate_span
                    )
                )
    return units


def chunk_text(
    source_text: str,
    *,
    target_tokens: int = DEFAULT_TARGET_TOKENS,
    overlap_tokens: int = DEFAULT_OVERLAP_TOKENS,
) -> list[Chunk]:
    """Split ``source_text`` into ~1,500-token chunks with ~150-token overlap.

    Guarantees ``source_text[chunk.char_start:chunk.char_end] == chunk.text`` for all chunks.
    """
    if target_tokens < 1:
        raise ValueError("target_tokens must be >= 1")
    if overlap_tokens < 0 or overlap_tokens >= target_tokens:
        raise ValueError(
            "overlap_tokens must satisfy 0 <= overlap_tokens < target_tokens"
        )

    if not source_text or not source_text.strip():
        return []

    total_tokens = estimate_tokens(source_text)
    if total_tokens <= target_tokens:
        return [
            Chunk(
                index=0,
                text=source_text,
                char_start=0,
                char_end=len(source_text),
                token_estimate=total_tokens,
            )
        ]

    estimate_span = _span_estimator(source_text)
    units = _build_atomic_units(source_text, target_tokens, estimate_span)
    if not units:
        return []

    chunks: list[Chunk] = []
    u_idx = 0
    n_units = len(units)

    while u_idx < n_units:
        chunk_start = units[u_idx][0]
        end_idx = u_idx
        while end_idx + 1 < n_units:
            candidate_end = units[end_idx + 1][1]
            if estimate_span(chunk_start, candidate_end) <= target_tokens:
                end_idx += 1
            else:
                break

        chunk_end = units[end_idx][1]
        slice_text = source_text[chunk_start:chunk_end]
        chunks.append(
            Chunk(
                index=len(chunks),
                text=slice_text,
                char_start=chunk_start,
                char_end=chunk_end,
                token_estimate=estimate_span(chunk_start, chunk_end),
            )
        )

        if end_idx >= n_units - 1:
            break

        if overlap_tokens == 0 or end_idx == u_idx:
            u_idx = end_idx + 1
            continue

        # Walk backward from end_idx to include ~overlap_tokens, strictly advancing u_idx.
        next_u = end_idx
        while next_u > u_idx + 1:
            candidate_u = next_u - 1
            if estimate_span(units[candidate_u][0], chunk_end) <= overlap_tokens:
                next_u = candidate_u
            else:
                break
        u_idx = next_u

    return chunks
