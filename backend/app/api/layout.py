"""Transactional coordinate updates and one-step undo for the graph canvas [F2][M2]."""

from __future__ import annotations

import time
from typing import Any
from uuid import uuid4

from app.api.sse import CaseEventBus
from app.errors import not_found, not_undoable, stale_version
from app.neo4j_store import current_case_transaction
from app.v2_schemas import (
    CaseLayoutState,
    PatchLayoutRequest,
    UndoLayoutRequest,
    UpdateLayoutRequest,
)
from app.v2_store import V2Neo4jStore

Positions = dict[str, dict[str, float]]
UndoDelta = tuple[dict[str, dict[str, float] | None], Positions]


def _check_version(kind: str, requested: int, current: int) -> None:
    if requested != current:
        raise stale_version(
            f"{kind.title()} version {requested} is stale; current version is {current}",
            reason="stale_layout_version"
            if kind == "layout"
            else "stale_graph_version",
            version=current if kind == "graph" else None,
            layout_version=current if kind == "layout" else None,
        )


def _undo_delta(
    decision: dict[str, Any] | None,
    positions: Positions,
    case_id: str,
) -> UndoDelta | None:
    if (
        not decision
        or decision.get("undone")
        or decision.get("invalidated_by_deletion")
        or decision.get("action") != "relayout"
        or decision.get("actor") != "analyst"
        or decision.get("case_id") != case_id
        or decision.get("object_type") != "layout"
        or decision.get("object_id") != case_id
    ):
        return None

    old = (decision.get("before") or {}).get("positions") or {}
    new = (decision.get("after") or {}).get("positions") or {}
    # Older records stored both full maps. Their delta is the set of changed entries.
    affected = {key for key in old.keys() | new.keys() if old.get(key) != new.get(key)}
    if any(positions.get(key) != new.get(key) for key in affected):
        return None
    return (
        {key: old.get(key) for key in sorted(affected)},
        {key: new[key] for key in sorted(affected) if key in new},
    )


class LayoutService:
    """Apply layout operations within the shared case transaction."""

    def __init__(self, store, graph: V2Neo4jStore, events: CaseEventBus) -> None:
        self._store = store
        self._graph = graph
        self._events = events

    async def command(
        self,
        case_id: str,
        scope: dict[str, Any],
        request: UpdateLayoutRequest | UndoLayoutRequest,
    ) -> CaseLayoutState:
        layout, changed, graph_version = await self.apply(case_id, scope, request)
        if changed:
            self._events.publish_layout_changed(
                case_id, layout_version=layout.version, graph_version=graph_version
            )
        return layout

    async def apply(
        self,
        case_id: str,
        scope: dict[str, Any],
        request: UpdateLayoutRequest | UndoLayoutRequest,
    ) -> tuple[CaseLayoutState, bool, int]:
        group_id = scope["group_id"]
        async with self._store.case_transaction(**scope):
            case = await self._store.get_case(group_id=group_id, case_id=case_id)
            values = {
                "now_ms": time.time_ns() // 1_000_000,
                "owner_id": scope["owner_id"],
            }
            if isinstance(request, UndoLayoutRequest):
                layout, changed = await self.undo(
                    case_id, group_id, request.decision_id, request=request, **values
                )
            else:
                layout, changed = await self.update(
                    case_id, group_id, case["version"], request, **values
                )
        return layout, changed, case["version"]

    async def _decision(
        self, group_id: str, decision_id: str | None
    ) -> dict[str, Any] | None:
        if decision_id is None:
            return None
        return await self._store.get_decision(
            group_id=group_id, decision_id=decision_id
        )

    async def get(self, case_id: str, group_id: str) -> CaseLayoutState:
        layout = await self._store.get_layout(group_id=group_id, layout_id=case_id)
        return await self._state(case_id, group_id, layout or {})

    async def _eligible_delta(
        self,
        case_id: str,
        group_id: str,
        decision: dict[str, Any],
        positions: Positions,
    ) -> UndoDelta | None:
        delta = _undo_delta(decision, positions, case_id)
        if delta is not None and "snapshot_version" in (decision.get("inputs") or {}):
            roots = await self._graph.get_active_root_map(
                group_id, tx=current_case_transaction(group_id)
            )
            if any(roots.get(key) != key for key in delta[0]):
                return None
        return delta

    async def _state(
        self, case_id: str, group_id: str, layout: dict[str, Any]
    ) -> CaseLayoutState:
        positions = layout.get("positions") or {}
        decision_id = layout.get("last_relayout_decision_id")
        decision = await self._decision(group_id, decision_id)
        eligible = decision is not None and await self._eligible_delta(
            case_id, group_id, decision, positions
        )
        return CaseLayoutState(
            version=int(layout.get("version", 0)),
            positions=positions,
            undo_decision_id=decision_id if eligible else None,
        )

    async def _require_entities(
        self, group_id: str, ids: set[str], message: str
    ) -> None:
        if not ids:
            return
        present = await self._graph.load_nodes(
            current_case_transaction(group_id), group_id, "Entity", ids
        )
        if ids != present.keys():
            raise not_found(message)

    async def update(
        self,
        case_id: str,
        group_id: str,
        graph_version: int,
        req: UpdateLayoutRequest,
        *,
        now_ms: int,
        owner_id: str | None,
    ) -> tuple[CaseLayoutState, bool]:
        layout = (
            await self._store.get_layout(group_id=group_id, layout_id=case_id) or {}
        )
        version = int(layout.get("version", 0))
        patch = isinstance(req, PatchLayoutRequest)
        _check_version("layout", req.layout_version, version)
        if patch and req.operation in ("relayout", "align", "distribute"):
            _check_version("graph", req.snapshot_version, graph_version)
        await self._require_entities(
            group_id,
            set(req.positions),
            "Layout entity not found" if patch else "Layout entity is missing",
        )
        operation = req.operation if patch else None
        positions: Positions = layout.get("positions") or {}
        requested: Positions = {
            key: point.model_dump() for key, point in req.positions.items()
        }
        changed = {
            key: point
            for key, point in requested.items()
            if positions.get(key) != point
            and (operation != "anchor" or key not in positions)
        }
        if not changed:
            return await self._state(case_id, group_id, layout), False

        decision_id = layout.get("last_relayout_decision_id")
        next_version = version + 1
        if patch and operation != "anchor":
            decision_id = uuid4().hex
            inputs: dict[str, Any] = {
                "layout_version": version,
                "operation": operation,
            }
            inputs["snapshot_version"] = req.snapshot_version
            if owner_id is not None:
                inputs["actor_id"] = owner_id
            await self._store.upsert_decision(
                group_id=group_id,
                decision_id=decision_id,
                case_id=case_id,
                object_type="layout",
                object_id=case_id,
                action="relayout",
                actor="analyst",
                inputs=inputs,
                # Keep absent entries explicit so source deletion sees the whole footprint.
                before={
                    "version": version,
                    "positions": {key: positions.get(key) for key in changed},
                },
                after={"version": next_version, "positions": changed},
                created_at_ts=now_ms,
            )
        saved = await self._store.upsert_layout(
            group_id=group_id,
            layout_id=case_id,
            version=next_version,
            positions={**positions, **changed},
            prev_version=version if patch else layout.get("prev_version"),
            prev_positions=None if patch else layout.get("prev_positions"),
            last_relayout_decision_id=decision_id,
        )
        return await self._state(case_id, group_id, saved), True

    async def undo(
        self,
        case_id: str,
        group_id: str,
        decision_id: str,
        *,
        request: UndoLayoutRequest,
        now_ms: int,
        owner_id: str | None,
    ) -> tuple[CaseLayoutState, bool]:
        layout = (
            await self._store.get_layout(group_id=group_id, layout_id=case_id) or {}
        )
        version = int(layout.get("version", 0))
        _check_version("layout", request.layout_version, version)
        positions: Positions = dict(layout.get("positions") or {})
        if decision_id != layout.get("last_relayout_decision_id"):
            raise not_undoable("Layout decision is no longer eligible for undo")
        decision = await self._decision(group_id, decision_id)
        if decision is None:
            raise not_undoable("Layout decision is no longer eligible for undo")
        delta = await self._eligible_delta(case_id, group_id, decision, positions)
        if delta is None:
            raise not_undoable("Layout decision is no longer eligible for undo")

        before, after = delta
        for key, point in before.items():
            if point is None:
                positions.pop(key, None)
            else:
                positions[key] = point
        inverse_id = uuid4().hex
        next_version = version + 1
        inputs = {"undone_decision_id": decision_id, "undone_action": "relayout"}
        if owner_id is not None:
            inputs["actor_id"] = owner_id
        await self._store.upsert_decision(
            group_id=group_id,
            decision_id=inverse_id,
            case_id=case_id,
            object_type="layout",
            object_id=case_id,
            action="undo",
            actor="analyst",
            inputs=inputs,
            before={"version": version, "positions": after},
            after={"version": next_version, "positions": before},
            created_at_ts=now_ms,
        )
        await self._store.upsert_decision(
            group_id=group_id,
            decision_id=decision_id,
            case_id=case_id,
            object_type="layout",
            object_id=case_id,
            action="relayout",
            actor="analyst",
            inputs=decision.get("inputs") or {},
            before=decision.get("before"),
            after=decision.get("after"),
            note=decision.get("note"),
            caused_by_decision_id=decision.get("caused_by_decision_id"),
            undone=True,
            undone_by_decision_id=inverse_id,
            created_at_ts=decision.get("created_at_ts", 0),
        )
        await self._store.upsert_layout(
            group_id=group_id,
            layout_id=case_id,
            version=next_version,
            positions=positions,
            prev_version=version,
        )
        return CaseLayoutState(
            version=next_version, positions=positions, undo_decision_id=None
        ), True
