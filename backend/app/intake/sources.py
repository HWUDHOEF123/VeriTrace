"""Build and register durable sources with their chunks and files [F1]."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from errno import ENOENT, ENOTEMPTY
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar
from uuid import uuid4

from app.errors import AppError, duplicate_source, invalid_state, not_found
from app.intake.events import ACTIVE_SOURCE_STATUSES, IntakeEvents
from app.intake.files import ATOMIC_IMAGE_SOURCE_PREFIX, LocalFileStore
from app.intake.job import SourceJob
from app.intake.projection import project_source
from app.intake.text import Chunk, PDFSourceWarning, chunk_text
from app.intake.worker import CaseWorkerPool
from app.templates import TemplateConfig
from app.v2_schemas import ReliabilityTier as Tier
from app.v2_schemas import SourceV2, TranscriptionOrigin

if TYPE_CHECKING:
    from app.intake.ports import Clock, IntakeCases

logger = logging.getLogger(__name__)

PROMPT_VERSION = "2.0.0"

RegisterSource = Callable[
    [dict[str, Any], list[dict[str, Any]], Callable[[], str]], Awaitable[dict[str, Any]]
]
_T = TypeVar("_T")


async def write_registration_files(write: Callable[[], _T]) -> _T:
    """Wait out cancellation before the caller reconciles the paths we wrote."""
    task = asyncio.create_task(asyncio.to_thread(write))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        finished = asyncio.gather(task, return_exceptions=True)
        while not finished.done():
            try:
                await asyncio.shield(finished)
            except asyncio.CancelledError:
                continue
        raise


class SourceFactory:
    @staticmethod
    def build(
        *,
        source_id: str,
        case_id: str,
        case_doc: dict[str, Any],
        template: TemplateConfig,
        kind: str,
        title: str | None,
        source_type: str | None,
        tier: Tier | None,
        speaker: str | None,
        synthetic: bool,
        reference_time_ts: int | None,
        url: str | None,
        normalized_text: str,
        content_hash: str,
        idempotency_key: str | None,
        image_ids: list[str] | None,
        notes: str | None,
        exif_capture_time: str | None,
        reference_time_reason: str | None,
        filename: str | None,
        draft_id: str | None,
        transcription_origin: TranscriptionOrigin | None,
        chunks: list[Chunk],
        brief_version: int,
        now_ms: int,
        created_at_ms: int,
        model: str,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        thinking_cfg = (case_doc.get("settings") or {}).get("thinking") or {}
        pinned_extraction = str(thinking_cfg.get("extraction", "off"))
        pinned_classification = str(thinking_cfg.get("classification", "off"))
        title = (title or "").strip()
        title_origin = "manual"
        if not title:
            if filename and kind == "document":
                title = Path(filename).stem
            else:
                title = next(
                    (
                        line.strip()
                        for line in normalized_text.splitlines()
                        if line.strip()
                    ),
                    "",
                )
            title = title.strip()[:24] or "未命名笔记"
            title_origin = "pending" if kind == "note" else "fallback"

        source_props: dict[str, Any] = {
            "id": source_id,
            "case_id": case_id,
            "lineage_id": source_id,
            "kind": kind,
            "title": title,
            "title_origin": title_origin,
            "filename": filename,
            "draft_id": draft_id,
            "source_type": source_type if source_type is not None else kind,
            "tier": tier if tier is not None else 3,
            "tier_origin": "manual" if tier is not None else "pending",
            "speaker": speaker,
            "synthetic": synthetic,
            "reference_time_ts": now_ms
            if reference_time_ts is None
            else reference_time_ts,
            "reference_time_origin": (
                "pending"
                if reference_time_ts is None
                else "automatic"
                if reference_time_reason is not None
                else "manual"
            ),
            "reference_time_reason": reference_time_reason,
            "exif_capture_time": exif_capture_time,
            "url": url,
            "status": "queued",
            "current_chunk": 0,
            "chunk_count": len(chunks),
            "error": None,
            "content_hash": content_hash,
            "image_ids": image_ids,
            "brief_version": brief_version,
            "idempotency_key": idempotency_key,
            "pinned_template_version": str(template.version),
            "pinned_template_id": template.id,
            "pinned_thinking_extraction": pinned_extraction,
            "pinned_known_aliases_json": json.dumps(
                (case_doc.get("settings") or {}).get("known_aliases", [])
            ),
            "pinned_thinking_classification": pinned_classification,
            "notes": notes,
            "transcription_origin": transcription_origin,
            "updated_at_ts": now_ms,
            "created_at_ts": created_at_ms,
        }
        if image_ids and len(image_ids) > 1:
            markers = {
                f"[图片 {index} ({image_id})]": image_id
                for index, image_id in enumerate(image_ids, start=1)
            }
            page_starts, offset = [], 0
            for line in normalized_text.splitlines(keepends=True):
                if (image_id := markers.get(line.rstrip("\n"))) is not None:
                    page_starts.append((offset, image_id))
                offset += len(line)
            if page_starts:
                source_props["image_page_starts_json"] = json.dumps(page_starts)
        chunk_docs: list[dict[str, Any]] = []
        for ch in chunks:
            episode_name = f"{source_id}:{ch.index}"
            chunk_docs.append(
                {
                    "id": episode_name,
                    "source_id": source_id,
                    "chunk_index": ch.index,
                    "start": ch.char_start,
                    "end": ch.char_end,
                    "text": ch.text,
                    "episode_name": episode_name,
                    "status": "pending",
                    "model": model,
                    "prompt_version": PROMPT_VERSION,
                    "template_version": str(template.version),
                    "thinking_extraction": pinned_extraction,
                    "thinking_classification": pinned_classification,
                    "error": None,
                    "updated_at_ts": now_ms,
                }
            )

        return source_props, chunk_docs


class SourceRegistrar:
    def __init__(
        self,
        cases: IntakeCases,
        file_store: LocalFileStore,
        events: IntakeEvents,
        workers: CaseWorkerPool,
        job: SourceJob,
        now_ms: Clock,
        enqueue_source: Callable[[str, str], Awaitable[None]],
    ) -> None:
        self._cases = cases
        self._store = cases.store
        self._file_store = file_store
        self._events = events
        self._workers = workers
        self._job = job
        self._now_ms_fn = now_ms
        self._enqueue_source = enqueue_source
        self._last_source_created_at: dict[str, int] = {}

    def restore_creation_order(
        self, case_id: str, sources: list[dict[str, Any]]
    ) -> None:
        if sources:
            self._last_source_created_at[case_id] = max(
                self._last_source_created_at.get(case_id, -1),
                max(int(src.get("created_at_ts") or 0) for src in sources),
            )

    async def read_sources_for_recovery(
        self, case_id: str, group_id: str
    ) -> list[dict[str, Any]]:
        try:
            candidates = (
                await asyncio.to_thread(
                    self._file_store.prepared_image_source_ids, case_id
                )
                if self._file_store is not None
                else set()
            )
        except (AppError, OSError, ValueError):
            logger.warning(
                "Could not list prepared source files for %s", case_id, exc_info=True
            )
            candidates = set()
        if not candidates:
            return await self._store.list_sources(group_id=group_id)

        # Discovery may run alongside writers. Only this locked read authorizes removal.
        async with self._cases.transaction(case_id, group_id):
            sources = await self._store.list_sources(group_id=group_id)
            for source_id in candidates.difference(source["id"] for source in sources):
                try:
                    self._file_store.remove_prepared_image_source(case_id, source_id)
                except (AppError, OSError, ValueError):
                    logger.warning(
                        "Could not clean prepared source %s in case %s",
                        source_id,
                        case_id,
                        exc_info=True,
                    )
        return sources

    async def find_by_key(
        self, group_id: str, key: str | None
    ) -> dict[str, Any] | None:
        if key:
            return await self._store.find_source_by_idempotency_key(
                group_id=group_id, idempotency_key=key
            )
        return None

    async def require_unique_content(
        self, group_id: str, content_hash: str, key: str | None
    ) -> None:
        existing = await self._store.find_source_by_content_hash(
            group_id=group_id, content_hash=content_hash
        )
        if existing is not None:
            await self._reject_duplicate(group_id, existing, key)

    async def _reject_duplicate(
        self, group_id: str, existing: dict, key: str | None
    ) -> None:
        if key:
            await self._store.record_duplicate_key(group_id, existing["id"], key)
        raise duplicate_source(str(existing["id"]))

    async def persist(
        self,
        *,
        case_id: str,
        group_id: str,
        case_doc: dict[str, Any],
        template: TemplateConfig,
        kind: str,
        title: str | None,
        source_type: str | None,
        tier: Tier | None,
        speaker: str | None,
        synthetic: bool,
        reference_time_ts: int | None,
        url: str | None,
        normalized_text: str,
        content_hash: str,
        idempotency_key: str | None,
        image_ids: list[str] | None,
        notes: str | None,
        exif_capture_time: str | None = None,
        reference_time_reason: str | None = None,
        filename: str | None = None,
        draft_id: str | None = None,
        raw_bytes: tuple[bytes, str] | None = None,
        transcription_origin: TranscriptionOrigin | None = None,
        warnings: list[PDFSourceWarning] | None = None,
        text_encoding: str | None = None,
        replacement_fields: dict[str, Any] | None = None,
        register_source: RegisterSource | None = None,
    ) -> dict[str, Any]:
        prefix = ATOMIC_IMAGE_SOURCE_PREFIX if register_source else "src-"
        source_id = f"{prefix}{uuid4().hex[:12]}"
        chunks: list[Chunk] = chunk_text(normalized_text)
        latest_brief = await self._store.get_latest_brief(
            group_id=group_id, case_id=case_id
        )
        brief_version = int(latest_brief["version"]) if latest_brief is not None else 0

        now_ms = self._now_ms_fn()
        # Same-millisecond submissions must also retain FIFO order after a restart.
        created_at_ms = max(now_ms, self._last_source_created_at.get(case_id, -1) + 1)
        self._last_source_created_at[case_id] = created_at_ms

        source_props, chunk_docs = SourceFactory.build(
            source_id=source_id,
            case_id=case_id,
            case_doc=case_doc,
            template=template,
            kind=kind,
            title=title,
            source_type=source_type,
            tier=tier,
            speaker=speaker,
            synthetic=synthetic,
            reference_time_ts=reference_time_ts,
            url=url,
            normalized_text=normalized_text,
            content_hash=content_hash,
            idempotency_key=idempotency_key,
            image_ids=image_ids,
            notes=notes,
            exif_capture_time=exif_capture_time,
            reference_time_reason=reference_time_reason,
            filename=filename,
            draft_id=draft_id,
            transcription_origin=transcription_origin,
            chunks=chunks,
            brief_version=brief_version,
            now_ms=now_ms,
            created_at_ms=created_at_ms,
            model=self._cases.settings.llm_model,
        )
        if warnings:
            # Neo4j properties cannot store lists of maps.
            source_props["warnings"] = json.dumps(warnings)
        if text_encoding is not None:
            source_props["text_encoding"] = text_encoding
        if replacement_fields is not None:
            source_props.update(replacement_fields)

        created_paths: list[Path] = []
        normalized_path = None

        def persist_files() -> str:
            nonlocal normalized_path
            normalized_path = self._file_store.save_normalized_text(
                case_id, source_id, normalized_text, created_paths=created_paths
            )
            if raw_bytes is not None:
                self._file_store.save_raw_document(
                    case_id,
                    source_id,
                    raw_bytes[0],
                    raw_bytes[1],
                    created_paths=created_paths,
                )
            return str(normalized_path)

        try:
            if register_source is not None:
                src = await register_source(source_props, chunk_docs, persist_files)
            else:
                path = await write_registration_files(persist_files)
                src = await self._store.create_source_with_chunks(
                    group_id=group_id,
                    source_props=source_props,
                    chunks=chunk_docs,
                    persist_files=lambda: path,
                )
        except (Exception, asyncio.CancelledError) as error:
            if not created_paths:
                raise
            src = await self.reconcile_file_registration(
                case_id,
                group_id,
                created_paths,
                partial(self._store.get_source, group_id=group_id, source_id=source_id),
            )
            if (
                src is None
                or src.get("case_id") != case_id
                or src.get("normalized_text_path") != str(normalized_path)
            ):
                raise
            if isinstance(error, asyncio.CancelledError):
                if src["status"] == "queued":
                    await self._enqueue_source(case_id, source_id)
                raise
        if src["id"] != source_id:
            await asyncio.to_thread(self._discard_registration_files, created_paths)
            return src

        try:
            await self._events.source_progress(case_id, src)
        finally:
            if src["status"] == "queued":
                await self._enqueue_source(case_id, source_id)
        return src

    async def reconcile_file_registration(
        self,
        case_id: str,
        group_id: str,
        created_paths: list[Path],
        read: Callable[[], Awaitable[dict[str, Any] | None]],
        *,
        is_draft: bool = False,
    ) -> dict[str, Any] | None:
        try:
            try:
                # A new lock waits for the original transaction to settle.
                async with self._cases.transaction(case_id, group_id):
                    persisted = await read()
                    if persisted is None:
                        await asyncio.to_thread(
                            self._discard_registration_files, created_paths
                        )
                    elif is_draft:
                        await asyncio.to_thread(
                            self.discard_unregistered_draft_files,
                            created_paths,
                            persisted,
                        )
                    return persisted
            except AppError as exc:
                if exc.code != "not_found" or await read() is not None:
                    raise
                # Case erasure may win before the registration transaction opens.
                await asyncio.to_thread(self._discard_registration_files, created_paths)
                return None
        except Exception:
            logger.warning(
                "Could not reconcile file registration for case %s",
                case_id,
                exc_info=True,
            )
            return None

    @staticmethod
    def _discard_registration_files(paths: list[Path]) -> None:
        source_dirs = set()
        for path in paths:
            path.unlink(missing_ok=True)
            if (
                path.parent.name.startswith("src-")
                and path.parent.parent.name == "sources"
            ):
                source_dirs.add(path.parent)
        for directory in source_dirs:
            try:
                directory.rmdir()
            except OSError as exc:
                if exc.errno not in (ENOENT, ENOTEMPTY):
                    raise

    def discard_unregistered_draft_files(
        self, paths: list[Path], draft: dict[str, Any]
    ) -> None:
        image_ids = {image["image_id"] for image in draft["images"]}
        self._discard_registration_files(
            [path for path in paths if path.stem not in image_ids]
        )

    async def get_source(self, case_id: str, source_id: str) -> SourceV2:
        """Fetch a single source scoped to ``case_id``."""
        group_id, _ = await self._cases.require(case_id)
        src = await self._store.get_source(group_id=group_id, source_id=source_id)
        if src is None or src.get("case_id") != case_id:
            raise not_found(f"Source '{source_id}' not found")
        return self.project_source(src)

    async def list_sources(self, case_id: str) -> list[SourceV2]:
        """List all sources for ``case_id``."""
        group_id, _ = await self._cases.require(case_id)
        rows = await self._store.list_sources(group_id=group_id)
        return [self.project_source(r) for r in rows if r.get("case_id") == case_id]

    def project_source(self, src: dict[str, Any]) -> SourceV2:
        stage = self._events.stages.get(src)
        if stage is None and src["status"] == "queued":
            stage = "queued"
        return project_source(src, stage=stage)

    async def resume_source(self, case_id: str, source_id: str) -> SourceV2:
        """Resume a failed, partial, or orphaned source from its first incomplete chunk [F1]."""
        async with self._cases.lock(case_id):
            return await self._resume_locked(case_id, source_id)

    async def _resume_locked(self, case_id: str, source_id: str) -> SourceV2:
        group_id, _ = await self._cases.require(case_id)
        src = await self._store.get_source(group_id=group_id, source_id=source_id)
        if src is None or src.get("case_id") != case_id:
            raise not_found(f"Source '{source_id}' not found")

        status = src["status"]
        if status in ACTIVE_SOURCE_STATUSES and not self._workers.contains(
            case_id, source_id
        ):
            updated = await self._job.resume_orphaned(case_id, src)
        else:
            updated = await self._store.resume_source_job(
                group_id, source_id, self._now_ms_fn()
            )
        if updated["status"] not in ACTIVE_SOURCE_STATUSES:
            if status in ACTIVE_SOURCE_STATUSES and updated["status"] == "committed":
                return self.project_source(updated)
            raise invalid_state("Source cannot be resumed from its current status")
        if updated["status"] == "queued" and status != "queued":
            if status in ("partial", "failed"):
                self._workers.discard(case_id, source_id)
                self._events.stages.clear(source_id)
            await self._events.source_progress(case_id, updated)
        await self._enqueue_source(case_id, source_id)
        return self.project_source(updated)
