"""Migrate one VeriTrace namespace to the v2.1 graph contract [F1][F2][F4]."""

import argparse
import asyncio
import json
import sys
from pathlib import Path

from neo4j import AsyncDriver

if str(backend_dir := Path(__file__).resolve().parents[1]) not in sys.path:
    sys.path.insert(0, str(backend_dir))

from app.config import get_settings
from app.v2_store import Props, V2Neo4jStore, _project, _rows


async def _case_plan(store, tx, group_id, case_id, namespace):
    [case] = await _rows(
        tx,
        """
        MATCH (c:IG_Case {group_id:$group_id,id:$case_id,namespace:$namespace})
        RETURN c.schema_version AS schema_version
        """,
        group_id=group_id,
        case_id=case_id,
        namespace=namespace,
    )
    excerpts = await _rows(
        tx,
        """
        MATCH (s:IG_Source {group_id:$group_id,case_id:$case_id})<-[:FROM_SOURCE]-
              (e:VT_Evidence {group_id:$group_id})-[:SUPPORTS]->(r:VT_Relation {group_id:$group_id})
        WHERE e.record_kind IS NULL AND s.id=e.source_id
          AND NOT coalesce(s.deletion_pending,false) AND NOT coalesce(s.deleted,false)
          AND s.deleted_at_ts IS NULL
        RETURN DISTINCT e.id AS id, r.id AS relation_id
        """,
        group_id=group_id,
        case_id=case_id,
    )
    relations = await _rows(
        tx,
        """
        MATCH (r:VT_Relation {group_id:$group_id})
        WITH r, r.origin='manual' AND NOT coalesce(r.evidence_deleted,false) AND NOT EXISTS {
            MATCH (r)<-[:SUPPORTS]-(:VT_Evidence {group_id:$group_id,record_kind:'analyst_record'})
        } AS needs_record
        WHERE r.verification_state='hypothesis' OR r.has_new_evidence_hint IS NOT NULL OR needs_record
        RETURN properties(r) AS relation, needs_record
        """,
        group_id=group_id,
    )
    patches: dict[str, Props] = {row["relation_id"]: {} for row in excerpts}
    records = []
    for row in relations:
        relation = row["relation"]
        relation_id = relation["id"]
        patch = patches.setdefault(relation_id, {})
        if relation.get("verification_state") == "hypothesis":
            patch["verification_state"] = "unverified"
        if "has_new_evidence_hint" in relation:
            patch["has_new_evidence_hint"] = None
        if row["needs_record"]:
            records.append(
                {
                    "id": f"ar-{relation_id}",
                    "relation_id": relation_id,
                    "statement": relation.get(
                        "statement_override", relation.get("statement")
                    )
                    or "",
                    "modality": relation.get(
                        "modality_override", relation.get("modality", "stated")
                    ),
                    "created_at_ts": relation.get("created_at_ts"),
                }
            )
    pending = {i: patch.copy() for i, patch in patches.items()}
    for record in records:
        pending[record["relation_id"]]["analyst_record"] = record
    if patches:
        inputs = await store._projection_inputs(tx, group_id, set(patches))
        for i, row in inputs.items():
            fields = _project(
                row["relation"] | patches[i],
                row["evidence"],
                row["has_material_open_conflict"],
            )
            patches[i].update(
                {
                    key: value
                    for key, value in fields.items()
                    if key != "verification_state" and value != row["relation"].get(key)
                }
            )
        for i, fields in (
            await store._auto_verification(
                tx, group_id, set(patches), pending=pending, include_peers=True
            )
        ).items():
            patches.setdefault(i, {}).update(fields)
    needs_upgrade = case["schema_version"] != "2.1" or bool(patches)
    return needs_upgrade, patches, excerpts, records


async def migrate_namespace_v2_1(
    driver: AsyncDriver, namespace: str, dry_run: bool = False
) -> dict[str, int]:
    """Plan or apply one case transaction at a time in the exact namespace."""
    settings = get_settings().model_copy(update={"case_namespace": namespace})
    if not namespace or settings.namespace != namespace:
        raise ValueError("Use the exact stored namespace")
    store = V2Neo4jStore(driver)
    totals = dict.fromkeys(
        ("cases", "relations", "source_excerpts", "analyst_records"), 0
    )
    async with driver.session() as session:
        cases = await _rows(
            session,
            """
            MATCH (c:IG_Case {namespace:$namespace})
            WHERE NOT coalesce(c.deletion_pending,false)
            RETURN c.id AS case_id, c.group_id AS group_id ORDER BY c.id
            """,
            namespace=namespace,
        )
        [skipped] = await _rows(
            session,
            """
            MATCH (c:IG_Case {namespace:$namespace})
            WHERE coalesce(c.deletion_pending,false)
            RETURN count(c) AS skipped_deletion_pending_cases
            """,
            namespace=namespace,
        )
        totals.update(skipped)
        if any(
            settings.group_id(case["case_id"]) != case["group_id"] for case in cases
        ):
            raise ValueError("Case group_id does not match its namespace and case ID")
        for case in cases:
            group_id, case_id = case["group_id"], case["case_id"]
            plan = await _case_plan(store, session, group_id, case_id, namespace)
            if not plan[0]:
                continue
            if not dry_run:
                async with store.case_transaction(group_id, case_id) as tx:
                    plan = await _case_plan(store, tx, group_id, case_id, namespace)
                    upgrade, patches, excerpts, records = plan
                    if not upgrade:
                        continue
                    await _rows(
                        tx,
                        """
                        UNWIND $ids AS id
                        MATCH (e:VT_Evidence {group_id:$group_id,id:id})
                        SET e.record_kind='source_excerpt',
                            e.reliability_tier=coalesce(e.reliability_tier,e.source_tier)
                        """,
                        group_id=group_id,
                        ids=[row["id"] for row in excerpts],
                    )
                    await store._write_analyst_records(tx, group_id, records)
                    await store._patch(tx, group_id, "VT_Relation", patches)
                    await _rows(
                        tx,
                        """
                        MATCH (c:IG_Case {group_id:$group_id,id:$case_id,namespace:$namespace})
                        SET c.schema_version='2.1', c.version=c.version+1
                        """,
                        group_id=group_id,
                        case_id=case_id,
                        namespace=namespace,
                    )
            _, patches, excerpts, records = plan
            totals["cases"] += 1
            totals["relations"] += len(patches)
            totals["source_excerpts"] += len(excerpts)
            totals["analyst_records"] += len(records)
    return totals


async def _run(namespace: str, dry_run: bool) -> None:
    store = V2Neo4jStore.from_settings(get_settings())
    try:
        counts = await migrate_namespace_v2_1(store.driver, namespace, dry_run=dry_run)
    finally:
        await store.close()
    print(
        json.dumps(
            {"namespace": namespace, "dry_run": dry_run, **counts}, sort_keys=True
        )
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--namespace", required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument(
        "--apply", action="store_true", help="Apply after pausing namespace writes"
    )
    args = parser.parse_args()
    asyncio.run(_run(args.namespace, args.dry_run))
