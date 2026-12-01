"""Erase case-scoped native graph data [F1][F2][M2]."""

from typing import Any

from app.neo4j_store import IG_LABELS, require_group_id

_NATIVE_LABELS = ("Entity", "Episodic", "Community", "Saga")
_NATIVE_TYPES = ("RELATES_TO", "MENTIONS", "HAS_MEMBER", "HAS_EPISODE", "NEXT_EPISODE")
_INDEXED_LABELS = (
    _NATIVE_LABELS
    + IG_LABELS
    + (
        "VT_Relation",
        "VT_Evidence",
        "VT_ReviewItem",
        "VT_AgentSession",
        "VT_AgentNode",
    )
)
_INDEXED_LABEL_EXPRESSION = "|".join(_INDEXED_LABELS)
# VT relationships may be unscoped when both endpoints belong to the case.
_UNSAFE_ATTACHMENT = """WHERE (r.group_id IS NOT NULL AND r.group_id <> $group_id)
    OR other.group_id IS NULL OR other.group_id <> $group_id
    RETURN true AS unsafe LIMIT 1"""


def _quote_token(token: str) -> str:
    # Cypher resolves Unicode escapes before interpreting quoted identifiers.
    escaped = token.replace("\\", r"\u005c").replace("`", "``")
    return f"`{escaped}`"


async def _guard_attachments(tx: Any, query: str, group_id: str) -> None:
    attached = await tx.run(f"{query} {_UNSAFE_ATTACHMENT}", group_id=group_id)
    if await attached.single() is not None:
        raise RuntimeError("Case graph contains an out-of-scope relationship")


async def _guard_scoped_edges(tx: Any, query: str, group_id: str) -> None:
    attached = await tx.run(
        f"""
        {query}
        WITH r WHERE startNode(r).group_id IS NULL OR startNode(r).group_id <> $group_id
                  OR endNode(r).group_id IS NULL OR endNode(r).group_id <> $group_id
        RETURN true AS unsafe LIMIT 1
        """,
        group_id=group_id,
    )
    if await attached.single() is not None:
        raise RuntimeError("Case graph contains an out-of-scope relationship")


async def delete_case_graph(tx: Any, group_id: str) -> None:
    """Use indexed native and overlay anchors in the enclosing case transaction."""
    require_group_id(group_id)
    metadata = await tx.run(
        """CALL db.labels() YIELD label
           WITH collect(label) AS labels
           CALL () {
               CALL db.relationshipTypes() YIELD relationshipType
               RETURN collect(relationshipType) AS types
           }
           RETURN labels, types"""
    )
    labels, types = await metadata.single(strict=True)

    node_matches = {
        label: f"MATCH (n:{label} {{group_id:$group_id}}) RETURN n"
        for label in _INDEXED_LABELS
    }
    for label in sorted(set(labels) - set(_INDEXED_LABELS)):
        node_matches[label] = (
            f"MATCH (n:{_quote_token(label)} {{group_id:$group_id}}) "
            f"WHERE NOT n:{_INDEXED_LABEL_EXPRESSION} RETURN n"
        )

    group_nodes = " UNION ALL ".join(node_matches.values())
    await _guard_attachments(
        tx, f"CALL () {{ {group_nodes} }} MATCH (n)-[r]-(other)", group_id
    )

    # Include every relationship type present, including VeriTrace and legacy types.
    other_types = sorted(set(types) - set(_NATIVE_TYPES))
    scoped_edges = " UNION ALL ".join(
        f"MATCH ()-[r:{_quote_token(kind)} {{group_id:$group_id}}]->() RETURN r"
        for kind in (*_NATIVE_TYPES, *other_types)
    )
    await _guard_scoped_edges(tx, f"CALL () {{ {scoped_edges} }}", group_id)
    await (
        await tx.run(f"CALL () {{ {scoped_edges} }} DELETE r", group_id=group_id)
    ).consume()
    await (
        await tx.run(
            f"""CALL () {{ {group_nodes} }}
            MATCH (n)-[r]-(other {{group_id:$group_id}})
            WHERE r.group_id IS NULL
            WITH DISTINCT r DELETE r""",
            group_id=group_id,
        )
    ).consume()

    native_nodes = " UNION ALL ".join(
        match for label, match in node_matches.items() if not label.startswith("IG_")
    )
    # Neo4j can defer attached-node DELETE errors until commit, after file removal.
    result = await tx.run(
        f"""CALL () {{ {native_nodes} }}
        WITH DISTINCT n WHERE none(label IN labels(n) WHERE label STARTS WITH 'IG_')
        WITH n, EXISTS {{ MATCH (n)--() }} AS attached
        FOREACH (node IN CASE WHEN attached THEN [] ELSE [n] END | DELETE node)
        RETURN count(CASE WHEN attached THEN 1 END) AS attached_nodes""",
        group_id=group_id,
    )
    if (await result.single(strict=True))["attached_nodes"]:
        raise RuntimeError("Case graph still contains attached relationships")
