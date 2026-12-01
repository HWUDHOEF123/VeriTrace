"""Normalize F1 text, file uploads and fetched web documents before registration."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import PureWindowsPath
from typing import Literal
from urllib.parse import urlsplit

from app.errors import AppError, invalid_state, not_found
from app.intake.docx import extract_docx_text_async
from app.intake.events import ACTIVE_SOURCE_STATUSES
from app.intake.files import (
    LocalFileStore,
    compute_sha256_text,
    decode_document_text,
    validate_document_bytes,
)
from app.intake.ports import IntakeCases
from app.intake.sources import SourceRegistrar
from app.intake.text import (
    PDFSourceWarning,
    extract_pdf_with_warnings_async,
    normalize_text,
)
from app.intake.tiering import parse_calendar_timestamp, parse_case_timezone
from app.intake.web_fetch import FetchedWebDocument
from app.neo4j_store import fingerprint
from app.templates import GENERAL_TEMPLATE_ID, get_template
from app.v2_schemas import (
    CreateSourceRequest,
    CreateSourceResponse,
    CreateUrlSourceRequest,
    ReimportSourceRequest,
    ReimportSourceResponse,
)
from app.v2_schemas import ReliabilityTier as Tier


def resolve_reference_time_ts(
    *,
    reference_time_ts: int | None = None,
    reference_time: str | None = None,
    default_timezone: str = "UTC",
) -> int:
    """Resolve explicit UTC epoch ms or ISO-8601 string using case timezone."""
    if reference_time_ts is not None and not isinstance(reference_time_ts, bool):
        return int(reference_time_ts)
    if reference_time and reference_time.strip():
        raw = reference_time.strip()
        if raw.lstrip("-").isdigit():
            return int(raw)
        try:
            iso_val = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
            dt = datetime.fromisoformat(iso_val)
        except ValueError as exc:
            raise AppError(
                422,
                "invalid_state",
                f"Invalid reference_time '{reference_time}' / 无效的参考时间格式",
                details={"reference_time": reference_time},
            ) from exc
        if dt.tzinfo is None:
            try:
                dt = dt.replace(tzinfo=parse_case_timezone(default_timezone))
            except (ValueError, KeyError) as exc:
                raise AppError(
                    422,
                    "invalid_state",
                    f"Invalid timezone '{default_timezone}' / 无效的时区配置 '{default_timezone}'",
                ) from exc
        return int(dt.astimezone(UTC).timestamp() * 1000)
    raise AppError(
        422,
        "invalid_state",
        "reference_time_ts is required / 必须提供参考时间 reference_time_ts",
        details={"reason": "missing_reference_time"},
    )


async def _normalize_document(
    content: bytes, *, extension: str
) -> tuple[str, list[PDFSourceWarning], str | None]:
    if extension == ".pdf":
        text, warnings = await extract_pdf_with_warnings_async(content)
        return text, warnings, None
    if extension == ".docx":
        return await extract_docx_text_async(content), [], None
    text, encoding = await asyncio.to_thread(decode_document_text, content)
    return normalize_text(text), [], encoding


class DocumentIntake:
    def __init__(
        self,
        cases: IntakeCases,
        sources: SourceRegistrar,
        web_fetcher: Callable[[str], Awaitable[FetchedWebDocument]],
    ) -> None:
        self._cases = cases
        self._sources = sources
        self._web_fetcher = web_fetcher

    async def create_source(
        self,
        case_id: str,
        req: CreateSourceRequest,
        *,
        idempotency_key: str | None = None,
        reference_time_reason: str | None = None,
    ) -> CreateSourceResponse:
        """Validate, deduplicate, chunk, persist, and enqueue a JSON text/note source."""
        async with self._cases.lock(case_id):
            group_id, case_doc = await self._cases.require(case_id)
            template = get_template(GENERAL_TEMPLATE_ID)

            existing = await self._sources.find_by_key(group_id, idempotency_key)
            if existing is not None:
                return CreateSourceResponse(source_id=str(existing["id"]))

            normalized_text = normalize_text(req.text)
            content_hash = compute_sha256_text(normalized_text)
            await self._sources.require_unique_content(
                group_id, content_hash, idempotency_key
            )

            source = await self._sources.persist(
                case_id=case_id,
                group_id=group_id,
                case_doc=case_doc,
                template=template,
                kind=req.kind,
                title=req.title,
                source_type=req.source_type,
                tier=req.reliability_tier,
                speaker=req.speaker,
                synthetic=req.synthetic,
                reference_time_ts=req.reference_time_ts,
                reference_time_reason=reference_time_reason,
                exif_capture_time=req.exif_capture_time,
                url=req.url,
                normalized_text=normalized_text,
                content_hash=content_hash,
                idempotency_key=idempotency_key,
                image_ids=None,
                notes=req.notes,
            )
            return CreateSourceResponse(source_id=source["id"])

    async def create_source_from_url(
        self,
        case_id: str,
        body: CreateUrlSourceRequest,
        *,
        idempotency_key: str | None = None,
    ) -> CreateSourceResponse:
        group_id, case_doc = await self._cases.require(case_id)
        existing = await self._sources.find_by_key(group_id, idempotency_key)
        if existing is not None:
            return CreateSourceResponse(source_id=str(existing["id"]))

        fetched = await self._web_fetcher(body.url)
        address = urlsplit(fetched.url)
        reference_time_ts = body.reference_time_ts
        reason = None
        if reference_time_ts is None and fetched.published_date:
            reference_time_ts = parse_calendar_timestamp(
                fetched.published_date, case_doc["timezone"]
            )
            if reference_time_ts is not None:
                reason = f"根据网页元数据发布日期「{fetched.published_date}」提取。"

        return await self.create_source(
            case_id,
            CreateSourceRequest(
                kind="document",
                source_type="web",
                title=body.title or fetched.title or f"{address.netloc}{address.path}",
                speaker=body.speaker or fetched.author,
                reference_time_ts=reference_time_ts,
                reliability_tier=body.reliability_tier,
                url=fetched.url,
                text=fetched.text,
                notes=body.notes,
            ),
            idempotency_key=idempotency_key,
            reference_time_reason=reason,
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
        """Validate and extract an uploaded document, then register it for ingestion."""
        group_id, case_doc = await self._cases.require(case_id)
        template = get_template(GENERAL_TEMPLATE_ID)

        existing = await self._sources.find_by_key(group_id, idempotency_key)
        if existing is not None:
            return CreateSourceResponse(source_id=str(existing["id"]))

        if reference_time_ts is None and reference_time and reference_time.strip():
            reference_time_ts = resolve_reference_time_ts(
                reference_time=reference_time,
                default_timezone=str(
                    case_doc.get("timezone", template.default_timezone)
                ),
            )

        _, ext = await asyncio.to_thread(
            validate_document_bytes,
            content,
            declared_mime=content_type,
            filename=filename,
        )
        normalized_text, warnings, encoding = await _normalize_document(
            content, extension=ext
        )

        content_hash = compute_sha256_text(normalized_text)

        async with self._cases.lock(case_id):
            group_id, case_doc = await self._cases.require(case_id)
            existing = await self._sources.find_by_key(group_id, idempotency_key)
            if existing is not None:
                return CreateSourceResponse(source_id=str(existing["id"]))

            await self._sources.require_unique_content(
                group_id, content_hash, idempotency_key
            )

            source = await self._sources.persist(
                case_id=case_id,
                group_id=group_id,
                case_doc=case_doc,
                template=template,
                kind=kind,
                title=title,
                source_type=source_type,
                tier=tier,
                speaker=speaker,
                synthetic=synthetic,
                reference_time_ts=reference_time_ts,
                exif_capture_time=exif_capture_time,
                filename=PureWindowsPath(filename).name,
                url=url,
                normalized_text=normalized_text,
                content_hash=content_hash,
                idempotency_key=idempotency_key,
                image_ids=None,
                notes=notes,
                raw_bytes=(content, ext),
                warnings=warnings,
                text_encoding=encoding,
            )
            return CreateSourceResponse(source_id=source["id"])

    async def reimport_source(
        self,
        case_id: str,
        original_id: str,
        body: ReimportSourceRequest,
        *,
        files: LocalFileStore,
        idempotency_key: str | None = None,
    ) -> ReimportSourceResponse:
        key = (
            "reimport:" + fingerprint(f"{original_id}:{idempotency_key}")
            if idempotency_key
            else None
        )
        async with self._cases.lock(case_id):
            group_id, case_doc = await self._cases.require(case_id)
            existing = await self._sources.find_by_key(group_id, key)
            if existing is not None:
                return ReimportSourceResponse(
                    source_id=existing["id"], replaces_source_id=original_id
                )

            original = await self._cases.store.get_source(
                group_id=group_id, source_id=original_id
            )
            if (
                original is None
                or original.get("case_id") != case_id
                or original.get("deletion_pending")
                or original.get("deleted")
                or original.get("deleted_at_ts") is not None
            ):
                raise not_found("Source is missing")
            if original["status"] in ACTIVE_SOURCE_STATUSES:
                raise invalid_state("Source is busy", {"reason": "source_busy"})

            raw_bytes = None
            warnings = []
            encoding = None
            image_ids = original.get("image_ids") or []
            try:
                if original.get("filename") is not None:
                    raw_bytes = await asyncio.to_thread(
                        files.read_raw_document, case_id, original_id
                    )
                    text, warnings, encoding = await _normalize_document(
                        raw_bytes[0], extension=raw_bytes[1]
                    )
                else:
                    text = normalize_text(
                        await asyncio.to_thread(
                            files.read_normalized_text, case_id, original_id
                        )
                    )
                    if original["kind"] == "image":
                        if not image_ids:
                            raise not_found("Source images are missing")
                        for image_id in image_ids:
                            await asyncio.to_thread(files.read_image, case_id, image_id)
            except (AppError, OSError, UnicodeError) as exc:
                if isinstance(exc, AppError) and exc.code != "not_found":
                    raise
                raise invalid_state(
                    "The original source content is unavailable",
                    {"reason": "source_content_unavailable"},
                ) from exc

            edits = body.model_dump(exclude_unset=True)
            replacement_fields = {
                "replaces_source_id": original_id,
                "lineage_id": original.get("lineage_id") or original_id,
                "origin_key": original.get("origin_key"),
            }
            date_origin = original.get("reference_time_origin")
            if "reference_time_ts" not in edits and (
                date_origin is not None or original.get("reference_time_ts") is not None
            ):
                # [F6] An inherited legacy timestamp may have no known provenance.
                replacement_fields["reference_time_origin"] = date_origin
                replacement_fields["reference_time_reason"] = original.get(
                    "reference_time_reason"
                )
            if (
                "reliability_tier" not in edits
                and original.get("tier_origin") is not None
            ):
                replacement_fields["tier_origin"] = original["tier_origin"]
                replacement_fields["tier_reason"] = original.get("tier_reason")

            source = await self._sources.persist(
                case_id=case_id,
                group_id=group_id,
                case_doc=case_doc,
                template=get_template(GENERAL_TEMPLATE_ID),
                kind=original["kind"],
                title=edits.get(
                    "title", original.get("display_title") or original["title"]
                ),
                source_type=original.get("source_type"),
                tier=edits.get(
                    "reliability_tier",
                    original.get("reliability_tier", original.get("tier")),
                ),
                speaker=edits.get("speaker", original.get("speaker")),
                synthetic=bool(original.get("synthetic")),
                reference_time_ts=edits.get(
                    "reference_time_ts", original.get("reference_time_ts")
                ),
                url=edits.get("url", original.get("url")),
                notes=edits.get("notes", original.get("notes")),
                normalized_text=text,
                content_hash=compute_sha256_text(text),
                idempotency_key=key,
                image_ids=image_ids or None,
                exif_capture_time=original.get("exif_capture_time"),
                filename=original.get("filename"),
                draft_id=original.get("draft_id"),
                transcription_origin=original.get("transcription_origin"),
                raw_bytes=raw_bytes,
                warnings=warnings,
                text_encoding=encoding,
                replacement_fields=replacement_fields,
            )
            return ReimportSourceResponse(
                source_id=source["id"], replaces_source_id=original_id
            )
