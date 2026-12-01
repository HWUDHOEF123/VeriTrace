"""Retry deleted-source file cleanup and remove expired drafts [F1]."""

from __future__ import annotations

import asyncio
import logging

from app.intake.drafts.service import ImageDraftService
from app.intake.events import IntakeEvents
from app.intake.files import LocalFileStore
from app.intake.ports import Clock, IntakeCases

logger = logging.getLogger(__name__)


class DeletedFileJanitor:
    def __init__(
        self, cases: IntakeCases, file_store: LocalFileStore, now_ms: Clock
    ) -> None:
        self._cases = cases
        self._store = cases.store
        self._file_store = file_store
        self._now_ms_fn = now_ms
        self._cleanup_tasks: dict[str, asyncio.Task[None]] = {}
        self._stopping = False

    def start(self) -> None:
        self._stopping = False

    def stop(self) -> list[asyncio.Task[None]]:
        self._stopping = True
        return list(self._cleanup_tasks.values())

    def clear(self) -> None:
        self._cleanup_tasks.clear()

    async def cleanup_deleted_sources(self, case_id: str, group_id: str) -> None:
        try:
            await self._clean_deleted_files(case_id, group_id)
        except Exception:
            logger.exception("Source file cleanup pending for case %s", case_id)
            if case_id not in self._cleanup_tasks and not self._stopping:
                task = asyncio.create_task(self._retry_cleanup(case_id, group_id))
                self._cleanup_tasks[case_id] = task

    async def _retry_cleanup(self, case_id: str, group_id: str) -> None:
        delay = 1
        try:
            while not self._stopping:
                await asyncio.sleep(delay)
                async with self._cases.lock(case_id):
                    try:
                        await self._clean_deleted_files(case_id, group_id)
                        return
                    except Exception:
                        logger.exception(
                            "Source file cleanup retry failed for %s", case_id
                        )
                delay = min(60, delay * 2)
        finally:
            self._cleanup_tasks.pop(case_id, None)

    async def _clean_deleted_files(self, case_id: str, group_id: str) -> None:
        for job in await self._store.pending_source_cleanup(group_id):
            await asyncio.to_thread(
                self._file_store.remove_source_files, case_id, job["source_id"]
            )
            for image_id in job["image_ids"]:
                if not await self._store.image_is_referenced(
                    group_id, image_id, self._now_ms_fn()
                ):
                    await asyncio.to_thread(
                        self._file_store.remove_image_files, case_id, image_id
                    )
            await self._store.finish_source_cleanup(group_id, job["source_id"])

    def remove_case_files(self, case_id: str) -> None:
        self._file_store.remove_case_files(case_id)


class DraftJanitor:
    def __init__(
        self,
        cases: IntakeCases,
        file_store: LocalFileStore,
        events: IntakeEvents,
        drafts: ImageDraftService,
        now_ms: Clock,
        interval_s: float,
    ) -> None:
        self._cases = cases
        self._store = cases.store
        self._file_store = file_store
        self._events = events
        self._drafts = drafts
        self._now_ms_fn = now_ms
        self._draft_cleanup_interval_s = interval_s
        self._task: asyncio.Task[None] | None = None

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._draft_cleanup_loop())

    def stop(self) -> asyncio.Task[None] | None:
        task = self._task
        self._task = None
        return task

    async def _draft_cleanup_loop(self) -> None:
        while True:
            await asyncio.sleep(self._draft_cleanup_interval_s)
            try:
                await self.expire(await self._cases.recovery_ids())
            except Exception:
                logger.exception("Could not scan for expired image drafts")

    async def expire(self, case_ids: list[str]) -> None:
        now = self._now_ms_fn()
        for case_id in case_ids:
            group_id = self._cases.group_id(case_id)
            try:
                drafts = await self._store.list_image_drafts(group_id=group_id)
            except Exception:
                logger.exception("Could not list image drafts for case %s", case_id)
                continue
            for draft in drafts:
                draft_id = draft["id"]
                if (
                    draft.get("case_id") != case_id
                    or draft.get("confirmed_source_id")
                    or draft["expires_at_ts"] >= now
                ):
                    continue
                try:
                    async with self._cases.lock(case_id):
                        if self._drafts.tracks(case_id, draft_id):
                            continue
                        async with self._cases.transaction(case_id, group_id):
                            expired = await self._store.delete_expired_image_draft(
                                group_id, draft_id, now
                            )
                            if expired is None:
                                continue
                            for image in expired["images"]:
                                image_id = image["image_id"]
                                if not await self._store.image_is_referenced(
                                    group_id, image_id, now
                                ):
                                    await asyncio.to_thread(
                                        self._file_store.remove_image_files,
                                        case_id,
                                        image_id,
                                    )
                    await self._events.draft_progress(case_id, draft_id, "expired")
                except Exception:
                    logger.exception("Could not expire image draft %s", draft_id)
