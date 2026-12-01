"""Neo4j graph storage constraints and indexes."""

from __future__ import annotations

from app.store.base import _rows


class SchemaOps:
    async def ensure_v2_schema(self) -> None:
        identities = {
            "vt_relation_identity": ("VT_Relation", "id"),
            "vt_evidence_identity": ("VT_Evidence", "id"),
            "vt_review_item_identity": ("VT_ReviewItem", "id"),
            "vt_chunk_identity": ("IG_Chunk", "id"),
            "vt_episodic_identity": ("Episodic", "name"),
            "vt_agent_session_identity": ("VT_AgentSession", "id"),
            "vt_agent_node_identity": ("VT_AgentNode", "id"),
        }
        async with self._driver.session() as session:

            async def installed() -> set[tuple[str, frozenset[str]]]:
                constraints = await _rows(
                    session,
                    """
                    SHOW CONSTRAINTS YIELD type, labelsOrTypes, properties
                    WHERE type IN ['UNIQUENESS', 'NODE_KEY']
                    RETURN labelsOrTypes[0] AS label, properties
                """,
                )
                return {
                    (row["label"], frozenset(row["properties"])) for row in constraints
                }

            existing = await installed()
            for name, (label, key) in identities.items():
                # Equivalent uniqueness under an existing name is valid.
                if (label, frozenset({"group_id", key})) in existing:
                    continue
                await _rows(
                    session,
                    f"""
                    CREATE CONSTRAINT {name} IF NOT EXISTS
                    FOR (n:{label}) REQUIRE (n.group_id, n.{key}) IS UNIQUE
                """,
                )
            constraints = await installed()
            for label, key in identities.values():
                if (label, frozenset({"group_id", key})) not in constraints:
                    raise RuntimeError(
                        f"Missing uniqueness constraint on {label}(group_id, {key})"
                    )
            await _rows(
                session,
                """CREATE INDEX vt_agent_session_owner IF NOT EXISTS
                   FOR (n:VT_AgentSession) ON (n.group_id,n.owner_id)""",
            )
            await _rows(
                session,
                """CREATE INDEX vt_agent_node_session IF NOT EXISTS
                   FOR (n:VT_AgentNode) ON (n.group_id,n.session_id)""",
            )
            for key in ("source_id", "relation_id"):
                await _rows(
                    session,
                    f"""CREATE RANGE INDEX vt_evidence_{key} IF NOT EXISTS
                        FOR (n:VT_Evidence) ON (n.group_id,n.{key})""",
                )
            # Equality lookups can reuse a range index in either property order,
            # including one owned by an existing uniqueness constraint.
            entity_indexes = await _rows(
                session,
                """SHOW INDEXES YIELD name, type, entityType, labelsOrTypes, properties
                   WHERE type='RANGE' AND entityType='NODE' AND labelsOrTypes=['Entity']
                     AND properties IN [['group_id','uuid'], ['uuid','group_id']]
                   RETURN name""",
            )
            if not entity_indexes:
                await _rows(
                    session,
                    """CREATE RANGE INDEX vt_entity_lookup IF NOT EXISTS
                       FOR (n:Entity) ON (n.group_id,n.uuid)""",
                )
            await _rows(session, "CALL db.awaitIndexes()")
