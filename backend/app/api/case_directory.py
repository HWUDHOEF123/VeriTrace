"""Scoped ownership, case metadata, and erasure for the v2 API."""

from __future__ import annotations

import asyncio
import json
import time
from hashlib import sha256
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from anyio import to_thread
from pydantic import MISSING

from app.api.sse import CaseEventBus
from app.config import Settings
from app.errors import AppError, not_found, stale_version
from app.graph.case_deletion import delete_case_graph
from app.intake.files import LocalFileStore
from app.neo4j_store import Neo4jStore
from app.providers import validate_thinking_settings
from app.snapshot.read_port import project_case_info
from app.templates import get_template
from app.v2_schemas import (
    CaseBrief,
    CaseInfoV2,
    CaseSettingsV2,
    CaseSummary,
    PatchCaseRequest,
    PatchCaseResponse,
    ThinkingSettings,
    VersionResponse,
)

if TYPE_CHECKING:
    from app.agent.service import AgentService


class CaseDirectoryService:
    """Use the shared IG_Case directory for ownership, metadata, and case erasure."""

    def __init__(
        self,
        store: Neo4jStore,
        settings: Settings,
        case_data_dir: Path,
        file_store: LocalFileStore | None = None,
    ) -> None:
        self.store = store
        self.settings = settings
        self.file_store = file_store or LocalFileStore(case_data_dir)

    async def require_case(self, case_id: str, owner_id: str | None) -> CaseInfoV2:
        group_id = self.settings.group_id(case_id)
        doc = await self.store.get_case(group_id=group_id, case_id=case_id)
        if (
            doc is None
            or doc.get("namespace") != self.settings.namespace
            or doc.get("template") != "general"
            or doc.get("time_mode", "absolute") != "absolute"
            or (owner_id is not None and doc.get("owner_id") != owner_id)
        ):
            raise not_found()
        return project_case_info(doc)

    async def list_cases(self, owner_id: str | None) -> list[CaseSummary]:
        rows = await self.store.list_case_summaries(
            namespace=self.settings.namespace,
            owner_id=owner_id,
        )
        return [
            CaseSummary(
                **project_case_info(row).model_dump(),
                source_count=row["source_count"],
                open_review_count=row["open_review_count"],
                updated_at_ts=row["updated_at_ts"],
            )
            for row in rows
            if row.get("namespace") == self.settings.namespace
            and row["group_id"] == self.settings.group_id(row["id"])
            and row.get("template") == "general"
            and row.get("time_mode", "absolute") == "absolute"
        ]

    async def create_case(
        self,
        *,
        owner_id: str | None,
        name: str,
        timezone: str,
        brief: str,
        known_aliases: list[list[str]],
        idempotency_key: str | None = None,
    ) -> CaseInfoV2:
        case_id = f"case-{uuid4().hex}"
        group_id = self.settings.group_id(case_id)
        created_at_ts = time.time_ns() // 1_000_000
        case_fields = {
            "group_id": group_id,
            "case_id": case_id,
            "namespace": self.settings.namespace,
            "owner_id": owner_id,
            "name": name,
            "template": "general",
            "template_version": get_template("general").version,
            "timezone": timezone,
            "settings": CaseSettingsV2(
                thinking=ThinkingSettings(), known_aliases=known_aliases
            ).model_dump(),
            "version": 0,
            "created_at_ts": created_at_ts,
            "schema_version": "2.1",
        }
        if idempotency_key is not None:
            if not idempotency_key.strip() or len(idempotency_key) > 256:
                raise AppError(
                    422,
                    "invalid_state",
                    "Invalid Idempotency-Key",
                    {"reason": "invalid_idempotency_key"},
                )
            case_fields["creation_receipt"] = (
                sha256(json.dumps([owner_id, idempotency_key]).encode()).hexdigest(),
                sha256(
                    json.dumps([name, timezone, brief, known_aliases]).encode()
                ).hexdigest(),
            )
        initial_brief = (uuid4().hex, brief) if brief else None
        doc = await self.store.create_case_with_brief(
            **case_fields, initial_brief=initial_brief
        )
        return project_case_info(doc)

    async def rename_case(
        self, *, group_id: str, case_id: str, name: str
    ) -> VersionResponse:
        version, _ = await self.store.rename_case(
            group_id=group_id,
            case_id=case_id,
            name=name,
            decision_id=uuid4().hex,
            created_at_ts=time.time_ns() // 1_000_000,
        )
        return VersionResponse(version=version)

    async def patch_case(
        self, case_id: str, owner_id: str | None, body: PatchCaseRequest
    ) -> tuple[PatchCaseResponse, bool]:
        scope = self.deletion_scope(case_id, owner_id)
        group_id = scope["group_id"]
        async with self.store.case_transaction(**scope):
            doc = await self.store.get_case(group_id=group_id, case_id=case_id)
            version = doc.get("version", 0)
            previous_brief = await self.get_brief(case_id)
            checks_case = body.name is not MISSING or body.known_aliases is not MISSING
            if (checks_case and body.version != version) or (
                body.brief is not MISSING
                and body.brief.expected_version != previous_brief.version
            ):
                raise stale_version(
                    reason="graph_version_changed"
                    if checks_case and body.version != version
                    else "brief_version_changed",
                    version=version,
                    brief_version=previous_brief.version,
                )

            graph_changed = False
            if body.name is not MISSING:
                graph_changed = await self.store.write_case_rename(
                    group_id=group_id,
                    case_id=case_id,
                    previous_name=doc["name"],
                    name=body.name,
                    decision_id=uuid4().hex,
                    created_at_ts=time.time_ns() // 1_000_000,
                )
            if body.known_aliases is not MISSING:
                previous_settings = project_case_info(doc).settings
                values = previous_settings.model_dump() | {
                    "known_aliases": body.known_aliases
                }
                aliases_changed = await self._write_settings(
                    group_id,
                    case_id,
                    doc,
                    previous_settings,
                    CaseSettingsV2.model_validate(values),
                )
                graph_changed = graph_changed or aliases_changed

            brief = MISSING
            brief_changed = False
            if body.brief is not MISSING:
                brief = previous_brief
                if body.brief.text != previous_brief.text:
                    brief = await self._write_brief(
                        case_id, previous_brief, body.brief.text
                    )
                    brief_changed = True
            if graph_changed:
                version = await self.store.bump_case_version(case_id, group_id)
            return (
                PatchCaseResponse(version=version, brief=brief),
                brief_changed,
            )

    async def update_settings(
        self, *, group_id, case_id, owner_id, expected_version, updates
    ) -> VersionResponse:
        async with self.store.case_transaction(
            **self.deletion_scope(case_id, owner_id)
        ):
            doc = await self.store.get_case(group_id=group_id, case_id=case_id)
            version = doc["version"]
            if expected_version is not None and version != expected_version:
                raise stale_version(reason="graph_version_changed", version=version)
            previous = project_case_info(doc).settings
            updated = CaseSettingsV2.model_validate(previous.model_dump() | updates)
            validate_thinking_settings(
                self.settings.llm_provider_profile, updated.thinking
            )
            if await self._write_settings(group_id, case_id, doc, previous, updated):
                version = await self.store.bump_case_version(case_id, group_id)
            return VersionResponse(version=version)

    async def _write_settings(
        self,
        group_id: str,
        case_id: str,
        doc: dict[str, Any],
        previous: CaseSettingsV2,
        updated: CaseSettingsV2,
    ) -> bool:
        if updated == previous:
            return False
        before, after = previous.model_dump(), updated.model_dump()
        changes = {key: value for key, value in after.items() if value != before[key]}
        await self.store.update_case_settings(
            group_id=group_id,
            case_id=case_id,
            settings=(doc.get("settings") or {}) | changes,
        )
        await self.store.upsert_decision(
            group_id=group_id,
            case_id=case_id,
            decision_id=uuid4().hex,
            object_type="case",
            object_id=case_id,
            action="settings_change",
            actor="analyst",
            inputs={"version": doc.get("version", 0)},
            before=before,
            after=after,
            created_at_ts=time.time_ns() // 1_000_000,
        )
        return True

    async def get_brief(self, case_id: str) -> CaseBrief:
        group_id = self.settings.group_id(case_id)
        brief = await self.store.get_latest_brief(group_id=group_id, case_id=case_id)
        if brief is None:
            doc = await self.store.get_case(group_id=group_id, case_id=case_id)
            if doc is None:
                raise not_found()
            return CaseBrief(version=0, text="", updated_at_ts=doc["created_at_ts"])
        return CaseBrief.model_validate(
            {key: brief[key] for key in CaseBrief.model_fields}
        )

    async def put_brief(
        self,
        case_id: str,
        owner_id: str | None,
        text: str,
        *,
        expected_version: int | None = None,
    ) -> tuple[CaseBrief, bool]:
        async with self.store.case_transaction(
            **self.deletion_scope(case_id, owner_id)
        ):
            previous = await self.get_brief(case_id)
            if expected_version is not None and expected_version != previous.version:
                raise stale_version(
                    reason="brief_version_changed", brief_version=previous.version
                )
            return await self._write_brief(
                case_id, previous, text
            ), text != previous.text

    async def _write_brief(
        self, case_id: str, previous: CaseBrief, text: str
    ) -> CaseBrief:
        group_id = self.settings.group_id(case_id)
        brief = CaseBrief(
            version=previous.version + 1,
            text=text,
            updated_at_ts=time.time_ns() // 1_000_000,
        )
        await self.store.upsert_brief_version(
            group_id=group_id,
            brief_id=uuid4().hex,
            case_id=case_id,
            **brief.model_dump(),
        )
        await self.store.upsert_decision(
            group_id=group_id,
            case_id=case_id,
            decision_id=uuid4().hex,
            object_type="brief",
            object_id=case_id,
            action="brief_update",
            actor="analyst",
            inputs={},
            before=previous.model_dump(),
            after=brief.model_dump(),
            created_at_ts=brief.updated_at_ts,
        )
        return brief

    async def resolve_resource(
        self, kind: str, resource_id: str, owner_id: str | None
    ) -> str:
        found = await self.store.find_resource_owner(
            namespace=self.settings.namespace,
            owner_id=owner_id,
            resource_kind=kind,
            resource_id=resource_id,
        )
        if found is None or found[1] != self.settings.group_id(found[0]):
            raise not_found()
        await self.require_case(found[0], owner_id)
        return found[0]

    def deletion_scope(self, case_id: str, owner_id: str | None) -> dict[str, Any]:
        return {
            "group_id": self.settings.group_id(case_id),
            "namespace": self.settings.namespace,
            "case_id": case_id,
            "owner_id": owner_id,
        }

    async def require_deletion_scope(self, case_id: str, owner_id: str | None) -> None:
        await self.store.require_case_deletion_scope(
            **self.deletion_scope(case_id, owner_id)
        )

    async def delete_case(
        self, case_id: str, owner_id: str | None, bus: CaseEventBus, agent: AgentService
    ) -> None:
        scope = self.deletion_scope(case_id, owner_id)
        group_id = scope["group_id"]
        pending = False
        try:
            async with self.store.case_transaction(**scope, allow_deleting=True):
                await self.store.mark_case_deleting(group_id, case_id)
            pending = True
            bus.pause_case(case_id)
            async with asyncio.timeout(5):
                await agent.cancel_case(case_id)
            async with self.store.case_transaction(**scope, allow_deleting=True) as tx:
                await delete_case_graph(tx, group_id)
                await self.store.delete_case_overlays(group_id)
                await to_thread.run_sync(self.file_store.remove_case_files, case_id)
            pending = False
            bus.close_case(case_id)
        except Exception as exc:
            if isinstance(exc, AppError) and not pending:
                raise
            raise AppError(
                500,
                "invalid_state",
                "Case deletion could not be completed",
                {"reason": "case_deletion_pending"} if pending else None,
            ) from exc
        finally:
            if pending:
                bus.close_case(case_id, pending=True)
