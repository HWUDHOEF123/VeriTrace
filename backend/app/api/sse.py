"""Per-case SSE event bus with 500-event replay buffer and resync support."""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections import OrderedDict, defaultdict, deque
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from pydantic import BaseModel

from app.v2_schemas import (
    SSECaseDeletedPayload,
    SSECaseDeletionPendingPayload,
    SSEDraftProgressPayload,
    SSEGraphChangedPayload,
    SSEHelloPayload,
    SSELayoutChangedPayload,
    SSEResyncPayload,
    SSEResyncReason,
)

_PUBLISHED_PAYLOAD_MODELS = {
    "graph.changed": SSEGraphChangedPayload,
    "draft.progress": SSEDraftProgressPayload,
}


@dataclass(frozen=True, slots=True)
class BufferedSSEEvent:
    """Single SSE event stored in a case's bounded replay ring buffer."""

    id: str
    seq: int
    event: str
    data: str
    legacy_layout_data: str | None = None

    def frame(self, *, layout_events: bool) -> str:
        if not layout_events and self.legacy_layout_data is not None:
            return format_sse_frame(
                event="resync", data=self.legacy_layout_data, event_id=self.id
            )
        return format_sse_frame(event=self.event, data=self.data, event_id=self.id)


@dataclass(eq=False, slots=True)
class _Subscriber:
    """Bounded per-subscriber queue with overflow tracking."""

    queue: asyncio.Queue[BufferedSSEEvent | None]
    overflowed: bool = False
    paused: bool = False
    terminal: BufferedSSEEvent | None = None


def format_sse_frame(
    *,
    event: str,
    data: str,
    event_id: str | int | None = None,
) -> str:
    """Format an SSE frame according to the WHATWG EventSource specification."""
    lines: list[str] = []
    if event_id is not None:
        lines.append(f"id: {event_id}")
    lines.append(f"event: {event}")
    for data_line in data.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        lines.append(f"data: {data_line}")
    return "\n".join(lines) + "\n\n"


def _serialize_payload(data: Any) -> str:
    if isinstance(data, BaseModel):
        return data.model_dump_json()
    if isinstance(data, str):
        return data
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def _resync_frame(event_id: str, version: int, reason: SSEResyncReason) -> str:
    return format_sse_frame(
        event="resync",
        data=SSEResyncPayload(version=version, reason=reason).model_dump_json(),
        event_id=event_id,
    )


class CaseEventBus:
    """In-memory per-case SSE pub/sub bus with boot-scoped IDs and 500-event replay."""

    def __init__(
        self,
        *,
        buffer_size: int = 500,
        heartbeat_interval_s: float = 15.0,
        generation_id: str | None = None,
        max_subscriber_queue: int = 512,
        max_cases: int = 256,
    ) -> None:
        if buffer_size < 1:
            raise ValueError("buffer_size must be >= 1")
        if heartbeat_interval_s <= 0:
            raise ValueError("heartbeat_interval_s must be > 0")
        if max_subscriber_queue < 1:
            raise ValueError("max_subscriber_queue must be >= 1")
        if max_cases < 1:
            raise ValueError("max_cases must be >= 1")
        self._buffer_size = buffer_size
        self._heartbeat_interval_s = heartbeat_interval_s
        self._generation_id = generation_id or uuid4().hex[:8]
        self._max_subscriber_queue = max_subscriber_queue
        self._max_cases = max_cases
        self._sequence_floor = 1
        self._next_seqs: OrderedDict[str, int] = OrderedDict()
        self._buffers: dict[str, deque[BufferedSSEEvent]] = defaultdict(
            lambda: deque(maxlen=self._buffer_size)
        )
        self._subscribers: dict[str, set[_Subscriber]] = defaultdict(set)

    @property
    def generation_id(self) -> str:
        """Return the boot-unique generation prefix for this bus instance."""
        return self._generation_id

    @property
    def heartbeat_interval_s(self) -> float:
        """Return the configured keep-alive heartbeat interval in seconds."""
        return self._heartbeat_interval_s

    def _format_id(self, seq: int) -> str:
        return f"{self._generation_id}:{seq}"

    def _trim_idle_cases(self) -> None:
        if len(self._next_seqs) <= self._max_cases:
            return
        for case_id in list(self._next_seqs):
            if not self._subscribers.get(case_id):
                next_seq = self._next_seqs.pop(case_id)
                # Leave a gap after evicted cursors, including the last published one.
                self._sequence_floor = max(self._sequence_floor, next_seq + 1)
                self._buffers.pop(case_id, None)
                if len(self._next_seqs) <= self._max_cases:
                    break

    def latest_seq(self, case_id: str) -> int:
        """Return the current replay position (0 if the case has no replay state)."""
        return self._next_seqs.get(case_id, 1) - 1

    def latest_event_id(self, case_id: str) -> str:
        """Return the highest published ``gen:seq`` event ID for ``case_id``."""
        return self._format_id(self.latest_seq(case_id))

    def _parse_cursor(
        self, last_event_id: str | int | None
    ) -> int | SSEResyncReason | None:
        """Parse ``gen:seq`` cursor, rejecting legacy/mismatched-boot/malformed IDs."""
        if last_event_id is None:
            return None
        raw = str(last_event_id).strip()
        if not raw:
            return None
        if ":" not in raw:
            return "generation_mismatch"
        gen, seq_part = raw.split(":", 1)
        if gen != self._generation_id:
            return "generation_mismatch"
        try:
            seq = int(seq_part)
        except ValueError:
            return "invalid_cursor"
        if seq < 0:
            return "invalid_cursor"
        return seq

    def publish_layout_changed(
        self, case_id: str, *, layout_version: int, graph_version: int
    ) -> BufferedSSEEvent:
        return self.publish(
            case_id,
            "layout.changed",
            SSELayoutChangedPayload(layout_version=layout_version),
            legacy_layout_data=SSEResyncPayload(
                version=graph_version, reason="layout_changed"
            ).model_dump_json(),
        )

    def publish(
        self,
        case_id: str,
        event_type: str,
        data: Any,
        *,
        legacy_layout_data: str | None = None,
    ) -> BufferedSSEEvent:
        """Publish an event to ``case_id``'s ring buffer and all active subscribers."""
        if model := _PUBLISHED_PAYLOAD_MODELS.get(event_type):
            data = model.model_validate(data)
        frame_data = _serialize_payload(data)
        seq = self._next_seqs.get(case_id, self._sequence_floor)
        self._next_seqs[case_id] = seq + 1
        self._next_seqs.move_to_end(case_id)
        event_id = self._format_id(seq)
        record = BufferedSSEEvent(
            id=event_id,
            seq=seq,
            event=event_type,
            data=frame_data,
            legacy_layout_data=legacy_layout_data,
        )
        self._buffers[case_id].append(record)
        self._trim_idle_cases()

        for sub in self._subscribers.get(case_id, ()):
            if sub.overflowed or sub.paused:
                continue
            try:
                sub.queue.put_nowait(record)
            except asyncio.QueueFull:
                sub.overflowed = True
                while not sub.queue.empty():
                    try:
                        sub.queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                with contextlib.suppress(asyncio.QueueFull):
                    sub.queue.put_nowait(None)
        return record

    def pause_case(self, case_id: str) -> None:
        self._buffers.pop(case_id, None)
        for sub in self._subscribers.get(case_id, ()):
            sub.paused = True
            while not sub.queue.empty():
                sub.queue.get_nowait()

    def close_case(self, case_id: str, *, pending: bool = False) -> None:
        self.pause_case(case_id)
        seq = self._next_seqs.pop(case_id, self._sequence_floor)
        event, payload = (
            ("case.deletion_pending", SSECaseDeletionPendingPayload())
            if pending
            else ("case.deleted", SSECaseDeletedPayload())
        )
        terminal = BufferedSSEEvent(
            self._format_id(seq), seq, event, payload.model_dump_json()
        )
        for sub in self._subscribers.pop(case_id, ()):
            sub.terminal = terminal
            sub.queue.put_nowait(terminal)

    async def subscribe(
        self,
        case_id: str,
        *,
        last_event_id: str | int | None = None,
        latest_version: int | None = 0,
        version_fn: Callable[[], Awaitable[int | None]] | None = None,
        layout_events: bool = False,
    ) -> AsyncIterator[str]:
        """Yield formatted SSE frames for ``case_id``, replaying or emitting ``resync``."""
        sub = _Subscriber(queue=asyncio.Queue(maxsize=self._max_subscriber_queue))
        subscribers = self._subscribers[case_id]
        subscribers.add(sub)
        self._next_seqs.setdefault(case_id, self._sequence_floor)
        self._next_seqs.move_to_end(case_id)
        self._trim_idle_cases()
        try:
            buf = list(self._buffers.get(case_id, ()))
            current_seq = buf[-1].seq if buf else self.latest_seq(case_id)
            current_id = self._format_id(current_seq)
            if version_fn is not None:
                latest_version = await version_fn()
            if sub.terminal is not None:
                yield sub.terminal.frame(layout_events=layout_events)
                return
            if not sub.paused:
                if latest_version is None:
                    return
                yield format_sse_frame(
                    event="hello",
                    data=SSEHelloPayload(
                        version=latest_version, cursor=current_id
                    ).model_dump_json(),
                    event_id=current_id,
                )

            replayed_until = 0
            cursor = self._parse_cursor(last_event_id)
            if not sub.paused and latest_version is not None:
                if isinstance(cursor, str):
                    yield _resync_frame(current_id, latest_version, cursor)
                elif cursor is not None:
                    if not buf:
                        if cursor != current_seq:
                            yield _resync_frame(
                                current_id, latest_version, "buffer_empty"
                            )
                    elif not buf[0].seq - 1 <= cursor <= buf[-1].seq:
                        yield _resync_frame(
                            current_id, latest_version, "buffer_evicted"
                        )
                    else:
                        for ev in buf:
                            if sub.paused:
                                break
                            if ev.seq > cursor:
                                yield ev.frame(layout_events=layout_events)
                                replayed_until = ev.seq

            while sub.terminal is None and (not sub.overflowed or sub.paused):
                try:
                    ev = await asyncio.wait_for(
                        sub.queue.get(), timeout=self._heartbeat_interval_s
                    )
                except TimeoutError:
                    yield ": ping\n\n"
                    continue

                if sub.terminal is not None:
                    break
                if sub.paused:
                    continue
                if ev is None or sub.overflowed:
                    break

                if ev.seq <= replayed_until:
                    continue
                yield ev.frame(layout_events=layout_events)

            if sub.terminal is not None:
                yield sub.terminal.frame(layout_events=layout_events)
                return
            # Events published during the version lookup must remain replayable.
            overflow_id = self.latest_event_id(case_id)
            if version_fn is not None:
                latest_version = await version_fn()
            if sub.terminal is not None:
                yield sub.terminal.frame(layout_events=layout_events)
                return
            if latest_version is None or sub.paused:
                return
            yield _resync_frame(overflow_id, latest_version, "queue_overflow")
        finally:
            subscribers.discard(sub)
            if not subscribers and self._subscribers.get(case_id) is subscribers:
                self._subscribers.pop(case_id)
                self._trim_idle_cases()
