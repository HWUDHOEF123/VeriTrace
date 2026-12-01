"""Edge-free, case/account scoped F6 session storage."""

import json
from contextlib import asynccontextmanager, nullcontext
from typing import Any

from pydantic import MISSING

from app.agent.prompt import agent_prompt_version, json_text
from app.agent.schemas import (
    AgentMode,
    AgentSessionSummary,
    AgentStoredNode,
    SourceTag,
    StoredUserNode,
)
from app.agent.tree import REDACTED, STORED_NODE, AgentScope, TurnStopped, invalid_state
from app.errors import not_found
from app.provider_metering import QUOTA_REASONS, QuotaReason
from app.store.base import StoreBase, _identity, _now, _rows, active_source_where

_SESSION = (
    "MATCH (s:VT_AgentSession {group_id:$group_id,id:$session_id,owner_id:$owner_id})"
)
_SESSION_MODE = "CASE WHEN $sample THEN 'read_only' ELSE coalesce(s.mode,'review') END"
_SESSION_FIELDS = f"""
s {{.id, .title, .created_at_ts, .updated_at_ts, .last_leaf_id, .prompt_version, mode: {_SESSION_MODE}}}
"""


def _params(scope: AgentScope, session_id: str | None = None) -> dict[str, Any]:
    params = {
        "group_id": _identity(scope.group_id, "group_id"),
        "owner_id": _identity(scope.owner_id, "owner_id"),
    }
    if session_id is not None:
        if not session_id.strip():
            raise not_found("Agent session not found")
        params.update(session_id=session_id, sample=scope.is_sample)
    return params


def _node(row: dict[str, Any]) -> AgentStoredNode:
    fields = row["node"]
    if "stop_code" in fields and (
        fields["kind"] != "user"
        or fields["status"] != "error"
        or fields["stop_code"] not in QUOTA_REASONS
    ):
        fields = {key: value for key, value in fields.items() if key != "stop_code"}
    return STORED_NODE.validate_json(
        json_text(
            fields
            | {
                "payload": json.loads(fields["payload_json"]),
                "parent_id": fields.get("parent_id"),
            }
        ),
        extra="ignore",
    )


async def _lock_session(tx, params) -> dict[str, Any]:
    rows = await _rows(
        tx,
        f"{_SESSION} SET s._mutation_lock=true REMOVE s._mutation_lock RETURN {_SESSION_FIELDS} AS meta",
        **params,
    )
    if not rows:
        raise not_found("Agent session not found")
    return rows[0]["meta"]


async def _insert_node(tx, params, node: AgentStoredNode, **internal) -> None:
    fields = node.model_dump(exclude={"payload"})
    fields.update(payload_json=node.payload.model_dump_json(), **internal)
    await _rows(
        tx,
        "CREATE (n:VT_AgentNode) SET n=$fields",
        fields=fields | {"group_id": params["group_id"]},
    )


async def _source_guard(
    tx, scope: AgentScope, initial: int, source_ids: set[str]
) -> None:
    if scope.is_sample:
        return
    rows = await _rows(
        tx,
        """MATCH (c:IG_Case {group_id:$group_id,id:$case_id})
           WITH c, coalesce(c.source_deletion_version,0) <> $initial AS changed
           RETURN coalesce(c.deletion_pending,false) AS deleting,
             changed AND EXISTS {
               MATCH (t:IG_DeletedSource {group_id:$group_id,case_id:$case_id})
               WHERE t.id IN $source_ids
             } AS removed""",
        group_id=_identity(scope.group_id, "group_id"),
        case_id=_identity(scope.case_id, "case_id"),
        initial=initial,
        source_ids=sorted(source_ids),
    )
    if not rows or rows[0]["deleting"]:
        raise TurnStopped("canceled")
    if rows[0]["removed"]:
        raise TurnStopped("source_deleted")


class AgentSessionStore(StoreBase):
    @asynccontextmanager
    async def _agent_case_write(self, scope: AgentScope):
        if not scope.is_sample:
            async with self.case_transaction(scope.group_id, scope.case_id) as tx:
                yield tx
            return
        async with (
            self._driver.session() as session,
            await session.begin_transaction() as tx,
        ):
            yield tx
            await tx.commit()

    async def agent_list_sessions(self, scope: AgentScope) -> list[AgentSessionSummary]:
        async with self._driver.session() as session:
            rows = await _rows(
                session,
                f"""MATCH (s:VT_AgentSession {{group_id:$group_id,owner_id:$owner_id}})
                   OPTIONAL MATCH (n:VT_AgentNode {{group_id:$group_id,session_id:s.id,kind:'user'}})
                   RETURN s.id AS id, s.title AS title, s.updated_at_ts AS updated_at_ts,
                          {_SESSION_MODE} AS mode, count(n) AS turn_count
                   ORDER BY updated_at_ts DESC, id""",
                **_params(scope),
                sample=scope.is_sample,
            )
        return [AgentSessionSummary.model_validate(row) for row in rows]

    async def agent_create_session(
        self, scope: AgentScope, session_id: str, now: int, title: str
    ):
        fields = _params(scope) | {
            "mode": "read_only",
            "id": _identity(session_id, "session_id"),
            "created_at_ts": now,
            "updated_at_ts": now,
            "title": title,
            "prompt_version": agent_prompt_version,
        }
        async with self._agent_case_write(scope) as tx:
            [row] = await _rows(
                tx,
                f"CREATE (s:VT_AgentSession) SET s=$fields RETURN {_SESSION_FIELDS} AS meta",
                fields=fields,
                sample=scope.is_sample,
            )
        return row["meta"]

    async def agent_session_tree(self, scope: AgentScope, session_id: str):
        async with self._driver.session() as session:
            rows = await _rows(
                session,
                f"""{_SESSION}
                    OPTIONAL MATCH (n:VT_AgentNode {{group_id:$group_id,session_id:s.id}})
                    WITH s,n ORDER BY n.created_at_ts,n.seq,n.id
                    RETURN {_SESSION_FIELDS} AS meta, collect(properties(n)) AS nodes""",
                **_params(scope, session_id),
            )
        if not rows:
            raise not_found("Agent session not found")
        nodes = rows[0]["nodes"]
        sources = {
            node["id"]: node["source_ids"] + node.get("context_source_ids", [])
            for node in nodes
            if node["kind"] == "assistant" and not node.get("redacted")
        }
        return rows[0]["meta"], [_node({"node": node}) for node in nodes], sources

    async def agent_patch_session(
        self, scope: AgentScope, session_id: str, fields: dict[str, Any], now: int
    ) -> None:
        params = _params(scope, session_id)
        async with self._agent_case_write(scope) as tx:
            await _lock_session(tx, params)
            leaf = fields.get("last_leaf_id")
            if leaf is not None:
                await self._agent_require_parent(tx, params, leaf)
            await _rows(
                tx,
                f"{_SESSION} SET s += $fields, s.updated_at_ts=$now",
                **params,
                fields=fields,
                now=now,
            )

    async def agent_delete_session(self, scope: AgentScope, session_id: str) -> None:
        params = _params(scope, session_id)
        async with self._agent_case_write(scope) as tx:
            await _lock_session(tx, params)
            await _rows(
                tx,
                f"""{_SESSION}
                    OPTIONAL MATCH (n:VT_AgentNode {{group_id:$group_id,session_id:s.id}})
                    DELETE n
                    WITH DISTINCT s DELETE s""",
                **params,
            )

    async def agent_quote_step(
        self, scope: AgentScope, node_id: str, tag: str
    ) -> tuple[dict[str, Any], list[str]]:
        if not node_id.strip():
            raise not_found("Agent quote not found")
        async with self._driver.session() as session:
            rows = await _rows(
                session,
                """MATCH (n:VT_AgentNode {group_id:$group_id,id:$id,kind:'step'})
                   MATCH (s:VT_AgentSession {group_id:$group_id,id:n.session_id,owner_id:$owner_id})
                   RETURN n.payload_json AS payload, n.source_ids AS source_ids""",
                **_params(scope),
                id=_identity(node_id, "node_id"),
            )
        if rows:
            payload = json.loads(rows[0]["payload"])
            if payload["quotes"].get(tag) is not None:
                return payload, rows[0]["source_ids"] or []
        raise not_found("Agent quote not found")

    async def agent_original_chunk(
        self, scope: AgentScope, binding: SourceTag
    ) -> str | None:
        # Publication pins when this immutable chunk became readable by an issuing step.
        async with self._driver.session() as session:
            rows = await _rows(
                session,
                f"""MATCH (c:IG_Case {{group_id:$group_id,id:$case_id}})
                   WHERE c.version >= $read_version AND NOT coalesce(c.deletion_pending,false)
                   MATCH (s:IG_Source {{group_id:$group_id,case_id:c.id,id:$source_id}})
                   WHERE {active_source_where()}
                   MATCH (ch:IG_Chunk {{group_id:$group_id,source_id:s.id,
                                        id:$chunk_id,chunk_index:$index,status:'done'}})
                   WHERE ch.published_version <= $read_version
                   RETURN ch.text AS text""",
                group_id=_identity(scope.group_id, "group_id"),
                case_id=_identity(scope.case_id, "case_id"),
                source_id=binding.source_id,
                chunk_id=f"{binding.source_id}:{binding.chunk_index}",
                index=binding.chunk_index,
                read_version=binding.read_version,
            )
        return rows[0]["text"] if rows else None

    @staticmethod
    async def _agent_require_parent(tx, params, parent: str):
        rows = await _rows(
            tx,
            """MATCH (n:VT_AgentNode {group_id:$group_id,session_id:$session_id,id:$parent})
               RETURN n.kind AS kind, n.status AS status""",
            **params,
            parent=parent,
        )
        if not rows:
            raise not_found("Agent node not found")
        if rows[0] != {"kind": "assistant", "status": "done"}:
            raise invalid_state("invalid_parent", "Parent must be a completed answer")

    async def agent_begin_turn(
        self,
        scope: AgentScope,
        node: StoredUserNode,
        sample_version: int,
        lease_until: int,
        expected_mode: AgentMode | MISSING = MISSING,
    ) -> tuple[StoredUserNode, int]:
        params = _params(scope, node.session_id)
        async with self._agent_case_write(scope) as tx:
            session = await _lock_session(tx, params)
            if expected_mode is not MISSING and expected_mode != session["mode"]:
                raise invalid_state("session_mode_changed", "The session mode changed")
            node.payload.mode = session["mode"]
            runners = await _rows(
                tx,
                """MATCH (n:VT_AgentNode {group_id:$group_id,session_id:$session_id,kind:'user',status:'running'})
                   WITH n, coalesce(n.lease_until,0) > $now AS active
                   FOREACH (_ IN CASE WHEN active THEN [] ELSE [1] END | SET n.status='canceled')
                   RETURN active""",
                **params,
                now=_now(),
            )
            if any(row["active"] for row in runners):
                raise invalid_state("turn_running", "A turn is already running")
            if node.parent_id is not None:
                await self._agent_require_parent(tx, params, node.parent_id)
            version, deleted = sample_version, 0
            if not scope.is_sample:
                version, deleted, _ = await self._case_versions(
                    tx, scope.group_id, scope.case_id
                )
            node = node.model_copy(update={"case_version": version})
            await _insert_node(tx, params, node, lease_until=lease_until)
            await _rows(
                tx,
                f"""{_SESSION}
                   SET s.updated_at_ts=$now,
                       s.title=CASE WHEN s.title='' AND NOT EXISTS {{
                         MATCH (other:VT_AgentNode {{group_id:$group_id,session_id:s.id,kind:'user'}})
                         WHERE other.id <> $turn
                       }} THEN $title ELSE s.title END""",
                **params,
                now=node.created_at_ts,
                title=node.payload.text[:24],
                turn=node.id,
            )
        return node, deleted

    async def agent_check_sources(
        self, scope: AgentScope, initial: int, source_ids: set[str], *, transaction=None
    ) -> None:
        if transaction is not None:
            await _source_guard(transaction, scope, initial, source_ids)
        elif not scope.is_sample:
            async with self._driver.session() as session:
                await _source_guard(session, scope, initial, source_ids)

    async def agent_append_node(
        self,
        scope: AgentScope,
        node: AgentStoredNode,
        initial: int,
        source_ids: set[str],
        context_sources: set[str],
        *,
        transaction=None,
    ) -> None:
        """Check deletion and persist the child (and final-answer state) atomically."""
        params = _params(scope, node.session_id)
        async with (
            nullcontext(transaction)
            if transaction is not None
            else self._agent_case_write(scope)
        ) as tx:
            await _source_guard(tx, scope, initial, source_ids)
            await _lock_session(tx, params)
            users = await _rows(
                tx,
                """MATCH (u:VT_AgentNode {group_id:$group_id,session_id:$session_id,id:$turn,
                                          kind:'user',status:'running'})
                   RETURN u.id AS id""",
                **params,
                turn=node.turn_id,
            )
            if not users:
                raise TurnStopped("canceled")
            await _insert_node(
                tx,
                params,
                node,
                **(
                    {"context_source_ids": sorted(context_sources)}
                    if context_sources
                    else {}
                ),
            )
            if node.kind == "assistant":
                await _rows(
                    tx,
                    f"""{_SESSION}
                       MATCH (u:VT_AgentNode {{group_id:$group_id,session_id:s.id,id:$turn}})
                       SET u.status='done', s.last_leaf_id=$id, s.updated_at_ts=$now""",
                    **params,
                    turn=node.turn_id,
                    id=node.id,
                    now=node.created_at_ts,
                )

    async def agent_owned_node(self, tx, scope: AgentScope, node_id: str):
        rows = await _rows(
            tx,
            """MATCH (n:VT_AgentNode {group_id:$group_id,id:$id}),
                     (s:VT_AgentSession {group_id:$group_id,id:n.session_id,owner_id:$owner_id})
               RETURN properties(n) AS node""",
            **_params(scope),
            id=node_id,
        )
        return _node(rows[0]) if rows else None

    async def agent_pending_proposals(self, tx, scope, user):
        rows = await _rows(
            tx,
            f"""{_SESSION}
                MATCH (n:VT_AgentNode {{group_id:$group_id,session_id:s.id,turn_id:$turn,
                                       kind:'proposal',status:'pending'}})
                RETURN properties(n) AS node""",
            **_params(scope, user.session_id),
            turn=user.id,
        )
        return [_node(row) for row in rows]

    async def agent_turn_actions(self, tx, scope, user):
        rows = await _rows(
            tx,
            f"""{_SESSION}
                MATCH (n:VT_AgentNode {{group_id:$group_id,session_id:s.id,turn_id:$turn,
                                       kind:'action'}})
                RETURN properties(n) AS node""",
            **_params(scope, user.session_id),
            turn=user.id,
        )
        return [_node(row) for row in rows]

    async def agent_transition_write(self, tx, scope, node, status, *, version=None):
        rows = await _rows(
            tx,
            f"""{_SESSION}
                MATCH (n:VT_AgentNode {{group_id:$group_id,session_id:s.id,id:$id,status:$previous}})
                SET n.status=$status, n.payload_json=$payload, n.case_version=coalesce($version,n.case_version)
                RETURN n.id AS id""",
            **_params(scope, node.session_id),
            id=node.id,
            previous=node.status,
            status=status,
            payload=node.payload.model_dump_json(),
            version=version,
        )
        if not rows:
            raise invalid_state("node_changed", "Agent write status changed")

    async def agent_fail_turn(
        self,
        scope: AgentScope,
        user: StoredUserNode,
        *,
        canceled: bool,
        stop_code: QuotaReason | None = None,
    ) -> None:
        # Case teardown may already own the case lock. This can only close an existing user node.
        async with self._driver.session() as session:
            await _rows(
                session,
                f"""{_SESSION}
                    MATCH (u:VT_AgentNode {{group_id:$group_id,session_id:s.id,id:$turn,kind:'user',status:'running'}})
                    SET u.status=$status, u.stop_code=$stop_code, s.updated_at_ts=$now""",
                **_params(scope, user.session_id),
                turn=user.id,
                status="canceled" if canceled else "error",
                stop_code=None if canceled else stop_code,
                now=_now(),
            )


def _proposal_references(payload, entities, relations, reviews) -> bool:
    expected = payload["expected_versions"]
    return (
        not entities.isdisjoint(expected["entities"])
        or not relations.isdisjoint(expected["relations"])
        or not reviews.isdisjoint(expected["reviews"])
    )


async def stale_deleted_target_proposals(
    tx, group_id: str, entities: set[str], relations: set[str], reviews: set[str]
) -> None:
    rows = await _rows(
        tx,
        """MATCH (n:VT_AgentNode {group_id:$group_id,kind:'proposal',status:'pending'})
           RETURN n.id AS id, n.payload_json AS payload""",
        group_id=group_id,
    )
    stale_ids = [
        row["id"]
        for row in rows
        if _proposal_references(
            json.loads(row["payload"]), entities, relations, reviews
        )
    ]
    if stale_ids:
        await _rows(
            tx,
            """UNWIND $ids AS id
               MATCH (n:VT_AgentNode {group_id:$group_id,id:id,kind:'proposal',status:'pending'})
               SET n.status='stale'""",
            group_id=group_id,
            ids=stale_ids,
        )


async def redact_agent_source(
    tx,
    group_id: str,
    source_id: str,
    deleted_relations,
    affected_reviews,
    deleted_entities=None,
    changed_relations=None,
) -> None:
    deleted_entities = set(deleted_entities or ())
    changed_targets = set(deleted_relations) | set(changed_relations or ())
    affected_reviews = set(affected_reviews)
    rows = await _rows(
        tx,
        """MATCH (n:VT_AgentNode {group_id:$group_id})
           WHERE (n.kind IN ['step','assistant','action','proposal'] AND
                  ($source IN coalesce(n.source_ids,[]) OR $source IN coalesce(n.context_source_ids,[])))
              OR (n.kind='proposal' AND n.status='pending')
              OR (n.kind='assistant' AND any(id IN $deleted_relations WHERE n.payload_json CONTAINS id))
           RETURN n.id AS id, n.kind AS kind, n.status AS status, n.payload_json AS payload,
                  $source IN coalesce(n.source_ids,[]) OR $source IN coalesce(n.context_source_ids,[]) AS uses_source""",
        group_id=_identity(group_id, "group_id"),
        source=_identity(source_id, "source_id"),
        deleted_relations=list(deleted_relations),
    )
    updates = []
    for row in rows:
        payload = json.loads(row["payload"])
        status = None
        changed = False
        redacted = bool(row["uses_source"])
        if row["kind"] == "proposal":
            if row["status"] == "pending" and (
                row["uses_source"]
                or _proposal_references(
                    payload, deleted_entities, changed_targets, affected_reviews
                )
            ):
                status = "stale"
                changed = True
            if row["uses_source"]:
                payload.update(
                    args={},
                    reason=REDACTED,
                    preview={
                        "title": REDACTED,
                        "summary_zh": REDACTED,
                        "changes": [],
                        "warnings": [],
                    },
                )
                changed = True
        elif row["kind"] == "action":
            payload.update(args={}, reason=REDACTED)
            changed = True
        elif row["kind"] == "step":
            payload.pop("intent", None)
            payload.update(
                args={},
                summary_zh=REDACTED,
                result_json={"message": REDACTED},
                quotes=dict.fromkeys(payload["quotes"], REDACTED),
            )
            changed = True
        else:
            if row["uses_source"]:
                payload.update(text=REDACTED, next_steps=[])
                payload["citations"]["judgments"] = []
                changed = True
            for item in payload["citations"]["items"]:
                if (
                    item.get("source_id") == source_id
                    or item.get("relation_id") in deleted_relations
                ) and "deleted" not in item["flags"]:
                    item["flags"].append("deleted")
                    changed = True
        if changed:
            updates.append(
                {
                    "id": row["id"],
                    "payload": json_text(payload),
                    "status": status,
                    "redacted": redacted,
                }
            )
    if updates:
        await _rows(
            tx,
            """UNWIND $updates AS update MATCH (n:VT_AgentNode {group_id:$group_id,id:update.id})
               SET n.payload_json=update.payload, n.status=coalesce(update.status,n.status),
                   n.redacted=coalesce(n.redacted,false) OR update.redacted""",
            group_id=group_id,
            updates=updates,
        )
