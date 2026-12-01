"""Snapshot and case event stream routes [F2][08]."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import aclosing

from fastapi import Request, Response
from fastapi.responses import StreamingResponse

from app.api.gateways import (
    CaseReads,
)
from app.api.http_support import (
    SSE_RESPONSE,
    event_response,
    if_none_match_matches,
)
from app.api.routes import (
    CASE_PATH,
    case_router,
)
from app.api.sse import format_sse_frame
from app.errors import (
    AppError,
    stale_version,
)
from app.v2_schemas import (
    SnapshotV2,
)

router = case_router()


@router.get(CASE_PATH + "/snapshot", response_model=SnapshotV2)
async def get_snapshot(
    request: Request, response: Response, reads: CaseReads, version: int | None = None
) -> SnapshotV2 | Response:
    snapshot, etag = await reads.get_snapshot_entry()
    if version is not None and snapshot.version != version:
        raise stale_version(reason="graph_version_changed", version=snapshot.version)
    if if_none_match_matches(request.headers.get("if-none-match"), etag):
        return Response(status_code=304, headers={"ETag": etag})
    response.headers["ETag"] = etag
    return snapshot


@router.get(
    CASE_PATH + "/events", response_class=StreamingResponse, responses=SSE_RESPONSE
)
async def events(
    request: Request,
    case_id: str,
    reads: CaseReads,
    last_event_id: str | None = None,
    layout_events: bool = False,
) -> StreamingResponse:
    bus = request.app.state.event_bus
    if reads.is_sample:
        return event_response(
            request,
            _sample_event_stream(
                request,
                version=await reads.get_graph_version(),
                heartbeat_interval_s=bus.heartbeat_interval_s,
            ),
        )

    async def latest_version() -> int | None:
        try:
            return await reads.get_graph_version()
        except AppError as exc:
            if exc.status_code == 404:
                return None
            raise

    cursor = request.headers.get("last-event-id", last_event_id)

    async def frames():
        async with aclosing(
            bus.subscribe(
                case_id,
                last_event_id=cursor,
                version_fn=latest_version,
                layout_events=layout_events,
            )
        ) as stream:
            async for frame in stream:
                yield frame

    return event_response(request, frames())


async def _sample_event_stream(
    request: Request,
    *,
    version: int,
    heartbeat_interval_s: float,
) -> AsyncIterator[str]:
    yield format_sse_frame(
        event="hello",
        data=json.dumps(
            {"version": version, "cursor": "sample:0"},
            separators=(",", ":"),
        ),
        event_id="sample:0",
    )
    while not await request.is_disconnected():
        await asyncio.sleep(heartbeat_interval_s)
        if await request.is_disconnected():
            break
        yield ": ping\n\n"
