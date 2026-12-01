"""Exercise OOXML intake, including original file persistence [F1][04]."""

from io import BytesIO
from unittest.mock import AsyncMock, Mock, call
from zipfile import ZIP_DEFLATED, ZipFile

import pytest

from app.config import Settings
from app.errors import AppError
from app.intake import LocalFileStore, extract_docx_text, validate_document_bytes
from app.intake.imports import SourceImportService
from app.intake.service import IntakeService
from app.v2_schemas import ReimportSourceRequest

_WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


def _zip(parts):
    output = BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        for path, content in parts.items():
            archive.writestr(path, content)
    return output.getvalue()


def _document(body):
    return f'<w:document xmlns:w="{_WORD_NS}"><w:body>{body}</w:body></w:document>'


def _docx(body):
    return _zip({"word/document.xml": _document(body)})


def _assert_rejected(action, reason):
    with pytest.raises(AppError) as caught:
        action()
    assert caught.value.status_code == 422
    assert caught.value.code == "invalid_state"
    assert caught.value.details == {"reason": reason}


def test_docx_extracts_runs_and_table_cells_in_body_order():
    data = _docx(
        """
        <w:p><w:r><w:t>调查</w:t></w:r><w:r><w:tab/><w:t>Notes</w:t><w:br/>
          <w:t>第二行</w:t><w:cr/><w:t>Cafe&#x301;</w:t></w:r></w:p>
        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>日期</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Details</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>2026-12-01</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>访谈</w:t></w:r></w:p>
              <w:p><w:r><w:t>Follow-up</w:t></w:r></w:p></w:tc>
            <w:tc><w:p/></w:tc>
          </w:tr>
        </w:tbl>
        <w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>
          <w:r><w:t xml:space="preserve">Next </w:t></w:r>
          <w:r><w:t>step &amp; review</w:t></w:r></w:p>
        """
    )
    assert validate_document_bytes(data, filename="notes.DOCX") == ("docx", ".docx")
    assert validate_document_bytes(data, declared_mime=_DOCX_MIME) == ("docx", ".docx")
    assert extract_docx_text(data) == (
        "调查\tNotes\n第二行\nCafé\n日期 | Details\n"
        "2026-12-01 | 访谈\nFollow-up | \nNext step & review"
    )


@pytest.mark.parametrize(
    "body",
    [
        "<w:p><w:r><w:t>　 \ufeff </w:t></w:r></w:p>",
        (
            "<w:p><w:r><w:drawing/></w:r></w:p>"
            "<w:tbl><w:tr><w:tc><w:p><w:r><w:drawing/></w:r></w:p></w:tc>"
            "<w:tc><w:p><w:r><w:t>　 &#x80;</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"
        ),
    ],
)
def test_docx_rejects_documents_without_text(body):
    _assert_rejected(lambda: extract_docx_text(_docx(body)), "docx_no_text")


@pytest.mark.parametrize(
    "data",
    [b"", b"not a ZIP", b"PK\x03\x04truncated", _zip({"other.xml": "<xml/>"})],
)
def test_docx_rejects_invalid_archives(data):
    _assert_rejected(lambda: extract_docx_text(data), "docx_invalid")
    _assert_rejected(
        lambda: validate_document_bytes(data, filename="bad.docx"), "docx_invalid"
    )


@pytest.mark.parametrize("xml", ["<w:document>", "<notWord/>"])
def test_docx_rejects_invalid_word_xml(xml):
    _assert_rejected(
        lambda: extract_docx_text(_zip({"word/document.xml": xml})), "docx_invalid"
    )


@pytest.mark.parametrize("encoding", ["utf-8", "utf-16"])
@pytest.mark.parametrize("text", ["Excerpt", "&forbidden;"])
def test_docx_rejects_dtd_in_the_document_encoding(encoding, text):
    xml = (
        f'<?xml version="1.0" encoding="{encoding}"?>'
        '<!DOCTYPE w:document [<!ENTITY forbidden SYSTEM "urn:example:blocked">]>'
        + _document(f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>")
    )
    _assert_rejected(
        lambda: extract_docx_text(_zip({"word/document.xml": xml.encode(encoding)})),
        "docx_invalid",
    )


def test_docx_rejects_oversized_inflated_document_part(monkeypatch):
    monkeypatch.setattr("app.intake.docx._MAX_DOCUMENT_XML_BYTES", 1024)
    data = _docx("<w:p><w:r><w:t>" + "a" * 2048 + "</w:t></w:r></w:p>")
    assert len(data) < 1024
    _assert_rejected(lambda: extract_docx_text(data), "docx_invalid")


def test_docx_rejects_too_many_archive_entries(monkeypatch):
    monkeypatch.setattr("app.intake.docx._MAX_ARCHIVE_ENTRIES", 2)
    data = _zip({"word/document.xml": _document(""), "a": b"", "b": b""})
    _assert_rejected(lambda: extract_docx_text(data), "docx_invalid")


@pytest.mark.parametrize(
    ("filename", "data"),
    [("notes.DOC", b"legacy"), ("renamed.docx", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")],
)
def test_legacy_doc_rejection_gives_conversion_guidance(filename, data):
    _assert_rejected(
        lambda: validate_document_bytes(data, filename=filename),
        "legacy_doc_unsupported",
    )


@pytest.mark.asyncio
async def test_docx_standalone_batch_and_reimport_use_original_file(
    tmp_path, monkeypatch
):
    settings = Settings(case_namespace="docx-intake-test")
    files = LocalFileStore(tmp_path)
    sources = {}

    async def register(*, group_id, source_props, chunks, persist_files):
        assert group_id == settings.group_id("case")
        assert len(chunks) == 1 and chunks[0]["text"] == "访谈记录 Interview"
        source = {**source_props, "normalized_text_path": persist_files()}
        sources[source["id"]] = source
        return source

    item = {"kind": "document", "paths": ["folder/batch.docx"], "title": "Batch"}
    store = Mock(
        get_case=AsyncMock(return_value={"timezone": "UTC"}),
        find_source_by_idempotency_key=AsyncMock(return_value=None),
        find_source_by_content_hash=AsyncMock(return_value=None),
        get_latest_brief=AsyncMock(return_value=None),
        create_source_with_chunks=AsyncMock(side_effect=register),
        read_source_imports=AsyncMock(return_value=[{"items": [item]}]),
        reserve_import_upload=AsyncMock(return_value="reserved"),
    )
    intake = IntakeService(
        settings=settings, store=store, pipeline=Mock(), file_store=files
    )
    enqueue = AsyncMock()
    monkeypatch.setattr(intake, "_enqueue_source", enqueue)
    imports = SourceImportService(settings, store, intake, Mock())
    monkeypatch.setattr(imports, "get", AsyncMock())

    data = _docx("<w:p><w:r><w:t>访谈记录 Interview</w:t></w:r></w:p>")
    standalone = await intake.create_source_from_upload(
        "case", filename="notes.DOCX", content=data, content_type=_DOCX_MIME
    )
    await imports.put("case", "batch", "item", [("batch.docx", data, None)])

    original = sources[standalone.source_id]
    store.get_source = AsyncMock(return_value={**original, "status": "committed"})
    # A replacement must still work when only the stored original is available.
    files.save_normalized_text("case", standalone.source_id, "stale normalized text")
    replacement = await intake.reimport_source(
        "case", standalone.source_id, ReimportSourceRequest(title="Corrected")
    )

    assert replacement.replaces_source_id == standalone.source_id
    assert len(sources) == 3
    assert [source["filename"] for source in sources.values()] == [
        "notes.DOCX",
        "batch.docx",
        "notes.DOCX",
    ]
    for source_id, source in sources.items():
        assert source["kind"] == "document"
        assert files.read_raw_document("case", source_id) == (data, ".docx")
        if source_id != standalone.source_id:
            assert files.read_normalized_text("case", source_id) == "访谈记录 Interview"
    assert enqueue.await_args_list == [call("case", source_id) for source_id in sources]
