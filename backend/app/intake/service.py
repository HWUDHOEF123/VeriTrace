"""Compose the F1 intake services behind their public facade."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable, Sequence
from typing import Any, Literal

from app.config import Settings
from app.intake.cleanup import DeletedFileJanitor, DraftJanitor
from app.intake.documents import DocumentIntake, resolve_reference_time_ts
from app.intake.drafts.service import ImageDraftReadyHook, ImageDraftService
from app.intake.drafts.vision import VisionTranscriber
from app.intake.events import IntakeEvents
from app.intake.files import LocalFileStore
from app.intake.job import SourceJob
from app.intake.ports import EventSink as EventPublisher
from app.intake.ports import IntakeCases, IntakeStore
from app.intake.projection import project_source
from app.intake.recovery import StartupRecovery
from app.intake.sources import SourceRegistrar
from app.intake.v2_pipeline import V2ChunkIngestionPipeline
from app.intake.web_fetch import FetchedWebDocument, fetch_web_source
from app.intake.worker import CaseWorkerPool
from app.providers import JsonClassifierProvider
from app.v2_schemas import (
    ConfirmImageDraftRequest,
    CreateImageDraftResponse,
    CreateSourceRequest,
    CreateSourceResponse,
    CreateUrlSourceRequest,
    ImageDraft,
    ReimportSourceRequest,
    ReimportSourceResponse,
    SourceStage,
    SourceV2,
    UpdateImageDraftRequest,
)
from app.v2_schemas import ReliabilityTier as Tier

__all__ = ["IntakeService", "project_source", "resolve_reference_time_ts"]


def _now_ms() -> int:
    return int(time.time() * 1000)


class IntakeService:
    def __init__(
        self,
        *,
        settings: Settings,
        store: IntakeStore,
        pipeline: V2ChunkIngestionPipeline,
        file_store: LocalFileStore,
        vision_client: Any = None,
        tier_provider: JsonClassifierProvider | None = None,
        event_publisher: EventPublisher | None = None,
        case_lock_getter: Callable[[str], asyncio.Lock] | None = None,
        now_ms_fn: Callable[[], int] = _now_ms,
        web_fetcher: Callable[[str], Awaitable[FetchedWebDocument]] = fetch_web_source,
        chunk_retry_delay_s: float | None = None,
        draft_cleanup_interval_s: float = 3600,
    ) -> None:
        self._file_store = file_store
        cases = IntakeCases(settings, store, case_lock_getter)
        self._cases = cases
        self._events = IntakeEvents(event_publisher)
        self._job = SourceJob(
            cases, pipeline, self._events, tier_provider, chunk_retry_delay_s, now_ms_fn
        )
        self._workers = CaseWorkerPool(self._job)

        async def enqueue_source(case_id: str, source_id: str) -> None:
            await self._enqueue_source(case_id, source_id)

        self._sources = SourceRegistrar(
            cases,
            file_store,
            self._events,
            self._workers,
            self._job,
            now_ms_fn,
            enqueue_source,
        )
        self._documents = DocumentIntake(cases, self._sources, web_fetcher)
        self._drafts = ImageDraftService(
            cases,
            self._sources,
            self._events,
            file_store,
            VisionTranscriber(vision_client, file_store),
            now_ms_fn,
            enqueue_source,
        )
        self._deleted_files = DeletedFileJanitor(cases, file_store, now_ms_fn)
        self._draft_janitor = DraftJanitor(
            cases,
            file_store,
            self._events,
            self._drafts,
            now_ms_fn,
            draft_cleanup_interval_s,
        )
        self.startup_recovery = StartupRecovery(
            cases,
            self._sources,
            self._job,
            self._workers,
            self._drafts,
            self._deleted_files,
            self._draft_janitor,
            now_ms_fn,
        )

    async def start(self) -> None:
        """Buffer jobs created during import repair until startup FIFO is restored."""
        self._deleted_files.start()
        self._workers.start()

    async def stop(self) -> None:
        """Cancel workers, transcriptions and janitors before shutting down."""
        tasks: list[asyncio.Task[Any]] = [
            *self._workers.stop(),
            *self._drafts.tasks(),
            *self._deleted_files.stop(),
        ]
        if (draft_cleanup_task := self._draft_janitor.stop()) is not None:
            tasks.append(draft_cleanup_task)
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._workers.clear()
        self._drafts.clear()
        self._deleted_files.clear()

    async def wait_for_draft(self, draft_id: str) -> None:
        await self._drafts.wait_for_draft(draft_id)

    def remove_case_files(self, case_id: str) -> None:
        self._deleted_files.remove_case_files(case_id)

    async def cleanup_deleted_sources(self, case_id: str, group_id: str) -> None:
        await self._deleted_files.cleanup_deleted_sources(case_id, group_id)

    def discard_source(self, case_id: str, source_id: str) -> None:
        self._workers.discard(case_id, source_id)

    def set_image_draft_ready_hook(self, hook: ImageDraftReadyHook | None) -> None:
        self._drafts.set_image_draft_ready_hook(hook)

    async def create_image_draft(
        self,
        case_id: str,
        files: Sequence[tuple[str, bytes, str | None]],
        *,
        run_in_background: bool = True,
        draft_id: str | None = None,
    ) -> CreateImageDraftResponse:
        return await self._drafts.create_image_draft(
            case_id, files, run_in_background=run_in_background, draft_id=draft_id
        )

    async def transcribe_image_draft(
        self, case_id: str, draft_id: str, *, restarted: bool = False
    ) -> ImageDraft:
        return await self._drafts.transcribe_image_draft(
            case_id, draft_id, restarted=restarted
        )

    async def retry_image_draft(
        self, case_id: str, draft_id: str, *, standalone_only: bool = False
    ) -> ImageDraft:
        return await self._drafts.retry_image_draft(
            case_id, draft_id, standalone_only=standalone_only
        )

    async def get_image_draft(self, case_id: str, draft_id: str) -> ImageDraft:
        return await self._drafts.get_image_draft(case_id, draft_id)

    async def list_image_drafts(self, case_id: str) -> list[ImageDraft]:
        return await self._drafts.list_image_drafts(case_id)

    def case_lock(self, case_id: str) -> asyncio.Lock:
        return self._cases.lock(case_id)

    def image_draft_is_orphaned(self, case_id: str, draft_id: str, status: str) -> bool:
        return self._drafts.is_orphaned(case_id, draft_id, status)

    async def update_image_draft(
        self,
        case_id: str,
        draft_id: str,
        req: UpdateImageDraftRequest | str,
    ) -> ImageDraft:
        return await self._drafts.update_image_draft(case_id, draft_id, req)

    async def confirm_image_draft(
        self,
        case_id: str,
        draft_id: str,
        req: ConfirmImageDraftRequest,
        *,
        idempotency_key: str | None = None,
        automatic: bool = False,
        check_duplicate: Callable[[], Awaitable[None]] | None = None,
    ) -> CreateSourceResponse:
        return await self._drafts.confirm_image_draft(
            case_id,
            draft_id,
            req,
            idempotency_key=idempotency_key,
            automatic=automatic,
            check_duplicate=check_duplicate,
        )

    async def get_image_bytes(self, case_id: str, image_id: str) -> tuple[bytes, str]:
        return await self._drafts.get_image_bytes(case_id, image_id)

    async def create_source(
        self,
        case_id: str,
        req: CreateSourceRequest,
        *,
        idempotency_key: str | None = None,
        reference_time_reason: str | None = None,
    ) -> CreateSourceResponse:
        return await self._documents.create_source(
            case_id,
            req,
            idempotency_key=idempotency_key,
            reference_time_reason=reference_time_reason,
        )

    async def create_source_from_url(
        self,
        case_id: str,
        body: CreateUrlSourceRequest,
        *,
        idempotency_key: str | None = None,
    ) -> CreateSourceResponse:
        return await self._documents.create_source_from_url(
            case_id, body, idempotency_key=idempotency_key
        )

    async def reimport_source(
        self,
        case_id: str,
        source_id: str,
        body: ReimportSourceRequest,
        *,
        idempotency_key: str | None = None,
    ) -> ReimportSourceResponse:
        return await self._documents.reimport_source(
            case_id,
            source_id,
            body,
            files=self._file_store,
            idempotency_key=idempotency_key,
        )

    async def create_source_from_upload(
        self,
        case_id: str,
        *,
        filename: str,
        content: bytes,
        content_type: str | None = None,
        title: str | None = None,
        source_type: str | None = None,
        reference_time_ts: int | None = None,
        reference_time: str | None = None,
        exif_capture_time: str | None = None,
        tier: Tier | None = None,
        speaker: str | None = None,
        synthetic: bool = False,
        url: str | None = None,
        notes: str | None = None,
        kind: Literal["document", "note"] = "document",
        idempotency_key: str | None = None,
    ) -> CreateSourceResponse:
        return await self._documents.create_source_from_upload(
            case_id,
            filename=filename,
            content=content,
            content_type=content_type,
            title=title,
            source_type=source_type,
            reference_time_ts=reference_time_ts,
            reference_time=reference_time,
            exif_capture_time=exif_capture_time,
            tier=tier,
            speaker=speaker,
            synthetic=synthetic,
            url=url,
            notes=notes,
            kind=kind,
            idempotency_key=idempotency_key,
        )

    async def get_source(self, case_id: str, source_id: str) -> SourceV2:
        return await self._sources.get_source(case_id, source_id)

    async def list_sources(self, case_id: str) -> list[SourceV2]:
        return await self._sources.list_sources(case_id)

    def project_source(self, src: dict[str, Any]) -> SourceV2:
        return self._sources.project_source(src)

    async def resume_source(self, case_id: str, source_id: str) -> SourceV2:
        return await self._sources.resume_source(case_id, source_id)

    @property
    def _active_stages(self) -> dict[str, SourceStage]:
        return self._events.stages.by_source

    async def _set_stage(
        self, case_id: str, src: dict[str, Any], stage: SourceStage
    ) -> None:
        await self._events.set_stage(case_id, src, stage)

    async def _expire_drafts(self, case_ids: list[str]) -> None:
        await self._draft_janitor.expire(case_ids)

    async def _enqueue_source(self, case_id: str, source_id: str) -> None:
        await self._workers.enqueue(case_id, source_id)

    async def _process_source(self, case_id: str, source_id: str) -> None:
        await self._job.run(case_id, source_id)
