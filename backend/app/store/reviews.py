"""Conflict and timeline review storage and resolution."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Literal
from uuid import uuid4

from app.errors import AppError, invalid_state, not_found, stale_version
from app.review.models import ConflictProposalPlan, review_dedup_key
from app.review.topology import conflict_topology_stale
from app.store.agent_writes import AgentMutation, mutation_transaction
from app.store.base import (
    _REVIEW_ROLES,
    _VERIFICATION_STATES,
    Props,
    _changed,
    _identity,
    _now,
    _rows,
    _timestamp,
    _valid_roles,
)
from app.store.projection_io import _project


def _validate_review_end(end: Any, start: Any) -> None:
    if not _timestamp(end) or not _timestamp(start) or end <= start:
        raise AppError(
            422, "invalid_state", "Approved end must be after the effective start"
        )


class ReviewOps:
    async def read_conflict_check_relation(
        self, group_id: str, case_id: str, relation_id: str, *, expected_version: int
    ) -> Props:
        _identity(group_id, "group_id")
        _identity(case_id, "case_id")
        _identity(relation_id, "relation_id")
        async with self._driver.session() as session:
            version, _, _ = await self._case_versions(session, group_id, case_id)
            if version != expected_version:
                raise stale_version(reason="graph_version_changed", version=version)
            rows = await _rows(
                session,
                """
                MATCH (r:VT_Relation {group_id:$group_id,id:$relation_id})-[:FROM]->
                      (a:Entity {group_id:$group_id}),
                      (r)-[:TO]->(b:Entity {group_id:$group_id})
                RETURN r{.*,raw_from_entity:a.uuid,raw_to_entity:b.uuid} AS relation
                """,
                group_id=group_id,
                relation_id=relation_id,
            )
            if not rows:
                raise not_found("Relation is missing")
            return rows[0]["relation"]

    async def publish_relation_conflicts(
        self,
        *,
        group_id: str,
        case_id: str,
        relation_id: str,
        expected_version: int,
        assessed_versions: Mapping[str, int],
        conflicts: Sequence[ConflictProposalPlan],
    ) -> Props:
        async with self.case_transaction(group_id, case_id) as tx:
            version = await self._check_version(tx, group_id, case_id, expected_version)
            current = await self._nodes(
                tx, group_id, "VT_Relation", set(assessed_versions)
            )
            if relation_id not in current:
                raise not_found("Relation is missing")
            if assessed_versions != {i: row["version"] for i, row in current.items()}:
                raise stale_version(
                    "Conflict check participants changed",
                    reason="conflict_participants_changed",
                    version=version,
                )

            open_conflicts: dict[tuple[Any, ...], list[str]] = {}
            for row in await self._open_conflicts(tx, group_id, {relation_id}):
                if row["creation_origin"] == "auto":
                    key = review_dedup_key(row | {"kind": "conflict"})
                    open_conflicts.setdefault(key, []).append(row["id"])
            existing, created, affected = set(), [], set()
            for conflict in conflicts:
                key = review_dedup_key(
                    {
                        "kind": "conflict",
                        "conflict_relation_ids": conflict.member_relation_ids,
                    }
                )
                _, members = key
                if relation_id not in members or set(members) - current.keys():
                    raise ValueError(
                        "Conflict must link the checked relation and an assessed candidate"
                    )
                if key in open_conflicts:
                    existing.update(open_conflicts[key])
                    continue
                review_id = uuid4().hex
                await self._write_conflict(
                    tx,
                    group_id,
                    review_id,
                    list(members),
                    conflict.reason,
                    creation_origin="auto",
                    suggested_winner_id=conflict.suggested_winner_id,
                )
                open_conflicts[key] = []
                created.append(review_id)
                affected.update(members)
            if created:
                patches = await self._auto_verification(tx, group_id, affected)
                await self._patch(tx, group_id, "VT_Relation", patches)
                version = await self._advance(tx, group_id, case_id)
            return {
                "relation_id": relation_id,
                "version": version,
                "created_review_ids": created,
                "existing_review_ids": sorted(existing),
            }

    @staticmethod
    async def _write_reviews(tx, group_id: str, reviews: list[Props]) -> None:
        await _rows(
            tx,
            """
            UNWIND $rows AS row WITH row ORDER BY row.id
            CREATE (r:VT_ReviewItem {group_id:$group_id,id:row.id})
            SET r += row.props, r.version=1
        """,
            group_id=group_id,
            rows=reviews,
        )
        for role, (_, label) in _REVIEW_ROLES.items():
            role_reviews = [review for review in reviews if review["roles"].get(role)]
            if not role_reviews:
                continue
            await _rows(
                tx,
                f"""
                UNWIND $rows AS row UNWIND row.roles.{role} AS id
                WITH row,id ORDER BY row.id,id
                MATCH (r:VT_ReviewItem {{group_id:$group_id,id:row.id}}),
                      (target:{label} {{group_id:$group_id,id:id}})
                CREATE (r)-[:{role}]->(target)
            """,
                group_id=group_id,
                rows=role_reviews,
            )

    async def create_manual_conflict(
        self,
        *,
        group_id: str,
        case_id: str,
        expected_version: int,
        conflict_relation_ids: Sequence[str],
        reason: str,
    ) -> Props:
        members = [_identity(i, "conflict member") for i in conflict_relation_ids]
        relation_ids = set(members)
        if len(members) < 2 or len(relation_ids) != len(members):
            raise AppError(422, "invalid_state", "A conflict requires distinct members")
        async with self.case_transaction(group_id, case_id) as tx:
            relations = await self._nodes(tx, group_id, "VT_Relation", relation_ids)
            if relation_ids != relations.keys():
                raise not_found("Conflict member is missing")
            await self._check_version(tx, group_id, case_id, expected_version)
            review_id = uuid4().hex
            await self._write_conflict(tx, group_id, review_id, members, reason)
            patches = await self._auto_verification(tx, group_id, relation_ids)
            await self._patch(tx, group_id, "VT_Relation", patches)
            return {
                "id": review_id,
                "version": await self._advance(tx, group_id, case_id),
            }

    async def _write_conflict(
        self,
        tx,
        group_id,
        review_id,
        members,
        reason,
        *,
        creation_origin: Literal["auto", "manual"] = "manual",
        suggested_winner_id: str | None = None,
    ):
        now = _now()
        await self._write_reviews(
            tx,
            group_id,
            [
                {
                    "id": review_id,
                    "props": {
                        "kind": "conflict",
                        "status": "open",
                        "creation_origin": creation_origin,
                        "reason": reason,
                        "suggested_winner_id": suggested_winner_id,
                        "created_at_ts": now,
                        "updated_at_ts": now,
                    },
                    "roles": {key: [] for key in _REVIEW_ROLES}
                    | {"CONFLICT_MEMBER": members},
                }
            ],
        )

    @staticmethod
    async def _review(
        tx, group_id: str, review_id: str
    ) -> tuple[Props, dict[str, list[str]]]:
        rows = await _rows(
            tx,
            """
            MATCH (r:VT_ReviewItem {group_id:$group_id,id:$id})
            OPTIONAL MATCH (r)-[link:CONFLICT_MEMBER|TARGET|TRIGGER_RELATION|TRIGGER_EVIDENCE]->
                           (n {group_id:$group_id})
            RETURN properties(r) AS props, collect({role:type(link),id:n.id}) AS roles
        """,
            group_id=group_id,
            id=review_id,
        )
        if not rows:
            raise not_found("Review is missing")
        props = rows[0]["props"]
        roles = {role: [] for role in _REVIEW_ROLES}
        for link in rows[0]["roles"]:
            if link["role"] is not None:
                roles[link["role"]].append(link["id"])
        if not _valid_roles(props["kind"], roles):
            raise stale_version(
                "Review participants changed", reason="review_participants_changed"
            )
        return props, roles

    async def resolve_review(
        self,
        *,
        group_id: str,
        case_id: str,
        review_id: str,
        expected_version: int | None = None,
        expected_review_version: int,
        action: str,
        note: str | None = None,
        verification_states: Mapping[str, str] | None = None,
        invalid_at_ts_by_relation: Mapping[str, int] | None = None,
        approved_invalid_at_ts: int | None = None,
        counterpart_relation_id: str | None = None,
        expected_target_versions: Mapping[str, int] | None = None,
        agent: AgentMutation | None = None,
    ) -> Props:
        _identity(review_id, "review_id")
        states = verification_states or {}
        end_overrides = invalid_at_ts_by_relation or {}
        for identity in (
            states.keys()
            | end_overrides.keys()
            | (expected_target_versions or {}).keys()
        ):
            _identity(identity, "target relation id")
        if counterpart_relation_id is not None:
            _identity(counterpart_relation_id, "counterpart_relation_id")
        if action not in {
            "adjudicate",
            "approve",
            "convert_to_conflict",
            "dismiss",
            "hold",
        }:
            raise ValueError("Unsupported review action")
        async with mutation_transaction(self, group_id, case_id, agent) as tx:
            review, roles = await self._review(tx, group_id, review_id)
            version = await self._check_version(tx, group_id, case_id, expected_version)
            if (
                review.get("version") != expected_review_version
                or review.get("status") != "open"
            ):
                raise stale_version(
                    "Review changed or is closed",
                    reason="review_version_changed",
                    version=version,
                )
            if end_overrides and (
                action != "adjudicate"
                or review["kind"] != "conflict"
                or not end_overrides.keys() < set(roles["CONFLICT_MEMBER"])
                or any(states.get(i) != "verified" for i in end_overrides)
            ):
                raise AppError(
                    422,
                    "invalid_state",
                    "Choose end times for a proper subset of verified conflict members",
                )
            relation_ids = set(
                roles["CONFLICT_MEMBER"] + roles["TARGET"] + roles["TRIGGER_RELATION"]
            )
            if counterpart_relation_id is not None:
                relation_ids.add(counterpart_relation_id)
            relations = await self._nodes(tx, group_id, "VT_Relation", relation_ids)
            explicit_ids = set(states)
            if counterpart_relation_id is not None:
                explicit_ids.add(counterpart_relation_id)
            supplied = await self._nodes(
                tx, group_id, "VT_Relation", explicit_ids - relations.keys()
            )
            if explicit_ids - (relations.keys() | supplied.keys()):
                raise not_found("Review relation is missing")
            evidence_ids = set(roles["TRIGGER_EVIDENCE"])
            evidences = await self._nodes(tx, group_id, "VT_Evidence", evidence_ids)
            if (
                relation_ids != relations.keys()
                or evidence_ids != evidences.keys()
                or any(
                    i not in relations or relations[i].get("version", 0) != v
                    for i, v in (expected_target_versions or {}).items()
                )
            ):
                raise stale_version(
                    "Review participants changed",
                    reason="review_participants_changed",
                    version=version,
                )
            if (
                evidences
                and next(iter(evidences.values())).get("relation_id")
                != roles["TARGET"][0]
            ):
                raise stale_version(
                    "Review trigger no longer supports the target",
                    reason="review_trigger_changed",
                    version=version,
                )
            if action == "adjudicate" and review["kind"] == "conflict":
                members = roles["CONFLICT_MEMBER"]
                endpoints = await _rows(
                    tx,
                    """
                    MATCH (a:Entity {group_id:$group_id})<-[:FROM]-
                          (r:VT_Relation {group_id:$group_id})-[:TO]->(b:Entity {group_id:$group_id})
                    WHERE r.id IN $members
                    RETURN r.id AS id, a.uuid AS start, b.uuid AS end
                    """,
                    group_id=group_id,
                    members=members,
                )
                if len(endpoints) != len(members) or {
                    row["id"] for row in endpoints
                } != set(members):
                    raise stale_version(
                        "Review participants changed",
                        reason="review_participants_changed",
                        version=version,
                    )
                roots = await self.get_active_root_map(group_id, tx=tx)
                if conflict_topology_stale(
                    ((row["start"], row["end"]) for row in endpoints), roots
                ):
                    raise stale_version(
                        "Conflict endpoints now coincide after entity merge",
                        reason="conflict_topology_changed",
                        version=version,
                    )
            patches, conflict = self._review_action(
                review,
                roles,
                relations,
                action,
                states,
                approved_invalid_at_ts,
                counterpart_relation_id,
            )
            for i, end in end_overrides.items():
                _validate_review_end(end, relations[i].get("display_valid_at_ts"))
                patches[i]["invalid_at_ts"] = end
            if action == "adjudicate":
                manual_ids = {i for i in patches if relations[i]["origin"] == "manual"}
                inputs = await self._projection_inputs(tx, group_id, manual_ids)
                for i, row in inputs.items():
                    fields = _project(relations[i] | patches[i], row["evidence"], True)
                    patches[i].update(
                        _changed(relations[i], {"confidence": fields["confidence"]})
                    )
            now = _now()
            status = {"dismiss": "dismissed", "hold": "open"}.get(action, "resolved")
            if agent and agent.preview:
                return {
                    "review": review,
                    "relations": relations,
                    "patches": patches,
                    "conflict": conflict,
                    "status": status,
                    "note": note,
                }
            review_patch = {
                "status": status,
                "resolution_note": note,
                "updated_at_ts": now,
                "resolved_at_ts": None if status == "open" else now,
            }
            await self._patch(tx, group_id, "VT_ReviewItem", {review_id: review_patch})
            siblings = {}
            for i, patch in patches.items():
                relation = relations[i]
                end = patch.get("invalid_at_ts")
                if end is None or end == relation.get("invalid_at_ts"):
                    continue
                proposals = await self._incompatible_proposals(
                    tx, group_id, i, relation | patch, True, True
                )
                siblings.update(
                    (row["id"], row) for row in proposals if row["id"] != review_id
                )
            conflict_id = None
            if conflict:
                conflict_id = uuid4().hex
                await self._write_conflict(
                    tx, group_id, conflict_id, conflict, note or ""
                )
            affected = set(conflict or roles["CONFLICT_MEMBER"])
            if status != "open":
                auto = await self._auto_verification(
                    tx, group_id, affected, pending=patches, include_peers=True
                )
                relations.update(
                    await self._nodes(
                        tx, group_id, "VT_Relation", auto.keys() - relations.keys()
                    )
                )
                for identity, fields in auto.items():
                    patches.setdefault(identity, {}).update(fields)
            before = {
                "review_id": review_id,
                "review": {k: review.get(k) for k in review_patch},
                "relations": {
                    i: {k: relations[i].get(k) for k in patch}
                    for i, patch in patches.items()
                },
            }
            after = {
                "review_id": review_id,
                "review": review_patch,
                "relations": patches,
            }
            targets = [
                {
                    "label": "VT_ReviewItem",
                    "id": review_id,
                    "version": expected_review_version + 1,
                }
            ]
            targets.extend(
                {
                    "label": "VT_Relation",
                    "id": i,
                    "version": r.get("version", 0) + (i in patches),
                }
                for i, r in relations.items()
            )
            targets.extend(
                {"label": "VT_Evidence", "id": i, "version": e.get("version", 0)}
                for i, e in evidences.items()
            )
            if siblings:
                sibling_patch = {
                    "stale": True,
                    "stale_reason": "relation_time_changed",
                    "updated_at_ts": now,
                }
                before["reviews"] = {
                    i: {k: row.get(k) for k in sibling_patch}
                    for i, row in siblings.items()
                }
                after["reviews"] = dict.fromkeys(siblings, sibling_patch)
                targets.extend(
                    {
                        "label": "VT_ReviewItem",
                        "id": i,
                        "version": row["version"] + 1,
                    }
                    for i, row in siblings.items()
                )
                await self._patch(tx, group_id, "VT_ReviewItem", after["reviews"])
            await self._patch(tx, group_id, "VT_Relation", patches)
            if conflict_id is not None:
                after["created_review_id"] = conflict_id
                targets.append(
                    {"label": "VT_ReviewItem", "id": conflict_id, "version": 1}
                )
            decision_id = uuid4().hex
            await self._record_decision(
                tx,
                group_id,
                decision_id,
                action,
                targets,
                before,
                after,
                object_type="review",
                object_id=review_id,
                origin=agent.origin if agent else None,
            )
            return {
                "version": await self._advance(tx, group_id, case_id),
                "decision_id": decision_id,
            }

    @staticmethod
    def _review_action(
        review, roles, relations, action, states, approved_end, counterpart
    ):
        if action in {"dismiss", "hold"}:
            return {}, []
        if action == "adjudicate" and review["kind"] == "conflict":
            if (
                not states
                or set(states) - set(roles["CONFLICT_MEMBER"])
                or any(state not in _VERIFICATION_STATES for state in states.values())
            ):
                raise invalid_state("Choose verification states for conflict members")
            return {
                i: {"verification_state": state, "verification_origin": "manual"}
                for i, state in states.items()
            }, []
        if review["kind"] == "timeline_proposal":
            target = roles["TARGET"][0]
            if action == "approve":
                relation = relations[target]
                start = relation.get("display_valid_at_ts")
                proposed_end = review.get("proposed_invalid_at_ts")
                if approved_end is None and (
                    review.get("stale")
                    or relation.get("invalid_at_ts") is not None
                    or (
                        _timestamp(proposed_end)
                        and _timestamp(start)
                        and proposed_end <= start
                    )
                ):
                    raise stale_version(
                        "The timeline proposal requires a new approved end",
                        reason="timeline_proposal_changed",
                    )
                end = approved_end if approved_end is not None else proposed_end
                _validate_review_end(end, start)
                return {target: {"invalid_at_ts": end}}, []
            if action == "convert_to_conflict":
                trigger = next(iter(roles["TRIGGER_RELATION"]), None)
                if trigger is not None and counterpart not in (None, trigger):
                    raise invalid_state(
                        "Counterpart must match the triggering relation"
                    )
                member = trigger or counterpart
                if member is None or member == target:
                    raise invalid_state("A distinct counterpart relation is required")
                return {}, [target, member]
        raise invalid_state("Action is incompatible with the review kind")
