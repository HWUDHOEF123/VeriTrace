"""Graph decision records and single-step CAS undo."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any
from uuid import uuid4

from neo4j import READ_ACCESS

from app.errors import AppError, not_found, not_undoable
from app.store.agent_writes import AgentMutation, mutation_transaction
from app.store.base import (
    _KEYS,
    Props,
    _identity,
    _now,
    _rows,
)


def decision_object_identity(
    row: Mapping[str, Any], before: Props, targets: Sequence[Props]
) -> tuple[str, str]:
    if row.get("object_type") and row.get("object_id"):
        return row["object_type"], row["object_id"]
    # Old graph decisions may lack one or both stored filter fields.
    if row.get("object_type") == "source":
        return "source", before["source_id"]
    if "member_id" in before:
        return "entity", before["member_id"]
    if "review_id" in before:
        return "review", before["review_id"]
    return "relation", targets[0]["id"]


def _decision_targets(decision: Props) -> list[Props]:
    return json.loads(decision.get("target_revisions_json") or "[]")


def _decision_blocker(decision: Props) -> str | None:
    if decision.get("undone_at_ts") is not None:
        return "already_undone"
    if not decision.get("undoable", True) or decision.get("caused_by_decision_id"):
        return "irreversible"
    return None


def _merge_states(before: Props, after: Props) -> tuple[Props, Props]:
    if "parents" in before:
        return before["parents"], after["parents"]
    member = before["member_id"]
    return {member: before["parent"]}, {member: after["parent"]}


class DecisionOps:
    @staticmethod
    async def _record_decision(
        tx,
        group_id,
        decision_id,
        action,
        targets,
        before,
        after,
        *,
        object_type: str | None = None,
        object_id: str | None = None,
        undoable=True,
        caused_by_decision_id=None,
        origin: Mapping[str, str] | None = None,
    ) -> None:
        if object_type is None or object_id is None:
            object_type, object_id = decision_object_identity(
                {"object_type": object_type, "object_id": object_id}, before, targets
            )
        await _rows(
            tx,
            """
            CREATE (d:IG_Decision {group_id:$group_id,id:$id,action:$action,created_at_ts:$now,
                     target_ids:$ids, target_revisions_json:$targets,before_json:$before,after_json:$after})
            SET d.undoable=$undoable, d.caused_by_decision_id=$caused_by_decision_id,
                d.object_type=$object_type, d.object_id=$object_id, d.origin_json=$origin_json
        """,
            group_id=group_id,
            id=decision_id,
            action=action,
            now=_now(),
            ids=[target["id"] for target in targets],
            targets=json.dumps(targets),
            before=json.dumps(before),
            after=json.dumps(after),
            undoable=undoable,
            caused_by_decision_id=caused_by_decision_id,
            object_type=object_type,
            object_id=object_id,
            origin_json=json.dumps(origin) if origin else None,
        )

    async def _undo_context(self, tx, group_id: str, decisions: list[Props]):
        target_ids = {label: set() for label in _KEYS}
        for decision in decisions:
            if _decision_blocker(decision) is None:
                for target in _decision_targets(decision):
                    if target["label"] in target_ids:
                        target_ids[target["label"]].add(target["id"])
        current = {
            label: await self._nodes(tx, group_id, label, ids)
            for label, ids in target_ids.items()
        }
        parents = await self._parents(tx, group_id) if target_ids["Entity"] else {}
        return current, parents

    def _undo_reason(self, decision: Props, current: Props, parents: Props):
        if reason := _decision_blocker(decision):
            return reason
        targets = _decision_targets(decision)
        if not targets or any(t["label"] not in _KEYS for t in targets):
            return "legacy_incompatible"
        before = json.loads(decision["before_json"])
        restoration = before.get("relations", {})
        if any(
            fields.get("verification_state") == "hypothesis"
            or "has_new_evidence_hint" in fields
            for fields in restoration.values()
        ):
            return "legacy_incompatible"
        if any(t["id"] not in current[t["label"]] for t in targets):
            return "target_missing"
        if any(
            current[t["label"]][t["id"]].get("version", 0) != t["version"]
            for t in targets
        ):
            return "target_changed"
        if "parents" in before or "member_id" in before:
            before_parents, after_parents = _merge_states(
                before, json.loads(decision["after_json"])
            )
            if any(
                i not in parents or any(parents[i][k] != v for k, v in state.items())
                for i, state in after_parents.items()
            ):
                return "target_changed"
            if any(
                state["parent"] is not None and state["parent"] not in parents
                for state in before_parents.values()
            ):
                return "target_missing"
            try:
                self._roots(
                    parents
                    | {i: parents[i] | state for i, state in before_parents.items()}
                )
            except AppError:
                return "target_changed"
        for i, fields in restoration.items():
            restored = current["VT_Relation"][i] | fields
            end = restored.get("invalid_at_ts")
            if end is not None and end <= restored["display_valid_at_ts"]:
                return "legacy_incompatible"
        return None

    async def _decisions_with_undo(self, tx, group_id: str, rows: list[Props]):
        decisions = [row["props"] for row in rows]
        current, parents = await self._undo_context(tx, group_id, decisions)
        for decision in decisions:
            reason = self._undo_reason(decision, current, parents)
            decision["undo"] = {"eligible": reason is None, "reason": reason}
        return decisions

    async def undo_decision(
        self,
        *,
        group_id: str,
        case_id: str,
        decision_id: str,
        expected_version: int | None = None,
        agent: AgentMutation | None = None,
    ) -> Props:
        _identity(decision_id, "decision_id")
        async with mutation_transaction(self, group_id, case_id, agent) as tx:
            if expected_version is not None:
                await self._check_version(tx, group_id, case_id, expected_version)
            rows = await _rows(
                tx,
                """
                MATCH (d:IG_Decision {group_id:$group_id,id:$id})
                RETURN properties(d) AS decision
            """,
                group_id=group_id,
                id=decision_id,
            )
            if not rows:
                raise not_found("Decision is missing")
            decision = rows[0]["decision"]
            current, parents = await self._undo_context(tx, group_id, [decision])
            if reason := self._undo_reason(decision, current, parents):
                raise not_undoable(
                    "Decision is no longer eligible for undo",
                    {
                        "reason": "target_revision_changed"
                        if reason == "target_changed"
                        else reason
                    },
                )
            targets = _decision_targets(decision)
            before = json.loads(decision["before_json"])
            after = json.loads(decision["after_json"])
            if "parents" in before or "member_id" in before:
                before_parents, _ = _merge_states(before, after)
                await self._set_parents(tx, group_id, before_parents)
                if "display_entity_id" in before:
                    await self._set_entity_overlay(
                        tx,
                        group_id,
                        before["display_entity_id"],
                        {"display_name": before["display_name"]},
                    )
                await self._patch(
                    tx, group_id, "Entity", {i: {} for i in current["Entity"]}
                )
            else:
                restoration = before["relations"]
                affected = {
                    i
                    for i, fields in restoration.items()
                    if "verification_state" in fields or "verification_origin" in fields
                }
                reviews = before.get("reviews", {}).copy()
                if "review_id" in before:
                    reviews[before["review_id"]] = before["review"]
                    _, roles = await self._review(tx, group_id, before["review_id"])
                    affected.update(roles["CONFLICT_MEMBER"])
                await self._patch(tx, group_id, "VT_ReviewItem", reviews)
                if "created_review_id" in after:
                    _, roles = await self._review(
                        tx, group_id, after["created_review_id"]
                    )
                    affected.update(roles["CONFLICT_MEMBER"])
                    await _rows(
                        tx,
                        """
                        MATCH (r:VT_ReviewItem {group_id:$group_id,id:$id}) DETACH DELETE r
                    """,
                        group_id=group_id,
                        id=after["created_review_id"],
                    )
                verification = await self._auto_verification(
                    tx, group_id, affected, pending=restoration, include_peers=True
                )
                await self._patch(
                    tx,
                    group_id,
                    "VT_Relation",
                    {
                        i: restoration.get(i, {}) | verification.get(i, {})
                        for i in restoration.keys() | verification.keys()
                    },
                )
            version = await self._advance(tx, group_id, case_id)
            inverse_id = uuid4().hex
            object_type, object_id = decision_object_identity(decision, before, targets)
            await self._record_decision(
                tx,
                group_id,
                inverse_id,
                f"undo:{decision['action']}",
                targets,
                after,
                before | {"version": version},
                undoable=False,
                caused_by_decision_id=decision_id,
                object_type=object_type,
                object_id=object_id,
            )
            await _rows(
                tx,
                """
                MATCH (d:IG_Decision {group_id:$group_id,id:$id})
                SET d.undone_at_ts=$now, d.undone_version=$version, d.inverse_json=d.before_json,
                    d.undone_by_decision_id=$inverse_id
            """,
                group_id=group_id,
                id=decision_id,
                now=_now(),
                version=version,
                inverse_id=inverse_id,
            )
            if origin_json := decision.get("origin_json"):
                origin = json.loads(origin_json)
                await _rows(
                    tx,
                    """MATCH (n:VT_AgentNode {group_id:$group_id,id:$node_id,
                                            session_id:$session_id,status:'applied'})
                       SET n.status='undone'""",
                    group_id=group_id,
                    node_id=origin["agent_node_id"],
                    session_id=origin["agent_session_id"],
                )
            return {"version": version, "decision_id": decision_id}

    async def list_decisions(
        self, group_id: str, case_id: str, limit: int = 30
    ) -> list[Props]:
        _identity(group_id, "group_id")
        _identity(case_id, "case_id")
        async with self._driver.session() as session:
            await self._case_versions(session, group_id, case_id)
            rows = await _rows(
                session,
                """
                MATCH (d:IG_Decision {group_id:$group_id})
                WHERE d.target_revisions_json IS NOT NULL
                RETURN properties(d) AS props
                ORDER BY d.created_at_ts DESC, d.id LIMIT $limit
                """,
                group_id=group_id,
                limit=limit,
            )
            return await self._decisions_with_undo(session, group_id, rows)

    async def read_filtered_graph_decisions(
        self,
        group_id: str,
        case_id: str,
        *,
        filters: Mapping[str, str],
        limit: int | None,
    ) -> list[Props]:
        _identity(group_id, "group_id")
        _identity(case_id, "case_id")
        async with self._driver.session(default_access_mode=READ_ACCESS) as session:
            await self._case_versions(session, group_id, case_id)
            rows = await _rows(
                session,
                """
                MATCH (d:IG_Decision {group_id:$group_id})
                WHERE d.target_revisions_json IS NOT NULL
                  AND ($action IS NULL OR d.action = $action)
                  AND ($object_type IS NULL OR d.object_type IS NULL OR d.object_type = $object_type)
                  AND ($object_id IS NULL OR d.object_id IS NULL OR d.object_id = $object_id)
                RETURN properties(d) AS props
                ORDER BY d.created_at_ts DESC, d.id LIMIT $limit
                """,
                group_id=group_id,
                action=filters.get("action"),
                object_type=filters.get("object_type"),
                object_id=filters.get("object_id"),
                limit=2**63 - 1 if limit is None else limit,
            )
            return await self._decisions_with_undo(session, group_id, rows)
