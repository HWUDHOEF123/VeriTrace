"""Compose source and graph object deletion with shared review cleanup."""

from __future__ import annotations

from collections.abc import Sequence

from app.store.base import _rows
from app.store.deletion_objects import ObjectDeletionOps
from app.store.deletion_sources import SourceDeletionOps


class DeletionOps(SourceDeletionOps, ObjectDeletionOps):
    async def _delete_graph_objects(self, tx, group_id, case_id, entities, relations):
        for label, key, ids in (
            ("VT_Evidence", "relation_id", relations),
            ("VT_Relation", "id", relations),
            ("IG_EntityOverlay", "entity_id", entities),
            ("Entity", "uuid", entities),
        ):
            if not ids:
                continue
            await _rows(
                tx,
                f"""
                MATCH (n:{label} {{group_id:$group_id}})
                WHERE n.{key} IN $ids
                DETACH DELETE n
                """,
                group_id=group_id,
                ids=ids,
            )
        if not entities:
            return
        layout = await self._layout(tx, group_id, case_id)
        positions = layout["positions"]
        if set(entities) & positions.keys():
            await self._write_layout(
                tx,
                group_id,
                case_id,
                layout["version"] + 1,
                {i: p for i, p in positions.items() if i not in entities},
            )

    @staticmethod
    async def _delete_dependent_reviews(
        tx, group_id: str, relation_ids: Sequence[str], *, source_id: str | None = None
    ) -> tuple[set[str], list[str]]:
        rows = await _rows(
            tx,
            """
            MATCH (r:VT_ReviewItem {group_id:$group_id})-
                  [:CONFLICT_MEMBER|TARGET|TRIGGER_RELATION|TRIGGER_EVIDENCE]->(target {group_id:$group_id})
            WHERE (target:VT_Relation AND target.id IN $relations)
               OR (target:VT_Evidence AND (target.relation_id IN $relations OR target.source_id=$source_id))
            WITH DISTINCT r ORDER BY r.id
            OPTIONAL MATCH (r)-[:CONFLICT_MEMBER]->(member:VT_Relation {group_id:$group_id})
            WITH r, r.id AS id, collect(member.id) AS members
            DETACH DELETE r RETURN id, members ORDER BY id
            """,
            group_id=group_id,
            relations=list(relation_ids),
            source_id=source_id,
        )
        return {i for r in rows for i in r["members"]} - set(relation_ids), [
            r["id"] for r in rows
        ]
