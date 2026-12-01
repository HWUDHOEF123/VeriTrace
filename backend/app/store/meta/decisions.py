from __future__ import annotations

from typing import Any

from app.store.meta.base import _dumps, _loads


class DecisionOps:
    async def upsert_decision(
        self,
        *,
        group_id: str,
        decision_id: str,
        case_id: str,
        object_type: str,
        object_id: str,
        action: str,
        actor: str,
        inputs: dict[str, Any],
        before: dict[str, Any] | None,
        after: dict[str, Any] | None,
        note: str | None = None,
        caused_by_decision_id: str | None = None,
        undone: bool = False,
        undone_by_decision_id: str | None = None,
        created_at_ts: int = 0,
    ) -> dict[str, Any]:
        props = await self._upsert_node(
            "IG_Decision",
            group_id=group_id,
            node_id=decision_id,
            props={
                "case_id": case_id,
                "object_type": object_type,
                "object_id": object_id,
                "action": action,
                "actor": actor,
                "inputs_json": _dumps(inputs),
                "before_json": _dumps(before) if before is not None else None,
                "after_json": _dumps(after) if after is not None else None,
                "note": note,
                "caused_by_decision_id": caused_by_decision_id,
                "undone": undone,
                "undone_by_decision_id": undone_by_decision_id,
                "created_at_ts": created_at_ts,
            },
        )
        return self._decode_decision(props)

    async def get_decision(
        self, *, group_id: str, decision_id: str
    ) -> dict[str, Any] | None:
        props = await self._get_node(
            "IG_Decision", group_id=group_id, node_id=decision_id
        )
        return self._decode_decision(props) if props else None

    async def list_decisions(
        self,
        *,
        group_id: str,
        object_type: str | None = None,
        object_id: str | None = None,
        action: str | None = None,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: dict[str, Any] = {}
        if object_type is not None:
            clauses.append("n.object_type = $object_type")
            params["object_type"] = object_type
        if object_id is not None:
            clauses.append("n.object_id = $object_id")
            params["object_id"] = object_id
        if action is not None:
            clauses.append("n.action = $action")
            params["action"] = action
        rows = await self._list_nodes(
            "IG_Decision",
            group_id=group_id,
            extra_match=" AND ".join(clauses),
            order_by="n.created_at_ts ASC, n.id ASC",
            params=params,
        )
        return [self._decode_decision(r) for r in rows]

    async def read_case_decisions(
        self,
        group_id: str,
        case_id: str,
        *,
        filters: dict[str, str],
        include_layout: bool,
    ) -> list[dict[str, Any]]:
        rows = await self._list_nodes(
            "IG_Decision",
            group_id=group_id,
            extra_match="""
                n.case_id = $case_id AND n.object_type IN ['case','brief','layout','image_draft']
                AND ($include_layout OR n.object_type <> 'layout')
                AND ($object_type IS NULL OR n.object_type = $object_type)
                AND ($object_id IS NULL OR n.object_id = $object_id)
                AND ($action IS NULL OR n.action = $action)
            """,
            params={
                "case_id": case_id,
                "include_layout": include_layout,
                "object_type": filters.get("object_type"),
                "object_id": filters.get("object_id"),
                "action": filters.get("action"),
            },
        )
        return [self._decode_decision(row) for row in rows]

    @staticmethod
    def _decode_decision(props: dict[str, Any]) -> dict[str, Any]:
        out = dict(props)
        out["inputs"] = _loads(out.pop("inputs_json", None), {})
        out["before"] = _loads(out.pop("before_json", None), None)
        out["after"] = _loads(out.pop("after_json", None), None)
        return out
