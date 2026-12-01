"""Relation projection inputs and persistence helpers."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Literal

from app.errors import AppError
from app.review.models import (
    EvidenceRecord,
    RelationStateInput,
    review_dedup_key,
)
from app.review.projection import (
    is_conflict_exempt,
    material_conflict_members,
    project_relation,
)
from app.store.base import (
    Props,
    _identity,
    _rows,
    active_source_where,
)


def _project(
    fields: Props,
    evidence: list[Props],
    conflict: bool,
    *,
    on_incompatible_interval: Literal["preserve", "clear", "raise"] = "preserve",
) -> Props:
    # Phase 1 publication callers could omit corroboration fields.
    observations = tuple(
        EvidenceRecord.model_validate(item)
        for item in evidence
        if "source_tier" in item
    )
    fallback = not observations and fields.get("valid_at_ts") is None
    state = RelationStateInput.model_validate(
        fields
        | {
            "evidences": observations,
            "has_material_open_conflict": conflict,
            "verification_state": fields.get("verification_state") or "unverified",
            "verification_origin": fields.get("verification_origin") or "auto",
            "valid_at_ts": (
                fields.get("display_valid_at_ts")
                if fallback
                else fields.get("valid_at_ts")
            ),
            "confidence": fields.get("confidence_override", fields.get("confidence")),
        }
    )
    try:
        projection = project_relation(
            state, on_incompatible_interval=on_incompatible_interval
        ).model_dump()
    except ValueError as exc:
        raise AppError(422, "invalid_state", str(exc)) from exc
    if fallback and fields.get("valid_at_ts_override") is None:
        projection.update(valid_at_ts=None, valid_at_inferred=True)
    projection["evidence_count"] = len(evidence)
    return projection


class ProjectionOps:
    async def read_review_keys(
        self, group_id: str, relation_ids: set[str]
    ) -> tuple[set[tuple[Any, ...]], set[tuple[Any, ...]]]:
        _identity(group_id, "group_id")
        if not relation_ids:
            return set(), set()
        async with self._driver.session() as session:
            rows = await _rows(
                session,
                """
                MATCH (relation:VT_Relation {group_id:$group_id})
                      <-[:CONFLICT_MEMBER|TARGET|TRIGGER_RELATION]-
                      (item:VT_ReviewItem {group_id:$group_id})
                WHERE relation.id IN $ids
                WITH DISTINCT item
                RETURN item.kind AS kind, item.status AS status,
                       item.proposed_invalid_at_ts AS proposed_invalid_at_ts,
                       [(item)-[:CONFLICT_MEMBER]->(m:VT_Relation {group_id:$group_id}) | m.id]
                           AS conflict_relation_ids,
                       head([(item)-[:TARGET]->(t:VT_Relation {group_id:$group_id}) | t.id])
                           AS target_relation_id,
                       head([(item)-[:TRIGGER_RELATION]->(r:VT_Relation {group_id:$group_id}) | r.id])
                           AS trigger_relation_id,
                       head([(item)-[:TRIGGER_EVIDENCE]->(e:VT_Evidence {group_id:$group_id}) | e.id])
                           AS trigger_evidence_id
                """,
                group_id=group_id,
                ids=sorted(relation_ids),
            )
        keyed = [(review_dedup_key(row), row["status"]) for row in rows]
        return {key for key, _ in keyed}, {
            key for key, status in keyed if status == "open"
        }

    async def _projection_inputs(
        self,
        tx,
        group_id: str,
        relation_ids: set[str],
        *,
        pending: Mapping[str, Props] | None = None,
        include_peers: bool = False,
    ) -> dict[str, Props]:
        affected, inputs, conflicts = await self._projection_context(
            tx, group_id, relation_ids, include_peers=include_peers
        )
        for i, fields in (pending or {}).items():
            if i in inputs:
                relation = inputs[i]["relation"]
                for key, value in fields.items():
                    if value is None:
                        relation.pop(key, None)
                    else:
                        relation[key] = value
        material = material_conflict_members(
            conflicts,
            {
                i
                for i, row in inputs.items()
                if is_conflict_exempt(row["relation"], len(row["evidence"]))
            },
        )
        return {
            i: inputs[i] | {"has_material_open_conflict": i in material}
            for i in affected & inputs.keys()
        }

    async def read_publication_projection_context(
        self, group_id: str, relation_ids: set[str]
    ) -> tuple[set[str], dict[str, Props], list[Props]]:
        _identity(group_id, "group_id")
        async with self._driver.session() as session:
            return await self._projection_context(
                session, group_id, relation_ids, include_peers=True
            )

    async def _projection_context(
        self, tx, group_id: str, ids: set[str], *, include_peers: bool = False
    ) -> tuple[set[str], dict[str, Props], list[Props]]:
        if not ids:
            return set(), {}, []
        conflicts = await self._open_conflicts(tx, group_id, ids)
        members = {i for row in conflicts for i in row["conflict_relation_ids"]}
        affected = ids | members if include_peers else ids
        if affected != ids:
            conflicts = await self._open_conflicts(tx, group_id, affected)
            members = {i for row in conflicts for i in row["conflict_relation_ids"]}
        inputs = await self._relation_observations(tx, group_id, affected | members)
        return affected, inputs, conflicts

    @staticmethod
    async def _open_conflicts(tx, group_id: str, ids: set[str]) -> list[Props]:
        return await _rows(
            tx,
            """
            MATCH (r:VT_Relation {group_id:$group_id})<-[:CONFLICT_MEMBER]-
                  (item:VT_ReviewItem {group_id:$group_id,kind:'conflict',status:'open'})
            WHERE r.id IN $ids
            WITH DISTINCT item
            MATCH (item)-[:CONFLICT_MEMBER]->(member:VT_Relation {group_id:$group_id})
            WITH item, member.id AS member_id ORDER BY item.id, member_id
            RETURN item.id AS id, item.creation_origin AS creation_origin, item.material AS material,
                   collect(DISTINCT member_id) AS conflict_relation_ids
            """,
            group_id=group_id,
            ids=sorted(ids),
        )

    @staticmethod
    async def _relation_observations(
        tx, group_id: str, ids: set[str]
    ) -> dict[str, Props]:
        rows = await _rows(
            tx,
            f"""
                MATCH (c:IG_Case {{group_id:$group_id}}),
                      (r:VT_Relation {{group_id:$group_id}}) WHERE r.id IN $ids
                OPTIONAL MATCH (r)<-[:SUPPORTS]-(e:VT_Evidence {{group_id:$group_id}})
                               -[:FROM_SOURCE]->(s:IG_Source {{group_id:$group_id}})
                WHERE coalesce(e.record_kind,'source_excerpt')='source_excerpt'
                  AND s.id=e.source_id AND s.case_id=c.id AND {active_source_where()}
                WITH r, collect(DISTINCT e{{.*,lineage_id:s.lineage_id}}) AS evidence
                OPTIONAL MATCH (r)<-[:SUPPORTS]-(a:VT_Evidence {{group_id:$group_id,record_kind:'analyst_record'}})
                RETURN r.id AS id, properties(r) AS relation, evidence,
                       a{{.id,.record_kind,.statement,.modality,.note,.created_at_ts}} AS analyst_record
            """,
            group_id=group_id,
            ids=sorted(ids),
        )
        for row in rows:
            relation = row["relation"]
            relation["analyst_record"] = row.pop("analyst_record")
            if "confidence_override" in relation:
                relation["confidence"] = relation["confidence_override"]
        return {row["id"]: row for row in rows}

    async def read_publication_entities(
        self, group_id: str, entity_ids: set[str]
    ) -> dict[str, Props]:
        _identity(group_id, "group_id")
        async with self._driver.session() as session:
            return await self._nodes(session, group_id, "Entity", entity_ids)

    async def _auto_verification(
        self,
        tx,
        group_id: str,
        relation_ids: set[str],
        *,
        pending: Mapping[str, Props] | None = None,
        include_peers: bool = False,
    ) -> dict[str, Props]:
        inputs = await self._projection_inputs(
            tx, group_id, relation_ids, pending=pending, include_peers=include_peers
        )
        patches = {}
        for i, row in inputs.items():
            relation = row["relation"]
            if (relation.get("verification_origin") or "auto") == "auto":
                fields = _project(
                    relation, row["evidence"], row["has_material_open_conflict"]
                )
                if fields["verification_state"] != (
                    relation.get("verification_state") or "unverified"
                ):
                    patches[i] = {"verification_state": fields["verification_state"]}
        return patches
