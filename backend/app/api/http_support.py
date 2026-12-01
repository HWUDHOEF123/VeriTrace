"""Shared case commands, ETag matching, and HTTP input validation [08]."""

from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any

from fastapi import Request
from fastapi.responses import StreamingResponse

from app.api.access import SessionStreamingResponse
from app.errors import AppError
from app.graph.time_bounds import parse_case_timezone
from app.v2_schemas import VersionResponse


@dataclass
class CaseCommand:
    group_id: str
    result: VersionResponse | dict[str, Any] | None = None
    _events: list[tuple[str, dict[str, Any]]] = field(default_factory=list, init=False)

    def emit(self, event: str, data: dict[str, Any]) -> None:
        """Queue an event for a change already committed by the command."""
        self._events.append((event, data))


@asynccontextmanager
async def case_command(request: Request, case_id: str, *, track_graph: bool = True):
    state = request.app.state
    cmd = CaseCommand(group_id=case_group_id(request, case_id))
    async with state.case_locks[case_id]:
        previous = None
        if track_graph:
            previous, _, _ = await state.read_port.get_case_versions(
                cmd.group_id, case_id
            )
        try:
            yield cmd
        finally:
            # A committed deletion still needs its event if file cleanup is interrupted.
            if cmd.result is not None and previous is not None:
                version = (
                    cmd.result["version"]
                    if isinstance(cmd.result, dict)
                    else cmd.result.version
                )
                if version > previous:
                    state.event_bus.publish(
                        case_id, "graph.changed", {"version": version}
                    )
            for event, data in cmd._events:
                if event == "layout.changed":
                    state.event_bus.publish_layout_changed(case_id, **data)
                else:
                    state.event_bus.publish(case_id, event, data)


def case_group_id(request: Request, case_id: str) -> str:
    return request.app.state.settings.group_id(case_id)


async def mutate(request: Request, case_id: str, command, /, **values):
    async with case_command(request, case_id) as cmd:
        cmd.result = await command(group_id=cmd.group_id, case_id=case_id, **values)
    return cmd.result


def _split_etag_list(header_value: str) -> list[str]:
    """Split an RFC 9110 ``If-None-Match`` header into candidate entity-tags."""
    tags: list[str] = []
    current: list[str] = []
    in_quotes = False
    escaped = False
    for ch in header_value:
        if escaped:
            current.append(ch)
            escaped = False
            continue
        if ch == "\\" and in_quotes:
            current.append(ch)
            escaped = True
            continue
        if ch == '"':
            in_quotes = not in_quotes
            current.append(ch)
            continue
        if ch == "," and not in_quotes:
            token = "".join(current).strip()
            if token:
                tags.append(token)
            current = []
            continue
        current.append(ch)
    tail = "".join(current).strip()
    if tail:
        tags.append(tail)
    return tags


def _strip_weak_prefix(etag: str) -> str:
    cleaned = etag.strip()
    if cleaned.startswith("W/"):
        return cleaned[2:].strip()
    return cleaned


def if_none_match_matches(header_value: str | None, current_etag: str) -> bool:
    """Evaluate RFC 9110 weak ``If-None-Match`` comparison against ``current_etag``."""
    if header_value is None:
        return False
    raw = header_value.strip()
    if not raw:
        return False
    if raw == "*":
        return True
    current_opaque = _strip_weak_prefix(current_etag)
    for tag in _split_etag_list(raw):
        if tag == "*":
            return True
        if _strip_weak_prefix(tag) == current_opaque:
            return True
    return False


def validate_timezone(tz_name: str) -> str:
    cleaned = tz_name.strip()
    if not cleaned:
        raise AppError(
            422,
            "invalid_state",
            "Timezone must not be empty",
            details={"timezone": tz_name},
        )
    try:
        parse_case_timezone(cleaned)
    except ValueError as exc:
        raise AppError(
            422,
            "invalid_state",
            f"Invalid timezone '{tz_name}'",
            details={"timezone": tz_name},
        ) from exc
    return cleaned


SSE_RESPONSE = {
    200: {
        "description": "UTF-8 server-sent events",
        "content": {"text/event-stream": {"schema": {"type": "string"}}},
    }
}


def event_response(request: Request, frames) -> StreamingResponse:
    return SessionStreamingResponse(
        request,
        frames,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )
