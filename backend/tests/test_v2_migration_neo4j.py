"""Scoped dry-run, migration and legacy undo contracts [F1][F2][F4]."""

import pytest

from app.errors import AppError
from scripts.migrate_v2_1 import migrate_namespace_v2_1
from tests import test_v2_store_neo4j
from tests.test_v2_service_neo4j import publish, supported_evidence, supported_relation

pytestmark = [pytest.mark.neo4j, pytest.mark.asyncio]
scoped_cases = test_v2_store_neo4j.cases


async def test_v2_1_migration_preserves_manual_pins_and_is_idempotent(scoped_cases):
    case, neighbor = await scoped_cases(), await scoped_cases()
    for target, source in ((case, "old-local"), (neighbor, "old-neighbor")):
        await publish(
            target,
            relations=[supported_relation("pinned")],
            evidences=[supported_evidence("old-excerpt", "pinned")],
            source=target.key(source),
        )
        await target.query(
            """
            MATCH (r:VT_Relation {group_id:$group_id,id:'pinned'}),
                  (e:VT_Evidence {group_id:$group_id,id:'old-excerpt'})
            SET r.origin='manual', r.verification_state='hypothesis',
                r.verification_origin='manual', r.statement_override='旧调查记录',
                r.has_new_evidence_hint=true
            REMOVE e.record_kind, e.reliability_tier
            CREATE (:VT_Relation {group_id:$group_id,id:'retained',origin:'manual',
                evidence_deleted:true, verification_state:'verified', verification_origin:'manual',
                display_valid_at_ts:10, version:1})
            """
        )
    scope = (case.store.driver, case.group_id.split("__", 1)[0])
    before = await case.props("IG_Case", case.case_id)
    expected = {
        "cases": 1,
        "relations": 1,
        "source_excerpts": 1,
        "analyst_records": 1,
        "skipped_deletion_pending_cases": 0,
    }
    assert await migrate_namespace_v2_1(*scope, dry_run=True) == expected
    assert await case.props("IG_Case", case.case_id) == before
    assert await case.props("VT_Evidence", "ar-pinned") is None
    assert await migrate_namespace_v2_1(*scope) == expected
    migrated = await case.props("IG_Case", case.case_id)
    assert migrated["schema_version"] == "2.1"
    assert migrated["version"] == before["version"] + 1
    relation = await case.props("VT_Relation", "pinned")
    assert relation["version"] == 2
    assert (relation["verification_state"], relation["verification_origin"]) == (
        "unverified",
        "manual",
    )
    assert "has_new_evidence_hint" not in relation
    record = await case.props("VT_Evidence", "ar-pinned")
    assert record == {
        "group_id": case.group_id,
        "id": "ar-pinned",
        "relation_id": "pinned",
        "record_kind": "analyst_record",
        "statement": "旧调查记录",
        "modality": "stated",
    }
    assert await case.query(
        "MATCH (:VT_Evidence {group_id:$group_id,id:'ar-pinned'})-[e]->"
        "(n {group_id:$group_id}) RETURN type(e) AS role,n.id AS id"
    ) == [{"role": "SUPPORTS", "id": "pinned"}]
    excerpt = await case.props("VT_Evidence", "old-excerpt")
    assert (excerpt["record_kind"], excerpt["reliability_tier"]) == (
        "source_excerpt",
        1,
    )
    assert await case.props("VT_Evidence", "ar-retained") is None
    assert (await neighbor.props("IG_Case", neighbor.case_id))[
        "schema_version"
    ] == "2.0"
    assert (await neighbor.props("VT_Relation", "pinned"))[
        "verification_state"
    ] == "hypothesis"
    assert await migrate_namespace_v2_1(*scope) == dict.fromkeys(expected, 0)
    assert await case.props("IG_Case", case.case_id) == migrated
    assert await case.props("VT_Relation", "pinned") == relation


async def test_migration_skips_pending_deletion_and_upgrades_next_case(scoped_cases):
    pending = await scoped_cases(case_id="a-pending")
    namespace = pending.group_id.split("__", 1)[0]
    active = await scoped_cases(namespace=namespace, case_id="b-active")
    await pending.query(
        "MATCH (c:IG_Case {group_id:$group_id,id:$case_id}) SET c.deletion_pending=true"
    )
    baseline = await pending.props("IG_Case", pending.case_id)
    scope = (active.store.driver, namespace)
    expected = {
        "cases": 1,
        "relations": 0,
        "source_excerpts": 0,
        "analyst_records": 0,
        "skipped_deletion_pending_cases": 1,
    }
    assert await migrate_namespace_v2_1(*scope, dry_run=True) == expected
    assert (await active.props("IG_Case", active.case_id))["version"] == 1
    assert await migrate_namespace_v2_1(*scope) == expected
    upgraded = await active.props("IG_Case", active.case_id)
    assert (upgraded["schema_version"], upgraded["version"]) == ("2.1", 2)
    assert await migrate_namespace_v2_1(*scope) == expected | {"cases": 0}
    assert await pending.props("IG_Case", pending.case_id) == baseline
    assert await active.props("IG_Case", active.case_id) == upgraded


@pytest.mark.parametrize(
    "retired",
    [
        {"verification_state": "hypothesis"},
        {"has_new_evidence_hint": True},
    ],
)
async def test_legacy_undo_blocks_retired_fields_even_when_cas_matches(
    scoped_cases, retired
):
    case = await scoped_cases()
    await publish(case, relations=[supported_relation("r")])
    async with case.store.case_transaction(case.group_id, case.case_id) as tx:
        await case.store._record_decision(
            tx,
            case.group_id,
            "legacy",
            "adjudicate",
            [{"label": "VT_Relation", "id": "r", "version": 1}],
            {"relations": {"r": retired}},
            {"relations": {"r": {"verification_state": "verified"}}},
        )
    with pytest.raises(AppError) as error:
        await case.store.undo_decision(
            **case.scope, decision_id="legacy", expected_version=2
        )
    assert (error.value.status_code, error.value.code) == (409, "not_undoable")
    [decision] = await case.store.list_decisions(**case.scope)
    assert decision["undo"] == {"eligible": False, "reason": "legacy_incompatible"}
    assert (await case.props("VT_Relation", "r"))["verification_state"] == "verified"
    assert "undone_at_ts" not in await case.props("IG_Decision", "legacy")
    assert (await case.props("IG_Case", case.case_id))["version"] == 2
