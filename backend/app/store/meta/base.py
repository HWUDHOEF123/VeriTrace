from __future__ import annotations

import hashlib
import json
from contextlib import asynccontextmanager
from contextvars import ContextVar
from typing import Any

from neo4j import AsyncDriver, AsyncGraphDatabase

_case_transaction: ContextVar[tuple[str, Any] | None] = ContextVar(
    "veritrace_case_transaction", default=None
)


def current_case_transaction(group_id: str):
    """Share the caller's transaction with scoped store and native adapter operations."""
    bound = _case_transaction.get()
    if bound is None:
        return None
    if bound[0] != group_id:
        raise ValueError("A case transaction cannot access another group")
    return bound[1]


def fingerprint(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def require_group_id(group_id: str) -> str:
    """Validate that ``group_id`` is a non-empty string to enforce Neo4j case isolation."""
    if not isinstance(group_id, str) or not group_id.strip():
        raise ValueError("group_id must be a non-empty string")
    return group_id


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _loads(value: Any, default: Any) -> Any:
    if value is None:
        return default
    if isinstance(value, str):
        return json.loads(value)
    return value


class MetaStoreBase:
    def __init__(
        self,
        uri: str,
        user: str,
        password: str,
        *,
        driver: AsyncDriver | None = None,
        owns_driver: bool = False,
    ) -> None:
        self._driver = (
            AsyncGraphDatabase.driver(uri, auth=(user, password))
            if driver is None
            else driver
        )
        self._owns_driver = driver is None or owns_driver
        self._owned_cases_only = False

    async def close(self) -> None:
        if self._owns_driver:
            await self._driver.close()

    @asynccontextmanager
    async def _scoped_write(self, group_id: str):
        gid = require_group_id(group_id)
        if current_case_transaction(gid) is not None:
            raise RuntimeError("Unexpected nested case transaction")
        async with (
            self._driver.session() as session,
            await session.begin_transaction() as tx,
        ):
            token = _case_transaction.set((gid, tx))
            try:
                yield tx
                await tx.commit()
            finally:
                _case_transaction.reset(token)

    async def execute_query_scoped(
        self,
        cypher: str,
        *,
        group_id: str,
        params: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """Execute a Cypher query with a mandatory non-empty ``group_id`` parameter."""
        gid = require_group_id(group_id)
        merged_params: dict[str, Any] = dict(params) if params else {}
        merged_params["group_id"] = gid
        transaction = current_case_transaction(gid)
        if transaction is not None:
            return await (await transaction.run(cypher, merged_params)).data()
        async with self._driver.session() as session:
            result = await session.run(cypher, merged_params)
            return await result.data()

    async def _upsert_node(
        self,
        label: str,
        *,
        group_id: str,
        node_id: str,
        props: dict[str, Any],
    ) -> dict[str, Any]:
        gid = require_group_id(group_id)
        clean_props = {k: v for k, v in props.items() if k not in {"id", "group_id"}}
        rows = await self.execute_query_scoped(
            f"MERGE (n:{label} {{group_id: $group_id, id: $id}}) "
            "SET n += $props "
            "RETURN properties(n) AS props",
            group_id=gid,
            params={"id": node_id, "props": clean_props},
        )
        return dict(rows[0]["props"])

    async def _get_node(
        self,
        label: str,
        *,
        group_id: str,
        node_id: str,
    ) -> dict[str, Any] | None:
        gid = require_group_id(group_id)
        rows = await self.execute_query_scoped(
            f"MATCH (n:{label} {{group_id: $group_id, id: $id}}) "
            "RETURN properties(n) AS props LIMIT 1",
            group_id=gid,
            params={"id": node_id},
        )
        return dict(rows[0]["props"]) if rows else None

    async def _list_nodes(
        self,
        label: str,
        *,
        group_id: str,
        extra_match: str = "",
        order_by: str = "n.id ASC",
        params: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        gid = require_group_id(group_id)
        where = f" WHERE {extra_match}" if extra_match else ""
        rows = await self.execute_query_scoped(
            f"MATCH (n:{label} {{group_id: $group_id}}){where} "
            f"RETURN properties(n) AS props ORDER BY {order_by}",
            group_id=gid,
            params=params,
        )
        return [dict(r["props"]) for r in rows]
