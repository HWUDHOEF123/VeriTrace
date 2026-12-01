"""Scoped decision history from case and graph records [F4][08]."""

import json

from app.config import Settings
from app.neo4j_store import Neo4jStore
from app.v2_schemas import CaseInfoV2, DecisionRecordV2
from app.v2_store import Props, V2Neo4jStore, decision_object_identity


def graph_decision_records(rows: list[Props], case_id: str) -> list[DecisionRecordV2]:
    records = []
    for row in rows:
        targets = json.loads(row["target_revisions_json"])
        before, after = (
            json.loads(row["before_json"]),
            json.loads(row["after_json"]),
        )
        inputs = {"target_revisions": targets}
        if origin_json := row.get("origin_json"):
            inputs.update(json.loads(origin_json))
        object_type, object_id = decision_object_identity(row, before, targets)
        if "parents" in before:
            linked_parents = (before if row.get("caused_by_decision_id") else after)[
                "parents"
            ]
            inputs.update(
                canonical_id=object_id,
                alias_ids=list(linked_parents),
                merge_ids=[
                    item["link"]["merge_id"] for item in linked_parents.values()
                ],
            )
        records.append(
            DecisionRecordV2(
                id=row["id"],
                case_id=case_id,
                object_type=object_type,
                object_id=object_id,
                action=row["action"],
                actor="analyst",
                inputs=inputs,
                before=before,
                after=after,
                note=after.get("review", {}).get("resolution_note"),
                caused_by_decision_id=row.get("caused_by_decision_id"),
                undone=row.get("undone_at_ts") is not None,
                undone_by_decision_id=row.get("undone_by_decision_id"),
                created_at_ts=row["created_at_ts"],
                undo=row["undo"],
            )
        )
    return records


def filter_decisions(
    rows: list[DecisionRecordV2], filters: dict[str, str], *, include_layout: bool
) -> list[DecisionRecordV2]:
    return sorted(
        (
            row
            for row in rows
            if (include_layout or row.object_type != "layout")
            and all(getattr(row, key) == value for key, value in filters.items())
        ),
        key=lambda row: (row.created_at_ts, row.id),
        reverse=True,
    )


class DecisionService:
    def __init__(self, settings: Settings, metadata: Neo4jStore, graph: V2Neo4jStore):
        self._settings = settings
        self._metadata = metadata
        self._graph = graph

    async def list(
        self,
        case: CaseInfoV2,
        filters: dict[str, str],
        limit: int | None,
        *,
        include_layout: bool,
    ) -> list[DecisionRecordV2]:
        group_id = self._settings.group_id(case.id)
        metadata = await self._metadata.read_case_decisions(
            group_id, case.id, filters=filters, include_layout=include_layout
        )
        records = [
            DecisionRecordV2.model_validate(
                {key: row.get(key) for key in DecisionRecordV2.model_fields}
                | {
                    "undo": {
                        "eligible": False,
                        "reason": (
                            "already_undone" if row.get("undone") else "irreversible"
                        ),
                    }
                }
            )
            for row in metadata
        ]
        graph = await self._graph.read_filtered_graph_decisions(
            group_id, case.id, filters=filters, limit=limit
        )
        records.extend(graph_decision_records(graph, case.id))
        return filter_decisions(records, filters, include_layout=include_layout)
