"""F1 restart, retry, and durable source settlement with scripted providers."""

import asyncio
import json
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from openai import APIConnectionError, APIStatusError, APITimeoutError, RateLimitError

from app.config import get_settings
from app.errors import invalid_state
from app.graph.extractor_types import MetadataEnvelopeError
from app.intake.failures import classify
from app.intake.files import ATOMIC_IMAGE_SOURCE_PREFIX, LocalFileStore
from app.intake.imports import SourceImportService
from app.intake.service import IntakeService
from app.neo4j_store import Neo4jStore
from app.v2_schemas import CreateSourceRequest
from tests.fakes.intake_store import (
    CASE_ID,
    GROUP_ID,
    SETTINGS,
    MemorySources,
    drain_case,
)
from tests.test_v2_pipeline_neo4j import pipeline_cases as pipeline_cases  # noqa: PLC0414 - pytest fixture

pytestmark = pytest.mark.asyncio

REQUEST = httpx.Request("POST", "https://provider.test")


def provider_error(status: int) -> APIStatusError:
    error = RateLimitError if status == 429 else APIStatusError
    return error(
        "provider detail", response=httpx.Response(status, request=REQUEST), body=None
    )


@pytest.fixture
def recovery():
    store = MemorySources()
    pipeline = Mock(ingest_chunk=AsyncMock(side_effect=store.ingest))
    events = AsyncMock()
    provider = Mock(classify_json=AsyncMock(return_value={"tier": 3}))
    intake = IntakeService(
        settings=SETTINGS,
        store=store,
        pipeline=pipeline,
        file_store=None,
        event_publisher=events,
        tier_provider=provider,
        chunk_retry_delay_s=0,
    )
    return intake, store, pipeline.ingest_chunk, events, provider.classify_json


@pytest.mark.parametrize(
    "interruption", ["commit_ack", "queued_event", "slow_queued_event"]
)
async def test_f1_canceled_submission_still_runs_the_committed_source(
    recovery, tmp_path, interruption
):
    intake, store, _, events, _ = recovery
    intake._sources._file_store = LocalFileStore(tmp_path)

    async def register(*, group_id, source_props, chunks, persist_files):
        assert group_id == GROUP_ID
        source = store.add(
            source_props["id"],
            normalized_text_path=persist_files(),
            idempotency_key=source_props["idempotency_key"],
        )
        if interruption == "commit_ack":
            raise asyncio.CancelledError
        return source

    progress = []

    async def publish(_, event, payload):
        if event == "source.progress":
            if payload["status"] == "queued":
                if interruption == "queued_event":
                    raise asyncio.CancelledError
                if interruption == "slow_queued_event":
                    await asyncio.sleep(0)
            progress.append(payload["status"])

    store.find_source_by_idempotency_key = AsyncMock(
        side_effect=lambda **_: next(iter(store.sources.values()), None)
    )
    store.find_source_by_content_hash = AsyncMock(return_value=None)
    store.get_latest_brief = AsyncMock(return_value=None)
    store.create_source_with_chunks = AsyncMock(side_effect=register)
    events.side_effect = publish
    request = CreateSourceRequest(kind="note", title="登记", text="会议签到。")
    try:
        if interruption != "slow_queued_event":
            with pytest.raises(asyncio.CancelledError):
                await intake.create_source(
                    CASE_ID, request, idempotency_key="submission"
                )
        receipt = await intake.create_source(
            CASE_ID, request, idempotency_key="submission"
        )
        await drain_case(intake, CASE_ID)
        assert store.sources[receipt.source_id]["status"] == "committed"
        assert store.publications == [f"{receipt.source_id}:0"]
        store.create_source_with_chunks.assert_awaited_once()
        if interruption == "slow_queued_event":
            assert progress == ["queued", "extracting", "committed"]
    finally:
        await intake.stop()


@pytest.mark.parametrize(
    ("interrupted_at", "status", "chunks", "publications"),
    [
        ("queued", "queued", ("pending",), ["source:0"]),
        ("assessing_metadata", "queued", ("pending",), ["source:0"]),
        ("extracting", "extracting", ("done", "processing"), ["source:1"]),
        ("published_before_event", "committed", ("done",), []),
    ],
)
async def test_f1_restart_resumes_from_durable_progress(
    recovery, interrupted_at, status, chunks, publications
):
    intake, store, _, events, assess = recovery
    pending = interrupted_at == "assessing_metadata"
    source = store.add(
        status=status, states=chunks, tier_origin="pending" if pending else "manual"
    )
    try:
        await intake.start()
        await intake.startup_recovery.restore()
        await drain_case(intake, CASE_ID)
    finally:
        await intake.stop()
    assert source["status"] == "committed"
    assert source["current_chunk"] == len(chunks)
    assert source.get("error") is None
    assert store.publications == publications
    assert assess.await_count == int(pending)
    assert all(
        call.args[2].get("error") != "interrupted_by_restart"
        for call in events.await_args_list
    )


async def test_f1_restart_discards_only_unregistered_atomic_image_files(
    recovery, tmp_path
):
    intake, store, *_ = recovery
    files = LocalFileStore(tmp_path)
    intake._sources._file_store = files
    registered = ATOMIC_IMAGE_SOURCE_PREFIX + "1" * 12
    orphaned = ATOMIC_IMAGE_SOURCE_PREFIX + "2" * 12
    paths = {
        source_id: files.save_normalized_text(CASE_ID, source_id, "图像材料")
        for source_id in (registered, orphaned, "src-legacy")
    }
    other_case = files.save_normalized_text("other-case", orphaned, "另案材料")
    store.add(registered)
    try:
        await intake.start()
        assert await intake.startup_recovery.restore() == [(CASE_ID, registered)]
        await drain_case(intake, CASE_ID)
        assert not paths[orphaned].exists()
        assert paths[registered].exists() and paths["src-legacy"].exists()
        assert other_case.exists()
        assert store.publications == [f"{registered}:0"]
    finally:
        await intake.stop()


@pytest.mark.parametrize("key", [None, "incomplete-key"])
async def test_f1_restart_holds_legacy_unlinked_image_confirmation(recovery, key):
    intake, store, *_ = recovery
    source = store.add(
        kind="image", image_ids=["image"], idempotency_key=key, draft_id="draft"
    )
    draft = {
        "id": "draft",
        "case_id": CASE_ID,
        "status": "awaiting_review",
        "expires_at_ts": 4_000_000_000_000,
        "images": [{"image_id": "image"}],
    }
    store.list_image_drafts = AsyncMock(return_value=[draft])
    try:
        await intake.start()
        assert await intake.startup_recovery.restore() == []
        await drain_case(intake, CASE_ID)
        assert source["status"] == "queued" and not store.publications
        assert not draft.get("confirmed_source_id")
    finally:
        await intake.stop()


async def test_f1_restart_repairs_auto_confirmation_before_restoring_fifo(recovery):
    intake, store, ingest, _, _ = recovery
    store.add("waiting")
    store.add("older-interrupted", status="extracting", states=("processing",))
    store.add("later-interrupted", status="extracting", states=("pending",))
    own = store.add(
        "imported",
        kind="image",
        image_ids=["image"],
        idempotency_key="key",
        transcription_origin="machine",
    )
    draft = {
        "id": "draft",
        "case_id": CASE_ID,
        "status": "awaiting_review",
        "expires_at_ts": 1,
        "images": [{"image_id": "image"}],
    }
    row = {
        "id": "item",
        "digest": "digest",
        "source_id": "imported",
        "draft_id": "draft",
        "draft_status": "awaiting_review",
        "source_key": "key",
        "review": False,
        "title": "图片记录",
    }

    async def save_link(group_id, case_id, draft_id, source_id):
        assert (group_id, case_id, draft_id) == (GROUP_ID, CASE_ID, draft["id"])
        draft["confirmed_source_id"] = row["confirmed_id"] = source_id

    store.list_image_drafts = AsyncMock(return_value=[draft])
    store.get_image_draft = AsyncMock(return_value=draft)
    store.read_source_imports = AsyncMock(
        return_value=[{"id": "import", "items": [row]}]
    )
    store.find_source_by_idempotency_key = AsyncMock(return_value=own)
    store.list_decisions = AsyncMock(return_value=[])
    store.upsert_decision = AsyncMock()
    store.link_image_draft = AsyncMock(side_effect=save_link)
    imports = SourceImportService(SETTINGS, store, intake, Mock())
    try:
        await intake.start()
        await imports.recover()
        await imports.recover()
        ingest.assert_not_awaited()
        assert draft["confirmed_source_id"] == "imported"
        assert store.upsert_decision.await_args.kwargs["inputs"]["automatic"] is True
        store.upsert_decision.assert_awaited_once()
        await intake.startup_recovery.restore()
        await drain_case(intake, CASE_ID)
    finally:
        await intake.stop()
    assert store.publications == [
        "older-interrupted:0",
        "later-interrupted:0",
        "waiting:0",
        "imported:0",
    ]
    assert own["status"] == "committed"


async def test_f1_restart_reports_interruption_only_after_automatic_resume_fails(
    recovery,
):
    intake, store, ingest, events, _ = recovery
    source = store.add(status="extracting", states=("processing",))
    ingest.side_effect = ValueError("English detail")
    try:
        await intake.start()
        await intake.startup_recovery.restore()
        await drain_case(intake, CASE_ID)
    finally:
        await intake.stop()
    assert source["error"] == "interrupted_by_restart"
    errors = [call.args[2].get("error") for call in events.await_args_list]
    assert errors[-1] == "interrupted_by_restart"
    assert not any(errors[:-1])


@pytest.mark.parametrize(
    ("failure", "reason", "retryable"),
    [
        (provider_error(429), "provider_rate_limited", True),
        (APITimeoutError(request=REQUEST), "provider_timeout", True),
        (TimeoutError(), "provider_timeout", True),
        (APIConnectionError(request=REQUEST), "provider_unavailable", True),
        (provider_error(503), "provider_unavailable", True),
        (provider_error(400), "ingestion_failed", False),
        (type("RateLimitError", (Exception,), {})(), "provider_rate_limited", True),
        (type("EmptyResponseError", (Exception,), {})(), "provider_unavailable", True),
        (ConnectionError("Database connection interrupted"), "ingestion_failed", False),
    ],
)
async def test_f1_failure_classification(failure, reason, retryable):
    result = classify(failure)
    assert (result.reason, result.retryable) == (reason, retryable)
    assert (result.delay_s is not None) == retryable


@pytest.mark.parametrize("second_succeeds", [True, False])
@pytest.mark.parametrize(
    ("failure", "reason"),
    [
        (provider_error(429), "provider_rate_limited"),
        (MetadataEnvelopeError("Malformed batch"), "invalid_metadata_envelope"),
    ],
)
async def test_f1_chunk_retries_once_in_same_job(
    recovery, second_succeeds, failure, reason
):
    intake, store, ingest, events, _ = recovery
    source = store.add(states=("done", "pending"))
    attempts = []

    async def fail_then_retry(**kwargs):
        attempts.append(kwargs["attempt_token"])
        store.chunks["source"][1].update(status="processing", claim_token=attempts[-1])
        if len(attempts) == 1 or not second_succeeds:
            raise failure
        return await store.ingest(**kwargs)

    ingest.side_effect = fail_then_retry
    await intake._process_source(CASE_ID, "source")
    assert len(attempts) == 2 and attempts[0] == attempts[1]
    assert source["status"] == ("committed" if second_succeeds else "partial")
    assert source.get("error") == (None if second_succeeds else reason)
    assert store.fail_v2_chunk.await_count == (0 if second_succeeds else 1)
    assert events.await_args.args[2]["error"] == source.get("error")


async def test_f1_worker_settles_claim_after_transient_database_errors(recovery):
    intake, store, ingest, events, _ = recovery
    source = store.add(states=("done", "processing"))
    ingest.side_effect = RuntimeError("unclassified provider detail")
    store.fail_v2_chunk.side_effect = ConnectionError("database unavailable")

    async def settle(*args):
        if store.settle_active_source_job.await_count < 3:
            raise ConnectionError("database still unavailable")
        return await store.settle(*args)

    store.settle_active_source_job.side_effect = settle
    await intake._process_source(CASE_ID, "source")
    assert store.settle_active_source_job.await_count == 3
    assert source["status"] == "partial"
    assert store.chunks["source"][1]["status"] == "error"
    assert events.await_args.args[2]["error"] == "ingestion_failed"


async def test_f1_manual_resume_retires_orphaned_claim(recovery):
    intake, store, _, _, _ = recovery
    source = store.add(status="extracting", states=("processing",))
    result = await intake.resume_source(CASE_ID, "source")
    assert result.status == "queued" and "error" not in result.model_dump()
    await drain_case(intake, CASE_ID)
    assert source["status"] == "committed"
    assert store.publications == ["source:0"]


async def test_f1_resume_requested_during_failure_event_keeps_the_new_job(recovery):
    intake, store, ingest, events, _ = recovery
    source = store.add()

    async def fail_then_ingest(**kwargs):
        if ingest.await_count == 1:
            store.chunks["source"][0].update(
                status="processing", claim_token=kwargs["attempt_token"]
            )
            raise ValueError("English detail")
        return await store.ingest(**kwargs)

    async def resume_on_failure(case_id, event, payload):
        if event == "source.progress" and payload["status"] == "failed":
            await intake.resume_source(case_id, payload["source_id"])

    ingest.side_effect = fail_then_ingest
    events.side_effect = resume_on_failure
    await intake._enqueue_source(CASE_ID, "source")
    await drain_case(intake, CASE_ID)
    assert source["status"] == "committed"
    assert ingest.await_count == 2


async def test_04_assessment_timeout_leaves_fields_pending_and_resume_reassesses(
    recovery,
):
    intake, store, ingest, events, assess = recovery
    source = store.add(tier_origin="pending", reference_time_origin="pending")
    assess.side_effect = [TimeoutError("English detail"), {"tier": 3}]
    await intake._process_source(CASE_ID, "source")
    assert source["status"] == "failed"
    assert (
        source["error"]
        == events.await_args.args[2]["error"]
        == "assessment_unavailable"
    )
    assert (source["tier_origin"], source["reference_time_origin"]) == (
        "pending",
        "pending",
    )
    store.update_source_assessment.assert_not_awaited()
    ingest.assert_not_awaited()
    await intake.resume_source(CASE_ID, "source")
    await drain_case(intake, CASE_ID)
    assert source["status"] == "committed"
    assert assess.await_count == 2
    store.update_source_assessment.assert_awaited_once()


async def test_04_multichunk_assessment_only_uses_head_and_tail(recovery):
    intake, store, _, _, assess = recovery
    source = store.add(
        states=("pending",) * 3, tier_origin="pending", normalized_text_path="unused"
    )
    first, middle, last = store.chunks["source"]
    first["text"] = "撰稿：陈青\n" + "甲" * 2000
    middle["text"] = "中间内容"
    last["text"] = "乙" * 2000 + "\n记录日期"
    await intake._process_source(CASE_ID, "source")
    payload = json.loads(assess.await_args.args[0][-1]["content"])
    assert payload["text"] == first["text"][:1400]
    assert payload["text_tail"] == last["text"][-300:]
    assert source["status"] == "committed"


async def test_f1_import_persists_reason_instead_of_exception_text(recovery):
    intake, store, _, _, _ = recovery
    store.record_import_outcome = AsyncMock()
    imports = SourceImportService(SETTINGS, store, intake, Mock())
    for error, reason in (
        (invalid_state("English detail"), "upload_failed"),
        (invalid_state("English detail", {"reason": "draft_expired"}), "draft_expired"),
    ):
        await imports._record_error(GROUP_ID, "import", "item", error)
        assert store.record_import_outcome.await_args.kwargs["error"] == reason


@pytest.mark.neo4j
async def test_f1_neo4j_settles_only_active_job_and_reuses_durable_claim(
    pipeline_cases,
):
    case = await pipeline_cases()
    await case.source(chunks=2)
    await case.query(
        """
        MATCH (s:IG_Source {group_id:$group_id,id:$source}),
              (first:IG_Chunk {group_id:$group_id,id:$first}),
              (second:IG_Chunk {group_id:$group_id,id:$second})
        SET s.status='extracting', first.status='done', second.status='processing',
            second.claim_token='lost', second.episode_name=$second,
            second.replay_audit_json='{"saved":true}'
        """,
        source=case.source_id,
        first=case.key("s:0"),
        second=case.key("s:1"),
    )
    store = Neo4jStore.from_settings(get_settings())
    try:
        source = await store.settle_active_source_job(
            case.group_id, case.source_id, "ingestion_failed"
        )
        assert (source["status"], source["current_chunk"], source["error"]) == (
            "partial",
            1,
            "ingestion_failed",
        )
        assert (
            await store.settle_active_source_job(
                case.group_id, case.source_id, "interrupted_by_restart"
            )
            is None
        )
        source = await store.resume_source_job(case.group_id, case.source_id, 100)
        assert source["status"] == "queued" and source.get("error") is None
        first, second = await store.list_chunks(
            group_id=case.group_id, source_id=case.source_id
        )
        assert first["status"] == "done" and second["status"] == "pending"
        assert second["claim_token"] == "lost"
        assert second["replay_audit_json"] == '{"saved":true}'
    finally:
        await store.close()
