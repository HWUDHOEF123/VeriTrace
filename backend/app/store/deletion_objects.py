"""Graph object deletion preview and target-version confirmation."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from uuid import uuid4

from app.errors import AppError, invalid_state, not_found, stale_version
from app.store.agent_sessions import stale_deleted_target_proposals
from app.store.base import Props, _identity, _rows


class ObjectDeletionOps:
    async def _object_preview(self, tx, group_id, case_id, entity_ids, relation_ids):
        parents = await self._parents(tx, group_id)
        roots = self._roots(parents)
        entities = entity_ids | {i for i, root in roots.items() if root in entity_ids}
        if entity_ids - parents.keys():
            raise not_found("Graph deletion target is missing")
        rows = await _rows(
            tx,
            """
            MATCH (c:IG_Case {group_id:$group_id,id:$case_id})
            RETURN c.version AS version,
                $delete_entities AND EXISTS {
                    MATCH (:IG_Chunk {group_id:$group_id,status:'processing'})
                } AS busy
            """,
            group_id=group_id,
            case_id=case_id,
            delete_entities=bool(entities),
        )
        relation_rows = await _rows(
            tx,
            """
            MATCH (r:VT_Relation {group_id:$group_id})
            WHERE r.id IN $relations OR EXISTS {
                MATCH (r)-[:FROM|TO]->(e:Entity {group_id:$group_id})
                WHERE e.uuid IN $entities
            }
            RETURN r.id AS id, coalesce(r.version,0) AS version ORDER BY id
            """,
            group_id=group_id,
            entities=sorted(entities),
            relations=sorted(relation_ids),
        )
        relation_versions = {r["id"]: r["version"] for r in relation_rows}
        if relation_ids - relation_versions.keys():
            raise not_found("Graph deletion target is missing")
        deleted = list(relation_versions)
        review_rows = await _rows(
            tx,
            """
            MATCH (r:VT_ReviewItem {group_id:$group_id})-
                  [:CONFLICT_MEMBER|TARGET|TRIGGER_RELATION|TRIGGER_EVIDENCE]->(target {group_id:$group_id})
            WHERE (target:VT_Relation AND target.id IN $relations)
               OR (target:VT_Evidence AND target.relation_id IN $relations)
            RETURN DISTINCT r.id AS id ORDER BY id
            """,
            group_id=group_id,
            relations=deleted,
        )
        return {
            "version": rows[0]["version"],
            "can_delete": not rows[0]["busy"],
            "blocked_reason": "source_busy" if rows[0]["busy"] else None,
            "deleted_entity_ids": sorted(entities),
            "deleted_relation_ids": deleted,
            "target_versions": {i: parents[i]["version"] for i in sorted(entities)}
            | relation_versions,
            "affected_review_ids": [r["id"] for r in review_rows],
            "affected_merge_ids": sorted(
                row["link"]["merge_id"]
                for i, row in parents.items()
                if row["link"] and (i in entities or row["parent"] in entities)
            ),
        }

    async def preview_object_deletion(
        self,
        *,
        group_id: str,
        case_id: str,
        entity_ids: Sequence[str] = (),
        relation_ids: Sequence[str] = (),
    ) -> Props:
        entities = {_identity(i, "entity ID") for i in entity_ids}
        relations = {_identity(i, "relation ID") for i in relation_ids}
        if not (entities or relations):
            raise AppError(422, "invalid_state", "Select a graph deletion target")
        async with self.case_transaction(group_id, case_id) as tx:
            return await self._object_preview(
                tx, group_id, case_id, entities, relations
            )

    async def delete_objects(
        self,
        *,
        group_id: str,
        case_id: str,
        expected_target_versions: Mapping[str, int],
        entity_ids: Sequence[str] = (),
        relation_ids: Sequence[str] = (),
    ) -> Props:
        entities = {_identity(i, "entity ID") for i in entity_ids}
        relations = {_identity(i, "relation ID") for i in relation_ids}
        if not (entities or relations):
            raise AppError(422, "invalid_state", "Select a graph deletion target")
        async with self.case_transaction(group_id, case_id) as tx:
            try:
                preview = await self._object_preview(
                    tx, group_id, case_id, entities, relations
                )
            except AppError as exc:
                if exc.code != "not_found":
                    raise
                raise stale_version(reason="target_revision_changed") from exc
            if not preview["can_delete"]:
                raise invalid_state("A chunk is processing", {"reason": "source_busy"})
            if preview["target_versions"] != expected_target_versions:
                raise stale_version(reason="target_revision_changed")
            entities = preview["deleted_entity_ids"]
            relations = preview["deleted_relation_ids"]
            affected, deleted_reviews = await self._delete_dependent_reviews(
                tx, group_id, relations
            )
            lineage = await _rows(
                tx,
                """
                MATCH (r:VT_Relation {group_id:$group_id})-[:DERIVED_FROM]->
                      (target:VT_Relation {group_id:$group_id})
                WHERE target.id IN $ids AND NOT r.id IN $ids
                RETURN DISTINCT r.id AS id
                """,
                group_id=group_id,
                ids=relations,
            )
            patches = {i: {} for i in affected | {r["id"] for r in lineage}}
            patches.update(
                await self._auto_verification(
                    tx, group_id, affected, include_peers=True
                )
            )
            await self._patch(tx, group_id, "VT_Relation", patches)
            await self._delete_graph_objects(tx, group_id, case_id, entities, relations)
            await stale_deleted_target_proposals(
                tx, group_id, set(entities), set(relations), set(deleted_reviews)
            )
            version = await self._advance(tx, group_id, case_id)
            await self._record_decision(
                tx,
                group_id,
                uuid4().hex,
                "delete_objects",
                [
                    {"label": label, "id": i, "version": preview["target_versions"][i]}
                    for label, ids in (("Entity", entities), ("VT_Relation", relations))
                    for i in ids
                ],
                {
                    "entity_ids": sorted(entity_ids),
                    "relation_ids": sorted(relation_ids),
                },
                {
                    "entities": [{"id": i} for i in entities],
                    "relations": [{"id": i} for i in relations],
                    "affected_review_ids": preview["affected_review_ids"],
                    "affected_merge_ids": preview["affected_merge_ids"],
                    "version": version,
                },
                undoable=False,
                object_type="case",
                object_id=case_id,
            )
            return preview | {"version": version}
