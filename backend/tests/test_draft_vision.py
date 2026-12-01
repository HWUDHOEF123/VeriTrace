"""F1 image draft crash recovery, vision errors and [04] expiry."""

import asyncio
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from neo4j.exceptions import ServiceUnavailable
from openai import BadRequestError

from app.config import get_settings
from app.errors import AppError
from app.intake.files import LocalFileStore
from app.intake.imports import SourceImportService
from app.intake.service import IntakeService
from app.neo4j_store import Neo4jStore
from app.v2_schemas import ConfirmImageDraftRequest, UpdateImageDraftRequest
from tests.fakes.intake_store import CASE_ID, SETTINGS, MemorySources
from tests.test_intake_recovery import provider_error
from tests.test_intake_unit import _make_png_bytes
from tests.test_v2_pipeline_neo4j import pipeline_cases as pipeline_cases  # noqa: PLC0414 - pytest fixture

pytestmark = pytest.mark.asyncio


class DraftRows(MemorySources):
    def __init__(self):
        super().__init__()
        self.drafts = {}
        self.referenced_images = set()

    async def get_image_draft(self, *, draft_id, **_):
        if row := self.drafts.get(draft_id):
            return dict(row)
        return None

    async def list_image_drafts(self, **_):
        return list(self.drafts.values())

    async def upsert_image_draft(self, *, draft_id, **fields):
        fields.pop("group_id")
        self.drafts[draft_id] = {"id": draft_id, **fields}
        return dict(self.drafts[draft_id])

    async def delete_expired_image_draft(self, _, draft_id, now):
        row = self.drafts[draft_id]
        if row["expires_at_ts"] < now and not row.get("confirmed_source_id"):
            return self.drafts.pop(draft_id)
        return None

    async def image_is_referenced(self, _, image_id, __):
        return image_id in self.referenced_images


def draft_service(store, files, *, transcribe=None, **kwargs):
    events = AsyncMock()
    intake = IntakeService(
        settings=SETTINGS,
        store=store,
        pipeline=None,
        file_store=files,
        event_publisher=events,
        vision_client=Mock(transcribe_images=transcribe) if transcribe else None,
        **kwargs,
    )
    return intake, events


def vision_success(inputs, _prompt):
    return {
        "images": [
            {"image_id": image_id, "original_text": "图片记录"}
            for image_id, _, _ in inputs
        ]
    }


@pytest.mark.parametrize("draft_count", [1, 3], ids=["running", "waiting_for_slot"])
async def test_f1_restart_reschedules_unconfirmed_vision(tmp_path, draft_count):
    store = DraftRows()
    files = LocalFileStore(tmp_path)
    entered = asyncio.Event()
    calls = []

    async def paused(inputs, prompt):
        calls.extend(inputs)
        if len(calls) == min(draft_count, 2):
            entered.set()
        await asyncio.Future()

    first, _ = draft_service(store, files, transcribe=paused)
    ids = []
    try:
        for _ in range(draft_count):
            response = await first.create_image_draft(
                CASE_ID, [("a.png", _make_png_bytes(), "image/png")]
            )
            ids.append(response.draft_id)
        await asyncio.wait_for(entered.wait(), timeout=1)
    finally:
        await first.stop()
    assert len(calls) == min(draft_count, 2)
    assert all(row["status"] == "transcribing" for row in store.drafts.values())

    vision = AsyncMock(side_effect=vision_success)
    restarted, events = draft_service(store, files, transcribe=vision)
    try:
        await restarted.start()
        await restarted.startup_recovery.restore()
        for draft_id in ids:
            await restarted.wait_for_draft(draft_id)
    finally:
        await restarted.stop()
    assert vision.await_count == draft_count
    assert all(row["status"] == "awaiting_review" for row in store.drafts.values())
    assert all(row["images"][0]["error"] is None for row in store.drafts.values())
    assert [call.args[2]["status"] for call in events.await_args_list].count(
        "awaiting_review"
    ) == draft_count


@pytest.mark.parametrize(
    ("response", "reason"),
    [
        (None, "vision_not_configured"),
        (provider_error(429), "provider_rate_limited"),
        (TimeoutError("English detail"), "provider_timeout"),
        ({"images": []}, "vision_image_omitted"),
        ({"images": [{}]}, "vision_empty_result"),
        ({"images": [{"error": "provider English detail"}]}, "transcription_failed"),
    ],
)
async def test_04_vision_persists_only_reason_codes(tmp_path, response, reason):
    store = DraftRows()
    if isinstance(response, Exception):
        vision = AsyncMock(side_effect=response)
    elif response is not None:
        vision = AsyncMock(return_value=response)
    else:
        vision = None
    intake, _ = draft_service(store, LocalFileStore(tmp_path), transcribe=vision)
    result = await intake.create_image_draft(
        CASE_ID,
        [("a.png", _make_png_bytes(), "image/png")],
        run_in_background=False,
    )
    draft = await intake.get_image_draft(CASE_ID, result.draft_id)
    assert draft.status == "failed"
    assert draft.images[0].error == reason
    assert store.drafts[result.draft_id]["images"][0]["error"] == reason


async def test_04_rejected_vision_image_is_removed_and_other_image_is_resent(tmp_path):
    store = DraftRows()
    calls = []

    async def vision(inputs, prompt):
        calls.append(inputs)
        if len(calls) == 1:
            raise BadRequestError(
                "Rejected input content[2]",
                response=httpx.Response(
                    400, request=httpx.Request("POST", "https://provider.test")
                ),
                body=None,
            )
        return vision_success(inputs, prompt)

    intake, _ = draft_service(store, LocalFileStore(tmp_path), transcribe=vision)
    result = await intake.create_image_draft(
        CASE_ID,
        [(f"{index}.png", _make_png_bytes(), "image/png") for index in range(2)],
        run_in_background=False,
    )
    first, second = store.drafts[result.draft_id]["images"]
    assert [entry[0] for entry in calls[1]] == [second["image_id"]]
    assert first["error"] == "vision_image_rejected" and second["error"] is None
    assert store.drafts[result.draft_id]["status"] == "awaiting_review"


async def test_04_vision_write_retries_database_failure_without_retranscribing(
    tmp_path,
):
    store = DraftRows()
    upsert = store.upsert_image_draft
    writes = 0

    async def fail_once(**kwargs):
        nonlocal writes
        if kwargs["status"] == "awaiting_review":
            writes += 1
            if writes == 1:
                raise ServiceUnavailable("Database interruption")
        return await upsert(**kwargs)

    store.upsert_image_draft = fail_once
    vision = AsyncMock(side_effect=vision_success)
    intake, _ = draft_service(store, LocalFileStore(tmp_path), transcribe=vision)
    result = await intake.create_image_draft(
        CASE_ID, [("a.png", _make_png_bytes(), "image/png")], run_in_background=False
    )
    assert (
        await intake.get_image_draft(CASE_ID, result.draft_id)
    ).status == "awaiting_review"
    assert writes == 2
    vision.assert_awaited_once()


@pytest.mark.parametrize("batch", [False, True], ids=["standalone", "receipt"])
async def test_f1_retry_after_draft_settlement_exhausts_database_attempts(
    tmp_path, batch
):
    store = DraftRows()
    files = LocalFileStore(tmp_path)
    first_started, first_finished = asyncio.Event(), asyncio.Event()
    retry_started, retry_finished = asyncio.Event(), asyncio.Event()
    calls = []

    async def transcribe(inputs, prompt):
        calls.append([image_id for image_id, _, _ in inputs])
        started, finished = (
            (first_started, first_finished)
            if len(calls) == 1
            else (retry_started, retry_finished)
        )
        started.set()
        await finished.wait()
        return vision_success(inputs, prompt)

    intake, events = draft_service(store, files, transcribe=transcribe)
    upsert = store.upsert_image_draft
    settlement_attempts = 0

    async def fail_first_settlement(**kwargs):
        nonlocal settlement_attempts
        if kwargs["status"] == "awaiting_review" and len(calls) == 1:
            settlement_attempts += 1
            raise ServiceUnavailable("Settlement database unavailable")
        if not calls and kwargs["status"] == "transcribing":
            kwargs["images"][0]["original_text"] = "已识别的原文"
            kwargs["reviewed_text"] = "已保存的复核正文"
        return await upsert(**kwargs)

    store.upsert_image_draft = fail_first_settlement
    store.import_item_for_draft = AsyncMock(
        return_value={"import_id": "folder", "item_id": "photo"} if batch else None
    )
    store.record_import_outcome = AsyncMock()

    async def read_receipt(*_):
        row = store.drafts["draft"]
        return [
            {
                "id": "folder",
                "name": "案卷",
                "created_at_ts": 0,
                "items": [
                    {
                        "id": "photo",
                        "kind": "image",
                        "paths": ["case/a.png", "case/b.png"],
                        "title": "案卷",
                        "reference_time_ts": None,
                        "review": True,
                        "draft_id": "draft",
                        "draft_status": row["status"],
                        "expires": row["expires_at_ts"],
                        "image_errors": [
                            img["error"] for img in row["images"] if img.get("error")
                        ],
                    }
                ],
            }
        ]

    store.read_source_imports = read_receipt
    imports = SourceImportService(SETTINGS, store, intake, events)

    async def status():
        if batch:
            return (await imports.get(CASE_ID, "folder")).items[0].status
        return (await intake.list_image_drafts(CASE_ID))[0].status

    async def retry():
        if batch:
            return (await imports.retry(CASE_ID, "folder", "photo")).items[0].status
        return (
            await intake.retry_image_draft(CASE_ID, "draft", standalone_only=True)
        ).status

    accepted = [(name, _make_png_bytes(), "image/png") for name in ("a.png", "b.png")]
    try:
        await intake.create_image_draft(CASE_ID, accepted, draft_id="draft")
        await asyncio.wait_for(first_started.wait(), timeout=1)
        row = store.drafts["draft"]
        missing_page = row["images"][1]["image_id"]
        assert await status() == "transcribing"
        if batch:
            assert await retry() == "transcribing"
        else:
            with pytest.raises(AppError) as busy:
                await retry()
            assert busy.value.details == {"reason": "source_busy"}

        first_finished.set()
        with pytest.raises(ServiceUnavailable):
            await intake.wait_for_draft("draft")
        assert settlement_attempts == 3
        assert row["status"] == "transcribing"
        assert await status() == "failed"
        assert (await intake.get_image_draft(CASE_ID, "draft")).status == "failed"
        events.assert_any_await(
            CASE_ID, "draft.progress", {"draft_id": "draft", "status": "failed"}
        )
        assert len(calls) == 1

        pending = asyncio.create_task(retry())
        await asyncio.wait_for(retry_started.wait(), timeout=1)
        assert await status() == "transcribing"
        if batch:
            duplicate = asyncio.create_task(retry())
        else:
            with pytest.raises(AppError) as busy:
                await retry()
            assert busy.value.details == {"reason": "source_busy"}
        retry_finished.set()
        assert await pending == "awaiting_review"
        if batch:
            assert await duplicate == "awaiting_review"
        assert calls == [[missing_page], [missing_page]]
        final = await intake.get_image_draft(CASE_ID, "draft")
        assert final.reviewed_text == "已保存的复核正文"
        assert [image.original_text for image in final.images] == [
            "已识别的原文",
            "图片记录",
        ]
    finally:
        await intake.stop()


async def test_04_restarted_vision_retries_transient_draft_read(tmp_path):
    store = DraftRows()
    files = LocalFileStore(tmp_path)
    files.save_image(CASE_ID, "image", _make_png_bytes())
    await store.upsert_image_draft(
        group_id=SETTINGS.group_id(CASE_ID),
        case_id=CASE_ID,
        draft_id="draft",
        status="transcribing",
        expires_at_ts=100,
        images=[
            {
                "image_id": "image",
                "original_text": "",
                "description_zh": "",
                "detected_dates": [],
            }
        ],
    )
    read = store.get_image_draft
    reads = 0

    async def fail_once(**kwargs):
        nonlocal reads
        reads += 1
        if reads == 1:
            raise ServiceUnavailable("Database interruption")
        return await read(**kwargs)

    store.get_image_draft = fail_once
    vision = AsyncMock(side_effect=vision_success)
    intake, _ = draft_service(store, files, transcribe=vision, now_ms_fn=lambda: 1)
    try:
        await intake.start()
        await intake.startup_recovery.restore()
        await intake.wait_for_draft("draft")
    finally:
        await intake.stop()
    assert store.drafts["draft"]["status"] == "awaiting_review"
    vision.assert_awaited_once()


async def test_04_janitor_expires_drafts_startup_and_periodically(tmp_path):
    store = DraftRows()
    files = LocalFileStore(tmp_path)
    now = 10
    intake, events = draft_service(
        store, files, now_ms_fn=lambda: now, draft_cleanup_interval_s=0.01
    )
    paths = {}
    for draft_id, expires, source_id in (
        ("expired", 9, None),
        ("later", 11, None),
        ("confirmed", 9, "source"),
    ):
        images = [
            {
                "image_id": draft_id,
                "original_text": "图片记录",
                "description_zh": "",
                "detected_dates": [],
            },
        ]
        if draft_id == "expired":
            images.append({**images[0], "image_id": "shared"})
        for image in images:
            image_id = image["image_id"]
            paths[image_id], _, _ = files.save_image(
                CASE_ID, image_id, _make_png_bytes()
            )
        await store.upsert_image_draft(
            group_id=SETTINGS.group_id(CASE_ID),
            case_id=CASE_ID,
            draft_id=draft_id,
            status="awaiting_review",
            expires_at_ts=expires,
            images=images,
            confirmed_source_id=source_id,
        )
    store.referenced_images.add("shared")
    assert (await intake.get_image_draft(CASE_ID, "expired")).status == "expired"
    assert {draft.id for draft in await intake.list_image_drafts(CASE_ID)} == {
        "later",
        "confirmed",
    }
    with pytest.raises(AppError) as edit:
        await intake.update_image_draft(
            CASE_ID, "expired", UpdateImageDraftRequest(reviewed_text="修订")
        )
    with pytest.raises(AppError) as confirm:
        await intake.confirm_image_draft(
            CASE_ID,
            "expired",
            ConfirmImageDraftRequest(title="图片记录", skip_review=True),
        )
    for failure in (edit, confirm):
        assert failure.value.status_code == 409
        assert failure.value.details == {"reason": "draft_expired"}

    later_expired = asyncio.Event()

    async def published(case, event, payload):
        if payload == {"draft_id": "later", "status": "expired"}:
            later_expired.set()

    events.side_effect = published
    try:
        await intake.start()
        await intake.startup_recovery.restore()
        events.assert_awaited_once_with(
            CASE_ID, "draft.progress", {"draft_id": "expired", "status": "expired"}
        )
        assert not paths["expired"].exists() and paths["shared"].exists()
        assert "expired" not in store.drafts
        assert paths["confirmed"].exists() and "confirmed" in store.drafts
        with pytest.raises(AppError) as missing:
            await intake.get_image_draft(CASE_ID, "expired")
        assert missing.value.status_code == 404
        now = 12
        await asyncio.wait_for(later_expired.wait(), timeout=1)
        assert not paths["later"].exists() and "later" not in store.drafts
    finally:
        await intake.stop()


@pytest.mark.neo4j
async def test_04_neo4j_expiry_preserves_source_drafts_and_updates_receipts(
    pipeline_cases, tmp_path
):
    case = await pipeline_cases()
    settings = get_settings().model_copy(
        update={"case_namespace": case.group_id.split("__")[0]}
    )
    store = Neo4jStore.from_settings(settings)
    events = AsyncMock()
    intake = IntakeService(
        settings=settings,
        store=store,
        pipeline=None,
        file_store=LocalFileStore(tmp_path),
        event_publisher=events,
        now_ms_fn=lambda: 10,
    )
    try:
        for draft_id in ("expired", "linked"):
            await store.upsert_image_draft(
                group_id=case.group_id,
                case_id=case.case_id,
                draft_id=draft_id,
                status="awaiting_review",
                expires_at_ts=9,
                images=[],
            )
        await case.query(
            """
            CREATE (:IG_Source {group_id:$group_id,id:$group_id+'-source',draft_id:'linked'})
            CREATE (:IG_SourceImport {group_id:$group_id,id:'import',received_bytes:20})
            CREATE (:IG_SourceImportItem {group_id:$group_id,import_id:'import',id:'item',
                    reserved_draft_id:'expired',digest:'hash',size:20})
            """
        )
        await intake._expire_drafts([case.case_id])
        assert (
            await store.get_image_draft(group_id=case.group_id, draft_id="expired")
            is None
        )
        assert (
            await store.get_image_draft(group_id=case.group_id, draft_id="linked")
            is not None
        )
        [receipt] = await case.query(
            """
            MATCH (m:IG_SourceImport {group_id:$group_id,id:'import'}),
                  (i:IG_SourceImportItem {group_id:$group_id,id:'item'})
            RETURN m.received_bytes AS bytes, i.error AS error
            """
        )
        assert receipt == {"bytes": 0, "error": "draft_expired"}
        events.assert_awaited_once_with(
            case.case_id, "draft.progress", {"draft_id": "expired", "status": "expired"}
        )
    finally:
        await store.close()
