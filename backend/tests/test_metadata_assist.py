"""Provider contracts and defensive fallbacks for F1/F2 suggestions."""

import json
from asyncio import Lock
from datetime import datetime
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

from app.intake.documents import DocumentIntake
from app.intake.failures import ProviderUnavailable
from app.intake.files import LocalFileStore, compute_sha256_text
from app.intake.sources import SourceRegistrar
from app.intake.tiering import assess_source_metadata
from app.review.relation_assist import (
    ManualRelationCompletion,
    complete_manual_relation,
)
from app.v2_schemas import CreateRelationRequest, ReimportSourceRequest


@pytest.mark.asyncio
async def test_combined_assessment_grounds_date_in_tail_and_tier_in_complete_line():
    provider = AsyncMock()
    provider.classify_json.return_value = {
        "tier": 2,
        "attribution_line": "撰稿：林青",
        "attributed_to": "林青",
        "reference_date": "2024-06-01T02:00",
        "date_evidence": "写于 2024-06-01 02:00",
        "suggested_title": " 走访记录 ",
    }
    source = {
        "kind": "note",
        "url": "https://example.test/private",
        "pinned_thinking_classification": "low",
    }
    result = await assess_source_metadata(
        provider,
        source,
        "撰稿：林青\n" + "长" * 2000 + "\n写于 2024-06-01 02:00",
        model="test",
        case_timezone="Asia/Taipei",
        fallback_ts=123,
        need_title=True,
    )
    assert (result.tier, result.tier_origin, result.suggested_title) == (
        2,
        "automatic",
        "走访记录",
    )
    assert result.reference_time_origin == "automatic"
    assert result.reference_time_ts == int(
        datetime.fromisoformat("2024-05-31T18:00Z").timestamp() * 1000
    )
    provider.classify_json.assert_awaited_once()
    call = provider.classify_json.await_args
    assert call.kwargs == {
        "model": "test",
        "temperature": 0,
        "max_tokens": 384,
        "thinking_level": "low",
    }
    prompt, user = call.args[0]
    assert "JSON" in prompt["content"]
    fields = json.loads(user["content"])
    assert len(fields["text"]) == 1400 and len(fields["text_tail"]) == 300
    assert fields["url_host"] == "example.test" and "private" not in user["content"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw", "exif", "dates", "origin", "reason"),
    [
        (
            {"reference_date": "2024-06-01", "date_evidence": "invented"},
            "2024:06:01 08:00:00",
            ["2024-07-01"],
            "automatic",
            "EXIF",
        ),
        (
            {"reference_date": "2024-02-30", "date_evidence": "dated"},
            "invalid",
            ["12:00", "2024-06-01T00:00Z"],
            "automatic",
            "图片识别日期",
        ),
        (
            {"reference_date": "2024-06-01", "date_evidence": "speaker"},
            None,
            [],
            "fallback",
            "暂用导入时间",
        ),
    ],
)
async def test_reference_time_fallbacks_are_grounded(raw, exif, dates, origin, reason):
    provider = AsyncMock()
    if isinstance(raw, Exception):
        provider.classify_json.side_effect = raw
    else:
        provider.classify_json.return_value = raw | {
            "tier": 1,
            "suggested_title": "多余标题",
        }
    result = await assess_source_metadata(
        provider,
        {"kind": "image", "speaker": "speaker", "exif_capture_time": exif},
        "dated",
        model="test",
        case_timezone="+08:00",
        fallback_ts=123,
        detected_dates=dates,
    )
    assert (result.tier, result.tier_origin, result.suggested_title) == (
        3,
        "fallback",
        None,
    )
    assert (
        result.reference_time_origin == origin
        and reason in result.reference_time_reason
    )
    expected = 1717200000000 if origin == "automatic" else 123
    assert result.reference_time_ts == expected


@pytest.mark.asyncio
async def test_reference_time_and_tier_remain_pending_on_assessment_timeout():
    provider = AsyncMock()
    provider.classify_json.side_effect = TimeoutError()
    source = {
        "kind": "image",
        "tier_origin": "pending",
        "reference_time_origin": "pending",
    }
    with pytest.raises(ProviderUnavailable, match="provider_timeout"):
        await assess_source_metadata(
            provider,
            source,
            "dated",
            model="test",
            case_timezone="+08:00",
            fallback_ts=123,
            detected_dates=["2024-06-01"],
        )
    assert source["tier_origin"] == source["reference_time_origin"] == "pending"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("edits", "expected_ts", "expected_origin"),
    [({}, 123, None), ({"reference_time_ts": 456}, 456, "manual")],
)
async def test_f6_reimport_preserves_legacy_date_provenance(
    tmp_path, edits, expected_ts, expected_origin
):
    original = {
        "case_id": "case",
        "status": "committed",
        "title": "记录",
        "kind": "note",
        "reference_time_ts": 123,
        "reliability_tier": 2,
    }
    files = LocalFileStore(tmp_path)
    original_text = "复用原始正文"
    files.save_normalized_text("case", "original", original_text)
    store = Mock(
        get_source=AsyncMock(return_value=original),
        get_latest_brief=AsyncMock(return_value=None),
        create_source_with_chunks=AsyncMock(
            side_effect=lambda **kwargs: kwargs["source_props"]
        ),
    )
    cases = Mock(
        store=store,
        require=AsyncMock(return_value=("unit__case", {"timezone": "UTC"})),
        lock=Mock(return_value=Lock()),
    )
    registrar = SourceRegistrar(
        cases,
        files,
        Mock(source_progress=AsyncMock()),
        Mock(),
        Mock(),
        lambda: 1000,
        AsyncMock(),
    )
    intake = DocumentIntake(cases, registrar, AsyncMock())

    await intake.reimport_source(
        "case", "original", ReimportSourceRequest(title="新标题", **edits), files=files
    )

    replacement = store.create_source_with_chunks.await_args.kwargs["source_props"]
    assert (
        replacement["reference_time_ts"],
        replacement.get("reference_time_origin"),
    ) == (expected_ts, expected_origin)
    assert replacement["content_hash"] == compute_sha256_text(original_text)


def test_create_relation_requires_advanced_fields_only_without_opt_in():
    minimal = {
        "version": 1,
        "from_entity": "a",
        "to_entity": "b",
        "statement": "双方签署协议",
    }
    with pytest.raises(ValidationError, match="relation_type"):
        CreateRelationRequest(**minimal)
    CreateRelationRequest(**minimal, auto_complete=True, invalid_at_ts=10)
    with pytest.raises(ValidationError, match="effective start"):
        CreateRelationRequest(
            **minimal, auto_complete=True, valid_at_ts=10, invalid_at_ts=10
        )
    with pytest.raises(ValidationError, match="statement"):
        CreateRelationRequest.model_validate(
            minimal | {"auto_complete": True, "statement": " "}
        )


@pytest.mark.asyncio
async def test_relation_completion_filters_malformed_model_fields_and_falls_back():
    provider = AsyncMock()
    inputs = {
        "model": "small",
        "from_name": "甲",
        "to_name": "乙",
        "statement": "甲可能认识乙",
        "case_timezone": "UTC",
        "fallback_valid_at_ts": 123,
    }
    provider.classify_json.return_value = {
        "relation_type": "UNSUPPORTED",
        "predicate": "x" * 20,
        "modality": "wrong",
        "valid_at": "12:00",
        "invalid_at": "1969-01-01",
        "tags": ["invalid", None],
        "asserted_by": "匿名来源",
    }
    fallback = ManualRelationCompletion(valid_at_ts=123)
    assert await complete_manual_relation(provider, **inputs) == fallback
    call = provider.classify_json.await_args
    assert "JSON" in call.args[0][0]["content"]
    assert call.kwargs == {
        "model": "small",
        "temperature": 0,
        "max_tokens": 300,
        "thinking_level": "off",
    }
    provider.classify_json.side_effect = RuntimeError("provider failure")
    assert await complete_manual_relation(provider, **inputs) == fallback
    assert await complete_manual_relation(None, **inputs) == fallback
