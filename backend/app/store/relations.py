"""Relation recall, analyst edits, time edits, and visibility."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from heapq import nsmallest
from math import isfinite
from uuid import uuid4

from pydantic import MISSING

from app.errors import AppError, not_found, stale_version
from app.store.agent_writes import AgentMutation, mutation_transaction
from app.store.base import (
    Props,
    _changed,
    _identity,
    _now,
    _rows,
    active_source_where,
)
from app.store.projection_io import _project

RELATION_RECALL_LIMIT = 20


def select_candidate_rows(rows: Iterable[Props], limit: int) -> list[Props]:
    def rank(row: Props) -> tuple:
        relation, score = row["relation"], row["score"]
        return (
            relation.get("invalid_at_ts") is not None,
            relation.get("verification_state") == "refuted",
            score is None,
            -(score or 0),
            relation["id"],
        )

    buckets = {True: [], False: []}
    for row in rows:
        buckets[row["exact_endpoints"]].append(row)
    exact = nsmallest(limit, buckets[True], key=rank)
    non_exact = nsmallest(limit, buckets[False], key=rank)
    exact_quota = max(1, limit // 2)
    exact_count = min(len(exact), max(exact_quota, limit - len(non_exact)))
    return exact[:exact_count] + non_exact[: limit - exact_count]


class RelationOps:
    async def recall_candidate_relations(
        self,
        *,
        group_id: str,
        from_entity: str,
        to_entity: str,
        embedding: Sequence[float] | None,
        limit: int = RELATION_RECALL_LIMIT,
        exclude_relation_id: str | None = None,
    ) -> list[Props]:
        _identity(group_id, "group_id")
        _identity(from_entity, "from_entity")
        _identity(to_entity, "to_entity")
        if embedding is not None and (
            not embedding
            or not all(isfinite(v) for v in embedding)
            or not any(embedding)
        ):
            raise ValueError("embedding must be a finite nonzero vector")
        if type(limit) is not int or limit < 1:
            raise ValueError("limit must be a positive integer")
        async with self._driver.session() as session:
            rows = await _rows(
                session,
                """
                UNWIND [true, false] AS exact
                CALL {
                WITH exact
                MATCH (anchor:Entity {group_id:$group_id})
                WHERE anchor.uuid IN [$from_entity,$to_entity]
                MATCH p=(anchor)-[:VT_MERGED_INTO*0..]->(root:Entity {group_id:$group_id})
                WHERE all(n IN nodes(p) WHERE n.group_id=$group_id)
                  AND NOT (root)-[:VT_MERGED_INTO]->(:Entity {group_id:$group_id})
                MATCH members=(member:Entity {group_id:$group_id})-[:VT_MERGED_INTO*0..]->(root)
                WHERE all(n IN nodes(members) WHERE n.group_id=$group_id)
                MATCH (r:VT_Relation {group_id:$group_id})-[:FROM|TO]->(member)
                WHERE $excluded IS NULL OR r.id<>$excluded
                WITH DISTINCT r, exact
                MATCH (r)-[:FROM]->(a:Entity {group_id:$group_id}),
                      (r)-[:TO]->(b:Entity {group_id:$group_id})
                WHERE (a.uuid=$from_entity AND b.uuid=$to_entity)=exact
                WITH r, a, b, exact,
                     CASE WHEN size(r.embedding)=size($embedding) AND any(v IN r.embedding WHERE v<>0)
                          THEN vector.similarity.cosine(r.embedding,$embedding) END AS score
                WHERE exact OR score IS NOT NULL OR $embedding IS NULL OR r.origin='manual'
                ORDER BY r.invalid_at_ts IS NOT NULL,
                         coalesce(r.verification_state='refuted', false),
                         score IS NULL, score DESC, r.id ASC LIMIT $limit
                RETURN r{.*, statement:coalesce(r.statement_override,r.statement),
                         base_statement:CASE WHEN r.statement_override<>r.statement THEN r.statement END} AS relation,
                       a.uuid AS from_entity, b.uuid AS to_entity,
                       exact AS exact_endpoints, score
                }
                RETURN relation, from_entity, to_entity, exact_endpoints, score
            """,
                group_id=group_id,
                from_entity=from_entity,
                to_entity=to_entity,
                embedding=list(embedding) if embedding is not None else None,
                excluded=exclude_relation_id,
                limit=limit,
            )
        return select_candidate_rows(rows, limit)

    async def create_manual_relation(
        self,
        *,
        group_id: str,
        case_id: str,
        expected_version: int,
        from_entity: str,
        to_entity: str,
        relation_type: str,
        predicate: str,
        statement: str,
        modality: str,
        valid_at_ts: int,
        verification_state: str = "unverified",
        note: str | None = None,
        asserted_by: str | None = None,
        tags: Sequence[str] = (),
        invalid_at_ts: int | None = None,
        confidence: str | None = None,
        derived_from: Sequence[Props] = (),
        agent: AgentMutation | None = None,
    ) -> Props:
        endpoints = {
            _identity(from_entity, "from_entity"),
            _identity(to_entity, "to_entity"),
        }
        if len(endpoints) != 2:
            raise AppError(422, "invalid_state", "Relation endpoints must be distinct")
        lineage = {"relation": set(), "source": set()}
        for ref in derived_from:
            lineage[ref["kind"]].add(_identity(ref["id"], "derived_from id"))
        relation_id = uuid4().hex
        created_at_ts = _now()
        fields = {
            "raw_from_entity": from_entity,
            "raw_to_entity": to_entity,
            "relation_type": relation_type,
            "predicate": predicate,
            "statement": statement,
            "statement_override": statement,
            "modality": modality,
            "asserted_by": asserted_by,
            "asserted_by_override": asserted_by,
            "tags": list(tags),
            "tags_override": list(tags),
            "base_valid_at_ts": valid_at_ts,
            "valid_at_ts": valid_at_ts,
            "invalid_at_ts": invalid_at_ts,
            "origin": "manual",
            "verification_state": verification_state,
            "verification_origin": "auto"
            if verification_state == "unverified"
            else "manual",
            "created_at_ts": created_at_ts,
            "evidence_deleted": False,
            "confidence": confidence,
            "confidence_override": confidence,
            "confidence_origin": "manual" if confidence is not None else "auto",
        }
        async with mutation_transaction(self, group_id, case_id, agent) as tx:
            if (
                endpoints
                != (await self._nodes(tx, group_id, "Entity", endpoints)).keys()
            ):
                raise not_found("Relation endpoint is missing")
            for kind, label in (("relation", "VT_Relation"), ("source", "IG_Source")):
                if not lineage[kind]:
                    continue
                source_filter = (
                    f"AND n.case_id=$case_id AND {active_source_where('n')}"
                    if kind == "source"
                    else ""
                )
                rows = await _rows(
                    tx,
                    f"""
                    MATCH (n:{label} {{group_id:$group_id}})
                    WHERE n.id IN $ids {source_filter}
                    RETURN n.id AS id
                    """,
                    group_id=group_id,
                    case_id=case_id,
                    ids=sorted(lineage[kind]),
                )
                if lineage[kind] != {r["id"] for r in rows}:
                    raise not_found("Derived-from reference is missing")
            await self._check_version(tx, group_id, case_id, expected_version)
            await _rows(
                tx,
                """
                MATCH (a:Entity {group_id:$group_id,uuid:$from_entity}),
                      (b:Entity {group_id:$group_id,uuid:$to_entity})
                CREATE (r:VT_Relation {group_id:$group_id,id:$id,version:1})
                SET r += $fields
                CREATE (r)-[:FROM]->(a), (r)-[:TO]->(b)
                WITH r
                OPTIONAL MATCH (n {group_id:$group_id})
                WHERE (n:VT_Relation AND n.id IN $relations)
                   OR (n:IG_Source AND n.id IN $sources AND n.case_id=$case_id)
                FOREACH (ref IN CASE WHEN n IS NULL THEN [] ELSE [n] END |
                    CREATE (r)-[:DERIVED_FROM]->(ref))
                """,
                group_id=group_id,
                case_id=case_id,
                id=relation_id,
                from_entity=from_entity,
                to_entity=to_entity,
                relations=sorted(lineage["relation"]),
                sources=sorted(lineage["source"]),
                fields=fields | _project(fields, [], False),
            )
            await self._write_analyst_records(
                tx,
                group_id,
                [
                    {
                        "id": f"ar-{relation_id}",
                        "relation_id": relation_id,
                        "statement": statement,
                        "modality": modality,
                        "note": note,
                        "created_at_ts": created_at_ts,
                    }
                ],
            )
            return {
                "id": relation_id,
                "version": await self._advance(tx, group_id, case_id),
            }

    @staticmethod
    async def _write_analyst_records(tx, group_id: str, records: list[Props]) -> None:
        await _rows(
            tx,
            """
            UNWIND $records AS record
            MATCH (r:VT_Relation {group_id:$group_id,id:record.relation_id})
            CREATE (a:VT_Evidence {group_id:$group_id,id:record.id,record_kind:'analyst_record'})
            SET a += record
            CREATE (a)-[:SUPPORTS]->(r)
            """,
            group_id=group_id,
            records=records,
        )

    async def _relation_for_edit(
        self, tx, group_id: str, relation_id: str, expected_version: int
    ) -> Props:
        _identity(relation_id, "relation_id")
        inputs = await self._projection_inputs(tx, group_id, {relation_id})
        if relation_id not in inputs:
            raise not_found("Relation is missing")
        current = inputs[relation_id]
        version = current["relation"]["version"]
        if version != expected_version:
            raise stale_version(reason="relation_version_changed")
        return current

    async def patch_relation(
        self,
        *,
        group_id: str,
        case_id: str,
        relation_id: str,
        expected_version: int,
        statement: str | MISSING = MISSING,
        tags: list[str] | MISSING = MISSING,
        hidden: bool | MISSING = MISSING,
        verification_state: str | None | MISSING = MISSING,
        confidence: str | None | MISSING = MISSING,
        agent: AgentMutation | None = None,
    ) -> Props:
        if hidden is not MISSING and type(hidden) is not bool:
            raise AppError(422, "invalid_state", "Visibility must be a boolean")
        async with mutation_transaction(self, group_id, case_id, agent) as tx:
            row = await self._relation_for_edit(
                tx, group_id, relation_id, expected_version
            )
            relation = row["relation"]
            patch = {
                key: value
                for key, value in {
                    "statement_override": statement,
                    "tags_override": tags,
                    "hidden": hidden,
                }.items()
                if value is not MISSING
            }
            for field, value in (
                ("verification_state", verification_state),
                ("confidence", confidence),
            ):
                if value is not MISSING:
                    origin = (
                        "verification_origin"
                        if field == "verification_state"
                        else "confidence_origin"
                    )
                    patch[origin] = "auto" if value is None else "manual"
                    if field == "confidence":
                        patch["confidence_override"] = value
                    elif value is not None:
                        patch[field] = value
            if patch:
                projected = _project(
                    relation | patch, row["evidence"], row["has_material_open_conflict"]
                )
                keys = {
                    "statement",
                    "tags",
                    "verification_state",
                    "verification_origin",
                    "confidence",
                    "confidence_origin",
                }
                patch = _changed(
                    relation | {"hidden": relation.get("hidden", False)},
                    patch | {key: projected[key] for key in keys},
                )
            if not patch and not (agent and agent.preview):
                return {
                    "version": await self._check_version(tx, group_id, case_id),
                    "decision_id": None,
                }
            patches = {relation_id: patch}
            if "verification_state" in patch or "verification_origin" in patch:
                auto = await self._auto_verification(
                    tx, group_id, {relation_id}, pending=patches, include_peers=True
                )
                for identity, fields in auto.items():
                    patches.setdefault(identity, {}).update(fields)
            if agent and agent.preview:
                before = _project(
                    relation, row["evidence"], row["has_material_open_conflict"]
                )
                peers = await self._nodes(
                    tx, group_id, "VT_Relation", patches.keys() - {relation_id}
                )
                return {"before": before, "changes": patch, "peers": peers}
            decision_id = None
            if patch.keys() & {
                "statement_override",
                "tags_override",
                "verification_state",
                "verification_origin",
            }:
                audited = patches | {
                    relation_id: {
                        k: v
                        for k, v in patch.items()
                        if k
                        not in {
                            "hidden",
                            "confidence",
                            "confidence_origin",
                            "confidence_override",
                        }
                    }
                }
                previous = {relation_id: relation} | await self._nodes(
                    tx, group_id, "VT_Relation", audited.keys() - {relation_id}
                )
                decision_id = uuid4().hex
                await self._record_decision(
                    tx,
                    group_id,
                    decision_id,
                    "patch_relation",
                    [
                        {
                            "label": "VT_Relation",
                            "id": i,
                            "version": previous[i]["version"] + 1,
                        }
                        for i in audited
                    ],
                    {
                        "relations": {
                            i: {k: previous[i].get(k) for k in fields}
                            for i, fields in audited.items()
                        }
                    },
                    {"relations": audited},
                    object_type="relation",
                    object_id=relation_id,
                    origin=agent.origin if agent else None,
                )
            await self._patch(tx, group_id, "VT_Relation", patches)
            version = await self._advance(tx, group_id, case_id)
            return {"version": version, "decision_id": decision_id}

    async def patch_relation_times(
        self,
        *,
        group_id: str,
        case_id: str,
        relation_id: str,
        expected_version: int,
        valid_at_ts: int | None | MISSING = MISSING,
        invalid_at_ts: int | None | MISSING = MISSING,
        agent: AgentMutation | None = None,
    ) -> Props:
        async with mutation_transaction(self, group_id, case_id, agent) as tx:
            row = await self._relation_for_edit(
                tx, group_id, relation_id, expected_version
            )
            relation = row["relation"]
            fields = {}
            if valid_at_ts is not MISSING:
                fields["valid_at_ts_override"] = valid_at_ts
                if (
                    valid_at_ts != relation.get("valid_at_ts_override")
                    and "valid_at_ts_override" not in relation
                    and "base_valid_at_ts" not in relation
                ):
                    fields["base_valid_at_ts"] = relation.get("valid_at_ts")
                    if not row["evidence"] and relation.get("valid_at_inferred"):
                        fields["base_display_valid_at_ts"] = relation[
                            "display_valid_at_ts"
                        ]
            if invalid_at_ts is not MISSING:
                fields["invalid_at_ts"] = invalid_at_ts
            fields = _changed(relation, fields)
            if fields:
                state = relation | fields
                if valid_at_ts is not MISSING:
                    state["valid_at_ts"] = state.get("base_valid_at_ts")
                    state["display_valid_at_ts"] = state.get(
                        "base_display_valid_at_ts", state["display_valid_at_ts"]
                    )
                projection = _project(
                    state,
                    row["evidence"],
                    row["has_material_open_conflict"],
                    on_incompatible_interval="preserve"
                    if valid_at_ts is MISSING
                    else "raise",
                )
                for field in (
                    "valid_at_ts",
                    "valid_at_inferred",
                    "display_valid_at_ts",
                    "invalid_at_ts",
                ):
                    fields[field] = projection[field]
                fields = _changed(relation, fields)
            if not fields:
                if agent and agent.preview:
                    return {"before": relation, "changes": {}, "reviews": []}
                return {
                    "version": await self._check_version(tx, group_id, case_id),
                    "decision_id": None,
                }
            reviews = await self._incompatible_proposals(
                tx,
                group_id,
                relation_id,
                relation | fields,
                "invalid_at_ts" in fields,
                bool(fields.keys() & {"display_valid_at_ts", "invalid_at_ts"}),
            )
            if agent and agent.preview:
                return {"before": relation, "changes": fields, "reviews": reviews}
            review_patches = {
                r["id"]: {
                    "stale": True,
                    "stale_reason": "relation_time_changed",
                    "updated_at_ts": _now(),
                }
                for r in reviews
            }
            await self._patch(tx, group_id, "VT_Relation", {relation_id: fields})
            await self._patch(tx, group_id, "VT_ReviewItem", review_patches)
            version = await self._advance(tx, group_id, case_id)
            decision_id = uuid4().hex
            await self._record_decision(
                tx,
                group_id,
                decision_id,
                "patch_relation_times",
                [
                    {
                        "label": "VT_Relation",
                        "id": relation_id,
                        "version": expected_version + 1,
                    },
                    *(
                        {
                            "label": "VT_ReviewItem",
                            "id": r["id"],
                            "version": r["version"] + 1,
                        }
                        for r in reviews
                    ),
                ],
                {
                    "relations": {relation_id: {k: relation.get(k) for k in fields}},
                    "reviews": {
                        r["id"]: {k: r.get(k) for k in review_patches[r["id"]]}
                        for r in reviews
                    },
                },
                {
                    "relations": {relation_id: fields},
                    "reviews": review_patches,
                    "version": version,
                },
                object_type="relation",
                object_id=relation_id,
                origin=agent.origin if agent else None,
            )
            return {"version": version, "decision_id": decision_id}

    @staticmethod
    async def _incompatible_proposals(
        tx, group_id, relation_id, relation, end_changed, bounds_changed
    ):
        return await _rows(
            tx,
            """
            MATCH (r:VT_ReviewItem {group_id:$group_id,kind:'timeline_proposal',status:'open'})
                  -[role:TARGET|TRIGGER_RELATION]->(:VT_Relation {group_id:$group_id,id:$id})
            WHERE NOT coalesce(r.stale,false)
              AND ((type(role)='TRIGGER_RELATION' AND $bounds_changed)
                   OR (type(role)='TARGET' AND (r.proposed_invalid_at_ts <= $start
                       OR ($end_changed AND (r.proposed_invalid_at_ts IS NULL
                                             OR $end IS NULL OR r.proposed_invalid_at_ts <> $end)))))
            RETURN r.id AS id, r.version AS version, r.stale AS stale,
                   r.stale_reason AS stale_reason, r.updated_at_ts AS updated_at_ts
            """,
            group_id=group_id,
            id=relation_id,
            start=relation["display_valid_at_ts"],
            end=relation.get("invalid_at_ts"),
            end_changed=end_changed,
            bounds_changed=bounds_changed,
        )

    async def update_visibility(
        self, *, group_id, case_id, expected_version, entities, relations, agent=None
    ) -> Props:
        async with mutation_transaction(self, group_id, case_id, agent) as tx:
            version = await self._check_version(tx, group_id, case_id, expected_version)
            changed = False
            if entities:
                if (
                    entities.keys()
                    != (await self._nodes(tx, group_id, "Entity", set(entities))).keys()
                ):
                    raise not_found("Entity is missing")
                rows = await _rows(
                    tx,
                    """UNWIND $changes AS change
                            OPTIONAL MATCH (o:IG_EntityOverlay {group_id:$group_id,entity_id:change.id})
                            RETURN change.id AS id, coalesce(o.hidden,false) AS hidden""",
                    group_id=group_id,
                    changes=[{"id": i} for i in entities],
                )
                updates = {
                    row["id"]: {"hidden": entities[row["id"]]}
                    for row in rows
                    if row["hidden"] != entities[row["id"]]
                }
                if updates:
                    await self._set_entity_overlays(tx, group_id, updates)
                    await self._patch(tx, group_id, "Entity", {i: {} for i in updates})
                changed = bool(updates)
            if relations:
                rows = await self._nodes(tx, group_id, "VT_Relation", set(relations))
                if relations.keys() != rows.keys():
                    raise not_found("Relation is missing")
                updates = {
                    i: {"hidden": state}
                    for i, state in relations.items()
                    if bool(rows[i].get("hidden")) != state
                }
                if updates:
                    await self._patch(tx, group_id, "VT_Relation", updates)
                    changed = True
            return {
                "version": await self._advance(tx, group_id, case_id)
                if changed
                else version
            }
