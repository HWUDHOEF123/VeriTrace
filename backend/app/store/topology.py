"""Active merge topology."""

from __future__ import annotations

from collections.abc import Mapping

from app.errors import invalid_state
from app.store.base import (
    Props,
    _identity,
    _rows,
)


class TopologyOps:
    @staticmethod
    async def _parents(tx, group_id: str) -> dict[str, Props]:
        rows = await _rows(
            tx,
            """
            MATCH (e:Entity {group_id:$group_id})
            OPTIONAL MATCH (e)-[link:VT_MERGED_INTO]->(p:Entity {group_id:$group_id})
            RETURN e.uuid AS id, labels(e) AS labels, e.entity_type AS entity_type,
                   coalesce(e.version,0) AS version, p.uuid AS parent, properties(link) AS link
        """,
            group_id=group_id,
        )
        parents = {r["id"]: r for r in rows}
        if len(parents) != len(rows):
            raise invalid_state(
                "Entity merge topology has ambiguous members or parents"
            )
        return parents

    @staticmethod
    def _roots(parents: dict[str, Props]) -> dict[str, str]:
        roots: dict[str, str] = {}
        for member in parents:
            seen = set()
            current = member
            while current not in roots and parents[current]["parent"] is not None:
                if current in seen:
                    raise invalid_state("Entity merge topology contains a cycle")
                seen.add(current)
                current = parents[current]["parent"]
            root = roots.get(current, current)
            roots[current] = root
            roots.update(dict.fromkeys(seen, root))
        return roots

    async def get_active_root_map(self, group_id: str, *, tx=None) -> dict[str, str]:
        if tx is not None:
            return self._roots(await self._parents(tx, group_id))
        _identity(group_id, "group_id")
        async with self._driver.session() as session:
            return self._roots(await self._parents(session, group_id))

    @staticmethod
    async def _set_parents(tx, group_id: str, parents: Mapping[str, Props]) -> None:
        await _rows(
            tx,
            """
            UNWIND $rows AS row WITH row ORDER BY row.id
            MATCH (m:Entity {group_id:$group_id,uuid:row.id})
            OPTIONAL MATCH (m)-[old:VT_MERGED_INTO]->
                  (:Entity {group_id:$group_id})
            DELETE old
            WITH row, m WHERE row.parent IS NOT NULL
            MATCH (p:Entity {group_id:$group_id,uuid:row.parent})
            CREATE (m)-[link:VT_MERGED_INTO]->(p)
            SET link += row.link
        """,
            group_id=group_id,
            rows=[{"id": i, **link} for i, link in parents.items()],
        )
