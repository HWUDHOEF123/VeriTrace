"""Assess one source, publish its chunks serially, and settle its job [F1]."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from app.errors import not_found
from app.intake.events import ACTIVE_SOURCE_STATUSES, IntakeEvents
from app.intake.failures import ProviderUnavailable, classify
from app.intake.ports import Clock, IntakeCases
from app.intake.tiering import assess_source_metadata
from app.intake.v2_pipeline import V2ChunkIngestionPipeline
from app.provider_metering import bill_provider_to, quota_reason
from app.providers import JsonClassifierProvider
from app.v2_schemas import SourceStatus

if TYPE_CHECKING:
    from app.intake.worker import _PrefetchWindow

logger = logging.getLogger(__name__)

RESTART_REASON = "interrupted_by_restart"


@dataclass(slots=True)
class _SourceWork:
    case_id: str
    group_id: str
    owner_id: str | None
    source: dict[str, Any]
    chunks: list[dict[str, Any]]
    pending: list[dict[str, Any]]
    context: dict[str, Any]


class SourceJob:
    def __init__(
        self,
        cases: IntakeCases,
        pipeline: V2ChunkIngestionPipeline,
        events: IntakeEvents,
        tier_provider: JsonClassifierProvider | None,
        chunk_retry_delay_s: float | None,
        now_ms: Clock,
    ) -> None:
        self._cases = cases
        self._store = cases.store
        self._pipeline = pipeline
        self._events = events
        self._tier_provider = tier_provider
        self._chunk_retry_delay_s = chunk_retry_delay_s
        self._now_ms_fn = now_ms

    @property
    def prefetch_depth(self) -> int:
        if isinstance(self._pipeline, V2ChunkIngestionPipeline):
            return self._cases.settings.intake_prefetch_depth
        return 0

    async def run(
        self,
        case_id: str,
        source_id: str,
        *,
        restarted: bool = False,
        still_current: Callable[[], bool] | None = None,
        prefetch: _PrefetchWindow | None = None,
    ) -> None:
        reason = RESTART_REASON if restarted else "ingestion_failed"
        cancelled = False
        try:
            await self._process_source_job(
                case_id, source_id, restarted=restarted, prefetch=prefetch
            )
        except asyncio.CancelledError:
            cancelled = True
            raise
        except Exception as exc:
            if exhausted := quota_reason(exc):
                reason = exhausted
            elif isinstance(exc, ProviderUnavailable):
                reason = "assessment_unavailable"
            if not exhausted:
                logger.exception("Source job failed for %s", source_id)
        finally:
            self._events.stages.clear(source_id)
            if not cancelled:
                await self._settle_unfinished_source(
                    case_id, source_id, reason, still_current
                )

    async def resume_orphaned(
        self, case_id: str, src: dict[str, Any]
    ) -> dict[str, Any]:
        group_id = self._cases.group_id(case_id)
        source_id = src["id"]
        async with self._cases.transaction(case_id, group_id):
            await self._store.settle_active_source_job(
                group_id, source_id, RESTART_REASON
            )
            return await self._store.resume_source_job(
                group_id, source_id, self._now_ms_fn()
            )

    async def _settle_unfinished_source(
        self,
        case_id: str,
        source_id: str,
        reason: str,
        still_current: Callable[[], bool] | None,
    ) -> None:
        group_id = self._cases.group_id(case_id)
        for attempt in range(3):
            try:
                async with self._cases.lock(case_id):
                    if still_current is not None and not still_current():
                        return
                    src = await self._store.get_source(
                        group_id=group_id, source_id=source_id
                    )
                    if src is None or src["status"] not in ACTIVE_SOURCE_STATUSES:
                        return
                    updated = await self._store.settle_active_source_job(
                        group_id, source_id, reason
                    )
                if updated is not None:
                    await self._events.source_progress(case_id, updated)
                return
            except Exception:
                if attempt == 2:
                    logger.exception("Could not settle source job %s", source_id)
                else:
                    await asyncio.sleep(0.1 * 2**attempt)

    async def _update_source_status(
        self,
        group_id: str,
        src: dict[str, Any],
        *,
        status: SourceStatus,
        current_chunk: int,
        error: str | None = None,
    ) -> dict[str, Any]:
        updated = await self._store.update_source_progress(
            group_id=group_id,
            source_id=src["id"],
            status=status,
            current_chunk=current_chunk,
            error=error,
            updated_at_ts=self._now_ms_fn(),
        )
        if updated is None:
            raise not_found()
        return updated

    async def _load(self, case_id: str, source_id: str) -> _SourceWork | None:
        group_id, case = await self._cases.require(case_id)
        src = await self._store.get_source(group_id=group_id, source_id=source_id)
        if src is None or src.get("case_id") != case_id or src["status"] != "queued":
            return None
        chunks = await self._store.list_chunks(group_id=group_id, source_id=source_id)
        brief_version = src.get("brief_version", 0)
        brief = (
            await self._store.get_brief_version(
                group_id=group_id, case_id=case_id, version=brief_version
            )
            if brief_version
            else None
        )
        aliases = json.loads(src.get("pinned_known_aliases_json") or "[]")
        return _SourceWork(
            case_id,
            group_id,
            case.get("owner_id"),
            src,
            chunks,
            [chunk for chunk in chunks if chunk["status"] != "done"],
            {
                "case_timezone": case["timezone"],
                "case_brief": (brief or {}).get("text", ""),
                "known_aliases": [(group[0], group[1:]) for group in aliases],
            },
        )

    async def _assess(self, work: _SourceWork) -> bool:
        src, chunks = work.source, work.chunks
        if not chunks or not any(
            src.get(field) == "pending"
            for field in ("tier_origin", "reference_time_origin", "title_origin")
        ):
            return True
        source_id = src["id"]
        detected_dates = []
        if src["kind"] == "image" and (draft_id := src.get("draft_id")):
            draft = await self._store.get_image_draft(
                group_id=work.group_id, draft_id=draft_id
            )
            detected_dates = [
                date
                for image in (draft or {}).get("images", [])
                for date in image.get("detected_dates") or ()
            ]
        fallback_ts = src.get("reference_time_ts")
        if fallback_ts is None:
            fallback_ts = src.get("created_at_ts") or self._now_ms_fn()
        await self._events.set_stage(work.case_id, src, "assessing_metadata")
        with bill_provider_to(work.owner_id):
            assessment = await assess_source_metadata(
                self._tier_provider,
                src,
                chunks[0]["text"],
                model=self._cases.settings.llm_model,
                case_timezone=work.context["case_timezone"],
                fallback_ts=fallback_ts,
                need_title=src.get("title_origin") == "pending",
                detected_dates=detected_dates,
                tail_text=chunks[-1]["text"] if len(chunks) > 1 else None,
            )
        src = await self._store.update_source_assessment(
            group_id=work.group_id,
            source_id=source_id,
            tier=assessment.tier,
            tier_origin=assessment.tier_origin,
            tier_reason=assessment.tier_reason,
            reference_time_ts=assessment.reference_time_ts,
            reference_time_origin=assessment.reference_time_origin,
            reference_time_reason=assessment.reference_time_reason,
            suggested_title=assessment.suggested_title,
        )
        if src is None:
            return False
        work.source = src
        await self._events.source_progress(work.case_id, src, assessment_committed=True)
        return True

    async def load_prefetch(self, case_id: str, source_id: str) -> _SourceWork | None:
        try:
            work = await self._load(case_id, source_id)
            return work if work and await self._assess(work) else None
        finally:
            self._events.stages.clear(source_id)

    async def prefetch_chunk(self, work: _SourceWork, index: int) -> None:
        if index < len(work.pending):
            with bill_provider_to(work.owner_id):
                await self._pipeline.prefetch_chunk(
                    group_id=work.group_id,
                    case_id=work.case_id,
                    source=work.source,
                    chunk=work.pending[index],
                    settings=self._cases.settings,
                    **work.context,
                )

    async def _process_source_job(
        self,
        case_id: str,
        source_id: str,
        *,
        restarted: bool,
        prefetch: _PrefetchWindow | None,
    ) -> None:
        if prefetch is not None:
            await prefetch.wait_for_source(source_id)
        work = await self._load(case_id, source_id)
        if work is None or not await self._assess(work):
            return
        group_id, src = work.group_id, work.source

        if not work.chunks:
            src = await self._update_source_status(
                group_id, src, status="committed", current_chunk=0
            )
            await self._events.source_progress(case_id, src)
            return

        src = await self._update_source_status(
            group_id, src, status="extracting", current_chunk=src["current_chunk"]
        )
        await self._events.source_progress(case_id, src)

        work.source = src
        context = work.context
        if isinstance(self._pipeline, V2ChunkIngestionPipeline):
            context = {**context, "settings": self._cases.settings}
        for index, chunk in enumerate(work.pending):
            token = uuid4().hex
            previous_token = chunk.get("claim_token")
            for attempt in range(2):
                try:
                    if prefetch is not None and attempt == 0:
                        await prefetch.advance(work, index)
                    with bill_provider_to(work.owner_id):
                        receipt = await self._pipeline.ingest_chunk(
                            group_id=group_id,
                            case_id=case_id,
                            source_id=source_id,
                            chunk_id=chunk["id"],
                            attempt_token=token,
                            replace_attempt_token=previous_token,
                            on_stage=partial(self._events.set_stage, case_id, src),
                            **context,
                        )
                    break
                except Exception as exc:
                    failure = classify(exc)
                    if not quota_reason(exc):
                        logger.warning(
                            "Ingestion attempt failed for chunk %s",
                            chunk["id"],
                            exc_info=True,
                        )
                    if (
                        attempt == 0
                        and failure.retryable
                        and failure.delay_s is not None
                    ):
                        delay = self._chunk_retry_delay_s
                        await asyncio.sleep(failure.delay_s if delay is None else delay)
                        continue
                    reason = (
                        RESTART_REASON
                        if restarted and failure.reason == "ingestion_failed"
                        else failure.reason
                    )
                    receipt, failed = await self._store.fail_v2_chunk(
                        group_id,
                        source_id,
                        chunk["id"],
                        token,
                        reason,
                        previous_token=previous_token,
                    )
                    if receipt is None:
                        if failed is not None:
                            await self._events.source_progress(case_id, failed)
                        return
            await self._events.graph_changed(case_id, receipt["version"])
            src = await self._store.get_source(group_id=group_id, source_id=source_id)
            if src is None:
                return
            await self._events.source_progress(case_id, src)
