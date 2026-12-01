"""F1 progress and publication events, with process-local source stages."""

from __future__ import annotations

import inspect
import logging
from typing import Any

from app.intake.ports import EventSink
from app.v2_schemas import DraftStatus, SourceStage, SSESourceProgressPayload

logger = logging.getLogger(__name__)

ACTIVE_SOURCE_STATUSES = ("queued", "parsing", "extracting", "applying_policy")


class RuntimeStages:
    def __init__(self) -> None:
        self.by_source: dict[str, SourceStage] = {}

    def get(self, src: dict[str, Any]) -> SourceStage | None:
        if src["status"] in ACTIVE_SOURCE_STATUSES:
            return self.by_source.get(src["id"])
        return None

    def set(self, source_id: str, stage: SourceStage) -> None:
        self.by_source[source_id] = stage

    def clear(self, source_id: str) -> None:
        self.by_source.pop(source_id, None)


class IntakeEvents:
    def __init__(self, sink: EventSink | None) -> None:
        self._sink = sink
        self.stages = RuntimeStages()

    async def _publish(
        self, case_id: str, event_type: str, data: dict[str, Any]
    ) -> None:
        if self._sink is None:
            return
        try:
            res = self._sink(case_id, event_type, data)
            if inspect.isawaitable(res):
                await res
        except Exception:
            logger.warning(
                "Event publisher failed for case=%s event=%s",
                case_id,
                event_type,
                exc_info=True,
            )

    async def source_progress(
        self, case_id: str, src: dict[str, Any], *, assessment_committed: bool = False
    ) -> None:
        metadata = (
            {
                "reliability_tier": src["tier"],
                "tier_origin": src.get("tier_origin"),
                "tier_reason": src.get("tier_reason"),
                "title": src.get("display_title") or src.get("title"),
                "reference_time_ts": src.get("reference_time_ts"),
                "reference_time_origin": src.get("reference_time_origin"),
                "reference_time_reason": src.get("reference_time_reason"),
            }
            if assessment_committed
            else {}
        )
        payload = SSESourceProgressPayload(
            source_id=src["id"],
            status=src["status"],
            stage=self.stages.get(src),
            current_chunk=src["current_chunk"],
            chunk_count=src["chunk_count"],
            error=src.get("error"),
            **metadata,
        )
        await self._publish(
            case_id, "source.progress", payload.model_dump(exclude_unset=True)
        )

    async def set_stage(
        self, case_id: str, src: dict[str, Any], stage: SourceStage
    ) -> None:
        self.stages.set(src["id"], stage)
        await self.source_progress(case_id, src)

    async def draft_progress(
        self, case_id: str, draft_id: str, status: DraftStatus
    ) -> None:
        await self._publish(
            case_id, "draft.progress", {"draft_id": draft_id, "status": status}
        )

    async def graph_changed(self, case_id: str, version: int) -> None:
        await self._publish(case_id, "graph.changed", {"version": version})
