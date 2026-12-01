"""Startup recovery restores F1 jobs after import confirmation repair."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from app.errors import AppError
from app.intake.events import ACTIVE_SOURCE_STATUSES
from app.intake.ports import Clock, IntakeCases

if TYPE_CHECKING:
    from app.intake.cleanup import DeletedFileJanitor, DraftJanitor
    from app.intake.drafts.service import ImageDraftService
    from app.intake.imports import SourceImportService
    from app.intake.job import SourceJob
    from app.intake.sources import SourceRegistrar
    from app.intake.worker import CaseWorkerPool

logger = logging.getLogger(__name__)


class StartupRecovery:
    def __init__(
        self,
        cases: IntakeCases,
        sources: SourceRegistrar,
        job: SourceJob,
        workers: CaseWorkerPool,
        drafts: ImageDraftService,
        deleted_files: DeletedFileJanitor,
        draft_janitor: DraftJanitor,
        now_ms: Clock,
    ) -> None:
        self._cases = cases
        self._store = cases.store
        self._sources = sources
        self._job = job
        self._workers = workers
        self._drafts = drafts
        self._deleted_files = deleted_files
        self._draft_janitor = draft_janitor
        self._now_ms_fn = now_ms

    async def run(self, imports: SourceImportService) -> list[tuple[str, str]]:
        case_ids = await self._cases.recovery_ids()
        await imports.recover_cases(case_ids)
        return await self.restore(case_ids)

    async def restore(self, case_ids: list[str] | None = None) -> list[tuple[str, str]]:
        """Restore source FIFO and then re-queue interrupted image drafts [F1]."""
        resumed: list[tuple[str, str]] = []
        cases = await self._cases.recovery_ids() if case_ids is None else case_ids
        drafts_to_resume = []
        for case_id in cases:
            group_id = self._cases.group_id(case_id)
            async with self._cases.lock(case_id):
                await self._deleted_files.cleanup_deleted_sources(case_id, group_id)
                try:
                    sources = await self._sources.read_sources_for_recovery(
                        case_id, group_id
                    )
                except AppError as exc:
                    if exc.code != "not_found":
                        raise
                    continue
            drafts = await self._store.list_image_drafts(group_id=group_id)
            unlinked_images = {
                tuple(img["image_id"] for img in draft["images"])
                for draft in drafts
                if draft.get("case_id") == case_id
                and draft.get("images")
                and not draft.get("confirmed_source_id")
            }
            self._sources.restore_creation_order(case_id, sources)
            interrupted: list[str] = []
            queued: list[str] = []
            for src in sources:
                source_id = str(src["id"])
                status = src.get("status")
                if (
                    status in ACTIVE_SOURCE_STATUSES
                    and src.get("kind") == "image"
                    and not src.get("replaces_source_id")
                    and tuple(src.get("image_ids") or ()) in unlinked_images
                ):
                    # Old split confirmations need a proven receipt and audit actor.
                    logger.warning(
                        "Holding unlinked image confirmation %s in case %s",
                        source_id,
                        case_id,
                    )
                    continue
                if status == "queued":
                    queued.append(source_id)
                elif status in ACTIVE_SOURCE_STATUSES and not self._workers.contains(
                    case_id, source_id
                ):
                    async with self._cases.lock(case_id):
                        updated = await self._job.resume_orphaned(case_id, src)
                    if updated["status"] == "queued":
                        interrupted.append(source_id)

            ordered = self._workers.restore(case_id, interrupted, queued)
            resumed.extend((case_id, source_id) for source_id in ordered)

            for draft in drafts:
                if (
                    draft.get("case_id") == case_id
                    and not draft.get("confirmed_source_id")
                    and draft.get("status") in ("uploading", "transcribing")
                    and draft["expires_at_ts"] >= self._now_ms_fn()
                ):
                    drafts_to_resume.append(
                        (case_id, str(draft["id"]), draft["expires_at_ts"])
                    )

        self._workers.release()
        await self._draft_janitor.expire(cases)
        for case_id, draft_id, expires_at in drafts_to_resume:
            if expires_at >= self._now_ms_fn() and not self._drafts.tracks(
                case_id, draft_id
            ):
                self._drafts.schedule_transcription(case_id, draft_id, restarted=True)
        self._draft_janitor.start()
        return resumed
