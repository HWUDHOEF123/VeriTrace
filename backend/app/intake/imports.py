"""Durable source import manifests. Intake remains the sole owner of ingestion [F1][M1]."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import PurePosixPath
from typing import Any
from uuid import NAMESPACE_URL, uuid5
from weakref import WeakValueDictionary

from app.config import Settings
from app.errors import AppError, duplicate_source, invalid_state, not_found
from app.intake.events import IntakeEvents
from app.intake.files import MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES
from app.intake.ports import EventSink
from app.intake.service import IntakeService
from app.neo4j_store import Neo4jStore
from app.v2_schemas import (
    ConfirmImageDraftRequest,
    CreateSourceImportRequest,
    CreateSourceResponse,
    SourceImport,
    SourceImportItem,
)

logger = logging.getLogger(__name__)

MAX_IMPORT_BYTES = 200 * 1024 * 1024
MAX_SANITIZED_IMAGE_BYTES = 1536 * 1024
FilePayload = tuple[str, bytes, str | None]


def _stable_id(*parts: str) -> str:
    return uuid5(NAMESPACE_URL, json.dumps(parts, ensure_ascii=False)).hex


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def item_error(reason: str, message: str) -> AppError:
    return AppError(422, "invalid_state", message, {"reason": reason})


def _error_text(exc: AppError) -> str:
    logger.warning("Import item failed: %s", exc.message)
    return str((exc.details or {}).get("reason") or "upload_failed")


def _project(row: dict[str, Any]) -> SourceImportItem:
    item = {
        field: row[field] for field in SourceImportItem.model_fields if field in row
    }
    for field in ("notes", "speaker", "source_id", "draft_id"):
        item.setdefault(field, None)
    item["reliability_tier"] = row.get("tier")
    status, error = "awaiting_upload", item.get("error")
    source = row.get("source_status")
    draft = row.get("draft_status")
    if row.get("duplicate_id"):
        status, error = "duplicate", None
    elif source and draft and not row.get("confirmed_id"):
        status = "failed" if error else "processing"
    elif source:
        status = (
            "processing"
            if source in ("parsing", "extracting", "applying_policy")
            else source
        )
        error = row.get("source_error")
    elif draft:
        errors = row.get("image_errors", [])
        if row["expires"] < _now_ms():
            status, error = "failed", "draft_expired"
        elif draft == "failed":
            status, error = "failed", next(iter(errors), "transcription_failed")
        elif draft == "awaiting_review" and errors:
            status, error = "partial", errors[0]
        elif draft in ("uploading", "transcribing"):
            status, error = "transcribing", None
        elif error:
            status = "failed"
        else:
            status = "awaiting_review" if item["review"] else "processing"
    elif error:
        status = "failed"
    return SourceImportItem.model_validate({**item, "status": status, "error": error})


class SourceImportService:
    def __init__(
        self,
        settings: Settings,
        store: Neo4jStore,
        intake: IntakeService,
        publish: EventSink,
    ) -> None:
        self.settings = settings
        self.store = store
        self.intake = intake
        self._events = IntakeEvents(publish)
        self._locks: WeakValueDictionary[tuple[str, str, str], asyncio.Lock] = (
            WeakValueDictionary()
        )

        self._confirmation_locks: WeakValueDictionary[tuple[str, str], asyncio.Lock] = (
            WeakValueDictionary()
        )

    def _item_lock(self, group: str, import_id: str, item_id: str) -> asyncio.Lock:
        return self._locks.setdefault((group, import_id, item_id), asyncio.Lock())

    async def create(
        self, case_id: str, body: CreateSourceImportRequest, key: str
    ) -> SourceImport:
        if not key.strip():
            raise item_error("missing_idempotency_key", "Idempotency-Key is required")
        group = self.settings.group_id(case_id)
        import_id = _stable_id("manifest", group, key)
        # Missing EXIF must keep pre-upgrade idempotency hashes replayable.
        absent_exif = {
            index: {"exif_capture_time"}
            for index, item in enumerate(body.items)
            if item.exif_capture_time is None
        }
        digest = hashlib.sha256(
            body.model_dump_json(exclude={"items": absent_exif}).encode()
        ).hexdigest()
        items = [
            {
                **item.model_dump(exclude_none=True, exclude={"reliability_tier"}),
                "tier": item.reliability_tier,
                "position": index,
            }
            for index, item in enumerate(body.items)
        ]
        stored = await self.store.create_source_import(
            group, import_id, body.name, _now_ms(), digest, items
        )
        if digest != stored:
            raise invalid_state(
                "Idempotency-Key already belongs to a different manifest",
                {"reason": "manifest_changed"},
            )
        return await self.get(case_id, import_id)

    async def list(self, case_id: str) -> list[SourceImport]:
        return await self._read_receipts(case_id)

    async def get(self, case_id: str, import_id: str) -> SourceImport:
        receipts = await self._read_receipts(case_id, import_id)
        if not receipts:
            raise not_found()
        return receipts[0]

    async def _read_receipts(
        self, case_id: str, import_id: str | None = None
    ) -> list[SourceImport]:
        # Read durable status and check task ownership under the same case lock.
        async with self.intake.case_lock(case_id):
            rows = await self.store.read_source_imports(
                self.settings.group_id(case_id), import_id
            )
            return [
                SourceImport(
                    id=row["id"],
                    name=row["name"],
                    created_at_ts=row["created_at_ts"],
                    items=[
                        _project(self._recoverable_item(case_id, item))
                        for item in row["items"]
                    ],
                )
                for row in rows
            ]

    def _recoverable_item(self, case_id: str, row: dict[str, Any]) -> dict[str, Any]:
        if (
            row.get("draft_id")
            and not row.get("confirmed_id")
            and self.intake.image_draft_is_orphaned(
                case_id, row["draft_id"], row["draft_status"]
            )
        ):
            return {**row, "draft_status": "failed"}
        return row

    async def item(self, group: str, import_id: str, item_id: str) -> dict[str, Any]:
        rows = await self.store.read_source_imports(group, import_id, item_id)
        if not rows:
            raise not_found()
        return rows[0]["items"][0]

    async def record_rejected_request(
        self, case_id: str, import_id: str, item_id: str, exc: AppError
    ) -> None:
        await self.store.reject_import_upload(
            self.settings.group_id(case_id), import_id, item_id, None, _error_text(exc)
        )

    async def _record_error(
        self, group: str, import_id: str, item_id: str, exc: AppError
    ) -> None:
        if exc.code == "duplicate_source":
            await self.store.record_import_outcome(
                group,
                import_id,
                item_id,
                duplicate_id=(exc.details or {})["existing_source_id"],
            )
        else:
            await self.store.record_import_outcome(
                group, import_id, item_id, error=_error_text(exc)
            )

    async def put(
        self, case_id: str, import_id: str, item_id: str, files: list[FilePayload]
    ) -> SourceImport:
        group = self.settings.group_id(case_id)
        async with self._item_lock(group, import_id, item_id):
            item = await self.item(group, import_id, item_id)
            image = item["kind"] == "image"
            if len(files) != len(item["paths"]):
                raise item_error(
                    "file_count_mismatch", "Expected one file for each manifest path"
                )
            size = sum(len(data) for _, data, _ in files)
            if size > (MAX_IMAGE_BYTES if image else MAX_DOCUMENT_BYTES):
                raise item_error("item_too_large", "Upload exceeds the item byte limit")
            if image and any(
                len(data) > MAX_SANITIZED_IMAGE_BYTES for _, data, _ in files
            ):
                raise item_error("image_too_large", "Sanitized image exceeds 1.5 MiB")
            digest = hashlib.sha256()
            for _, data, _ in files:
                digest.update(len(data).to_bytes(8, "big"))
                digest.update(data)
            token = _stable_id("item", group, import_id, item_id)
            source_key, draft_id = f"import:{token}", f"draft-{token}"
            result = await self.store.reserve_import_upload(
                group,
                import_id,
                item_id,
                digest.hexdigest(),
                size,
                MAX_IMPORT_BYTES,
                source_key,
                draft_id if image else None,
            )
            if result == "canceled":
                raise invalid_state(
                    "Import item was canceled", {"reason": "source_canceled"}
                )
            if result == "changed":
                raise invalid_state(
                    "Item already reserved for different bytes",
                    {"reason": "payload_changed"},
                )
            if result == "over_quota":
                raise item_error("import_too_large", "Import exceeds 200 MiB")
            if not (item.get("source_id") or item.get("draft_id")):
                try:
                    if image:
                        await self.intake.create_image_draft(
                            case_id, files, draft_id=draft_id
                        )
                    else:
                        _, data, mime = files[0]
                        await self.intake.create_source_from_upload(
                            case_id,
                            filename=PurePosixPath(item["paths"][0]).name,
                            content=data,
                            content_type=mime,
                            title=item["title"],
                            reference_time_ts=item.get("reference_time_ts"),
                            exif_capture_time=item.get("exif_capture_time"),
                            tier=item.get("tier"),
                            speaker=item.get("speaker"),
                            notes=item.get("notes"),
                            idempotency_key=source_key,
                        )
                except AppError as exc:
                    if exc.status_code == 422:
                        await self.store.reject_import_upload(
                            group,
                            import_id,
                            item_id,
                            digest.hexdigest(),
                            _error_text(exc),
                        )
                    else:
                        await self._record_error(group, import_id, item_id, exc)
                    if exc.code != "duplicate_source":
                        raise
                except Exception as exc:
                    logger.exception("Import upload failed for item %s", item_id)
                    await self.store.record_import_outcome(
                        group, import_id, item_id, error="upload_failed"
                    )
                    raise AppError(
                        500,
                        "internal_error",
                        "Upload processing failed",
                        {"reason": "upload_failed"},
                    ) from exc
        return await self.get(case_id, import_id)

    async def retry(self, case_id: str, import_id: str, item_id: str) -> SourceImport:
        group = self.settings.group_id(case_id)
        async with self._item_lock(group, import_id, item_id):
            async with self.intake.case_lock(case_id):
                row = self._recoverable_item(
                    case_id, await self.item(group, import_id, item_id)
                )
            item = _project(row)
            if item.error == "source_canceled":
                raise invalid_state(
                    "Import item was canceled", {"reason": "source_canceled"}
                )
            if (
                row.get("source_id")
                and row.get("draft_id")
                and not (row.get("confirmed_id") or row.get("duplicate_id"))
            ):
                await self._auto_confirm(case_id, import_id, row)
            elif item.status in ("partial", "failed") and item.source_id:
                await self.intake.resume_source(case_id, item.source_id)
            elif item.source_id:
                return await self.get(case_id, import_id)
            elif item.error == "draft_expired":
                raise invalid_state(
                    "Image draft has expired; submit a new import",
                    {"reason": "draft_expired"},
                )
            elif item.draft_id and (
                row["draft_status"] == "failed" or row["image_errors"]
            ):
                await self.store.record_import_outcome(group, import_id, item_id)
                await self.intake.retry_image_draft(case_id, item.draft_id)
            elif (
                item.draft_id
                and row["draft_status"] == "awaiting_review"
                and not item.review
            ):
                await self._auto_confirm(case_id, import_id, row)
            elif not item.source_id and not item.draft_id:
                # The manifest survived, but intake has no durable bytes to retry.
                await self.store.record_import_outcome(group, import_id, item_id)
        return await self.get(case_id, import_id)

    async def _record_confirmation_error(
        self, case_id: str, import_id: str, row: dict[str, Any], exc: AppError
    ) -> None:
        await self._record_error(
            self.settings.group_id(case_id), import_id, row["id"], exc
        )
        await self._events.draft_progress(case_id, row["draft_id"], row["draft_status"])

    @asynccontextmanager
    async def _confirmation_item(
        self, case_id: str, import_id: str, row: dict[str, Any]
    ) -> AsyncIterator[dict[str, Any]]:
        group = self.settings.group_id(case_id)
        lock = self._confirmation_locks.setdefault(
            (group, row["digest"]), asyncio.Lock()
        )
        async with lock:
            yield await self.item(group, import_id, row["id"])

    async def _confirm_image(
        self,
        case_id: str,
        row: dict[str, Any],
        body: ConfirmImageDraftRequest,
        *,
        automatic: bool = False,
    ) -> CreateSourceResponse:
        async def check_duplicate() -> None:
            # Grouped machine text embeds draft-local page IDs, so compare ordered bytes.
            existing = await self.store.confirmed_image_source_for_digest(
                self.settings.group_id(case_id), row["digest"], row["draft_id"]
            )
            if existing:
                raise duplicate_source(existing)

        return await self.intake.confirm_image_draft(
            case_id,
            row["draft_id"],
            body,
            idempotency_key=row["source_key"],
            automatic=automatic,
            check_duplicate=check_duplicate,
        )

    async def confirm_review(
        self,
        case_id: str,
        draft_id: str,
        body: ConfirmImageDraftRequest,
        key: str | None,
    ) -> CreateSourceResponse:
        group = self.settings.group_id(case_id)
        link = await self.store.import_item_for_draft(group, draft_id)
        if not link:
            return await self.intake.confirm_image_draft(
                case_id, draft_id, body, idempotency_key=key
            )
        candidate = await self.item(group, link["import_id"], link["item_id"])
        async with self._confirmation_item(
            case_id, link["import_id"], candidate
        ) as row:
            if row.get("duplicate_id"):
                raise duplicate_source(row["duplicate_id"])
            body = body.model_copy(
                update={
                    field: row.get("tier" if field == "reliability_tier" else field)
                    for field in (
                        "notes",
                        "speaker",
                        "reliability_tier",
                        "reference_time_ts",
                        "exif_capture_time",
                    )
                    if field not in body.model_fields_set
                }
            )
            try:
                return await self._confirm_image(case_id, row, body)
            except AppError as exc:
                if exc.code == "duplicate_source":
                    await self._record_confirmation_error(
                        case_id, link["import_id"], row, exc
                    )
                raise

    async def _auto_confirm(
        self, case_id: str, import_id: str, candidate: dict[str, Any]
    ) -> None:
        async with self._confirmation_item(case_id, import_id, candidate) as row:
            if (
                row.get("confirmed_id")
                or row.get("duplicate_id")
                or row.get("draft_status") != "awaiting_review"
            ):
                return
            # An own source without the final draft link is an interrupted confirmation.
            replay = bool(row.get("source_id"))
            if not replay and (
                row.get("review")
                or row.get("image_errors")
                or row["expires"] < _now_ms()
            ):
                return
            body = ConfirmImageDraftRequest(
                title=row["title"],
                reference_time_ts=row.get("reference_time_ts"),
                exif_capture_time=row.get("exif_capture_time"),
                reliability_tier=row.get("tier"),
                speaker=row.get("speaker"),
                notes=row.get("notes"),
                skip_review=not row["review"],
            )
            try:
                await self._confirm_image(
                    case_id, row, body, automatic=not row["review"]
                )
            except AppError as exc:
                await self._record_confirmation_error(case_id, import_id, row, exc)
                if replay and exc.code != "duplicate_source":
                    raise

            except Exception:
                logger.exception(
                    "Import confirmation failed for draft %s", row["draft_id"]
                )
                await self._record_confirmation_error(
                    case_id,
                    import_id,
                    row,
                    invalid_state(
                        "Automatic image confirmation failed",
                        {"reason": "upload_failed"},
                    ),
                )
                if replay:
                    raise

    async def draft_ready(self, case_id: str, draft_id: str) -> None:
        group = self.settings.group_id(case_id)
        link = await self.store.import_item_for_draft(group, draft_id)
        if link:
            row = await self.item(group, link["import_id"], link["item_id"])
            await self._auto_confirm(case_id, link["import_id"], row)

    async def recover(self) -> None:
        cases = await self.store.list_cases_by_namespace(
            namespace_prefix=f"{self.settings.namespace}__",
            owner_id=None,
            include_deletion_pending=False,
        )
        await self.recover_cases(
            [
                str(case["id"])
                for case in cases
                if case.get("template_version") == "2.0.0"
            ]
        )

    async def recover_cases(self, case_ids: list[str]) -> None:
        for case_id in case_ids:
            group = self.settings.group_id(case_id)
            pending = [
                (manifest["id"], row)
                for manifest in await self.store.read_source_imports(group)
                for row in manifest["items"]
                if row.get("draft_status") == "awaiting_review"
                and not (row.get("confirmed_id") or row.get("duplicate_id"))
            ]
            # Repair persisted sources first so other ready drafts can see their confirmed links.
            for import_id, row in sorted(
                pending, key=lambda entry: not entry[1].get("source_id")
            ):
                try:
                    await self._auto_confirm(case_id, import_id, row)
                except Exception:
                    logger.exception(
                        "Could not recover confirmation for draft %s", row["draft_id"]
                    )
                    await self.store.record_import_outcome(
                        group, import_id, row["id"], error="interrupted_by_restart"
                    )
