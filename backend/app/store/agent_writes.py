"""F6 transaction reuse, version checks, and dedicated action inverses."""

from contextlib import nullcontext
from dataclasses import dataclass

from neo4j import AsyncTransaction

from app.errors import not_found, not_undoable
from app.review.projection import is_unsourced_hypothesis
from app.store.base import _rows

TARGET_LABELS = {
    "entities": "Entity",
    "relations": "VT_Relation",
    "reviews": "VT_ReviewItem",
}


@dataclass(frozen=True)
class AgentMutation:
    tx: AsyncTransaction
    preview: bool = False
    origin: dict[str, str] | None = None


def mutation_transaction(store, group_id, case_id, agent):
    if agent is not None:
        return nullcontext(agent.tx)
    return store.case_transaction(group_id, case_id)


async def versions_match(store, tx, group_id, expected):
    for category, versions in expected.items():
        rows = await store._nodes(tx, group_id, TARGET_LABELS[category], set(versions))
        if {i: row.get("version", 0) for i, row in rows.items()} != versions:
            return False
    return True


async def case_clock(tx, group_id, case_id):
    rows = await _rows(
        tx,
        "MATCH (c:IG_Case {group_id:$group_id,id:$case_id}) RETURN c.timezone AS zone",
        group_id=group_id,
        case_id=case_id,
    )
    return rows[0]["zone"] or "UTC"


async def entity_names(tx, group_id, ids):
    rows = await _rows(
        tx,
        """MATCH (e:Entity {group_id:$group_id}) WHERE e.uuid IN $ids
           OPTIONAL MATCH (o:IG_EntityOverlay {group_id:$group_id,id:'ov:' + e.uuid})
           RETURN e.uuid AS id, coalesce(o.display_name,e.name,e.uuid) AS name""",
        group_id=group_id,
        ids=list(ids),
    )
    return {row["id"]: row["name"] for row in rows}


async def visibility_changes(store, tx, group_id, request):
    changes = {}
    for category in ("entities", "relations"):
        targets = {target.id: target.hidden for target in getattr(request, category)}
        rows = await store._nodes(tx, group_id, TARGET_LABELS[category], set(targets))
        if targets.keys() != rows.keys():
            raise not_found("Visibility target is missing")
        hidden = {i: bool(row.get("hidden")) for i, row in rows.items()}
        if category == "entities" and targets:
            overlays = await _rows(
                tx,
                """MATCH (o:IG_EntityOverlay {group_id:$group_id})
                   WHERE o.entity_id IN $ids RETURN o.entity_id AS id, o.hidden AS hidden""",
                group_id=group_id,
                ids=list(targets),
            )
            hidden = dict.fromkeys(targets, False) | {
                row["id"]: bool(row["hidden"]) for row in overlays
            }
        changes[category] = {
            i: {"prev_hidden": hidden[i], "version": rows[i].get("version", 0) + 1}
            for i, state in targets.items()
            if hidden[i] != state
        }
    return changes


def action_not_undoable(reason="target_changed"):
    return not_undoable(
        "Agent action is no longer eligible for undo", {"reason": reason}
    )


async def undo_hypothesis(store, tx, group_id, case_id, inverse):
    identity = inverse["relation_id"]
    rows = await _rows(
        tx,
        """MATCH (r:VT_Relation {group_id:$group_id,id:$id})
           OPTIONAL MATCH (a:VT_Evidence {group_id:$group_id,id:$record_id,
                                         record_kind:'analyst_record'})-[:SUPPORTS]->(r)
           RETURN properties(r) AS relation, a.id AS record_id,
             COUNT { (r)<-[:SUPPORTS]-(e:VT_Evidence {group_id:$group_id})
                     WHERE e.id <> $record_id OR e.record_kind <> 'analyst_record' } AS excerpts,
             EXISTS { (r)<-[:DERIVED_FROM]-(:VT_Relation {group_id:$group_id}) }
               OR EXISTS { (r)<-[:CONFLICT_MEMBER|TARGET|TRIGGER_RELATION]-
                                 (:VT_ReviewItem {group_id:$group_id}) }
               OR EXISTS { (a)<-[:TRIGGER_EVIDENCE]-(:VT_ReviewItem {group_id:$group_id}) }
               AS has_dependents""",
        group_id=group_id,
        id=identity,
        record_id=f"ar-{identity}",
    )
    if not rows:
        raise action_not_undoable()
    row = rows[0]
    relation = row["relation"] | {"analyst_record": row["record_id"]}
    if relation["version"] != inverse[
        "expected_relation_version"
    ] or not is_unsourced_hypothesis(relation, row["excerpts"]):
        raise action_not_undoable()
    if row["has_dependents"]:
        raise action_not_undoable("has_dependents")
    await _rows(
        tx,
        """MATCH (a:VT_Evidence {group_id:$group_id,id:$record_id})-[:SUPPORTS]->
                  (r:VT_Relation {group_id:$group_id,id:$id})
           DETACH DELETE a, r""",
        group_id=group_id,
        id=identity,
        record_id=row["record_id"],
    )
    return await store._advance(tx, group_id, case_id)
