"""Source deletion, queued cancellation, and source title edits."""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from uuid import uuid4

from app.errors import AppError, invalid_state, not_found, stale_version
from app.store.agent_sessions import redact_agent_source
from app.store.base import (
    Props,
    _identity,
    _rows,
    active_source_where,
)
from app.store.meta.base import fingerprint
from app.store.projection_io import _project


async def _retire_source_receipts(tx, params, source):
    items = await _rows(
        tx,
        """MATCH (i:IG_SourceImportItem {group_id:$group_id})
        OPTIONAL MATCH (d:IG_ImageDraft {group_id:$group_id,id:i.reserved_draft_id})
        WITH i,d WHERE i.duplicate_id=$source OR i.source_key=$key OR d.confirmed_source_id=$source
        RETURN i.id AS item,i.import_id AS manifest,i.source_key AS key,
               i.reserved_draft_id AS draft""",
        **params,
        key=source["key"],
    )
    drafts = await _rows(
        tx,
        """MATCH (d:IG_ImageDraft {group_id:$group_id})
        WHERE d.confirmed_source_id=$source OR d.id IN $draft_ids
        WITH d,d.id AS id,d.images_json AS images DETACH DELETE d RETURN id,images""",
        **params,
        draft_ids=[r["draft"] for r in items if r["draft"]],
    )
    await _rows(
        tx,
        """MATCH (d:IG_Decision {group_id:$group_id,action:'image_draft_skip_review'})
        WHERE d.object_id IN $ids REMOVE d.before_json""",
        **params,
        ids=[d["id"] for d in drafts],
    )
    images = set(json.loads(source["images"] or "[]"))
    for d in drafts:
        images.update(img["image_id"] for img in json.loads(d["images"] or "[]"))
    keys = {fingerprint(k) for k in [source["key"], *(r["key"] for r in items)] if k}
    # The outbox is committed together with metadata erasure. Only identifiers
    # needed for physical cleanup remain until unlink/recovery succeeds.
    await _rows(
        tx,
        """CREATE (t:IG_DeletedSource {group_id:$group_id,id:$source,case_id:$case_id,
        cleanup_pending:true,image_ids:$images,canceled:$cancel})""",
        **params,
        images=sorted(images),
    )
    keys.update(source["duplicate_keys"] or [])
    barriers = [f"key:{k}" for k in keys]
    barriers.extend("item:" + fingerprint(r["item"]) for r in items)
    barriers.extend("draft:" + fingerprint(d["id"]) for d in drafts)
    await _rows(
        tx,
        """UNWIND $ids AS id
        MERGE (:IG_RetiredRequest {group_id:$group_id,id:id})""",
        **params,
        ids=barriers,
    )
    await _rows(
        tx,
        """UNWIND $items AS item
            MATCH (m:IG_SourceImport {group_id:$group_id,id:item.manifest})
            MATCH (i:IG_SourceImportItem {group_id:$group_id,import_id:m.id,id:item.item})
            SET m.received_bytes=m.received_bytes-coalesce(i.size,0)
            FOREACH (_ IN CASE WHEN $cancel THEN [1] ELSE [] END |
                SET i.error='source_canceled'
                REMOVE i.digest,i.size,i.source_key,i.reserved_draft_id,i.duplicate_id)
            FOREACH (_ IN CASE WHEN $cancel THEN [] ELSE [1] END | DETACH DELETE i)""",
        **params,
        items=items,
    )
    await _rows(
        tx,
        """MATCH (m:IG_SourceImport {group_id:$group_id})
        WHERE m.id IN $manifests AND NOT EXISTS {
            MATCH (:IG_SourceImportItem {group_id:$group_id,import_id:m.id})}
        SET m.retired=true REMOVE m.name,m.request_hash,m.created_at_ts,m.received_bytes""",
        **params,
        manifests=list({r["manifest"] for r in items}),
    )


class SourceDeletionOps:
    _agent_on_source_deleted: Callable[[str, str], None] | None = None

    def set_agent_source_deleted_hook(
        self, callback: Callable[[str, str], None] | None
    ) -> None:
        self._agent_on_source_deleted = callback

    async def patch_source_title(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        expected_version: int,
        title: str,
    ) -> int:
        _identity(source_id, "source_id")
        scope = {"group_id": group_id, "case_id": case_id, "source_id": source_id}
        async with self.case_transaction(group_id, case_id) as tx:
            version = await self._check_version(tx, group_id, case_id, expected_version)
            rows = await _rows(
                tx,
                f"""
                MATCH (s:IG_Source {{group_id:$group_id,case_id:$case_id,id:$source_id}})
                WHERE {active_source_where()}
                RETURN s.title AS original, coalesce(s.display_title,s.title) AS displayed
                """,
                **scope,
            )
            if len(rows) != 1:
                raise not_found("Source is missing or unavailable")
            source = rows[0]
            if title == source["displayed"]:
                return version
            await _rows(
                tx,
                """
                MATCH (s:IG_Source {group_id:$group_id,case_id:$case_id,id:$source_id})
                SET s.display_title=$display_title
                """,
                **scope,
                display_title=None if title == source["original"] else title,
            )
            version = await self._advance(tx, group_id, case_id)
            await self._record_decision(
                tx,
                group_id,
                uuid4().hex,
                "rename_source",
                [],
                {"title": source["displayed"]},
                {"title": title},
                undoable=False,
                object_type="source",
                object_id=source_id,
            )
            return version

    @staticmethod
    async def _deletion_preview(
        tx,
        group_id: str,
        case_id: str,
        source_id: str,
        retain: set[str],
        *,
        expected_version: int | None = None,
        cancel: bool = False,
    ) -> Props:
        rows = await _rows(
            tx,
            f"""
            MATCH (c:IG_Case {{group_id:$group_id,id:$case_id}}),
                  (s:IG_Source {{group_id:$group_id,id:$source_id,case_id:$case_id}})
            WHERE {active_source_where()}
            RETURN c.version AS version, coalesce(s.status IN ['queued','parsing','extracting','applying_policy'],false)
                OR EXISTS {{
                MATCH (:IG_Chunk {{group_id:$group_id,source_id:$source_id,status:'processing'}})
            }} AS busy,
            s.status='queued' AND coalesce(s.current_chunk,0)=0 AND NOT EXISTS {{
                MATCH (ch:IG_Chunk {{group_id:$group_id,source_id:$source_id}})
                WHERE ch.status IN ['processing','done'] OR ch.claim_token IS NOT NULL
                      OR ch.claimed_at_ts IS NOT NULL
            }} AS cancelable
        """,
            group_id=group_id,
            case_id=case_id,
            source_id=source_id,
        )
        if not rows:
            raise not_found("Source is missing")
        [state] = rows
        if expected_version is not None and state["version"] != expected_version:
            raise stale_version(
                reason="graph_version_changed", version=state["version"]
            )
        if cancel and not state["cancelable"]:
            raise invalid_state(
                "Source has already started", {"reason": "source_started"}
            )
        if not cancel and expected_version is not None and state["busy"]:
            raise invalid_state("Source is busy", {"reason": "source_busy"})
        rows_for_relations = await _rows(
            tx,
            f"""
            MATCH (s:IG_Source {{group_id:$group_id,id:$source_id,case_id:$case_id}})<-[:FROM_SOURCE]-
                  (e:VT_Evidence {{group_id:$group_id,source_id:$source_id}})-[:SUPPORTS]->
                  (r:VT_Relation {{group_id:$group_id}})
            WHERE coalesce(e.record_kind,'source_excerpt')='source_excerpt'
            WITH DISTINCT r
            RETURN r.id AS id,
                   r.origin='extracted' AND NOT EXISTS {{
                       MATCH (r)<-[:SUPPORTS]-(other:VT_Evidence {{group_id:$group_id}})
                             -[:FROM_SOURCE]->(source:IG_Source {{group_id:$group_id,case_id:$case_id}})
                       WHERE source.id=other.source_id AND source.id<>$source_id
                         AND coalesce(other.record_kind,'source_excerpt')='source_excerpt'
                         AND {active_source_where("source")}
                   }} AS deletes,
                   r.verification_origin='manual' AND r.verification_state='verified' AS retainable
            ORDER BY id
        """,
            group_id=group_id,
            case_id=case_id,
            source_id=source_id,
        )
        retainable = [
            r["id"] for r in rows_for_relations if r["deletes"] and r["retainable"]
        ]
        if retain - set(retainable):
            raise AppError(
                422,
                "invalid_state",
                "Only manually verified last-source relations can be retained",
            )
        deleted = sorted({r["id"] for r in rows_for_relations if r["deletes"]} - retain)
        retained = sorted({r["id"] for r in rows_for_relations} - set(deleted))
        reviews = await _rows(
            tx,
            """
            MATCH (r:VT_ReviewItem {group_id:$group_id})-
                  [:CONFLICT_MEMBER|TARGET|TRIGGER_RELATION|TRIGGER_EVIDENCE]->(target {group_id:$group_id})
            WHERE (target:VT_Relation AND target.id IN $deleted)
                   OR (target:VT_Evidence AND (target.relation_id IN $deleted OR target.source_id=$source_id))
            RETURN DISTINCT r.id AS id ORDER BY id
        """,
            group_id=group_id,
            source_id=source_id,
            deleted=deleted,
        )
        # Rule 2A revisits ancestors that earlier deletions kept for a surviving member.
        entity_rows = await _rows(
            tx,
            """
            MATCH (:Episodic {group_id:$group_id,source_id:$source_id})-[:MENTIONS]->(seed:Entity {group_id:$group_id})
            WITH DISTINCT seed
            MATCH (seed) ((:Entity {group_id:$group_id})-[:VT_MERGED_INTO]->(:Entity {group_id:$group_id}))* (e)
            WITH DISTINCT e
            WHERE NOT coalesce(e.vt_origin,'') IN ['manual','manual_linked']
              AND NOT EXISTS {
                  MATCH (other:Episodic {group_id:$group_id})-[:MENTIONS]->(e)
                  WHERE other.source_id IS NULL OR other.source_id <> $source_id
              }
              AND NOT EXISTS {
                  MATCH (r:VT_Relation {group_id:$group_id})-[:FROM|TO]->(e)
                  WHERE NOT r.id IN $deleted
              }
            WITH collect(e) AS orphaned
            UNWIND orphaned AS e
            WITH e, orphaned
            WHERE NOT EXISTS {
                MATCH (e) ((:Entity {group_id:$group_id})<-[:VT_MERGED_INTO]-(:Entity {group_id:$group_id}))+ (member)
                WHERE NOT member IN orphaned
            }
            OPTIONAL MATCH (e)-[link:VT_MERGED_INTO]-(:Entity {group_id:$group_id})
            RETURN e.uuid AS id, collect(DISTINCT link.merge_id) AS merges ORDER BY id
            """,
            group_id=group_id,
            source_id=source_id,
            deleted=deleted,
        )
        return {
            "version": state["version"],
            "can_delete": not state["busy"],
            "blocked_reason": "source_busy" if state["busy"] else None,
            "deleted_relation_ids": deleted,
            "retained_relation_ids": retained,
            "retainable_relation_ids": retainable,
            "affected_review_ids": [r["id"] for r in reviews],
            "deleted_entity_ids": [row["id"] for row in entity_rows],
            "affected_merge_ids": sorted(
                {merge for row in entity_rows for merge in row["merges"]}
            ),
        }

    async def preview_source_deletion(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        retain_relation_ids: Sequence[str] = (),
    ) -> Props:
        _identity(source_id, "source_id")
        retain = {_identity(i, "retain_relation_id") for i in retain_relation_ids}
        async with self.case_transaction(group_id, case_id) as tx:
            return await self._deletion_preview(
                tx, group_id, case_id, source_id, retain
            )

    async def delete_source(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        expected_version: int | None,
        retain_relation_ids: Sequence[str] = (),
        cancel: bool = False,
    ) -> Props:
        _identity(source_id, "source_id")
        retain = {_identity(i, "retain_relation_id") for i in retain_relation_ids}
        async with self.case_transaction(group_id, case_id) as tx:
            params = {"group_id": group_id, "case_id": case_id, "source": source_id}
            params["cancel"] = cancel
            deleted_before = await _rows(
                tx,
                """MATCH (t:IG_DeletedSource {group_id:$group_id,case_id:$case_id,id:$source})
                        WHERE NOT $cancel OR t.canceled=true
                        RETURN t.id AS id""",
                **params,
            )
            if deleted_before:
                return {"version": await self._check_version(tx, group_id, case_id)}
            preview = await self._deletion_preview(
                tx,
                group_id,
                case_id,
                source_id,
                retain,
                expected_version=expected_version,
                cancel=cancel,
            )
            retained = set(preview["retained_relation_ids"])
            deleted = preview["deleted_relation_ids"]
            affected, affected_reviews = await self._delete_dependent_reviews(
                tx, group_id, deleted, source_id=source_id
            )
            rows = await _rows(
                tx,
                """
                MATCH (r:VT_Relation {group_id:$group_id})-[:DERIVED_FROM]->(n {group_id:$group_id})
                WHERE (n:IG_Source AND n.case_id=$case_id AND n.id=$source_id)
                   OR (n:VT_Relation AND n.id IN $deleted)
                RETURN DISTINCT r.id AS id
            """,
                group_id=group_id,
                case_id=case_id,
                source_id=source_id,
                deleted=deleted,
            )
            lineage = {row["id"] for row in rows}
            for label in ("VT_Evidence", "Episodic", "IG_Chunk"):
                await _rows(
                    tx,
                    f"""
                    MATCH (n:{label} {{group_id:$group_id,source_id:$source_id}})
                    WHERE NOT n:VT_Evidence OR coalesce(n.record_kind,'source_excerpt')='source_excerpt'
                    DETACH DELETE n
                """,
                    group_id=group_id,
                    source_id=source_id,
                )
            await self._delete_graph_objects(
                tx, group_id, case_id, preview["deleted_entity_ids"], deleted
            )
            [registration] = await _rows(
                tx,
                """MATCH (s:IG_Source {group_id:$group_id,id:$source,case_id:$case_id})
                   RETURN s.idempotency_key AS key, s.duplicate_keys AS duplicate_keys,
                          s.image_ids_json AS images""",
                **params,
            )
            await _retire_source_receipts(tx, params, registration)
            await _rows(
                tx,
                """MATCH (s:IG_Source {group_id:$group_id,id:$source,case_id:$case_id})
                        DETACH DELETE s""",
                **params,
            )
            patches = {i: {} for i in (affected | lineage) - set(deleted)}
            for i, row in (
                await self._projection_inputs(tx, group_id, retained)
            ).items():
                relation = row["relation"]
                overrides = {}
                if i in retain:
                    overrides.update(
                        origin="manual",
                        evidence_deleted=True,
                        statement=None,
                        auto_tags=None,
                        tags=[],
                        embedding=None,
                        asserted_by=None,
                    )
                evidence = row["evidence"]
                if i not in retain and relation["origin"] == "extracted":
                    overrides["valid_at_ts"] = None
                if not evidence and relation["origin"] == "manual":
                    # Older sourced rows can have effective text copied from the deleted evidence.
                    analyst_record = relation["analyst_record"]
                    overrides.update(
                        statement=analyst_record["statement"]
                        if analyst_record
                        else None,
                        tags=[],
                        asserted_by=relation.get("asserted_by_override"),
                    )
                    if "base_valid_at_ts" in relation:
                        overrides["valid_at_ts"] = relation["base_valid_at_ts"]
                if not evidence or any("source_tier" in item for item in evidence):
                    projection = _project(
                        relation | overrides,
                        evidence,
                        row["has_material_open_conflict"],
                        on_incompatible_interval="clear",
                    )
                    patches[i] = overrides | projection
                    if (
                        projection["invalid_at_ts"] is None
                        and "invalid_at_ts_override" in relation
                    ):
                        patches[i]["invalid_at_ts_override"] = None
                    if i in retain:
                        patches[i].update(statement=None, tags=None)
                else:
                    patches[i] = {}
            for identity, fields in (
                await self._auto_verification(
                    tx,
                    group_id,
                    affected | retained,
                    pending=patches,
                    include_peers=True,
                )
            ).items():
                patches.setdefault(identity, {}).update(fields)
            await self._patch(tx, group_id, "VT_Relation", patches)
            version = await self._advance(tx, group_id, case_id)
            await _rows(
                tx,
                """
                MATCH (c:IG_Case {group_id:$group_id,id:$case_id}) SET c.source_deletion_version=$version
            """,
                group_id=group_id,
                case_id=case_id,
                version=version,
            )
            # F6 redaction commits atomically with removal of the original text.
            await redact_agent_source(
                tx,
                group_id,
                source_id,
                deleted,
                affected_reviews,
                deleted_entities=set(preview["deleted_entity_ids"]),
                changed_relations=set(patches),
            )
            result = {
                "version": version,
                "deleted_relation_ids": deleted,
                "retained_relation_ids": sorted(retained),
                "affected_review_ids": affected_reviews,
            }
            await self._record_decision(
                tx,
                group_id,
                uuid4().hex,
                "delete_source",
                [],
                {"source_id": source_id},
                result,
                undoable=False,
                object_type="source",
                object_id=source_id,
            )
        if self._agent_on_source_deleted is not None:
            self._agent_on_source_deleted(group_id, source_id)
        return preview | result
