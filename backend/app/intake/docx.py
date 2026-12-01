"""Extract body paragraphs and tables from OOXML Word documents [F1][04]."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from io import BytesIO
from struct import error as StructError
from unicodedata import category
from xml.etree import ElementTree as ET
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile, ZipInfo
from zlib import error as ZlibError

from app.errors import AppError
from app.intake.text import normalize_text

_DOCUMENT_PART = "word/document.xml"
_MAX_ARCHIVE_ENTRIES = 2048
_MAX_DOCUMENT_XML_BYTES = 50 * 1024 * 1024
_DOCX_EXECUTOR = ThreadPoolExecutor(max_workers=1, thread_name_prefix="docx")
_WORD_NAMESPACES = (
    "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}",
    "{http://purl.oclc.org/ooxml/wordprocessingml/main}",
)


def _invalid_docx() -> AppError:
    return AppError(
        422,
        "invalid_state",
        "无法解析该 Word 文档，请确认文件未损坏且为有效的 .docx 格式。",
        details={"reason": "docx_invalid"},
    )


@contextmanager
def _open_document(data: bytes) -> Iterator[tuple[ZipFile, ZipInfo]]:
    if not data.startswith(b"PK\x03\x04"):
        raise _invalid_docx()
    try:
        with ZipFile(BytesIO(data)) as archive:
            entries = archive.infolist()
            if len(entries) > _MAX_ARCHIVE_ENTRIES:
                raise _invalid_docx()
            parts = [entry for entry in entries if entry.filename == _DOCUMENT_PART]
            if len(parts) != 1:
                raise _invalid_docx()
            part = parts[0]
            if part.file_size > _MAX_DOCUMENT_XML_BYTES or part.compress_type not in (
                ZIP_STORED,
                ZIP_DEFLATED,
            ):
                raise _invalid_docx()
            yield archive, part
    except (
        BadZipFile,
        EOFError,
        RuntimeError,
        StructError,
        ValueError,
        ZlibError,
    ) as exc:
        raise _invalid_docx() from exc


def validate_docx_archive(data: bytes) -> None:
    """Validate ZIP metadata without inflating the document part."""
    with _open_document(data):
        pass


class _BodyTreeBuilder(ET.TreeBuilder):
    def doctype(self, name: str, pubid: str | None, system: str | None) -> None:
        # The parser detects declarations in the XML encoding, before processing entities.
        raise _invalid_docx()


def _body_lines(body: ET.Element, word: str) -> Iterator[str]:
    paragraph_tag = word + "p"
    run_tag = word + "r"
    text_tag = word + "t"
    separators = {word + "tab": "\t", word + "br": "\n", word + "cr": "\n"}

    def paragraph_text(paragraph: ET.Element) -> str:
        return "".join(
            (element.text or "")
            if element.tag == text_tag
            else separators.get(element.tag, "")
            for run in paragraph.iter(run_tag)
            for element in run
        )

    def content_children(parent: ET.Element) -> Iterator[ET.Element]:
        stack = [iter(parent)]
        while stack:
            child = next(stack[-1], None)
            if child is None:
                stack.pop()
            elif child.tag == word + "sdt":
                content = child.find(word + "sdtContent")
                if content is not None:
                    stack.append(iter(content))
            else:
                yield child

    for block in content_children(body):
        if block.tag == paragraph_tag:
            yield paragraph_text(block)
        elif block.tag == word + "tbl":
            for row in content_children(block):
                if row.tag != word + "tr":
                    continue
                cells = [
                    "\n".join(_body_lines(cell, word))
                    for cell in content_children(row)
                    if cell.tag == word + "tc"
                ]
                if any(
                    char != "\ufeff" and not char.isspace() and category(char) != "Cc"
                    for cell in cells
                    for char in cell
                ):
                    yield " | ".join(cells)


def extract_docx_text(data: bytes) -> str:
    """Extract and normalize text from a bounded Word document body."""
    with _open_document(data) as (archive, part), archive.open(part) as stream:
        xml = stream.read(_MAX_DOCUMENT_XML_BYTES + 1)
    if len(xml) > _MAX_DOCUMENT_XML_BYTES:
        raise _invalid_docx()
    try:
        document = ET.fromstring(xml, parser=ET.XMLParser(target=_BodyTreeBuilder()))
    except (ET.ParseError, LookupError, ValueError) as exc:
        raise _invalid_docx() from exc

    for word in _WORD_NAMESPACES:
        if document.tag == word + "document":
            body = document.find(word + "body")
            if body is not None:
                break
    else:
        raise _invalid_docx()

    try:
        return normalize_text("\n".join(_body_lines(body, word)))
    except RecursionError as exc:
        raise _invalid_docx() from exc
    except AppError as exc:
        if exc.details != {"reason": "empty_text"}:
            raise
        raise AppError(
            422,
            "invalid_state",
            "该 Word 文档不包含可提取正文，请将内容转为图片或纯文本后导入。",
            details={"reason": "docx_no_text"},
        ) from exc


async def extract_docx_text_async(data: bytes) -> str:
    return await asyncio.get_running_loop().run_in_executor(
        _DOCX_EXECUTOR, extract_docx_text, data
    )
