"""Analyst entities, overlays, layout, and merge and split operations."""

from __future__ import annotations

import json
from collections.abc import Sequence
from uuid import uuid4

from pydantic import MISSING

from app.errors import AppError, invalid_state, not_found
from app.store.agent_writes import AgentMutation, mutation_transaction
from app.store.base import (
    _ENTITY_TYPES,
    Props,
    _changed,
    _identity,
    _now,
    _rows,
    _timestamp,
)


class EntityOps:
    async def create_manual_entity(
        self,
        *,
        group_id: str,
        case_id: str,
        entity_id: str,
        name: str,
        type: str,
        aliases: Sequence[str] = (),
        notes: str | None = None,
        expected_version: int | None = None,
    ) -> Props:
        _identity(entity_id, "entity_id")
        _identity(name, "entity name")
        if type not in _ENTITY_TYPES:
            raise AppError(422, "invalid_state", "Unknown entity type")
        manual = {
            "vt_manual_name": name,
            "vt_manual_aliases": list(dict.fromkeys(aliases)),
            "vt_manual_notes": notes,
            "vt_manual_type": type,
        }
        async with self.case_transaction(group_id, case_id) as tx:
            entities = await self._nodes(tx, group_id, "Entity", {entity_id})
            entity = entities.get(entity_id)
            if entity is not None:
                if entity.get("vt_origin") not in {"manual", "manual_linked"}:
                    raise invalid_state(
                        "Entity ID already belongs to an extracted entity"
                    )
                if not _changed(entity, manual):
                    return {
                        "version": await self._check_version(
                            tx, group_id, case_id, expected_version
                        )
                    }
                if expected_version is None:
                    raise invalid_state("Manual entity already exists")
                if entity.get("vt_manual_type") != type:
                    parents = await self._parents(tx, group_id)
                    if parents[entity_id]["parent"] is not None or any(
                        row["parent"] == entity_id for row in parents.values()
                    ):
                        raise invalid_state("Entity type is locked by an active merge")
            elif expected_version is not None:
                raise not_found("Manual entity is missing")
            await self._check_version(tx, group_id, case_id, expected_version)
            await _rows(
                tx,
                """
                MERGE (e:Entity {group_id:$group_id,uuid:$id})
                ON CREATE SET e.created_at=datetime(), e.summary='', e.vt_origin='manual',
                              e.vt_manual_created_at_ts=$now
                REMOVE e:$([label IN labels(e) WHERE label IN $types])
                SET e:$($kind), e += $manual, e.name=$name, e.version=coalesce(e.version,0)+1
                """,
                group_id=group_id,
                id=entity_id,
                now=_now(),
                types=list(_ENTITY_TYPES),
                kind=type,
                name=name,
                manual=manual,
            )
            return {"version": await self._advance(tx, group_id, case_id)}

    async def patch_entity_overlay(
        self,
        *,
        group_id: str,
        case_id: str,
        entity_id: str,
        expected_version: int,
        display_name: str | None | MISSING = MISSING,
        hidden: bool | MISSING = MISSING,
        first_seen_override_ts: int | None | MISSING = MISSING,
    ) -> Props:
        _identity(entity_id, "entity_id")
        if hidden is not MISSING and type(hidden) is not bool:
            raise AppError(422, "invalid_state", "Visibility must be a boolean")
        if (
            first_seen_override_ts is not MISSING
            and first_seen_override_ts is not None
            and not _timestamp(first_seen_override_ts)
        ):
            raise AppError(422, "invalid_state", "First seen time must be a timestamp")
        if isinstance(display_name, str):
            display_name = display_name.strip() or None
        elif display_name is not None and display_name is not MISSING:
            raise AppError(422, "invalid_state", "Display name must be a string")
        fields = {
            key: value
            for key, value in {
                "display_name": display_name,
                "hidden": hidden,
                "first_seen_override_ts": first_seen_override_ts,
            }.items()
            if value is not MISSING
        }
        async with self.case_transaction(group_id, case_id) as tx:
            if not await self._nodes(tx, group_id, "Entity", {entity_id}):
                raise not_found("Entity is missing")
            version = await self._check_version(tx, group_id, case_id, expected_version)
            rows = await _rows(
                tx,
                """
                MATCH (o:IG_EntityOverlay {group_id:$group_id,id:$id})
                RETURN properties(o) AS props
                """,
                group_id=group_id,
                id=f"ov:{entity_id}",
            )
            current = {"hidden": False} | (rows[0]["props"] if rows else {})
            fields = _changed(current, fields)
            if not fields:
                return {"version": version}
            await self._set_entity_overlay(tx, group_id, entity_id, fields)
            await self._patch(tx, group_id, "Entity", {entity_id: {}})
            return {"version": await self._advance(tx, group_id, case_id)}

    async def _set_entity_overlay(self, tx, group_id, entity_id, fields):
        await self._set_entity_overlays(tx, group_id, {entity_id: fields})

    @staticmethod
    async def _set_entity_overlays(tx, group_id, updates):
        await _rows(
            tx,
            """UNWIND $updates AS update WITH update ORDER BY update.id
               MERGE (o:IG_EntityOverlay {group_id:$group_id,id:'ov:' + update.id})
               SET o += update.fields, o.entity_id=update.id, o.updated_at_ts=$now""",
            group_id=group_id,
            updates=[{"id": i, "fields": fields} for i, fields in updates.items()],
            now=_now(),
        )

    @staticmethod
    async def _layout(tx, group_id: str, case_id: str) -> Props:
        rows = await _rows(
            tx,
            """
            MATCH (l:IG_Layout {group_id:$group_id,id:$case_id})
            RETURN l.version AS version, l.positions_json AS positions
            """,
            group_id=group_id,
            case_id=case_id,
        )
        if not rows:
            return {"version": 0, "positions": {}}
        return {
            "version": rows[0]["version"],
            "positions": json.loads(rows[0]["positions"] or "{}"),
        }

    @staticmethod
    async def _write_layout(tx, group_id, case_id, version, positions):
        await _rows(
            tx,
            """
            MERGE (l:IG_Layout {group_id:$group_id,id:$case_id})
            SET l.version=$version, l.positions_json=$positions
            """,
            group_id=group_id,
            case_id=case_id,
            version=version,
            positions=json.dumps(positions),
        )

    async def merge_entities(
        self,
        *,
        group_id: str,
        case_id: str,
        target_id: str,
        expected_version: int,
        canonical_name: str | None = None,
        member_id: str | None = None,
        member_ids: Sequence[str] | None = None,
        agent: AgentMutation | None = None,
    ) -> Props:
        _identity(target_id, "target_id")
        if member_ids is None:
            members = [_identity(member_id, "member_id")]
        else:
            if member_id is not None or isinstance(member_ids, str):
                raise invalid_state(
                    "Specify either a member ID or a list of member IDs"
                )
            members = [_identity(i, "member_ids") for i in member_ids]
            if not members or len(set(members)) != len(members) or target_id in members:
                raise invalid_state(
                    "Merge requires distinct members other than the canonical entity"
                )
        return await self._change_merge(
            group_id,
            case_id,
            members,
            target_id,
            expected_version,
            canonical_name,
            batch=member_ids is not None,
            agent=agent,
        )

    async def split_entity_member(
        self,
        *,
        group_id: str,
        case_id: str,
        member_id: str,
        expected_version: int,
    ) -> Props:
        _identity(member_id, "member_id")
        return await self._change_merge(
            group_id, case_id, [member_id], None, expected_version
        )

    async def split_merge_member(
        self,
        group_id: str,
        case_id: str,
        merge_id: str,
        *,
        expected_version: int | None = None,
    ) -> Props:
        _identity(merge_id, "merge_id")
        return await self._change_merge(
            group_id, case_id, [], None, expected_version, merge_id=merge_id
        )

    async def _change_merge(
        self,
        group_id,
        case_id,
        member_ids,
        target_id,
        expected_version,
        canonical_name=None,
        *,
        batch=False,
        agent: AgentMutation | None = None,
        merge_id: str | None = None,
    ) -> Props:
        async with mutation_transaction(self, group_id, case_id, agent) as tx:
            if merge_id is not None:
                await self._check_version(tx, group_id, case_id, expected_version)
            parents = await self._parents(tx, group_id)
            if merge_id is not None:
                member_id = min(
                    (
                        i
                        for i, state in parents.items()
                        if state["link"]
                        and state["link"].get("merge_id") == merge_id
                        and state["link"].get("active") is not False
                    ),
                    default=None,
                )
                if member_id is None:
                    raise not_found("Merge is missing")
                member_ids = [member_id]
            selected = set(member_ids)
            if target_id is not None:
                selected.add(target_id)
            if selected - parents.keys():
                raise not_found("Entity is missing")
            if merge_id is None:
                await self._check_version(tx, group_id, case_id, expected_version)
            roots = self._roots(parents)
            before = {
                i: {"parent": parents[i]["parent"], "link": parents[i]["link"]}
                for i in member_ids
            }
            action_id = uuid4().hex
            if target_id is None:
                [member_id] = member_ids
                if before[member_id]["parent"] is None:
                    raise invalid_state("Entity has no active parent")
                after = {member_id: {"parent": None, "link": None}}
                action = "split_entity_member"
            else:
                if batch and parents[target_id]["parent"] is not None:
                    raise invalid_state("Canonical entity must be a current merge root")
                if any(
                    parents[i]["parent"] is not None or roots[i] == roots[target_id]
                    for i in member_ids
                ):
                    raise invalid_state("Merge would add a second parent or a cycle")
                kinds = {
                    next(
                        (
                            kind
                            for kind in _ENTITY_TYPES
                            if kind in parents[i]["labels"]
                        ),
                        parents[i]["entity_type"] or "Concept",
                    )
                    for i in selected
                }
                if len(kinds) != 1:
                    raise invalid_state("Merge requires entities of the same type")
                now = _now()
                after = {
                    i: {
                        "parent": target_id,
                        "link": {
                            "merge_id": uuid4().hex if batch else action_id,
                            "created_at_ts": now,
                        },
                    }
                    for i in member_ids
                }
                action = "merge_entities"
            affected_roots = {roots[i] for i in selected}
            affected = sorted(i for i, root in roots.items() if root in affected_roots)
            if agent and agent.preview:
                return {i: parents[i]["version"] for i in affected}
            before_overlay = after_overlay = {}
            if target_id is not None and canonical_name is not None:
                canonical_id = roots[target_id]
                rows = await _rows(
                    tx,
                    "MATCH (o:IG_EntityOverlay {group_id:$group_id,id:$id}) RETURN o.display_name AS name",
                    group_id=group_id,
                    id=f"ov:{canonical_id}",
                )
                previous_name = rows[0]["name"] if rows else None
                name = canonical_name.strip() or None
                if name != previous_name:
                    before_overlay = {
                        "display_entity_id": canonical_id,
                        "display_name": previous_name,
                    }
                    after_overlay = before_overlay | {"display_name": name}
                    await self._set_entity_overlay(
                        tx, group_id, canonical_id, {"display_name": name}
                    )
            await self._set_parents(tx, group_id, after)
            await self._patch(tx, group_id, "Entity", {i: {} for i in affected})
            targets = [
                {"label": "Entity", "id": i, "version": parents[i]["version"] + 1}
                for i in affected
            ]
            if batch:
                before_state, after_state = {"parents": before}, {"parents": after}
            else:
                [member_id] = member_ids
                before_state = {"member_id": member_id, "parent": before[member_id]}
                after_state = {"member_id": member_id, "parent": after[member_id]}
            await self._record_decision(
                tx,
                group_id,
                action_id,
                action,
                targets,
                before_state | before_overlay,
                after_state | after_overlay,
                object_type="entity",
                object_id=target_id if batch else member_ids[0],
                origin=agent.origin if agent else None,
            )
            return {
                "version": await self._advance(tx, group_id, case_id),
                "decision_id": action_id,
            }
