"""Chunk claims, replay receipts, and publication."""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any

from app.errors import invalid_state, not_found, stale_version
from app.review.models import ProjectedRelationFields
from app.store.base import (
    _ENTITY_TYPES,
    _KEYS,
    _REVIEW_ROLES,
    _VERIFICATION_STATES,
    Props,
    PublishChunkPlan,
    _identity,
    _now,
    _rows,
    _rows_by_id,
    _valid_roles,
    active_source_where,
)

_ENTITY_FIELDS = {"name", "summary", "name_embedding"}


def _endpoints(props: Props) -> tuple[str, str]:
    return tuple(
        _identity(props.pop(key, None), key) for key in ("from_entity", "to_entity")
    )


def _role_ids(props: Props) -> dict[str, list[str]]:
    members = [
        _identity(v, "conflict_relation_id")
        for v in props.pop("conflict_relation_ids", ())
    ]
    roles = {"CONFLICT_MEMBER": members}
    for role, (field, _) in _REVIEW_ROLES.items():
        if role != "CONFLICT_MEMBER":
            identity = props.pop(field, None)
            roles[role] = [] if identity is None else [_identity(identity, field)]
    return roles


class ChunkOps:
    @staticmethod
    async def _chunk(
        tx, group_id: str, case_id: str, source_id: str, chunk_id: str
    ) -> Props:
        rows = await _rows(
            tx,
            f"""
            MATCH (c:IG_Case {{group_id:$group_id,id:$case_id}}),
                  (s:IG_Source {{group_id:$group_id,id:$source_id,case_id:$case_id}}),
                  (ch:IG_Chunk {{group_id:$group_id,id:$chunk_id,source_id:$source_id}})
            WHERE {active_source_where()}
            RETURN c.version AS version, properties(ch) AS chunk, properties(s) AS source
        """,
            group_id=group_id,
            case_id=case_id,
            source_id=source_id,
            chunk_id=chunk_id,
        )
        if len(rows) != 1:
            raise not_found("Chunk or source is missing")
        return rows[0]

    async def claim_chunk(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        chunk_id: str,
        attempt_token: str,
        replace_attempt_token: str | None = None,
    ) -> Props:
        """Resume with the same token or explicitly CAS-replace a retired attempt."""
        for value, field in (
            (source_id, "source_id"),
            (chunk_id, "chunk_id"),
            (attempt_token, "attempt_token"),
        ):
            _identity(value, field)
        if replace_attempt_token is not None:
            _identity(replace_attempt_token, "replace_attempt_token")
        async with self.case_transaction(group_id, case_id) as tx:
            state = await self._chunk(tx, group_id, case_id, source_id, chunk_id)
            chunk = state["chunk"]
            if chunk.get("status") == "done":
                if chunk.get("claim_token") != attempt_token:
                    raise stale_version(
                        "Chunk attempt was superseded",
                        reason="chunk_attempt_superseded",
                    )
                if chunk.get("completion_receipt_json"):
                    return {"receipt": json.loads(chunk["completion_receipt_json"])}
                raise invalid_state("Completed chunk has no v2 publication receipt")
            token = chunk.get("claim_token")
            if token is not None and token not in (
                attempt_token,
                replace_attempt_token,
            ):
                raise stale_version(
                    "Chunk attempt was superseded", reason="chunk_attempt_superseded"
                )
            if chunk.get("status") not in {"pending", "processing", "error"}:
                raise invalid_state("Chunk cannot be claimed")
            result = await _rows(
                tx,
                """
                MATCH (ch:IG_Chunk {group_id:$group_id,id:$chunk_id,source_id:$source_id})
                WHERE NOT EXISTS {
                    MATCH (other:IG_Chunk {group_id:$group_id,status:'processing'})
                    WHERE other <> ch
                } AND (ch.chunk_index=0 OR EXISTS {
                    MATCH (previous:IG_Chunk {group_id:$group_id,source_id:$source_id,status:'done'})
                    WHERE previous.chunk_index=ch.chunk_index-1
                })
                SET ch.claimed_at_ts=CASE WHEN ch.claim_token=$token AND ch.status='processing'
                                          THEN ch.claimed_at_ts ELSE $now END,
                    ch.status='processing', ch.claim_token=$token, ch.attempt_id=$token
                RETURN properties(ch) AS chunk
            """,
                group_id=group_id,
                source_id=source_id,
                chunk_id=chunk_id,
                token=attempt_token,
                now=_now(),
            )
            if not result:
                raise invalid_state(
                    "Another chunk is active or the preceding chunk is incomplete"
                )
            return {
                "version": state["version"],
                "chunk": result[0]["chunk"],
                "source": state["source"],
            }

    async def save_chunk_replay_audit(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        chunk_id: str,
        attempt_token: str | None,
        replay_audit: Mapping[str, Any] | None = None,
        raw_extraction_json: str | None = None,
    ) -> Props | None:
        """Checkpoint unpublished work without advancing the case revision."""
        audit_json = None if replay_audit is None else json.dumps(replay_audit)
        async with self.case_transaction(group_id, case_id) as tx:
            state = await self._chunk(tx, group_id, case_id, source_id, chunk_id)
            chunk = state["chunk"]
            if attempt_token is None:
                if not raw_extraction_json or replay_audit is not None:
                    raise invalid_state("Prefetch must contain only raw extraction")
                if chunk.get("status") != "pending" or chunk.get("claim_token"):
                    return None
                if state["source"].get("status") not in {"queued", "extracting"}:
                    return None
            elif not attempt_token or chunk.get("claim_token") != attempt_token:
                raise stale_version(
                    "Chunk attempt was superseded", reason="chunk_attempt_superseded"
                )
            if chunk.get("completion_receipt_json"):
                return json.loads(chunk["completion_receipt_json"])
            if attempt_token is not None and chunk.get("status") != "processing":
                raise invalid_state("Chunk is not processing")
            await _rows(
                tx,
                """
                MATCH (ch:IG_Chunk {group_id:$group_id,id:$chunk_id,source_id:$source_id})
                SET ch.replay_audit_json=coalesce($audit,ch.replay_audit_json),
                    ch.raw_extraction_json=coalesce($raw,ch.raw_extraction_json)
                """,
                group_id=group_id,
                source_id=source_id,
                chunk_id=chunk_id,
                audit=audit_json,
                raw=raw_extraction_json,
            )
        return None

    async def publish_chunk_plan(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        chunk_id: str,
        attempt_token: str,
        expected_version: int,
        plan: PublishChunkPlan | None = None,
    ) -> Props:
        for value, field in (
            (group_id, "group_id"),
            (source_id, "source_id"),
            (chunk_id, "chunk_id"),
            (attempt_token, "attempt_token"),
        ):
            _identity(value, field)
        if plan is not None:
            batch = self._publication_rows(group_id, source_id, plan)
        async with self.case_transaction(group_id, case_id) as tx:
            state = await self._chunk(tx, group_id, case_id, source_id, chunk_id)
            chunk = state["chunk"]
            if chunk.get("claim_token") != attempt_token:
                raise stale_version(
                    "Chunk attempt was superseded", reason="chunk_attempt_superseded"
                )
            if chunk.get("completion_receipt_json"):
                return json.loads(chunk["completion_receipt_json"])
            if (
                chunk.get("status") != "processing"
                or state["version"] != expected_version
            ):
                raise stale_version(
                    reason="chunk_publish_plan_changed", version=state["version"]
                )
            if plan is None:
                raise ValueError("A plan is required for an unpublished chunk")
            (
                episode,
                entities,
                relations,
                evidences,
                reviews,
                mentions,
                versions,
                audit,
                relation_updates,
            ) = batch
            if episode["name"] != f"{source_id}:{chunk['chunk_index']}":
                raise invalid_state("Episode name does not match the source chunk")
            if (
                state["source"].get("reference_time_ts") is None
                and state["source"].get("reference_time") is None
            ):
                raise invalid_state("Source has no episode reference time")
            await self._check_publication_targets(
                tx,
                group_id,
                episode,
                entities,
                relations,
                evidences,
                reviews,
                mentions,
                versions,
            )
            await self._write_publication(
                tx,
                group_id,
                source_id,
                chunk["chunk_index"],
                episode,
                entities,
                relations,
                evidences,
                reviews,
                mentions,
                relation_updates,
            )
            receipt = {
                "chunk_id": chunk_id,
                "source_id": source_id,
                "episode_name": episode["name"],
                "version": expected_version + 1,
                "attempt_token": attempt_token,
            }
            await _rows(
                tx,
                """
                MATCH (c:IG_Case {group_id:$group_id,id:$case_id}),
                      (ch:IG_Chunk {group_id:$group_id,id:$chunk_id,source_id:$source_id}),
                      (s:IG_Source {group_id:$group_id,id:$source_id,case_id:$case_id})
                SET ch.status='done', ch.completion_receipt_json=$receipt, ch.replay_audit_json=$audit,
                    ch.published_version=$version, ch.updated_at_ts=$now, ch.error=null, ch.raw_extraction_json=null,
                    s.current_chunk=ch.chunk_index+1, s.updated_at_ts=$now, s.error=null,
                    s.status=CASE WHEN EXISTS {
                        MATCH (other:IG_Chunk {group_id:$group_id,source_id:$source_id})
                        WHERE other <> ch AND coalesce(other.status,'pending') <> 'done'
                    } THEN 'extracting' ELSE 'committed' END,
                    c.version=$version
            """,
                group_id=group_id,
                case_id=case_id,
                chunk_id=chunk_id,
                source_id=source_id,
                receipt=json.dumps(receipt),
                audit=audit,
                version=receipt["version"],
                now=_now(),
            )
            return receipt

    @staticmethod
    def _publication_rows(group_id: str, source_id: str, plan: PublishChunkPlan):
        now = _now()
        [(name, props)] = _rows_by_id([plan.episode], "name", group_id).items()
        episode = {"name": name, "props": props}
        _identity(props.get("uuid"), "episode uuid")
        entities = []
        for uuid, props in _rows_by_id(plan.entities, "uuid", group_id).items():
            _identity(props.get("name"), "entity name")
            labels = list(props.get("labels", ()))
            if any(
                label not in _ENTITY_TYPES and label != "Entity" for label in labels
            ):
                raise ValueError("Unexpected entity label")
            if "entity_type" in props:
                if props["entity_type"] not in _ENTITY_TYPES:
                    raise ValueError("Unexpected entity type")
                labels.append(props["entity_type"])
            entities.append(
                {
                    "uuid": uuid,
                    "labels": sorted(set(labels) - {"Entity"}),
                    "created_at": props.get("created_at"),
                    "props": {k: v for k, v in props.items() if k in _ENTITY_FIELDS},
                }
            )
        relations = []
        for identity, props in _rows_by_id(plan.relations, "id", group_id).items():
            start, end = _endpoints(props)
            props.update(origin="extracted", raw_from_entity=start, raw_to_entity=end)
            if (
                props.get("verification_state", "unverified")
                not in _VERIFICATION_STATES
            ):
                raise ValueError(
                    "Unsupported verification state in a published relation"
                )
            relations.append({"id": identity, "from": start, "to": end, "props": props})
        evidences = []
        for identity, props in _rows_by_id(plan.evidences, "id", group_id).items():
            start, end = _endpoints(props)
            target = _identity(props.pop("relation_id", None), "relation_id")
            symmetric = props.pop("symmetric_endpoints", False)
            if type(symmetric) is not bool:
                raise ValueError("symmetric_endpoints must be a boolean")
            if (
                "source_id" in props
                and _identity(props["source_id"], "source_id") != source_id
            ):
                raise ValueError("Evidence belongs to a different source")
            props.update(raw_from_entity=start, raw_to_entity=end)
            props["record_kind"] = "source_excerpt"
            evidences.append(
                {
                    "id": identity,
                    "target": target,
                    "props": props,
                    "symmetric": symmetric,
                }
            )
        reviews = []
        for identity, props in _rows_by_id(plan.reviews, "id", group_id).items():
            roles = _role_ids(props)
            if not _valid_roles(props.get("kind"), roles):
                raise ValueError("Review roles do not match its kind")
            if props.get("suggested_winner_id") is not None:
                winner = _identity(props["suggested_winner_id"], "suggested_winner_id")
                if winner not in roles["CONFLICT_MEMBER"]:
                    raise ValueError("Suggested winner must be a conflict member")
            props.update(status="open", created_at_ts=now, updated_at_ts=now)
            if props["kind"] == "conflict":
                props["creation_origin"] = "auto"
            reviews.append({"id": identity, "roles": roles, "props": props})
        mentions = sorted(
            {_identity(v, "mention_entity_id") for v in plan.mention_entity_ids}
            | {e["uuid"] for e in entities}
            | {
                e["props"][k]
                for e in evidences
                for k in ("raw_from_entity", "raw_to_entity")
            }
            | {r[k] for r in relations for k in ("from", "to")}
        )
        versions = plan.target_versions or {}
        for label, targets in versions.items():
            if label not in _KEYS:
                raise ValueError(f"Unsupported target label: {label}")
            for identity in targets:
                _identity(identity, "target identity")
        relation_updates = plan.relation_updates or {}
        mutable_fields = (
            ProjectedRelationFields.model_fields.keys()
            - {
                "verification_origin",
                "confidence_origin",
                "invalid_at_ts",
            }
        ) | {"statement_override", "tags_override"}
        for identity, patch in relation_updates.items():
            if (
                identity not in versions.get("VT_Relation", {})
                or patch.keys() - mutable_fields
            ):
                raise ValueError(
                    "Relation update requires a target version and projected fields"
                )
            if (
                patch.get("verification_state", "unverified")
                not in _VERIFICATION_STATES
            ):
                raise ValueError("Unsupported verification state in a relation update")
        return (
            episode,
            entities,
            relations,
            evidences,
            reviews,
            mentions,
            versions,
            json.dumps(plan.replay_audit or {}),
            relation_updates,
        )

    async def _check_publication_targets(
        self,
        tx,
        group_id,
        episode,
        entities,
        relations,
        evidences,
        reviews,
        mentions,
        versions,
    ) -> None:
        if await _rows(
            tx,
            """
            MATCH (n:Episodic {group_id:$group_id})
            WHERE n.name=$name OR n.uuid=$uuid RETURN n.name
        """,
            group_id=group_id,
            name=episode["name"],
            uuid=episode["props"]["uuid"],
        ):
            raise stale_version(
                "Episode already exists", reason="publication_identity_exists"
            )
        incoming = {
            "Entity": {e["uuid"] for e in entities},
            "VT_Relation": {r["id"] for r in relations},
            "VT_Evidence": {e["id"] for e in evidences},
            "VT_ReviewItem": {r["id"] for r in reviews},
        }
        references = {label: set(versions.get(label, ())) for label in incoming}
        references["Entity"].update(mentions)
        references["VT_Relation"].update(e["target"] for e in evidences)
        for review in reviews:
            for role, (_, label) in _REVIEW_ROLES.items():
                references[label].update(review["roles"][role])
        current = {}
        for label, ids in incoming.items():
            nodes = await self._nodes(tx, group_id, label, ids | references[label])
            if label != "Entity" and ids & nodes.keys():
                raise stale_version(
                    "A new publication identity already exists",
                    reason="publication_identity_exists",
                )
            if references[label] - (ids | nodes.keys()) or any(
                identity not in nodes or nodes[identity].get("version", 0) != version
                for identity, version in versions.get(label, {}).items()
            ):
                raise stale_version(
                    "Publication targets changed", reason="publication_targets_changed"
                )
            current[label] = nodes
        evidence_rows = current["VT_Evidence"] | {
            e["id"]: {"relation_id": e["target"]} for e in evidences
        }
        for review in reviews:
            roles = review["roles"]
            if roles["TRIGGER_EVIDENCE"]:
                trigger = evidence_rows[roles["TRIGGER_EVIDENCE"][0]]
                if (
                    trigger.get("record_kind", "source_excerpt") != "source_excerpt"
                    or trigger.get("relation_id") != roles["TARGET"][0]
                ):
                    raise invalid_state(
                        "Trigger evidence must be an excerpt supporting the proposal target"
                    )
        relation_rows = current["VT_Relation"] | {
            r["id"]: r["props"] for r in relations
        }
        for evidence in evidences:
            target = relation_rows[evidence["target"]]
            keys = ("raw_from_entity", "raw_to_entity")
            original = tuple(evidence["props"][key] for key in keys)
            endpoints = tuple(target.get(key) for key in keys)
            if original != endpoints and not (
                evidence["symmetric"] and original == endpoints[::-1]
            ):
                raise invalid_state(
                    "Evidence original endpoints must match its relation"
                )

    async def _write_publication(
        self,
        tx,
        group_id,
        source_id,
        chunk_index,
        episode,
        entities,
        relations,
        evidences,
        reviews,
        mentions,
        relation_updates,
    ) -> None:
        await _rows(
            tx,
            """
            MATCH (s:IG_Source {group_id:$group_id,id:$source_id})
            MERGE (ep:Episodic {group_id:$group_id,name:$episode.name})
            SET ep += $episode.props, ep.source_id=$source_id, ep.chunk_index=$chunk_index,
                ep.created_at=coalesce(ep.created_at,datetime()),
                ep.valid_at=CASE WHEN s.reference_time_ts IS NULL THEN s.reference_time
                                 ELSE datetime({epochMillis:s.reference_time_ts}) END
        """,
            group_id=group_id,
            source_id=source_id,
            chunk_index=chunk_index,
            episode=episode,
        )
        await _rows(
            tx,
            """
            UNWIND $rows AS row WITH row ORDER BY row.uuid
            MERGE (n:Entity {group_id:$group_id,uuid:row.uuid})
            ON CREATE SET n.vt_origin='extracted', n.created_at=coalesce(row.created_at,datetime()),
                          n:$(row.labels)
            SET n += row.props, n.version=coalesce(n.version,0)+1
        """,
            group_id=group_id,
            rows=entities,
        )
        await _rows(
            tx,
            """
            UNWIND $ids AS id WITH id ORDER BY id
            MATCH (ep:Episodic {group_id:$group_id,name:$name}), (n:Entity {group_id:$group_id,uuid:id})
            MERGE (ep)-[:MENTIONS]->(n)
        """,
            group_id=group_id,
            ids=mentions,
            name=episode["name"],
        )
        await _rows(
            tx,
            """
            UNWIND $rows AS row WITH row ORDER BY row.id
            MATCH (a:Entity {group_id:$group_id,uuid:row.from}), (b:Entity {group_id:$group_id,uuid:row.to})
            MERGE (r:VT_Relation {group_id:$group_id,id:row.id})
            ON CREATE SET r += row.props, r.version=1
            MERGE (r)-[:FROM]->(a)
            MERGE (r)-[:TO]->(b)
        """,
            group_id=group_id,
            rows=relations,
        )
        await _rows(
            tx,
            """
            UNWIND $rows AS row WITH row ORDER BY row.target,row.id
            MATCH (r:VT_Relation {group_id:$group_id,id:row.target}),
                  (s:IG_Source {group_id:$group_id,id:$source_id})
            MERGE (e:VT_Evidence {group_id:$group_id,id:row.id})
            ON CREATE SET e += row.props, e.source_id=$source_id, e.chunk_index=$chunk_index,
                          e.episode_id=$episode_id, e.relation_id=row.target, e.version=1,
                          e.reliability_tier=coalesce(s.reliability_tier,s.tier,e.source_tier)
            MERGE (e)-[:SUPPORTS]->(r)
            MERGE (e)-[:FROM_SOURCE]->(s)
            WITH DISTINCT r
            WHERE NOT r.id IN $new_relation_ids
            SET r.version=coalesce(r.version,0)+CASE WHEN r.id IN $updated_ids THEN 0 ELSE 1 END
        """,
            group_id=group_id,
            source_id=source_id,
            rows=evidences,
            chunk_index=chunk_index,
            episode_id=episode["props"]["uuid"],
            new_relation_ids=[r["id"] for r in relations],
            updated_ids=list(relation_updates),
        )
        if relation_updates:
            await self._patch(tx, group_id, "VT_Relation", relation_updates)
        await self._write_reviews(tx, group_id, reviews)
