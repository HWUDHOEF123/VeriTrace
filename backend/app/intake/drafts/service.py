"""Image draft state, review and confirmation [F1]."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Sequence
from functools import partial
from pathlib import Path
from typing import Any
from uuid import uuid4

from neo4j.exceptions import DriverError, Neo4jError

from app.errors import AppError, invalid_state, not_found
from app.intake.drafts.vision import VisionTranscriber, format_draft_text
from app.intake.events import IntakeEvents
from app.intake.files import (
    MAX_IMAGE_BYTES,
    MAX_IMAGES_PER_DRAFT,
    LocalFileStore,
    compute_sha256_text,
    validate_image_bytes,
)
from app.intake.ports import Clock, IntakeCases
from app.intake.projection import project_draft
from app.intake.sources import RegisterSource, SourceRegistrar, write_registration_files
from app.intake.text import normalize_text
from app.provider_metering import bill_provider_to
from app.templates import GENERAL_TEMPLATE_ID, get_template
from app.v2_schemas import (
    ConfirmImageDraftRequest,
    CreateImageDraftResponse,
    CreateSourceResponse,
    DraftStatus,
    ImageDraft,
    TranscriptionOrigin,
    UpdateImageDraftRequest,
)

logger = logging.getLogger(__name__)
DRAFT_TTL_MS = 24 * 60 * 60 * 1000
ImageDraftReadyHook = Callable[[str, str], Awaitable[None]]


def _check_image_review_version(row: dict[str, Any], expected: str | None) -> None:
    if expected is not None and project_draft(row).review_version != expected:
        raise invalid_state(
            "Image draft changed since it was reviewed",
            details={"reason": "image_draft_changed"},
        )


class ImageDraftService:
    def __init__(
        self,
        cases: IntakeCases,
        sources: SourceRegistrar,
        events: IntakeEvents,
        file_store: LocalFileStore,
        vision: VisionTranscriber,
        now_ms: Clock,
        enqueue_source: Callable[[str, str], Awaitable[None]],
    ) -> None:
        self._cases = cases
        self._store = cases.store
        self._sources = sources
        self._events = events
        self._file_store = file_store
        self._vision = vision
        self._now_ms_fn = now_ms
        self._enqueue_source = enqueue_source
        self._draft_tasks: dict[tuple[str, str], asyncio.Task[ImageDraft]] = {}
        self._vision_slots = asyncio.Semaphore(2)
        self._image_draft_ready_hook: ImageDraftReadyHook | None = None

    def tracks(self, case_id: str, draft_id: str) -> bool:
        return (case_id, draft_id) in self._draft_tasks

    def is_orphaned(self, case_id: str, draft_id: str, status: str) -> bool:
        # One API process owns each live namespace, and startup schedules recovery before serving.
        return status == "transcribing" and not self.tracks(case_id, draft_id)

    def tasks(self) -> list[asyncio.Task[ImageDraft]]:
        return list(self._draft_tasks.values())

    def clear(self) -> None:
        self._draft_tasks.clear()

    def set_image_draft_ready_hook(self, hook: ImageDraftReadyHook | None) -> None:
        self._image_draft_ready_hook = hook

    async def _notify_image_draft_ready(self, case_id: str, draft_id: str) -> None:
        if self._image_draft_ready_hook is not None:
            try:
                await self._image_draft_ready_hook(case_id, draft_id)
            except Exception:
                logger.exception("Image draft ready hook failed for draft %s", draft_id)

    async def wait_for_draft(self, draft_id: str) -> None:
        """Wait for a background image-draft transcription task (if running) to complete."""
        tasks = [
            task for (_, did), task in self._draft_tasks.items() if did == draft_id
        ]
        if tasks:
            await asyncio.gather(*tasks)

    async def create_image_draft(
        self,
        case_id: str,
        files: Sequence[tuple[str, bytes, str | None]],
        *,
        run_in_background: bool = True,
        draft_id: str | None = None,
    ) -> CreateImageDraftResponse:
        """Validate/store 1-10 sanitized images, persist ``IG_ImageDraft``, and start vision."""
        group_id, _ = await self._cases.require(case_id)
        if draft_id is None:
            draft_id = f"draft-{uuid4().hex[:12]}"
        created_paths: list[Path] = []
        images: list[dict[str, Any]] = []
        existing = None
        async with self._cases.lock(case_id):
            try:
                prior = await self._store.get_image_draft(
                    group_id=group_id, draft_id=draft_id
                )
                if prior is None:
                    await self._store.require_fresh_request(group_id, "draft", draft_id)
                    images = await write_registration_files(
                        partial(
                            self._save_draft_images,
                            case_id,
                            draft_id,
                            files,
                            created_paths,
                        )
                    )
                async with self._cases.transaction(case_id, group_id):
                    await self._store.require_fresh_request(group_id, "draft", draft_id)
                    existing = await self._store.get_image_draft(
                        group_id=group_id, draft_id=draft_id
                    )
                    if existing is None:
                        if not images:
                            raise not_found(f"Image draft '{draft_id}' not found")
                        await self._store.upsert_image_draft(
                            group_id=group_id,
                            draft_id=draft_id,
                            case_id=case_id,
                            status="transcribing",
                            expires_at_ts=self._now_ms_fn() + DRAFT_TTL_MS,
                            images=images,
                        )
                    elif existing.get("case_id") != case_id:
                        raise not_found(f"Image draft '{draft_id}' not found")
                if existing is not None and created_paths:
                    await asyncio.to_thread(
                        self._sources.discard_unregistered_draft_files,
                        created_paths,
                        existing,
                    )
            except (Exception, asyncio.CancelledError) as error:
                if not created_paths:
                    raise
                existing = await self._sources.reconcile_file_registration(
                    case_id,
                    group_id,
                    created_paths,
                    partial(
                        self._store.get_image_draft,
                        group_id=group_id,
                        draft_id=draft_id,
                    ),
                    is_draft=True,
                )
                if (
                    isinstance(error, asyncio.CancelledError)
                    or existing is None
                    or existing.get("case_id") != case_id
                    or [im["image_id"] for im in existing["images"]]
                    != [im["image_id"] for im in images]
                ):
                    raise
            if existing is not None and (
                existing["status"] != "transcribing"
                or self._now_ms_fn() > existing["expires_at_ts"]
                or (case_id, draft_id) in self._draft_tasks
            ):
                return CreateImageDraftResponse(draft_id=draft_id)
            task = self.schedule_transcription(case_id, draft_id)
        if not run_in_background:
            await task
        return CreateImageDraftResponse(draft_id=draft_id)

    def schedule_transcription(
        self, case_id: str, draft_id: str, *, restarted: bool = False
    ) -> asyncio.Task[ImageDraft]:
        key = (case_id, draft_id)
        task = asyncio.create_task(
            self._start_image_transcription(case_id, draft_id, restarted=restarted),
            name=f"intake-draft-{draft_id}",
        )
        self._draft_tasks[key] = task

        def untrack(done: asyncio.Task[ImageDraft]) -> None:
            if self._draft_tasks.get(key) is done:
                del self._draft_tasks[key]
            if not done.cancelled():
                done.exception()  # The runner logs failures even when no request awaits it.

        task.add_done_callback(untrack)
        return task

    async def _start_image_transcription(
        self, case_id: str, draft_id: str, *, restarted: bool
    ) -> ImageDraft:
        try:
            await self._events.draft_progress(case_id, draft_id, "transcribing")
            async with self._vision_slots:
                result = await self._transcribe_image_draft(
                    case_id, draft_id, restarted=restarted
                )
            if result.status == "awaiting_review":
                await self._notify_image_draft_ready(case_id, draft_id)
            return result
        except Exception:
            logger.exception(
                "Image draft transcription did not settle for %s", draft_id
            )
            key = (case_id, draft_id)
            if self._draft_tasks.get(key) is asyncio.current_task():
                del self._draft_tasks[key]
                await self._events.draft_progress(case_id, draft_id, "failed")
            raise

    def _save_draft_images(
        self,
        case_id: str,
        draft_id: str,
        files: Sequence[tuple[str, bytes, str | None]],
        created_paths: list[Path],
    ) -> list[dict[str, Any]]:
        if not files or len(files) > MAX_IMAGES_PER_DRAFT:
            raise AppError(
                422,
                "invalid_state",
                (
                    f"Image draft requires 1 to {MAX_IMAGES_PER_DRAFT} images (got {len(files)}) / "
                    f"图片草稿需要 1 至 {MAX_IMAGES_PER_DRAFT} 张图片（当前 {len(files)} 张）"
                ),
                details={"count": len(files), "max_images": MAX_IMAGES_PER_DRAFT},
            )

        total_bytes = sum(len(data) for _, data, _ in files)
        if total_bytes > MAX_IMAGE_BYTES:
            raise AppError(
                422,
                "invalid_state",
                (
                    f"Total draft image size exceeds {MAX_IMAGE_BYTES // (1024 * 1024)} MB / "
                    f"草稿图片总大小超过 {MAX_IMAGE_BYTES // (1024 * 1024)} MB 上限"
                ),
                details={"max_bytes": MAX_IMAGE_BYTES, "actual_bytes": total_bytes},
            )

        # Validate the entire batch before writing any files.
        for filename, data, declared_mime in files:
            validate_image_bytes(data, declared_mime=declared_mime, filename=filename)

        image_entries: list[dict[str, Any]] = []
        for idx, (filename, data, declared_mime) in enumerate(files):
            image_id = f"{draft_id}-img-{idx}"
            try:
                self._file_store.save_image(
                    case_id,
                    image_id,
                    data,
                    declared_mime=declared_mime,
                    filename=filename,
                    created_paths=created_paths,
                )
            except FileExistsError:
                # A live retry must leave an earlier attempt's files under its ownership.
                image_id = f"img-{uuid4().hex}"
                self._file_store.save_image(
                    case_id,
                    image_id,
                    data,
                    declared_mime=declared_mime,
                    filename=filename,
                    created_paths=created_paths,
                )
            image_entries.append(
                {
                    "image_id": image_id,
                    "original_text": "",
                    "description_zh": "",
                    "detected_dates": [],
                    "error": None,
                }
            )
        return image_entries

    @staticmethod
    def _failed_or_empty_images(images: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [
            img
            for img in images
            if img.get("error") is not None
            or (
                not str(img.get("original_text") or "").strip()
                and not str(img.get("description_zh") or "").strip()
            )
        ]

    async def transcribe_image_draft(
        self, case_id: str, draft_id: str, *, restarted: bool = False
    ) -> ImageDraft:
        """Run transcription through the same task registry as background intake [F1]."""
        async with self._cases.lock(case_id):
            task = self._draft_tasks.get((case_id, draft_id))
            if task is None:
                task = self.schedule_transcription(
                    case_id, draft_id, restarted=restarted
                )
        return await asyncio.shield(task)

    async def _transcribe_image_draft(
        self, case_id: str, draft_id: str, *, restarted: bool
    ) -> ImageDraft:
        group_id = self._cases.group_id(case_id)
        for attempt in range(3):
            try:
                draft = await self._store.get_image_draft(
                    group_id=group_id, draft_id=draft_id
                )
                break
            except (DriverError, Neo4jError) as exc:
                if attempt == 2 or not exc.is_retryable():
                    raise
                await asyncio.sleep(0.1 * 2**attempt)
        if draft is None or draft.get("case_id") != case_id:
            raise not_found(f"Image draft '{draft_id}' not found")
        if draft.get("confirmed_source_id"):
            return project_draft(draft)
        if draft["expires_at_ts"] < self._now_ms_fn():
            return project_draft({**draft, "status": "expired"})

        existing_images: list[dict[str, Any]] = [
            dict(img) for img in draft.get("images", [])
        ]
        # Per 04-sources-and-tiers.md: only images without successful transcription (or with error) run.
        target_images = self._failed_or_empty_images(existing_images)
        if not target_images:
            if draft["status"] != "awaiting_review":
                return await self._finish_draft_transcription(
                    case_id, draft_id, "awaiting_review"
                )
            return project_draft(draft)

        owner_id = None
        if self._cases.settings.auth_required:
            _, case = await self._cases.require(case_id)
            owner_id = case.get("owner_id")
        with bill_provider_to(owner_id):
            final_status = await self._vision.transcribe(
                case_id, draft_id, existing_images, target_images, restarted=restarted
            )
        return await self._finish_draft_transcription(
            case_id, draft_id, final_status, existing_images
        )

    async def _finish_draft_transcription(
        self,
        case_id: str,
        draft_id: str,
        status: DraftStatus,
        images: list[dict[str, Any]] | None = None,
    ) -> ImageDraft:
        group_id = self._cases.group_id(case_id)
        for attempt in range(3):
            try:
                async with (
                    self._cases.lock(case_id),
                    self._cases.transaction(case_id, group_id),
                ):
                    latest = await self._store.get_image_draft(
                        group_id=group_id, draft_id=draft_id
                    )
                    if latest is None or latest.get("case_id") != case_id:
                        raise not_found()
                    if latest.get("confirmed_source_id"):
                        return project_draft(latest)
                    if latest["expires_at_ts"] < self._now_ms_fn():
                        return project_draft({**latest, "status": "expired"})
                    updated = await self._store.upsert_image_draft(
                        group_id=group_id,
                        draft_id=draft_id,
                        case_id=case_id,
                        status=status,
                        expires_at_ts=latest["expires_at_ts"],
                        images=latest["images"] if images is None else images,
                        reviewed_text=latest.get("reviewed_text"),
                        confirmed_source_id=None,
                    )
                await self._events.draft_progress(case_id, draft_id, status)
                return project_draft(updated)
            except (DriverError, Neo4jError) as exc:
                if attempt == 2 or not exc.is_retryable():
                    raise
                await asyncio.sleep(0.1 * 2**attempt)
        raise AssertionError("Draft settlement attempts exhausted")

    async def retry_image_draft(
        self, case_id: str, draft_id: str, *, standalone_only: bool = False
    ) -> ImageDraft:
        """Retry vision transcription for only failed or un-transcribed images in a draft."""
        group_id, _ = await self._cases.require(case_id)
        async with self._cases.lock(case_id):
            async with self._cases.transaction(case_id, group_id):
                draft = await self._confirmation_draft(group_id, case_id, draft_id)
                if standalone_only and (
                    link := await self._store.import_item_for_draft(group_id, draft_id)
                ):
                    raise invalid_state(
                        "Retry a batch draft through its import item", link
                    )
                if draft.get("confirmed_source_id"):
                    raise invalid_state("Image draft has already been confirmed")
                self._require_unexpired(draft)
                if draft["status"] == "uploading" or self.tracks(case_id, draft_id):
                    raise invalid_state(
                        "Image draft is already transcribing", {"reason": "source_busy"}
                    )

                existing_images = draft["images"]
                if not existing_images:
                    raise invalid_state(
                        "No original images to retry",
                        {"reason": "source_content_unavailable"},
                    )
                needs_retry = bool(self._failed_or_empty_images(existing_images))
                if not needs_retry and draft["status"] == "awaiting_review":
                    return project_draft(draft)

                status = "transcribing" if needs_retry else "awaiting_review"
                updated = await self._store.upsert_image_draft(
                    group_id=group_id,
                    draft_id=draft_id,
                    case_id=case_id,
                    status=status,
                    expires_at_ts=int(draft["expires_at_ts"]),
                    images=existing_images,
                    reviewed_text=draft.get("reviewed_text"),
                )
            transcription = (
                self.schedule_transcription(case_id, draft_id) if needs_retry else None
            )

        if transcription is not None:
            return await asyncio.shield(transcription)
        await self._events.draft_progress(case_id, draft_id, status)
        await self._notify_image_draft_ready(case_id, draft_id)
        return project_draft(updated)

    async def get_image_draft(self, case_id: str, draft_id: str) -> ImageDraft:
        """Fetch an image draft belonging to ``case_id``."""
        group_id, _ = await self._cases.require(case_id)
        async with self._cases.lock(case_id):
            draft = await self._confirmation_draft(group_id, case_id, draft_id)
            if (
                not draft.get("confirmed_source_id")
                and draft["expires_at_ts"] < self._now_ms_fn()
            ):
                return project_draft({**draft, "status": "expired"})
            return self._project_draft(case_id, draft)

    async def list_image_drafts(self, case_id: str) -> list[ImageDraft]:
        """List live image drafts belonging to ``case_id``."""
        group_id, _ = await self._cases.require(case_id)
        async with self._cases.lock(case_id):
            rows = await self._store.list_image_drafts(group_id=group_id)
            now = self._now_ms_fn()
            return [
                self._project_draft(case_id, row)
                for row in rows
                if row.get("case_id") == case_id
                and (row.get("confirmed_source_id") or row["expires_at_ts"] >= now)
            ]

    def _project_draft(self, case_id: str, row: dict[str, Any]) -> ImageDraft:
        draft = project_draft(row)
        if not row.get("confirmed_source_id") and self.is_orphaned(
            case_id, draft.id, row["status"]
        ):
            return draft.model_copy(update={"status": "failed"})
        return draft

    async def update_image_draft(
        self,
        case_id: str,
        draft_id: str,
        req: UpdateImageDraftRequest | str,
    ) -> ImageDraft:
        """Save analyst ``reviewed_text`` on an image draft without re-running vision."""
        group_id, _ = await self._cases.require(case_id)
        reviewed_text = (
            req.reviewed_text if isinstance(req, UpdateImageDraftRequest) else req
        )
        async with (
            self._cases.lock(case_id),
            self._cases.transaction(case_id, group_id),
        ):
            draft = await self._confirmation_draft(group_id, case_id, draft_id)
            if draft.get("confirmed_source_id"):
                raise invalid_state("Image draft has already been confirmed")
            self._require_unexpired(draft)
            if isinstance(req, UpdateImageDraftRequest):
                _check_image_review_version(draft, req.expected_review_version)

            updated = await self._store.upsert_image_draft(
                group_id=group_id,
                draft_id=draft_id,
                case_id=case_id,
                status=draft["status"],
                expires_at_ts=int(draft["expires_at_ts"]),
                images=draft.get("images", []),
                reviewed_text=reviewed_text,
                confirmed_source_id=draft.get("confirmed_source_id"),
            )
            return self._project_draft(case_id, updated)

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
        """Commit the confirmed draft and its source as one case mutation [F1]."""
        async with self._cases.lock(case_id):
            group_id, case_doc = await self._cases.require(case_id)
            draft = await self._confirmation_draft(group_id, case_id, draft_id)

            async def register(
                source_props: dict[str, Any] | None = None,
                chunks: list[dict[str, Any]] | None = None,
                persist_files: Callable[[], str] | None = None,
            ) -> dict[str, Any]:
                duplicate = None
                requeue = False
                async with self._cases.transaction(case_id, group_id):
                    current = await self._confirmation_draft(
                        group_id, case_id, draft_id
                    )
                    source = await self._confirmation_receipt(
                        group_id, current, req, idempotency_key, automatic
                    )
                    if source is not None:
                        requeue = current.get("confirmed_source_id") == source["id"]
                        if not requeue and self._belongs_to_draft(source, current):
                            await self._link_confirmation(
                                case_id,
                                group_id,
                                current,
                                source,
                                req,
                                automatic=automatic,
                                replay=True,
                            )
                            requeue = True
                    else:
                        if (
                            source_props is None
                            or chunks is None
                            or persist_files is None
                        ):
                            raise not_found()
                        if any(
                            current.get(field) != draft.get(field)
                            for field in ("status", "images", "reviewed_text")
                        ):
                            raise invalid_state(
                                "Image draft changed since it was reviewed",
                                details={"reason": "image_draft_changed"},
                            )
                        self._require_unexpired(current)
                        try:
                            if check_duplicate is not None:
                                await check_duplicate()
                            source = await self._store.create_source_with_chunks(
                                group_id=group_id,
                                source_props=source_props,
                                chunks=chunks,
                                persist_files=persist_files,
                            )
                        except AppError as exc:
                            if exc.code != "duplicate_source":
                                raise
                            duplicate = exc
                        else:
                            await self._link_confirmation(
                                case_id,
                                group_id,
                                current,
                                source,
                                req,
                                automatic=automatic,
                                replay=False,
                            )
                if duplicate is not None:
                    # Commit a duplicate import receipt without creating a new source.
                    raise duplicate
                if requeue and source["status"] == "queued":
                    await self._enqueue_source(case_id, source["id"])
                return source

            if await self._confirmation_receipt(
                group_id, draft, req, idempotency_key, automatic
            ):
                source = await register()
            else:
                _check_image_review_version(draft, req.expected_review_version)
                source = await self._create_image_source(
                    case_id,
                    group_id,
                    case_doc,
                    draft,
                    req,
                    idempotency_key,
                    automatic=automatic,
                    register=register,
                )
            return CreateSourceResponse(source_id=source["id"])

    async def _confirmation_draft(
        self, group_id: str, case_id: str, draft_id: str
    ) -> dict[str, Any]:
        draft = await self._store.get_image_draft(group_id=group_id, draft_id=draft_id)
        if draft is None or draft.get("case_id") != case_id:
            raise not_found(f"Image draft '{draft_id}' not found")
        return draft

    @staticmethod
    def _belongs_to_draft(source: dict[str, Any], draft: dict[str, Any]) -> bool:
        image_ids = [img["image_id"] for img in draft["images"]]
        return (
            source["kind"] == "image"
            and not source.get("replaces_source_id")
            and source.get("draft_id") in (None, draft["id"])
            and bool(image_ids)
            and source.get("image_ids") == image_ids
        )

    async def _confirmation_receipt(
        self,
        group_id: str,
        draft: dict[str, Any],
        req: ConfirmImageDraftRequest,
        key: str | None,
        automatic: bool,
    ) -> dict[str, Any] | None:
        source = await self._sources.find_by_key(group_id, key)
        if confirmed_id := draft.get("confirmed_source_id"):
            if source is not None and source["id"] != confirmed_id:
                raise invalid_state("Idempotency key belongs to another source")
            if source is None:
                _check_image_review_version(draft, req.expected_review_version)
                source = await self._store.get_source(
                    group_id=group_id, source_id=confirmed_id
                )
                if source is None:
                    raise not_found()
        if source is not None and (
            source.get("case_id") != draft["case_id"]
            or source.get("kind") != "image"
            or (automatic and not self._belongs_to_draft(source, draft))
        ):
            raise invalid_state("Idempotency key belongs to another source")
        # Older clients could recreate the draft before replaying the same image key.
        # Return that receipt without linking or queuing the unrelated draft.
        return source

    def _require_unexpired(self, draft: dict[str, Any]) -> None:
        if self._now_ms_fn() > int(draft["expires_at_ts"]):
            raise invalid_state("Image draft has expired", {"reason": "draft_expired"})

    async def _link_confirmation(
        self,
        case_id: str,
        group_id: str,
        draft: dict[str, Any],
        source: dict[str, Any],
        req: ConfirmImageDraftRequest,
        *,
        automatic: bool,
        replay: bool,
    ) -> None:
        if req.skip_review or source.get("transcription_origin") == "machine":
            await self._record_skip_review(
                case_id, group_id, draft, source, automatic=automatic, replay=replay
            )
        await self._store.link_image_draft(group_id, case_id, draft["id"], source["id"])

    async def _create_image_source(
        self,
        case_id: str,
        group_id: str,
        case_doc: dict[str, Any],
        draft: dict[str, Any],
        req: ConfirmImageDraftRequest,
        idempotency_key: str | None,
        *,
        automatic: bool,
        register: RegisterSource,
    ) -> dict[str, Any]:
        self._require_unexpired(draft)
        if draft.get("status") != "awaiting_review":
            raise invalid_state(
                f"Image draft cannot be confirmed in status '{draft.get('status')}'"
            )

        reviewed = draft.get("reviewed_text")
        if automatic and (
            not req.skip_review or self._failed_or_empty_images(draft["images"])
        ):
            raise invalid_state(
                "Automatic confirmation requires successful transcription and skip_review"
            )
        has_reviewed = (
            not automatic and isinstance(reviewed, str) and bool(reviewed.strip())
        )
        if not has_reviewed and not req.skip_review:
            raise invalid_state(
                "Image draft must be reviewed or explicitly confirm with skip_review=True"
            )

        template = get_template(GENERAL_TEMPLATE_ID)

        raw_text = str(reviewed) if has_reviewed else format_draft_text(draft["images"])
        transcription_origin: TranscriptionOrigin = (
            "reviewed" if has_reviewed else "machine"
        )

        normalized_text = normalize_text(raw_text)
        content_hash = compute_sha256_text(normalized_text)
        image_ids = [str(img["image_id"]) for img in draft.get("images", [])]
        return await self._sources.persist(
            case_id=case_id,
            group_id=group_id,
            case_doc=case_doc,
            template=template,
            kind="image",
            title=req.title,
            source_type=req.source_type,
            tier=req.reliability_tier,
            speaker=req.speaker,
            synthetic=req.synthetic,
            reference_time_ts=req.reference_time_ts,
            exif_capture_time=req.exif_capture_time,
            url=req.url,
            normalized_text=normalized_text,
            content_hash=content_hash,
            idempotency_key=idempotency_key,
            image_ids=image_ids,
            notes=req.notes,
            transcription_origin=transcription_origin,
            draft_id=draft["id"],
            register_source=register,
        )

    async def _record_skip_review(
        self,
        case_id: str,
        group_id: str,
        draft: dict[str, Any],
        source: dict[str, Any],
        *,
        automatic: bool,
        replay: bool,
    ) -> None:
        draft_id, source_id = draft["id"], source["id"]
        if replay:
            # Preserve an already-written decision, including older timestamp-based IDs.
            decisions = await self._store.list_decisions(
                group_id=group_id,
                object_type="image_draft",
                object_id=draft_id,
                action="image_draft_skip_review",
            )
            if any(d["inputs"].get("source_id") == source_id for d in decisions):
                return
        origin = source["transcription_origin"]
        await self._store.upsert_decision(
            group_id=group_id,
            decision_id=f"dec:draft-confirm:{draft_id}:{source_id}",
            case_id=case_id,
            object_type="image_draft",
            object_id=draft_id,
            action="image_draft_skip_review",
            actor="policy" if automatic else "analyst",
            inputs={
                "draft_id": draft_id,
                "source_id": source_id,
                "skip_review": True,
                **({"automatic": True} if automatic else {}),
            },
            before={"reviewed_text": draft.get("reviewed_text")},
            after={"confirmed_source_id": source_id, "transcription_origin": origin},
            created_at_ts=source["created_at_ts"],
        )

    async def get_image_bytes(self, case_id: str, image_id: str) -> tuple[bytes, str]:
        """Verify case scope and return ``(image_bytes, mime_type)`` from local storage."""
        async with self._cases.lock(case_id):
            group, _ = await self._cases.require(case_id)
            live = await self._store.image_is_referenced(
                group, image_id, self._now_ms_fn()
            )
            if not live:
                raise not_found()
            return await asyncio.to_thread(
                self._file_store.read_image, case_id, image_id
            )
