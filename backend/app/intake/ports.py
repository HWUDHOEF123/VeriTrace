"""The durable store, event sink and clock used by F1 intake."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from contextlib import AbstractAsyncContextManager
from typing import Any, Protocol

from app.config import Settings
from app.errors import not_found

EventSink = Callable[[str, str, dict[str, Any]], Awaitable[Any] | Any]
Clock = Callable[[], int]


class IntakeStore(Protocol):
    """Operations for registration, source jobs, image drafts and cleanup."""

    async def get_case(
        self, *, group_id: str, case_id: str
    ) -> dict[str, Any] | None: ...

    async def list_cases_by_namespace(
        self,
        *,
        namespace_prefix: str,
        owner_id: str | None = None,
        include_deletion_pending: bool = False,
    ) -> list[dict[str, Any]]: ...

    def case_transaction(
        self, *, group_id: str, case_id: str
    ) -> AbstractAsyncContextManager[Any]: ...

    async def get_latest_brief(
        self, *, group_id: str, case_id: str
    ) -> dict[str, Any] | None: ...

    async def get_brief_version(
        self, *, group_id: str, case_id: str, version: int
    ) -> dict[str, Any] | None: ...

    async def require_fresh_request(
        self, group_id: str, kind: str, value: str
    ) -> None: ...

    async def get_image_draft(
        self, *, group_id: str, draft_id: str
    ) -> dict[str, Any] | None: ...

    async def list_image_drafts(self, *, group_id: str) -> list[dict[str, Any]]: ...

    async def import_item_for_draft(
        self, group_id: str, draft_id: str
    ) -> dict[str, str] | None: ...

    async def link_image_draft(
        self, group_id: str, case_id: str, draft_id: str, source_id: str
    ) -> None: ...

    async def upsert_image_draft(
        self,
        *,
        group_id: str,
        draft_id: str,
        case_id: str,
        status: str,
        expires_at_ts: int,
        images: list[dict[str, Any]],
        reviewed_text: str | None = None,
        confirmed_source_id: str | None = None,
    ) -> dict[str, Any]: ...

    async def delete_expired_image_draft(
        self, group_id: str, draft_id: str, now_ms: int
    ) -> dict[str, Any] | None: ...

    async def image_is_referenced(
        self, group_id: str, image_id: str, now_ms: int
    ) -> bool: ...

    async def list_decisions(
        self,
        *,
        group_id: str,
        object_type: str | None = None,
        object_id: str | None = None,
        action: str | None = None,
    ) -> list[dict[str, Any]]: ...

    async def upsert_decision(
        self,
        *,
        group_id: str,
        decision_id: str,
        case_id: str,
        object_type: str,
        object_id: str,
        action: str,
        actor: str,
        inputs: dict[str, Any],
        before: dict[str, Any] | None,
        after: dict[str, Any] | None,
        created_at_ts: int = 0,
    ) -> dict[str, Any]: ...

    async def get_source(
        self, *, group_id: str, source_id: str
    ) -> dict[str, Any] | None: ...

    async def list_sources(self, *, group_id: str) -> list[dict[str, Any]]: ...

    async def find_source_by_idempotency_key(
        self, *, group_id: str, idempotency_key: str
    ) -> dict[str, Any] | None: ...

    async def find_source_by_content_hash(
        self, *, group_id: str, content_hash: str
    ) -> dict[str, Any] | None: ...

    async def record_duplicate_key(
        self, group_id: str, source_id: str, key: str
    ) -> None: ...

    async def create_source_with_chunks(
        self,
        *,
        group_id: str,
        source_props: dict[str, Any],
        chunks: list[dict[str, Any]],
        persist_files: Callable[[], str] | None = None,
    ) -> dict[str, Any]: ...

    async def list_chunks(
        self, *, group_id: str, source_id: str
    ) -> list[dict[str, Any]]: ...

    async def update_source_assessment(
        self,
        *,
        group_id: str,
        source_id: str,
        tier: int,
        tier_origin: str,
        tier_reason: str,
        reference_time_ts: int,
        reference_time_origin: str,
        reference_time_reason: str,
        suggested_title: str | None,
    ) -> dict[str, Any] | None: ...

    async def update_source_progress(
        self,
        *,
        group_id: str,
        source_id: str,
        status: str,
        current_chunk: int,
        error: str | None,
        updated_at_ts: int,
    ) -> dict[str, Any] | None: ...

    async def fail_v2_chunk(
        self,
        group_id: str,
        source_id: str,
        chunk_id: str,
        token: str,
        error: str,
        *,
        previous_token: str | None = None,
    ) -> tuple[dict | None, dict | None]: ...

    async def resume_source_job(
        self, group_id: str, source_id: str, now: int
    ) -> dict: ...

    async def settle_active_source_job(
        self, group_id: str, source_id: str, error: str
    ) -> dict[str, Any] | None: ...

    async def pending_source_cleanup(self, group_id: str) -> list[dict]: ...

    async def finish_source_cleanup(self, group_id: str, source_id: str) -> None: ...


class IntakeCases:
    def __init__(
        self,
        settings: Settings,
        store: IntakeStore,
        lock_getter: Callable[[str], asyncio.Lock] | None,
    ) -> None:
        self.settings = settings
        self.store = store
        self._lock_getter = lock_getter
        self._case_locks: dict[str, asyncio.Lock] = {}

    def group_id(self, case_id: str) -> str:
        return self.settings.group_id(case_id)

    def lock(self, case_id: str) -> asyncio.Lock:
        if self._lock_getter is not None:
            return self._lock_getter(case_id)
        lock = self._case_locks.get(case_id)
        if lock is None:
            lock = asyncio.Lock()
            self._case_locks[case_id] = lock
        return lock

    async def require(self, case_id: str) -> tuple[str, dict[str, Any]]:
        group_id = self.settings.group_id(case_id)
        case_doc = await self.store.get_case(group_id=group_id, case_id=case_id)
        if case_doc is None:
            raise not_found(f"Case '{case_id}' not found")
        return group_id, case_doc

    def transaction(
        self, case_id: str, group_id: str
    ) -> AbstractAsyncContextManager[Any]:
        return self.store.case_transaction(group_id=group_id, case_id=case_id)

    async def recovery_ids(self) -> list[str]:
        cases = await self.store.list_cases_by_namespace(
            namespace_prefix=f"{self.settings.namespace}__",
            owner_id=None,
            include_deletion_pending=False,
        )
        return [
            str(case["id"]) for case in cases if case.get("template_version") == "2.0.0"
        ]
