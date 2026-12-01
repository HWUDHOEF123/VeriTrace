from __future__ import annotations

from typing import Any

from app.store.meta.base import _dumps, _loads


class LayoutOps:
    async def upsert_layout(
        self,
        *,
        group_id: str,
        layout_id: str,
        version: int,
        positions: dict[str, dict[str, float]],
        prev_version: int | None = None,
        prev_positions: dict[str, dict[str, float]] | None = None,
        last_relayout_decision_id: str | None = None,
    ) -> dict[str, Any]:
        props = await self._upsert_node(
            "IG_Layout",
            group_id=group_id,
            node_id=layout_id,
            props={
                "version": version,
                "positions_json": _dumps(positions),
                "prev_version": prev_version,
                "prev_positions_json": _dumps(prev_positions)
                if prev_positions is not None
                else None,
                "last_relayout_decision_id": last_relayout_decision_id,
            },
        )
        return self._decode_layout(props)

    async def get_layout(
        self, *, group_id: str, layout_id: str
    ) -> dict[str, Any] | None:
        props = await self._get_node("IG_Layout", group_id=group_id, node_id=layout_id)
        return self._decode_layout(props) if props else None

    @staticmethod
    def _decode_layout(props: dict[str, Any]) -> dict[str, Any]:
        out = dict(props)
        out["positions"] = _loads(out.pop("positions_json", None), {})
        out["prev_positions"] = _loads(out.pop("prev_positions_json", None), None)
        return out
