"""Case graph and evidence reads."""

from __future__ import annotations

from collections.abc import Sequence

from neo4j import READ_ACCESS

from app.errors import not_found, stale_version
from app.review.projection import is_unsourced_hypothesis
from app.store.base import (
    Props,
    _identity,
    _rows,
    active_source_where,
)
from app.store.meta.sources import source_image_ids


class ReadOps:
    async def read_case_graph_raw(
        self, group_id: str, case_id: str, *, include_snapshot_details: bool = True
    ) -> Props:
        """Read published v2 rows, optionally including source rows and positions."""
        _identity(group_id, "group_id")
        _identity(case_id, "case_id")
        queries = {
            "entities": """
                MATCH (n:Entity {group_id:$group_id})
                OPTIONAL MATCH (ep:Episodic {group_id:$group_id})-[:MENTIONS]->(n)
                WHERE EXISTS {
                    MATCH (:IG_Chunk {group_id:$group_id,source_id:ep.source_id,
                                      chunk_index:ep.chunk_index,status:'done'})
                }
                WITH n, min(ep.valid_at.epochMillis) AS first_mention_ts
                RETURN n{.uuid,.name,.summary,.aliases,.subtype,.created_at,.created_at_ts,
                         .vt_origin,.vt_manual_name,.vt_manual_aliases,.vt_manual_type,
                         .vt_manual_notes,.vt_manual_created_at_ts,.entity_type,.version,
                         labels:labels(n),first_mention_ts:first_mention_ts} AS props ORDER BY n.uuid
            """,
            "merges": """
                MATCH (m:Entity {group_id:$group_id})-[link:VT_MERGED_INTO]->
                      (p:Entity {group_id:$group_id})
                RETURN link{.*,member_id:m.uuid,parent_id:p.uuid} AS props ORDER BY m.uuid
            """,
            "entity_overlays": """
                MATCH (o:IG_EntityOverlay {group_id:$group_id})
                RETURN properties(o) AS props ORDER BY o.entity_id
            """,
            "relations": """
                MATCH (a:Entity {group_id:$group_id})<-[:FROM]-
                      (r:VT_Relation {group_id:$group_id})-[:TO]->(b:Entity {group_id:$group_id})
                OPTIONAL MATCH (r)<-[:SUPPORTS]-(record:VT_Evidence {group_id:$group_id,record_kind:'analyst_record'})
                RETURN r{.id,.relation_type,.predicate,
                         statement:coalesce(r.statement_override,r.statement),
                         tags:coalesce(r.tags_override,r.tags,[]),.statement_override,.tags_override,.modality,.modality_override,
                         .asserted_by,.asserted_by_override,.valid_at_ts,.valid_at_inferred,.valid_at_ts_override,
                         .display_valid_at_ts,.invalid_at_ts,.invalid_at_ts_override,
                         .verification_state,.verification_origin,
                         .confidence,.confidence_origin,.origin,.evidence_deleted,.evidence_count,
                         .independent_origin_count,.best_source_tier,
                         analyst_record:record{.id,.record_kind,.statement,.modality,.note,.created_at_ts},
                         .hidden,.version,.possible_duplicate_of,raw_from_entity:a.uuid,raw_to_entity:b.uuid} AS props
                ORDER BY r.id
            """,
            "derived_from": """
                MATCH (r:VT_Relation {group_id:$group_id})-[:DERIVED_FROM]->(n {group_id:$group_id})
                WHERE n:VT_Relation OR (n:IG_Source AND n.case_id=$case_id)
                RETURN {relation_id:r.id, id:n.id,
                        kind:CASE WHEN n:VT_Relation THEN 'relation' ELSE 'source' END} AS props
                ORDER BY r.id, props.kind, n.id
            """,
            "reviews": """
                MATCH (r:VT_ReviewItem {group_id:$group_id})
                OPTIONAL MATCH (r)-[link:CONFLICT_MEMBER|TARGET|TRIGGER_RELATION|TRIGGER_EVIDENCE]->
                               (n {group_id:$group_id})
                WITH r, link, n ORDER BY n.id
                WITH r, collect({role:type(link), id:n.id}) AS links
                RETURN r{.*,
                    conflict_relation_ids:[link IN links WHERE link.role='CONFLICT_MEMBER' | link.id],
                    target_relation_id:head([link IN links WHERE link.role='TARGET' | link.id]),
                    trigger_relation_id:head([link IN links WHERE link.role='TRIGGER_RELATION' | link.id]),
                    trigger_evidence_id:head([link IN links WHERE link.role='TRIGGER_EVIDENCE' | link.id])
                } AS props ORDER BY r.id
            """,
        }
        if include_snapshot_details:
            queries["sources"] = f"""
                MATCH (s:IG_Source {{group_id:$group_id,case_id:$case_id}})
                WHERE {active_source_where()}
                RETURN s{{.id,.kind,.title,.source_type,
                         reliability_tier:coalesce(s.reliability_tier,s.tier),.tier_origin,.tier_reason,
                         .speaker,.synthetic,.reference_time_ts,.reference_time,.url,.notes,
                         .status,.current_chunk,.chunk_count,.error,.image_ids,.image_ids_json,.transcription_origin,
                         .created_at_ts}} AS props ORDER BY s.id
            """
        scope = {"group_id": group_id, "case_id": case_id}
        async with self._driver.session() as session:
            versions = await self._case_versions(session, **scope)
            cases = await _rows(
                session,
                """
                MATCH (c:IG_Case {group_id:$group_id,id:$case_id})
                RETURN properties(c) AS props
                """,
                **scope,
            )
            if not cases:
                raise not_found("Case is missing")
            graph = {
                key: [row["props"] for row in await _rows(session, query, **scope)]
                for key, query in queries.items()
            }
            for relation in graph["relations"]:
                for field in ("invalid_at_ts_override", "asserted_by_override"):
                    if relation.get(field) is None:
                        relation.pop(field, None)
            for source in graph.get("sources", ()):
                source["image_ids"] = source_image_ids(source)
                source.pop("image_ids_json", None)
            graph["evidences"] = [
                row["props"] for row in await self._raw_evidences(session, **scope)
            ]
            excerpt_counts: dict[str, int] = {}
            for evidence in graph["evidences"]:
                identity = evidence["relation_id"]
                excerpt_counts[identity] = excerpt_counts.get(identity, 0) + 1
            for relation in graph["relations"]:
                relation["evidence_count"] = excerpt_counts.get(relation["id"], 0)
                relation["is_unsourced_hypothesis"] = is_unsourced_hypothesis(
                    relation, relation["evidence_count"]
                )
            if include_snapshot_details:
                graph["layout"] = await self._layout(session, **scope)
            revision_fields = 3 if include_snapshot_details else 2
            current = await self._case_versions(session, **scope)
            if versions[:revision_fields] != current[:revision_fields]:
                raise stale_version(
                    "Case graph changed during the read",
                    reason="snapshot_changed_during_read",
                )
            return graph | {"case": cases[0]["props"]}

    @staticmethod
    async def _raw_evidences(
        tx, group_id: str, case_id: str, relation_ids: Sequence[str] | None = None
    ) -> list[Props]:
        if relation_ids is None:
            match = """
                MATCH (s:IG_Source {group_id:$group_id,case_id:$case_id})<-[:FROM_SOURCE]-
                      (e:VT_Evidence {group_id:$group_id})-[:SUPPORTS]->(r:VT_Relation {group_id:$group_id})
            """
        else:
            match = """
                UNWIND $relation_ids AS relation_id
                MATCH (r:VT_Relation {group_id:$group_id,id:relation_id})
                OPTIONAL MATCH (r)<-[:SUPPORTS]-(e:VT_Evidence {group_id:$group_id})
                               -[:FROM_SOURCE]->(s:IG_Source {group_id:$group_id,case_id:$case_id})
            """
        rows = await _rows(
            tx,
            match
            + f"""
            WHERE coalesce(e.record_kind,'source_excerpt')='source_excerpt' AND s.id=e.source_id
              AND {active_source_where()}
            OPTIONAL MATCH (ch:IG_Chunk {{group_id:$group_id,source_id:s.id,chunk_index:e.chunk_index}})
            RETURN r.id AS relation_id,
                   e{{.id,record_kind:'source_excerpt',.source_id,.origin_key,.episode_id,.chunk_index,.source_tier,
                     .reference_time_ts,.inferred_start_ts,.located,.raw_from_entity,.raw_to_entity,
                     .statement,.modality,.asserted_by,.auto_tags,.valid_at_ts,.invalid_at_ts,
                     .excerpt_start,.excerpt_end,.eligible_for_rule_1a,.diagnostics,.version,
                     excerpt:CASE WHEN $summary THEN left(e.excerpt,240) ELSE e.excerpt END,
                     relation_id:r.id, lineage_id:s.lineage_id,
                     title:coalesce(s.display_title,s.title), .image_id,
                     transcription_origin:coalesce(e.transcription_origin,s.transcription_origin),
                     synthetic:coalesce(e.synthetic,s.synthetic,false),
                     chunk:{{index:e.chunk_index,start:ch.start,end:ch.end}}}} AS props,
                   s.image_ids_json AS image_ids_json, s.image_ids AS image_ids
            ORDER BY r.id, e.id
            """,
            group_id=group_id,
            case_id=case_id,
            summary=relation_ids is None,
            relation_ids=relation_ids,
        )
        for row in rows:
            props = row["props"]
            if props is not None and props["image_id"] is None:
                props["image_id"] = next(iter(source_image_ids(row) or ()), None)
        return rows

    async def read_relation_evidence_raw(
        self,
        group_id: str,
        case_id: str,
        relation_id: str,
        *,
        snapshot_version: int | None = None,
    ) -> Props | None:
        rows = await self.read_relations_evidence_batch_raw(
            group_id, case_id, [relation_id], snapshot_version=snapshot_version
        )
        return rows.get(relation_id)

    async def read_relations_evidence_batch_raw(
        self,
        group_id: str,
        case_id: str,
        relation_ids: Sequence[str],
        *,
        snapshot_version: int | None = None,
    ) -> dict[str, Props]:
        """Read the requested relations under one revision pin, omitting unknown IDs."""
        _identity(group_id, "group_id")
        _identity(case_id, "case_id")
        ids = list(dict.fromkeys(_identity(i, "relation_id") for i in relation_ids))
        scope = {"group_id": group_id, "case_id": case_id}
        async with self._driver.session() as session:
            version, deletion_version, _ = await self._case_versions(session, **scope)
            if snapshot_version is not None and snapshot_version != version:
                raise stale_version(reason="graph_version_changed", version=version)
            rows = await self._raw_evidences(session, **scope, relation_ids=ids)
            current_version, current_deletion, _ = await self._case_versions(
                session, **scope
            )
            if (version, deletion_version) != (current_version, current_deletion):
                raise stale_version(
                    "Relation evidence changed during the read",
                    reason="deletion_version_changed"
                    if deletion_version != current_deletion
                    else "snapshot_changed_during_read",
                    version=current_version,
                )
        result: dict[str, Props] = {}
        for row in rows:
            relation_id = row["relation_id"]
            entry = result.setdefault(
                relation_id,
                {"relation_id": relation_id, "evidences": [], "version": version},
            )
            if row["props"] is not None:
                entry["evidences"].append(row["props"])
        return result

    async def find_merge_member(
        self, group_id: str, case_id: str, merge_id: str
    ) -> str | None:
        _identity(group_id, "group_id")
        _identity(case_id, "case_id")
        async with self._driver.session(default_access_mode=READ_ACCESS) as session:
            rows = await _rows(
                session,
                """
                MATCH (c:IG_Case {group_id:$group_id,id:$case_id})
                WHERE NOT coalesce(c.deletion_pending,false)
                MATCH (m:Entity {group_id:$group_id})-[link:VT_MERGED_INTO {merge_id:$merge_id}]->
                      (:Entity {group_id:$group_id})
                WHERE coalesce(link.active,true)
                RETURN m.uuid AS member_id ORDER BY member_id LIMIT 1
                """,
                group_id=group_id,
                case_id=case_id,
                merge_id=merge_id,
            )
            return rows[0]["member_id"] if rows else None

    async def read_relation_autocomplete_context(
        self, group_id: str, case_id: str, from_id: str, to_id: str
    ) -> Props | None:
        async with self._driver.session(default_access_mode=READ_ACCESS) as session:
            rows = await _rows(
                session,
                """
                MATCH (c:IG_Case {group_id:$group_id,id:$case_id}),
                      (a:Entity {group_id:$group_id,uuid:$from_entity}),
                      (b:Entity {group_id:$group_id,uuid:$to_entity})
                WHERE NOT coalesce(c.deletion_pending,false)
                OPTIONAL MATCH (ao:IG_EntityOverlay {group_id:$group_id,entity_id:$from_entity})
                OPTIONAL MATCH (bo:IG_EntityOverlay {group_id:$group_id,entity_id:$to_entity})
                RETURN c.version AS version, c.timezone AS timezone,
                       c.created_at_ts AS created_at_ts,
                       coalesce(ao.display_name,a.name) AS from_name,
                       coalesce(bo.display_name,b.name) AS to_name
                """,
                group_id=_identity(group_id, "group_id"),
                case_id=case_id,
                from_entity=from_id,
                to_entity=to_id,
            )
            return rows[0] if rows else None
