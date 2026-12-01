"""Revision-consistent v2 snapshot reads [F2][F4]."""

import asyncio
import json
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass, replace
from hashlib import sha256
from typing import Protocol
from weakref import ReferenceType, WeakValueDictionary, ref

from app.errors import _snapshot_busy, not_found
from app.snapshot.timeline import build_timeline_summary
from app.snapshot.v2_builder import RawV2CaseGraph, build_v2_snapshot
from app.v2_schemas import LayoutState, SnapshotV2, SourceV2

_CaseKey = tuple[str, str]
_Revision = tuple[int, int, int]
_CacheKey = tuple[str, str, int, int]
_TimelineSources = tuple[tuple[str, int, bool, bool, bool], ...]
_SnapshotEntry = tuple[SnapshotV2, str]
_MAX_READ_ATTEMPTS = 3
_MAX_CASE_REVISIONS = 2
_MAX_DELETION_FLOORS = 256


def snapshot_etag(
    version: int,
    deletion_version: int,
    layout_version: int,
    sources: Sequence[SourceV2],
) -> str:
    payload = json.dumps(
        [source.model_dump(mode="json") for source in sources],
        separators=(",", ":"),
        sort_keys=True,
    )
    fingerprint = sha256(payload.encode()).hexdigest()
    return f'W/"{version}-{deletion_version}-{layout_version}-{fingerprint}-t3"'


@dataclass
class _GraphProjection:
    snapshot: SnapshotV2
    timeline_sources: _TimelineSources
    # Reuse an identical live response without retaining its sources or layout.
    response: tuple[str, ReferenceType[SnapshotV2]] | None = None


class _CaseRead:
    """Identity shared by pending requests and their shielded cold builds."""

    def __init__(self, deletion_floor: int) -> None:
        self.deletion_floor = deletion_floor


_FlightKey = tuple[_CacheKey, _CaseRead]


class V2SnapshotReadPort(Protocol):
    """Read only published data, scoped to both group and case."""

    async def get_case_versions(
        self, group_id: str, case_id: str
    ) -> tuple[int, int, int]:
        """Return (version, source_deletion_version, layout_version), or raise not_found."""
        ...

    async def read_raw_case_graph(
        self, group_id: str, case_id: str, *, layout: LayoutState
    ) -> RawV2CaseGraph: ...

    async def read_snapshot_sources(
        self, group_id: str, case_id: str
    ) -> Sequence[SourceV2]: ...

    async def read_snapshot_layout(
        self, group_id: str, case_id: str
    ) -> LayoutState: ...


class V2SnapshotService:
    def __init__(
        self, read_port: V2SnapshotReadPort, *, max_cached_revisions: int = 32
    ) -> None:
        if max_cached_revisions < 1:
            raise ValueError("max_cached_revisions must be >= 1")
        self._read_port = read_port
        self._max_cached_revisions = max_cached_revisions
        self._cache: OrderedDict[_CacheKey, _GraphProjection] = OrderedDict()
        self._in_flight: dict[_FlightKey, asyncio.Task[_SnapshotEntry | None]] = {}
        self._deletion_floors: OrderedDict[_CaseKey, int] = OrderedDict()
        self._active_reads: WeakValueDictionary[_CaseKey, _CaseRead] = (
            WeakValueDictionary()
        )

    def evict_case(self, group_id: str, case_id: str) -> None:
        """Drop process-local snapshot state after a permanent deletion commits."""
        case = (group_id, case_id)
        self._active_reads.pop(case, None)
        self._deletion_floors.pop(case, None)
        for key in list(self._cache):
            if key[:2] == case:
                del self._cache[key]

    def _check_active_read(self, case: _CaseKey, read: _CaseRead) -> None:
        if self._active_reads.get(case) is not read:
            raise not_found(f"Case {case[1]} not found")

    async def _read_versions(self, case: _CaseKey, read: _CaseRead) -> _Revision:
        revisions = await self._read_port.get_case_versions(*case)
        self._check_active_read(case, read)
        _, deletion_version, _ = revisions
        if deletion_version > read.deletion_floor:
            read.deletion_floor = deletion_version
            for key in list(self._cache):
                if key[:2] == case and key[3] < deletion_version:
                    del self._cache[key]
        if deletion_version and deletion_version == read.deletion_floor:
            # Pending reads retain the floor even if more recent cases evict it here.
            self._deletion_floors[case] = deletion_version
            self._deletion_floors.move_to_end(case)
            if len(self._deletion_floors) > _MAX_DELETION_FLOORS:
                self._deletion_floors.popitem(last=False)
        return revisions

    async def get_snapshot(self, group_id: str, case_id: str) -> SnapshotV2:
        snapshot, _ = await self.get_snapshot_entry(group_id, case_id)
        return snapshot

    async def get_snapshot_entry(self, group_id: str, case_id: str) -> _SnapshotEntry:
        case = (group_id, case_id)
        read = self._active_reads.get(case)
        if read is None:
            self._active_reads[case] = read = _CaseRead(
                self._deletion_floors.get(case, 0)
            )
        for _ in range(_MAX_READ_ATTEMPTS):
            version, deletion_version, _ = await self._read_versions(case, read)
            if deletion_version < read.deletion_floor:
                continue
            key = (*case, version, deletion_version)
            projection = self._cache.get(key)
            if projection is None:
                flight = (key, read)
                task = self._in_flight.get(flight)
                if task is None:
                    task = asyncio.create_task(self._read_entry(key, None, read))
                    self._in_flight[flight] = task
                    task.add_done_callback(
                        lambda done, flight=flight: self._finish(flight, done)
                    )
                # A disconnected requester must not cancel other readers' build.
                entry = await asyncio.shield(task)
                self._check_active_read(case, read)
            else:
                entry = await self._read_entry(key, projection, read)
            if entry is not None and deletion_version >= read.deletion_floor:
                return entry

        raise _snapshot_busy()

    def _finish(
        self, flight: _FlightKey, task: asyncio.Task[_SnapshotEntry | None]
    ) -> None:
        del self._in_flight[flight]
        if not task.cancelled():
            task.exception()  # Retrieve failures even if all waiters disconnected.

    async def _read_entry(
        self,
        key: _CacheKey,
        projection: _GraphProjection | None,
        read: _CaseRead,
    ) -> _SnapshotEntry | None:
        group_id, case_id, version, deletion_version = key
        case = (group_id, case_id)
        layout = await self._read_port.read_snapshot_layout(*case)
        raw = (
            await self._read_port.read_raw_case_graph(*case, layout=layout)
            if projection is None
            else None
        )
        sources = list(await self._read_port.read_snapshot_sources(*case))
        after = await self._read_versions(case, read)
        if after[:2] != key[2:] or deletion_version < read.deletion_floor:
            return None

        # Only these source fields contribute to the timeline summary.
        timeline_sources = tuple(
            (
                source.id,
                source.reference_time_ts,
                source.reliability_tier == 1,
                source.status == "failed",
                source.reference_time_origin == "fallback",
            )
            for source in sources
        )
        if projection is None:
            assert raw is not None
            if raw.case.id != case_id:
                raise not_found(f"Case {case_id} not found")
            if raw.version != version:
                return None
            projected = await asyncio.to_thread(
                build_v2_snapshot,
                replace(
                    raw, sources=sources, layout=LayoutState(version=0, positions={})
                ),
            )
            # Publication can advance while the projection runs off the event loop.
            after = await self._read_versions(case, read)
            if after[:2] != key[2:] or deletion_version < read.deletion_floor:
                return None
            projected.sources = []
            projection = _GraphProjection(projected, timeline_sources)

        if layout.version != after[2]:
            # A drag can continue indefinitely. Pin the layout at this read and fence graph changes.
            layout = await self._read_port.read_snapshot_layout(*case)
            after = await self._read_versions(case, read)
            if after[:2] != key[2:] or deletion_version < read.deletion_floor:
                return None

        if projection.timeline_sources != timeline_sources:
            projected = projection.snapshot
            projected.timeline = build_timeline_summary(
                projected.entities,
                projected.relations,
                sources,
                projected.case.timezone,
            )
            projection.timeline_sources = timeline_sources

        self._cache[key] = projection
        self._cache.move_to_end(key)
        case_keys = [cached_key for cached_key in self._cache if cached_key[:2] == case]
        if len(case_keys) > _MAX_CASE_REVISIONS:
            del self._cache[case_keys[0]]
        if len(self._cache) > self._max_cached_revisions:
            self._cache.popitem(last=False)

        etag = snapshot_etag(version, deletion_version, layout.version, sources)
        if projection.response is not None:
            previous_etag, previous = projection.response
            if previous_etag == etag and (snapshot := previous()) is not None:
                return snapshot, etag
        snapshot = projection.snapshot.model_copy(
            update={"sources": sources, "layout": layout}
        )
        projection.response = etag, ref(snapshot)
        return snapshot, etag
