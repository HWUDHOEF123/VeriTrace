from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any, Literal

from app.errors import invalid_state, not_found
from app.store.base import active_source_where
from app.store.meta.base import (
    _dumps,
    _loads,
    current_case_transaction,
    require_group_id,
)
from app.store.meta.schema import IG_LABELS

_CASE_OVERLAY_DELETE = """
WITH n, EXISTS { MATCH (n)--() } AS attached
FOREACH (_ IN CASE WHEN attached THEN [] ELSE [1] END | DELETE n)
RETURN count(CASE WHEN attached THEN 1 END) AS attached
"""
_MANAGED_CASE_OVERLAYS = (
    "CALL {\n"
    + "\nUNION\n".join(
        f"MATCH (n:{label} {{group_id:$group_id}}) "
        f"USING INDEX n:{label}(group_id) RETURN n"
        for label in IG_LABELS
    )
    + "\n}\n"
)


class CaseOps:
    def restrict_case_listing_to_owned(self) -> None:
        """Keep ownerless cases out of the secure app's background recovery scan."""
        self._owned_cases_only = True

    @asynccontextmanager
    async def case_transaction(
        self,
        *,
        group_id: str,
        case_id: str,
        namespace: str | None = None,
        owner_id: str | None = None,
        require_idle: bool = False,
        allow_deleting: bool = False,
    ):
        """Serialize the complete mutation with source creation, resume and deletion."""
        gid = require_group_id(group_id)
        suffix = f"__{case_id}"
        if namespace is None:
            namespace = gid.removesuffix(suffix)
        if not namespace or gid != namespace + suffix:
            raise not_found()
        async with self._scoped_write(gid) as tx:
            cursor = await tx.run(
                """MATCH (c:IG_Case {group_id:$group_id,id:$case_id,namespace:$namespace})
                   WHERE $owner IS NULL OR c.owner_id=$owner
                   SET c._mutation_lock=true
                   REMOVE c._mutation_lock
                   WITH c WHERE c.namespace=$namespace AND ($owner IS NULL OR c.owner_id=$owner)
                     AND ($allow_deleting OR NOT coalesce(c.deletion_pending,false))
                     AND (NOT $allow_deleting OR NOT EXISTS {
                         MATCH (other:IG_Case {group_id:$group_id}) WHERE other <> c
                     })
                   RETURN c.id AS id""",
                group_id=gid,
                case_id=case_id,
                namespace=namespace,
                owner=owner_id,
                allow_deleting=allow_deleting,
            )
            case = await cursor.single()
            if case is None:
                raise not_found()
            if require_idle:
                await self.check_case_deletion_busy(gid)
            yield tx

    async def check_case_deletion_busy(self, group_id: str) -> None:
        rows = await self.execute_query_scoped(
            """RETURN EXISTS {
                MATCH (s:IG_Source {group_id:$group_id})
                WHERE s.status IN ['queued','parsing','extracting','applying_policy']
            } OR EXISTS {
                MATCH (d:IG_ImageDraft {group_id:$group_id})
                WHERE d.status IN ['uploading','transcribing']
            } AS busy""",
            group_id=group_id,
        )
        if rows[0]["busy"]:
            raise invalid_state("Case has active intake work", {"reason": "case_busy"})

    async def require_case_deletion_scope(
        self, *, group_id: str, namespace: str, case_id: str, owner_id: str | None
    ) -> None:
        rows = await self.execute_query_scoped(
            """MATCH (c:IG_Case {group_id:$group_id,id:$case_id,namespace:$namespace})
               WHERE $owner IS NULL OR c.owner_id=$owner
               RETURN c.id AS id""",
            group_id=group_id,
            params={"case_id": case_id, "namespace": namespace, "owner": owner_id},
        )
        if not rows:
            raise not_found()

    async def mark_case_deleting(self, group_id: str, case_id: str) -> None:
        await self.check_case_deletion_busy(group_id)
        await self.execute_query_scoped(
            "MATCH (c:IG_Case {group_id:$group_id,id:$case_id}) SET c.deletion_pending=true",
            group_id=group_id,
            params={"case_id": case_id},
        )

    async def delete_case_overlays(self, group_id: str) -> None:
        # Neo4j can defer a plain DELETE's attachment error until commit, after file purge.
        rows = await self.execute_query_scoped(
            _MANAGED_CASE_OVERLAYS + _CASE_OVERLAY_DELETE, group_id=group_id
        )
        if rows[0]["attached"]:
            raise RuntimeError("Case overlay contains a remaining relationship")
        labels = await self.execute_query_scoped(
            """CALL db.labels() YIELD label
               WHERE label STARTS WITH 'IG_' AND NOT label IN $managed
               RETURN label""",
            group_id=group_id,
            params={"managed": list(IG_LABELS)},
        )
        if labels:
            rows = await self.execute_query_scoped(
                "MATCH (n:$any($labels) {group_id:$group_id})\n" + _CASE_OVERLAY_DELETE,
                group_id=group_id,
                params={"labels": [row["label"] for row in labels]},
            )
            if rows[0]["attached"]:
                raise RuntimeError("Case overlay contains a remaining relationship")

    async def create_case_with_brief(
        self,
        *,
        group_id: str,
        case_id: str,
        created_at_ts: int,
        initial_brief: tuple[str, str] | None = None,
        creation_receipt: tuple[str, str] | None = None,
        **case_fields: Any,
    ) -> dict[str, Any]:
        """Publish a new case and its optional first brief together [F1][M2]."""
        async with self._scoped_write(group_id):
            if creation_receipt is not None:
                key, fingerprint = creation_receipt
                # Keep the receipt on the case so permanent deletion also removes it.
                rows = await self.execute_query_scoped(
                    """MERGE (n:IG_Case {namespace:$namespace, creation_key:$key})
                       ON CREATE SET n.id=$id, n.group_id=$group_id,
                                     n.owner_id=$owner_id, n.creation_fingerprint=$fingerprint
                       WITH n WHERE n.group_id = $namespace + '__' + n.id
                         AND (n.owner_id = $owner_id OR
                              (n.owner_id IS NULL AND $owner_id IS NULL))
                       RETURN properties(n) AS props""",
                    group_id=group_id,
                    params={
                        "namespace": case_fields["namespace"],
                        "owner_id": case_fields["owner_id"],
                        "id": case_id,
                        "key": key,
                        "fingerprint": fingerprint,
                    },
                )
                if not rows:
                    raise not_found()
                existing = rows[0]["props"]
                if existing["id"] != case_id:
                    if existing.get("creation_fingerprint") != fingerprint:
                        raise invalid_state(
                            "Idempotency key belongs to another case creation request",
                            {"reason": "idempotency_conflict"},
                        )
                    if existing.get("deletion_pending"):
                        raise invalid_state(
                            "Case deletion is pending",
                            {"reason": "case_deletion_pending"},
                        )
                    return self._decode_case(existing)
            doc = await self.upsert_case(
                group_id=group_id,
                case_id=case_id,
                created_at_ts=created_at_ts,
                **case_fields,
            )
            if initial_brief is not None:
                brief_id, text = initial_brief
                await self.upsert_brief_version(
                    group_id=group_id,
                    brief_id=brief_id,
                    case_id=case_id,
                    version=1,
                    text=text,
                    updated_at_ts=created_at_ts,
                )
        return doc

    async def upsert_case(
        self,
        *,
        group_id: str,
        case_id: str,
        name: str,
        template: str,
        template_version: str,
        timezone: str,
        settings: dict[str, Any],
        version: int,
        created_at_ts: int,
        namespace: str | None = None,
        owner_id: str | None = None,
        schema_version: str | None = None,
    ) -> dict[str, Any]:
        resolved_namespace = (
            namespace
            if namespace is not None
            else (group_id.split("__", 1)[0] if "__" in group_id else group_id)
        )
        props = {
            "namespace": resolved_namespace,
            "name": name,
            "template": template,
            "template_version": template_version,
            "timezone": timezone,
            "settings_json": _dumps(settings),
            "version": version,
            "created_at_ts": created_at_ts,
        }
        if schema_version is not None:
            props["schema_version"] = schema_version
        if owner_id is None:
            props = await self._upsert_node(
                "IG_Case", group_id=group_id, node_id=case_id, props=props
            )
        else:
            rows = await self.execute_query_scoped(
                "MERGE (n:IG_Case {group_id: $group_id, id: $id}) "
                "ON CREATE SET n.owner_id = $owner_id "
                "WITH n WHERE n.owner_id = $owner_id "
                "SET n += $props RETURN properties(n) AS props",
                group_id=group_id,
                params={"id": case_id, "owner_id": owner_id, "props": props},
            )
            if not rows:
                raise not_found()
            props = dict(rows[0]["props"])
        return self._decode_case(props)

    async def get_case(self, *, group_id: str, case_id: str) -> dict[str, Any] | None:
        props = await self._get_node("IG_Case", group_id=group_id, node_id=case_id)
        return (
            self._decode_case(props)
            if props and not props.get("deletion_pending")
            else None
        )

    async def list_cases_by_namespace(
        self,
        *,
        namespace_prefix: str,
        owner_id: str | None = None,
        include_deletion_pending: bool = False,
    ) -> list[dict[str, Any]]:
        """Include pending erasures only by opt-in and within the exact case scope."""
        raw = require_group_id(namespace_prefix)
        ns = raw.removesuffix("__")
        prefix = f"{ns}__"
        params = {"ns": ns, "prefix": prefix}
        exact_scope = "n.namespace = $ns AND n.group_id = $prefix + n.id"
        where = exact_scope
        if owner_id is not None or self._owned_cases_only:
            if owner_id is None:
                where += " AND n.owner_id IS NOT NULL AND n.owner_id <> ''"
            else:
                where += " AND n.owner_id = $owner_id"
                params["owner_id"] = owner_id
        pending_filter = "NOT coalesce(n.deletion_pending,false)"
        if include_deletion_pending:
            pending_filter += f" OR ({exact_scope})"
        async with self._driver.session() as session:
            result = await session.run(
                f"MATCH (n:IG_Case) WHERE ({where}) AND ({pending_filter}) "
                "RETURN properties(n) AS props ORDER BY n.created_at_ts ASC, n.id ASC",
                params,
            )
            rows = await result.data()
        return [self._decode_case(dict(r["props"])) for r in rows]

    async def list_case_summaries(
        self, *, namespace: str, owner_id: str | None
    ) -> list[dict[str, Any]]:
        """Read directory metadata and activity in one query over visible groups."""
        ns = require_group_id(namespace)
        owner_filter = ""
        if owner_id is not None:
            owner_filter = "AND n.owner_id = $owner_id"
        elif self._owned_cases_only:
            owner_filter = "AND n.owner_id IS NOT NULL AND n.owner_id <> ''"
        async with self._driver.session() as session:
            result = await session.run(
                f"""MATCH (n:IG_Case)
                WHERE n.namespace = $ns AND n.group_id = $prefix + n.id
                  AND n.template = 'general' AND coalesce(n.time_mode, 'absolute') = 'absolute'
                  {owner_filter}
                """
                f"""
                WITH collect(n) AS scoped_cases
                UNWIND scoped_cases AS n
                WITH n, n.group_id AS gid
                CALL (gid) {{
                    MATCH (s:IG_Source {{group_id: gid}})
                    RETURN count(CASE WHEN {active_source_where()} THEN 1 END) AS source_count,
                           max(s.created_at_ts) AS source_ts, max(s.deleted_at_ts) AS soft_delete_ts
                }}
                """
                """
                CALL (gid) {
                    MATCH (r:VT_ReviewItem {group_id: gid})
                    WHERE r.id IS NOT NULL AND r.kind IN ['conflict', 'timeline_proposal']
                    RETURN count(CASE WHEN r.status = 'open' THEN 1 END) AS open_review_count,
                           max(r.updated_at_ts) AS review_ts
                }
                CALL (gid) {
                    MATCH (ch:IG_Chunk {group_id: gid, status: 'done'})
                    WHERE ch.published_version IS NOT NULL
                    RETURN max(ch.updated_at_ts) AS publication_ts
                }
                CALL (gid) {
                    MATCH (d:IG_Decision {group_id: gid})
                    WHERE coalesce(d.object_type, '') <> 'layout'
                    RETURN max(d.created_at_ts) AS decision_ts
                }
                CALL (gid) {
                    MATCH (b:IG_BriefVersion {group_id: gid})
                    RETURN max(b.updated_at_ts) AS brief_ts
                }
                CALL (gid) {
                    MATCH (a:VT_Evidence {group_id: gid, record_kind: 'analyst_record'})
                    WHERE a.id IS NOT NULL
                    RETURN max(a.created_at_ts) AS manual_relation_ts
                }
                CALL (gid) {
                    MATCH (e:Entity {group_id: gid})
                    RETURN max(e.vt_manual_created_at_ts) AS manual_entity_ts
                }
                CALL (gid) {
                    MATCH (o:IG_EntityOverlay {group_id: gid})
                    RETURN max(o.updated_at_ts) AS overlay_ts
                }
                // shortcut: use timestamped graph records until every revision has a publication time.
                RETURN properties(n) AS props, source_count, open_review_count,
                       reduce(latest = null, ts IN
                           [n.created_at_ts, source_ts, soft_delete_ts, review_ts, publication_ts,
                            decision_ts, brief_ts, manual_relation_ts, manual_entity_ts, overlay_ts] |
                           CASE WHEN latest IS NULL OR ts > latest THEN ts ELSE latest END
                       ) AS updated_at_ts
                ORDER BY n.created_at_ts, n.id
                """,
                {"ns": ns, "prefix": f"{ns}__", "owner_id": owner_id},
            )
            rows = await result.data()
        return [self._decode_case(row.pop("props")) | row for row in rows]

    async def find_resource_owner(
        self,
        *,
        namespace: str,
        resource_kind: Literal["source", "draft", "decision"],
        resource_id: str,
        owner_id: str | None = None,
    ) -> tuple[str, str] | None:
        """Resolve ``(case_id, group_id)`` owning ``resource_id`` within ``namespace``."""
        raw_ns = require_group_id(namespace)
        ns = raw_ns.removesuffix("__")
        ns_prefix = f"{ns}__"
        params = {"namespace": ns, "ns_prefix": ns_prefix, "resource_id": resource_id}
        scope = "c.namespace = $namespace"
        if owner_id is not None:
            scope += " AND c.owner_id = $owner_id"
            params["owner_id"] = owner_id
        scope += " AND c.group_id = $ns_prefix + c.id"
        scope += " AND NOT coalesce(c.deletion_pending,false)"
        patterns: dict[str, str] = {
            "source": "(r:IG_Source {group_id: c.group_id, id: $resource_id})",
            "draft": "(r:IG_ImageDraft {group_id: c.group_id, id: $resource_id})",
            "decision": "(r:IG_Decision {group_id: c.group_id, id: $resource_id})",
        }
        pattern = patterns.get(resource_kind)
        if pattern is None:
            raise ValueError(f"Unsupported resource_kind: {resource_kind}")
        cypher = (
            f"MATCH (c:IG_Case) WHERE {scope} "
            f"MATCH {pattern} "
            "RETURN c.id AS case_id, c.group_id AS group_id LIMIT 1"
        )
        async with self._driver.session() as session:
            result = await session.run(cypher, params)
            rows = await result.data()
        if not rows:
            return None
        return (str(rows[0]["case_id"]), str(rows[0]["group_id"]))

    async def rename_case(
        self,
        *,
        group_id: str,
        case_id: str,
        name: str,
        decision_id: str,
        created_at_ts: int,
    ) -> tuple[int, bool]:
        """Atomically rename a case and audit the change. Return (version, changed)."""
        async with self._scoped_write(group_id):
            rows = await self.execute_query_scoped(
                "MATCH (c:IG_Case {group_id: $group_id, id: $case_id}) "
                "SET c._mutation_lock=true REMOVE c._mutation_lock WITH c "
                "WHERE NOT coalesce(c.deletion_pending,false) "
                "RETURN c.name AS name, coalesce(c.version, 0) AS version",
                group_id=group_id,
                params={"case_id": case_id},
            )
            if not rows:
                raise not_found(f"Case {case_id} not found")
            (row,) = rows
            version = int(row["version"])
            changed = await self.write_case_rename(
                group_id=group_id,
                case_id=case_id,
                previous_name=row["name"],
                name=name,
                decision_id=decision_id,
                created_at_ts=created_at_ts,
            )
            if changed:
                version = await self.bump_case_version(case_id, group_id)
            return version, changed

    async def write_case_rename(
        self,
        *,
        group_id: str,
        case_id: str,
        previous_name: str,
        name: str,
        decision_id: str,
        created_at_ts: int,
    ) -> bool:
        """Write and audit a rename inside the caller's locked case transaction [F2]."""
        if current_case_transaction(group_id) is None:
            raise RuntimeError("Case rename requires a transaction")
        if previous_name == name:
            return False
        rows = await self.execute_query_scoped(
            "MATCH (c:IG_Case {group_id: $group_id, id: $case_id}) "
            "SET c.name = $name RETURN c.id AS id",
            group_id=group_id,
            params={"case_id": case_id, "name": name},
        )
        if not rows:
            raise not_found(f"Case {case_id} not found")
        await self.upsert_decision(
            group_id=group_id,
            case_id=case_id,
            decision_id=decision_id,
            object_type="case",
            object_id=case_id,
            action="rename_case",
            actor="analyst",
            inputs={"name": name},
            before={"name": previous_name},
            after={"name": name},
            created_at_ts=created_at_ts,
        )
        return True

    async def update_case_settings(
        self, *, group_id: str, case_id: str, settings: dict[str, Any]
    ) -> dict[str, Any] | None:
        """Update only ``IG_Case.settings_json`` without touching ``version``."""
        gid = require_group_id(group_id)
        rows = await self.execute_query_scoped(
            "MATCH (n:IG_Case {group_id: $group_id, id: $case_id}) "
            "SET n.settings_json = $settings_json "
            "RETURN properties(n) AS props",
            group_id=gid,
            params={"case_id": case_id, "settings_json": _dumps(settings)},
        )
        return self._decode_case(dict(rows[0]["props"])) if rows else None

    async def bump_case_version(self, case_id: str, group_id: str) -> int:
        """Atomically increment and return ``IG_Case.version``."""
        gid = require_group_id(group_id)
        rows = await self.execute_query_scoped(
            "MATCH (n:IG_Case {group_id: $group_id, id: $id}) "
            "SET n._mutation_lock=true REMOVE n._mutation_lock WITH n "
            "SET n.version = coalesce(n.version, 0) + 1 "
            "RETURN n.version AS version",
            group_id=gid,
            params={"id": case_id},
        )
        if not rows:
            raise ValueError(f"IG_Case not found for id={case_id}, group_id={gid}")
        return int(rows[0]["version"])

    @staticmethod
    def _decode_case(props: dict[str, Any]) -> dict[str, Any]:
        out = dict(props)
        out["settings"] = _loads(out.pop("settings_json", None), {})
        return out

    async def upsert_brief_version(
        self,
        *,
        group_id: str,
        brief_id: str,
        case_id: str,
        version: int,
        text: str,
        updated_at_ts: int,
    ) -> dict[str, Any]:
        return await self._upsert_node(
            "IG_BriefVersion",
            group_id=group_id,
            node_id=brief_id,
            props={
                "case_id": case_id,
                "version": version,
                "text": text,
                "updated_at_ts": updated_at_ts,
            },
        )

    async def get_latest_brief(
        self, *, group_id: str, case_id: str
    ) -> dict[str, Any] | None:
        gid = require_group_id(group_id)
        rows = await self.execute_query_scoped(
            "MATCH (n:IG_BriefVersion {group_id: $group_id}) "
            "WHERE n.case_id = $case_id "
            "RETURN properties(n) AS props "
            "ORDER BY n.version DESC LIMIT 1",
            group_id=gid,
            params={"case_id": case_id},
        )
        return dict(rows[0]["props"]) if rows else None

    async def get_brief_version(
        self, *, group_id: str, case_id: str, version: int
    ) -> dict[str, Any] | None:
        rows = await self._list_nodes(
            "IG_BriefVersion",
            group_id=group_id,
            extra_match="n.case_id = $case_id AND n.version = $version",
            order_by="n.version DESC",
            params={"case_id": case_id, "version": version},
        )
        return rows[0] if rows else None
