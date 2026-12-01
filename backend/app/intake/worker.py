"""Per-case FIFO scheduling for source jobs [F1]."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Coroutine
from dataclasses import dataclass
from itertools import islice
from typing import Any, TypeVar

from app.errors import AppError
from app.intake.job import SourceJob, _SourceWork
from app.provider_metering import quota_reason

logger = logging.getLogger(__name__)
_T = TypeVar("_T")


@dataclass(frozen=True, slots=True)
class _QueueEntry:
    restarted: bool = False


class _PrefetchWindow:
    def __init__(self, job: SourceJob, queue: dict[str, _QueueEntry]) -> None:
        self._job = job
        self._queue = queue
        self._chunks: dict[tuple[str, int], asyncio.Task[AppError | None]] = {}
        self._assessments: dict[str, asyncio.Task[_SourceWork | AppError | None]] = {}
        self._running: set[asyncio.Task] = set()
        self._current: tuple[_SourceWork, int] | None = None

    def _start(self, work: Coroutine[Any, Any, _T]) -> asyncio.Task[_T]:
        task = asyncio.create_task(work)
        self._running.add(task)
        task.add_done_callback(self._running.discard)
        return task

    async def _assess(
        self, case_id: str, source_id: str
    ) -> _SourceWork | AppError | None:
        try:
            return await self._job.load_prefetch(case_id, source_id)
        except Exception as exc:
            if isinstance(exc, AppError) and quota_reason(exc):
                return exc
            logger.warning(
                "Prefetch assessment failed for %s", source_id, exc_info=True
            )
            return None

    async def _extract(
        self,
        work: _SourceWork | asyncio.Task[_SourceWork | AppError | None],
        index: int,
    ) -> AppError | None:
        try:
            if isinstance(work, asyncio.Task):
                work = await asyncio.shield(work)
            if isinstance(work, _SourceWork):
                await self._job.prefetch_chunk(work, index)
        except Exception as exc:
            if isinstance(exc, AppError) and quota_reason(exc):
                return exc
            logger.warning("Chunk prefetch failed", exc_info=True)
        return None

    async def wait_for_source(self, source_id: str) -> None:
        if (task := self._assessments.get(source_id)) is not None:
            (result,) = await asyncio.gather(task, return_exceptions=True)
            self._assessments.pop(source_id, None)
            if isinstance(result, AppError):
                raise result
        # Until the first chunk becomes current, the source can still be canceled.
        if (first := self._chunks.get((source_id, 0))) is not None:
            await asyncio.gather(first, return_exceptions=True)

    async def advance(self, work: _SourceWork, index: int) -> None:
        current = self._chunks.pop((work.source["id"], index), None)
        if current is not None:
            (result,) = await asyncio.gather(current, return_exceptions=True)
            if isinstance(result, AppError):
                raise result
        self._current = work, index
        self.fill()

    def fill(self) -> None:
        if self._current is None:
            return
        work, index = self._current
        source_id = work.source["id"]
        if next(iter(self._queue), None) != source_id:
            return
        stop = min(len(work.pending), index + 1 + self._job.prefetch_depth)
        for future in range(index + 1, stop):
            self._schedule(source_id, future, work)
        remaining = self._job.prefetch_depth - (stop - index - 1)
        next_source = next(islice(self._queue, 1, 2), None)
        if remaining and next_source is not None:
            if next_source not in self._assessments:
                self._assessments[next_source] = self._start(
                    self._assess(work.case_id, next_source)
                )
            assessment = self._assessments[next_source]
            for future in range(remaining):
                self._schedule(next_source, future, assessment)

    def _schedule(
        self,
        source_id: str,
        index: int,
        work: _SourceWork | asyncio.Task[_SourceWork | AppError | None],
    ) -> None:
        key = (source_id, index)
        if key not in self._chunks:
            self._chunks[key] = self._start(self._extract(work, index))

    def discard(self, source_id: str) -> None:
        if self._current is not None and self._current[0].source["id"] == source_id:
            self._current = None
        if (task := self._assessments.pop(source_id, None)) is not None:
            task.cancel()
        for key in [key for key in self._chunks if key[0] == source_id]:
            self._chunks.pop(key).cancel()

    async def close(self) -> None:
        pending = list(self._running)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)


class CaseWorkerPool:
    def __init__(self, job: SourceJob) -> None:
        self._job = job
        self._recovering = False
        self._stopping = False
        self._case_queues: dict[str, dict[str, _QueueEntry]] = {}
        self._case_workers: dict[str, asyncio.Task[None]] = {}
        self._prefetch: dict[str, _PrefetchWindow] = {}
        self._active_jobs: dict[tuple[str, str], asyncio.Task[None]] = {}

    def start(self) -> None:
        """Buffer jobs created during import repair until durable FIFO is restored."""
        self._stopping = False
        self._recovering = True

    def stop(self) -> list[asyncio.Task[None]]:
        self._stopping = True
        self._recovering = False
        return list(self._case_workers.values())

    def clear(self) -> None:
        self._case_workers.clear()
        self._case_queues.clear()
        self._prefetch.clear()
        self._active_jobs.clear()

    def contains(self, case_id: str, source_id: str) -> bool:
        return source_id in self._case_queues.get(case_id, {})

    def discard(self, case_id: str, source_id: str) -> None:
        self._case_queues.get(case_id, {}).pop(source_id, None)
        if (
            task := self._active_jobs.get((case_id, source_id))
        ) is not None and not task.cancelling():
            task.cancel()
        if (window := self._prefetch.get(case_id)) is not None:
            window.discard(source_id)
            window.fill()

    def restore(
        self, case_id: str, interrupted: list[str], queued: list[str]
    ) -> list[str]:
        # Replayed import confirmations are already buffered with their original entries.
        pending = self._case_queues.setdefault(case_id, {})
        ordered = {
            **{source_id: _QueueEntry(restarted=True) for source_id in interrupted},
            **dict.fromkeys(queued, _QueueEntry()),
            **pending,
        }
        pending.clear()
        pending.update(ordered)
        return list(ordered)

    def release(self) -> None:
        self._recovering = False
        for case_id, queue in self._case_queues.items():
            if queue:
                self._start_case_worker(case_id, queue)

    async def drain(self, case_id: str) -> None:
        """Wait for the case's runnable jobs."""
        while (worker := self._case_workers.get(case_id)) is not None:
            await asyncio.shield(worker)

    async def enqueue(self, case_id: str, source_id: str) -> None:
        if self._stopping:
            return
        queue = self._case_queues.setdefault(case_id, {})
        queue.setdefault(source_id, _QueueEntry())
        if (window := self._prefetch.get(case_id)) is not None:
            window.fill()
        if not self._recovering:
            self._start_case_worker(case_id, queue)

    def _start_case_worker(self, case_id: str, queue: dict[str, _QueueEntry]) -> None:
        worker = self._case_workers.get(case_id)
        if worker is None or worker.done():
            self._case_workers[case_id] = asyncio.create_task(
                self._case_worker_loop(case_id, queue),
                name=f"intake-worker-{case_id}",
            )

    async def _case_worker_loop(
        self, case_id: str, queue: dict[str, _QueueEntry]
    ) -> None:
        prefetch = None
        if self._job.prefetch_depth:
            prefetch = self._prefetch[case_id] = _PrefetchWindow(self._job, queue)
        worker = asyncio.current_task()
        assert worker is not None
        try:
            while queue and not self._stopping:
                source_id = next(iter(queue))
                job = queue[source_id]
                key = case_id, source_id
                task = self._active_jobs[key] = asyncio.create_task(
                    self._job.run(
                        case_id,
                        source_id,
                        restarted=job.restarted,
                        still_current=lambda source_id=source_id, job=job: (
                            queue.get(source_id) is job
                        ),
                        prefetch=prefetch,
                    )
                )
                try:
                    await task
                except asyncio.CancelledError:
                    if worker.cancelling() or queue.get(source_id) is job:
                        raise
                except Exception:
                    logger.exception("Failed to update ingestion job %s", source_id)
                finally:
                    self._active_jobs.pop(key)
                if prefetch is not None:
                    prefetch.discard(source_id)
                if queue.get(source_id) is job:
                    queue.pop(source_id)
        finally:
            try:
                if prefetch is not None:
                    self._prefetch.pop(case_id, None)
                    await prefetch.close()
            finally:
                if self._case_workers.get(case_id) is worker:
                    self._case_workers.pop(case_id)
                    if queue and not self._stopping:
                        self._start_case_worker(case_id, queue)
