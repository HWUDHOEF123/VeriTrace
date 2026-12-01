"""Read and project the case rows used to build SnapshotV2."""

import json
from collections import defaultdict
from collections.abc import Callable
from typing import Any

from app.errors import AppError, _snapshot_busy
from app.neo4j_store import Neo4jStore
from app.snapshot.v2_builder import RawV2CaseGraph
from app.v2_schemas import (
    CaseInfoV2,
    CaseSettingsV2,
    LayoutState,
    SourceV2,
    ThinkingSettings,
)
from app.v2_store import V2Neo4jStore


def project_case_info(doc: dict[str, Any]) -> CaseInfoV2:
    settings = doc.get("settings") or json.loads(doc.get("settings_json") or "{}")
    return CaseInfoV2(
        id=doc["id"],
        name=doc["name"],
        template=doc["template"],
        template_version=doc["template_version"],
        timezone=doc["timezone"],
        settings=CaseSettingsV2(
            thinking=ThinkingSettings.model_validate(settings.get("thinking") or {}),
            known_aliases=settings.get("known_aliases", []),
        ),
        read_only=False,
        is_sample=False,
        deletion_pending=bool(doc.get("deletion_pending")),
    )


def _evidence(row: dict[str, Any]) -> dict[str, Any]:
    return row | {
        "auto_tags": row.get("auto_tags") or [],
        "diagnostics": row.get("diagnostics") or [],
    }


class V2StoreSnapshotReadPort:
    """Normalize the store's raw rows for the v2 snapshot builders."""

    def __init__(
        self,
        store: V2Neo4jStore,
        directory_store: Neo4jStore,
        project_source: Callable[[dict[str, Any]], SourceV2],
    ) -> None:
        self.store = store
        self.directory_store = directory_store
        self._project_source = project_source

    async def get_case_versions(
        self, group_id: str, case_id: str
    ) -> tuple[int, int, int]:
        return await self.store.get_case_versions(group_id, case_id)

    async def _read_graph(
        self, group_id: str, case_id: str, *, include_snapshot_details: bool
    ) -> dict[str, Any]:
        for _ in range(3):
            try:
                return await self.store.read_case_graph_raw(
                    group_id, case_id, include_snapshot_details=include_snapshot_details
                )
            except AppError as exc:
                if exc.code != "stale_version":
                    raise
        raise _snapshot_busy()

    async def read_snapshot_sources(
        self, group_id: str, case_id: str
    ) -> list[SourceV2]:
        fields = ", ".join(
            f".{name}" for name in SourceV2.model_fields if name != "stage"
        )
        rows = await self.directory_store.execute_query_scoped(
            f"""
            MATCH (s:IG_Source {{group_id:$group_id,case_id:$case_id}})
            WHERE NOT coalesce(s.deletion_pending,false) AND NOT coalesce(s.deleted,false)
                  AND s.deleted_at_ts IS NULL
            RETURN s{{{fields}, .display_title, .tier, .image_ids_json}} AS props ORDER BY s.id
            """,
            group_id=group_id,
            params={"case_id": case_id},
        )
        sources = []
        for item in rows:
            row = item["props"]
            if row.get("image_ids") is None and row.get("image_ids_json") is not None:
                row = row | {"image_ids": json.loads(row["image_ids_json"])}
            sources.append(self._project_source(row))
        return sources

    async def read_snapshot_layout(self, group_id: str, case_id: str) -> LayoutState:
        layout = await self.directory_store.get_layout(
            group_id=group_id, layout_id=case_id
        )
        return LayoutState(
            version=layout["version"] if layout else 0,
            positions=layout["positions"] if layout else {},
        )

    async def read_raw_case_graph(
        self, group_id: str, case_id: str, *, layout: LayoutState | None = None
    ) -> RawV2CaseGraph:
        """Normalize graph rows and use the caller's layout when supplied."""
        raw = await self._read_graph(
            group_id, case_id, include_snapshot_details=layout is None
        )
        if layout is None:
            layout = LayoutState.model_validate(raw["layout"])
        lineage = defaultdict(list)
        for row in raw["derived_from"]:
            lineage[row["relation_id"]].append({"kind": row["kind"], "id": row["id"]})
        for row in raw["relations"]:
            for flag in ("evidence_deleted", "hidden"):
                row[flag] = bool(row.get(flag))
        for row in raw["entities"]:
            if row.get("created_at_ts") is None and row.get("created_at") is not None:
                row["created_at_ts"] = int(
                    row["created_at"].to_native().timestamp() * 1000
                )
            if row.get("vt_manual_type") is not None:
                row["manual_metadata"] = {
                    "name": row["vt_manual_name"],
                    "type": row["vt_manual_type"],
                    "aliases": row.get("vt_manual_aliases") or [],
                    "notes": row.get("vt_manual_notes"),
                }
            row["aliases"] = row.get("aliases") or row.get("vt_manual_aliases") or []
        first_mention = {
            row["uuid"]: row["first_mention_ts"]
            for row in raw["entities"]
            if row.get("first_mention_ts") is not None
        }
        for evidence in raw["evidences"]:
            ts = evidence["reference_time_ts"]
            for entity_id in (evidence["raw_from_entity"], evidence["raw_to_entity"]):
                first_mention[entity_id] = min(first_mention.get(entity_id, ts), ts)
        return RawV2CaseGraph(
            case=project_case_info(raw["case"]),
            version=raw["case"]["version"],
            layout=layout,
            entities=raw["entities"],
            relations=[
                row | {"derived_from": lineage[row["id"]]} for row in raw["relations"]
            ],
            evidences=[_evidence(row) for row in raw["evidences"]],
            reviews=raw["reviews"],
            merges=raw["merges"],
            entity_overlays={row["entity_id"]: row for row in raw["entity_overlays"]},
            first_mention_ts=first_mention,
        )
