"""Shared backend configuration, errors and provider contracts."""

from datetime import UTC, datetime, timedelta
from io import BytesIO

import pytest
from pydantic import ValidationError
from reportlab.pdfgen.canvas import Canvas

from app import v2_schemas
from app.api.v2_service import _validate
from app.config import Settings, _slug, get_settings
from app.errors import (
    AppError,
    duplicate_source,
    fixture_read_only,
    invalid_state,
    not_found,
    not_undoable,
    stale_version,
)
from app.graph import time_bounds
from app.graph_types import (
    CORE_ENTITY_TYPE_ORDER,
    CORE_RELATION_TYPES,
    RawEntity,
)
from app.intake.text import MAX_PDF_PAGES, MAX_SOURCE_CHARS, extract_pdf_text
from app.neo4j_store import require_group_id
from app.providers import (
    OpenAICompatProviders,
    intake_provider_slots,
    map_content_index_to_image_index,
    parse_invalid_vision_content_index,
    supported_thinking_levels,
    thinking_extra_body,
    validate_thinking_settings,
)
from app.templates import TemplateConfig, list_templates
from app.v2_schemas import ThinkingSettings, UpdateBriefRequest


def test_errors_payloads() -> None:
    err = duplicate_source("src-123")
    assert err.status_code == 409
    assert err.code == "duplicate_source"
    assert err.to_payload() == {
        "code": "duplicate_source",
        "message": "Source with identical content already exists",
        "details": {"existing_source_id": "src-123"},
    }

    assert not_found("missing").status_code == 404
    assert not_found("missing").to_payload() == {
        "code": "not_found",
        "message": "missing",
    }
    assert stale_version(reason="graph_version_changed").status_code == 409
    assert invalid_state().status_code == 409
    assert not_undoable().status_code == 409
    ro = fixture_read_only()
    assert ro.status_code == 501
    assert ro.to_payload()["code"] == "fixture_read_only"


def test_stale_version_requires_reason_and_keeps_zero_revisions() -> None:
    with pytest.raises(TypeError, match="reason"):
        stale_version()

    assert stale_version(reason="stale_layout_version", layout_version=0).details == {
        "reason": "stale_layout_version",
        "layout_version": 0,
    }


def test_service_validation_error_envelope() -> None:
    with pytest.raises(AppError) as error:
        _validate(UpdateBriefRequest.model_validate, {"text": 42})
    assert error.value.status_code == 422
    assert error.value.to_payload() == {
        "code": "invalid_state",
        "message": "Request validation failed",
        "details": {"errors": [{"loc": ["text"], "type": "string_type"}]},
    }


def test_providers_thinking_profiles() -> None:
    assert supported_thinking_levels("deepseek") == ["off", "low", "medium", "high"]
    assert supported_thinking_levels("none") == []
    assert supported_thinking_levels("unknown") == []

    assert thinking_extra_body("deepseek", "off") == {"thinking": {"type": "disabled"}}
    assert thinking_extra_body("deepseek", "low") == {"reasoning_effort": "low"}
    assert thinking_extra_body("deepseek", "medium") == {"reasoning_effort": "medium"}
    assert thinking_extra_body("deepseek", "high") == {"reasoning_effort": "high"}
    assert thinking_extra_body("none", "off") is None

    providers = OpenAICompatProviders(get_settings())
    assert providers._llm_client is None


def test_graph_types_constants_and_dtos() -> None:
    assert CORE_ENTITY_TYPE_ORDER == (
        "Person",
        "Organization",
        "Location",
        "Object",
        "Event",
        "Concept",
    )
    assert len(CORE_RELATION_TYPES) == 11
    assert "RELATED_TO" in CORE_RELATION_TYPES

    entity = RawEntity(
        uuid="n1", name="A", labels=["Person"], summary="", created_at_ms=0
    )
    assert entity.labels == ["Person"]


@pytest.mark.parametrize(
    "value,hours,minutes",
    [
        (None, 0, 0),
        ("  ", 0, 0),
        ("Z", 0, 0),
        ("utc", 0, 0),
        ("+05:30", 5, 30),
        ("-0330", -3, -30),
        ("Asia/Taipei", 8, 0),
    ],
)
def test_case_timezone(value, hours, minutes):
    zone = time_bounds.parse_case_timezone(value)
    assert datetime(2026, 1, 1, tzinfo=UTC).astimezone(zone).utcoffset() == timedelta(
        hours=hours, minutes=minutes
    )


@pytest.mark.parametrize("invalid", ["+24:00", "No/Such_Zone"])
def test_invalid_case_timezone(invalid):
    with pytest.raises(ValueError, match="case time zone"):
        time_bounds.parse_case_timezone(invalid)


@pytest.mark.asyncio
async def test_intake_provider_slots_respect_configured_limit_in_same_loop():
    first = intake_provider_slots(1)
    async with first:
        second = intake_provider_slots(2)
        assert second is not first
        async with second:
            assert not second.locked()
            assert intake_provider_slots(1) is first and first.locked()
            assert intake_provider_slots(2) is second


def test_template_registry_uses_wire_models():
    assert TemplateConfig is v2_schemas.TemplateConfig
    assert type(list_templates()[0]) is TemplateConfig


@pytest.mark.parametrize(
    "key,value",
    [
        ("api_port", 0),
        ("api_port", 65536),
        ("frontend_port", 0),
        ("frontend_port", 65536),
        ("semaphore_limit", 0),
        ("embedding_dim", 0),
        ("provider_concurrency_limit", 0),
    ],
)
def test_config_rejects_out_of_range_values(key, value):
    with pytest.raises(ValidationError, match=key):
        Settings(_env_file=None, **{key: value})


@pytest.mark.parametrize("value", ["", "  "])
def test_empty_trusted_origin_is_unset(monkeypatch, value):
    monkeypatch.setenv("AUTH_TRUSTED_ORIGIN", value)
    assert Settings(_env_file=None).auth_trusted_origin is None


def test_require_group_id_guard() -> None:
    assert require_group_id("ns__case1") == "ns__case1"
    for bad in ("", "   ", "\t\n"):
        with pytest.raises(ValueError):
            require_group_id(bad)


@pytest.mark.asyncio
async def test_embedder_chunks_and_orders_batches() -> None:
    """ChunkedOpenAIEmbedder chunks 25 texts into [10, 10, 5] and sorts by index [M1][A1]."""
    from types import SimpleNamespace
    from typing import Any

    from app.config import Settings
    from app.graph.llm_client import make_embedder

    batch_sizes: list[int] = []

    class _FakeEmbeddings:
        async def create(self, *, model: str, input: list[str]) -> Any:
            batch_sizes.append(len(input))
            # Return items in reverse order to verify sorting by item.index.
            items = [
                SimpleNamespace(
                    index=idx,
                    embedding=[float(int(text.split("-")[1])), 0.5, 0.25],
                )
                for idx, text in enumerate(input)
            ]
            items.reverse()
            return SimpleNamespace(data=items)

    fake_client = SimpleNamespace(embeddings=_FakeEmbeddings())
    settings = Settings(embedding_dim=3, auth_required=False)
    embedder = make_embedder(settings)
    await embedder.client.close()
    embedder.client = fake_client

    texts = [f"item-{i}" for i in range(25)]
    vectors = await embedder.create_batch(texts)

    assert batch_sizes == [10, 10, 5]
    assert len(vectors) == 25
    assert [v[0] for v in vectors] == [float(i) for i in range(25)]


def test_config_slug_and_telemetry_hardening(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _slug("work__tree__1") == "work_tree_1"
    assert _slug("__foo___bar--") == "foo_bar"
    assert _slug("___---___") == "default"
    assert "__" not in _slug("a____b__c")

    with pytest.raises(ValidationError):
        Settings(graphiti_telemetry_enabled=True)

    monkeypatch.setenv("GRAPHITI_TELEMETRY_ENABLED", "true")
    get_settings.cache_clear()
    try:
        loaded = get_settings()
        assert loaded.graphiti_telemetry_enabled is False
        import os

        assert os.environ["GRAPHITI_TELEMETRY_ENABLED"] == "false"
    finally:
        get_settings.cache_clear()


def test_vision_error_mapping_and_invalid_thinking_levels() -> None:
    class _FakeExc(Exception):
        def __init__(self, msg: str, body: object = None) -> None:
            super().__init__(msg)
            self.message = msg
            self.body = body

    assert parse_invalid_vision_content_index(_FakeExc("bad content[3]")) == 3
    assert (
        parse_invalid_vision_content_index(
            _FakeExc("err", body={"error": {"param": "messages[0].content[4]"}})
        )
        == 4
    )
    assert parse_invalid_vision_content_index(_FakeExc("unrelated")) is None
    assert map_content_index_to_image_index(0, 2) is None
    assert map_content_index_to_image_index(1, 2) == 0
    assert map_content_index_to_image_index(2, 2) == 0
    assert map_content_index_to_image_index(3, 2) == 1
    assert map_content_index_to_image_index(4, 2) == 1
    assert map_content_index_to_image_index(5, 2) is None

    validate_thinking_settings("deepseek", ThinkingSettings(extraction="high"))
    validate_thinking_settings("none", ThinkingSettings(extraction="off"))
    with pytest.raises(AppError) as think_exc:
        validate_thinking_settings("none", ThinkingSettings(qa_default="low"))
    assert think_exc.value.status_code == 422
    assert think_exc.value.code == "invalid_state"


def test_pdf_page_and_character_limits() -> None:
    assert MAX_PDF_PAGES == 500
    pages_output = BytesIO()
    doc_pages = Canvas(pages_output)
    for i in range(4):
        doc_pages.drawString(72, 720, f"Page {i}")
        doc_pages.showPage()
    doc_pages.save()
    pdf_4pages = pages_output.getvalue()

    with pytest.raises(AppError) as page_exc:
        extract_pdf_text(pdf_4pages, max_pages=3)
    assert page_exc.value.details is not None
    assert page_exc.value.details["reason"] == "pdf_too_many_pages"

    long_output = BytesIO()
    doc_long = Canvas(long_output)
    for _ in range(55):
        doc_long.setFont("Helvetica", 8)
        for line in range(50):
            doc_long.drawString(36, 760 - line * 12, "A" * 80)
        doc_long.showPage()
    doc_long.save()
    pdf_long = long_output.getvalue()

    with pytest.raises(AppError) as char_exc:
        extract_pdf_text(pdf_long)
    assert char_exc.value.details is not None
    assert char_exc.value.details["reason"] == "source_too_long"
    assert char_exc.value.details["max_chars"] == MAX_SOURCE_CHARS
