"""Shared driver, case transactions, revisions, and query helpers."""

from __future__ import annotations

from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from time import time_ns
from typing import Any, get_args

from neo4j import AsyncDriver, AsyncTransaction

from app.errors import not_found, stale_version
from app.v2_schemas import VerificationState

_KEYS = {
    "Entity": "uuid",
    "VT_Relation": "id",
    "VT_Evidence": "id",
    "VT_ReviewItem": "id",
}
_ENTITY_TYPES = ("Person", "Organization", "Location", "Object", "Event", "Concept")
_REVIEW_ROLES = {
    "CONFLICT_MEMBER": ("conflict_relation_ids", "VT_Relation"),
    "TARGET": ("target_relation_id", "VT_Relation"),
    "TRIGGER_RELATION": ("trigger_relation_id", "VT_Relation"),
    "TRIGGER_EVIDENCE": ("trigger_evidence_id", "VT_Evidence"),
}
_VERIFICATION_STATES = frozenset(get_args(VerificationState))
Props = dict[str, Any]


@dataclass(frozen=True)
class PublishChunkPlan:
    """Rows use Neo4j properties plus original endpoints and the review DTO role keys.

    Evidence rows also require relation_id. Existing relations are referenced by
    evidence and review roles. Relation rows describe newly accepted relations.
    Target revisions capture records read by the graph-dependent planning step.
    Existing relation projections go in relation_updates and require a target revision.
    """

    episode: Mapping[str, Any]
    entities: Sequence[Mapping[str, Any]] = ()
    relations: Sequence[Mapping[str, Any]] = ()
    evidences: Sequence[Mapping[str, Any]] = ()
    reviews: Sequence[Mapping[str, Any]] = ()
    mention_entity_ids: Sequence[str] = ()
    target_versions: Mapping[str, Mapping[str, int]] | None = None
    replay_audit: Mapping[str, Any] | None = None
    relation_updates: Mapping[str, Mapping[str, Any]] | None = None


def _identity(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be a non-blank string")
    return value


def _now() -> int:
    return time_ns() // 1_000_000


def _timestamp(value: Any) -> bool:
    return type(value) is int


def _changed(previous: Props, fields: Props) -> Props:
    return {key: value for key, value in fields.items() if previous.get(key) != value}


def active_source_where(alias: str = "s") -> str:
    return (
        f"NOT coalesce({alias}.deletion_pending, false) "
        f"AND NOT coalesce({alias}.deleted, false) AND {alias}.deleted_at_ts IS NULL"
    )


def _rows_by_id(
    rows: Sequence[Mapping[str, Any]], key: str, group_id: str
) -> dict[str, Props]:
    result = {}
    for row in rows:
        identity = _identity(row.get(key), key)
        if "group_id" in row and _identity(row["group_id"], "group_id") != group_id:
            raise ValueError("Plan row belongs to a different group_id")
        if identity in result:
            raise ValueError(f"Duplicate {key}: {identity}")
        result[identity] = {k: v for k, v in row.items() if k not in {key, "group_id"}}
    return result


def _valid_roles(kind: str, roles: dict[str, list[str]]) -> bool:
    members = roles["CONFLICT_MEMBER"]
    targets = roles["TARGET"]
    triggers = roles["TRIGGER_RELATION"] + roles["TRIGGER_EVIDENCE"]
    if kind == "conflict":
        return (
            len(members) >= 2
            and len(members) == len(set(members))
            and not (targets or triggers)
        )
    return (
        kind == "timeline_proposal"
        and not members
        and len(targets) == len(triggers) == 1
        and targets != roles["TRIGGER_RELATION"]
    )


async def _rows(tx, query: str, **params: Any) -> list[Props]:
    result = await tx.run("CYPHER 5 " + query, **params)
    return await result.data()


class StoreBase:
    def __init__(self, driver: AsyncDriver) -> None:
        self._driver = driver

    @property
    def driver(self) -> AsyncDriver:
        return self._driver

    async def close(self) -> None:
        await self._driver.close()

    @asynccontextmanager
    async def case_transaction(
        self, group_id: str, case_id: str
    ) -> AsyncIterator[AsyncTransaction]:
        _identity(group_id, "group_id")
        _identity(case_id, "case_id")
        async with (
            self._driver.session() as session,
            await session.begin_transaction() as tx,
        ):
            rows = await _rows(
                tx,
                """
                MATCH (c:IG_Case {group_id:$group_id,id:$case_id})
                SET c._mutation_lock=true REMOVE c._mutation_lock
                WITH c WHERE NOT coalesce(c.deletion_pending,false)
                RETURN c.id AS id
            """,
                group_id=group_id,
                case_id=case_id,
            )
            if len(rows) != 1:
                raise not_found("Case is missing or unavailable")
            yield tx
            await tx.commit()

    @staticmethod
    async def check_version(
        tx, group_id: str, case_id: str, expected: int | None = None
    ) -> int:
        rows = await _rows(
            tx,
            """
            MATCH (c:IG_Case {group_id:$group_id,id:$case_id})
            RETURN c.version AS version
        """,
            group_id=group_id,
            case_id=case_id,
        )
        version = rows[0]["version"]
        if expected is not None and version != expected:
            raise stale_version(reason="graph_version_changed", version=version)
        return version

    _check_version = check_version

    @staticmethod
    async def _advance(tx, group_id: str, case_id: str) -> int:
        rows = await _rows(
            tx,
            """
            MATCH (c:IG_Case {group_id:$group_id,id:$case_id})
            SET c.version=c.version+1 RETURN c.version AS version
        """,
            group_id=group_id,
            case_id=case_id,
        )
        return rows[0]["version"]

    @staticmethod
    async def load_nodes(
        tx, group_id: str, label: str, ids: set[str]
    ) -> dict[str, Props]:
        if not ids:
            return {}
        key = _KEYS[label]
        rows = await _rows(
            tx,
            f"""
            MATCH (n:{label} {{group_id:$group_id}}) WHERE n.{key} IN $ids
            RETURN n.{key} AS id, properties(n) AS props
        """,
            group_id=group_id,
            ids=sorted(ids),
        )
        return {row["id"]: row["props"] for row in rows}

    _nodes = load_nodes

    @staticmethod
    async def _patch(
        tx, group_id: str, label: str, patches: Mapping[str, Mapping[str, Any]]
    ) -> None:
        key = _KEYS[label]
        await _rows(
            tx,
            f"""
            UNWIND $rows AS row WITH row ORDER BY row.id
            MATCH (n:{label} {{group_id:$group_id,{key}:row.id}})
            SET n += row.fields, n.version=coalesce(n.version,0)+1
        """,
            group_id=group_id,
            rows=[{"id": i, "fields": fields} for i, fields in patches.items()],
        )

    @staticmethod
    async def _case_versions(tx, group_id: str, case_id: str) -> tuple[int, int, int]:
        rows = await _rows(
            tx,
            """
            MATCH (c:IG_Case {group_id:$group_id,id:$case_id})
            WHERE NOT coalesce(c.deletion_pending,false)
            OPTIONAL MATCH (l:IG_Layout {group_id:$group_id,id:$case_id})
            RETURN c.version AS version, coalesce(c.source_deletion_version,0) AS source_deletion_version,
                   coalesce(l.version,0) AS layout_version
            """,
            group_id=group_id,
            case_id=case_id,
        )
        if not rows:
            raise not_found("Case is missing or unavailable")
        row = rows[0]
        return row["version"], row["source_deletion_version"], row["layout_version"]

    async def get_case_versions(
        self, group_id: str, case_id: str
    ) -> tuple[int, int, int]:
        """Return graph, source-deletion and layout revisions in that order."""
        _identity(group_id, "group_id")
        _identity(case_id, "case_id")
        async with self._driver.session() as session:
            return await self._case_versions(session, group_id, case_id)
