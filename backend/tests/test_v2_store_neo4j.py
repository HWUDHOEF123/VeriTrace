"""Production store contracts against Community Neo4j in isolated case groups."""

import asyncio
import json
from dataclasses import dataclass, replace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
import pytest_asyncio
from neo4j.exceptions import ConstraintError

from app.config import get_settings
from app.errors import AppError
from app.graph.case_deletion import delete_case_graph
from app.neo4j_store import Neo4jStore
from app.v2_store import PublishChunkPlan, V2Neo4jStore
from tests.fakes.graph_store import read_relation_projection_inputs
from tests.fakes.metadata_store import update_source_tier

pytestmark = [pytest.mark.neo4j, pytest.mark.asyncio]


@dataclass
class Case:
    store: V2Neo4jStore
    group_id: str
    case_id: str

    def key(self, name):
        return f"{self.group_id}-{name}"

    @property
    def source_id(self):
        return self.key("s")

    @property
    def scope(self):
        return {"group_id": self.group_id, "case_id": self.case_id}

    async def query(self, query, **params):
        async with self.store._driver.session() as session:
            cursor = await session.run("CYPHER 5 " + query, **self.scope, **params)
            return await cursor.data()

    async def source(self, source_id=None, chunks=1):
        source_id = source_id or self.source_id
        await self.query(
            """
            CREATE (:IG_Source {group_id:$group_id, case_id:$case_id, id:$source_id,
                     reference_time_ts:10, current_chunk:0, status:'pending'})
            WITH $source_id AS source_id UNWIND range(0,$chunks-1) AS i
            CREATE (:IG_Chunk {group_id:$group_id, source_id:source_id, id:source_id+':'+toString(i),
                     chunk_index:i, status:'pending', text:'测试文本'})
            """,
            source_id=source_id,
            chunks=chunks,
        )

    def attempt(self, source_id=None, index=0, token="worker"):
        source_id = source_id or self.source_id
        return {
            **self.scope,
            "source_id": source_id,
            "chunk_id": f"{source_id}:{index}",
            "attempt_token": token,
        }

    async def publish(self, plan, source_id=None, index=0):
        args = self.attempt(source_id, index)
        baseline = await self.store.claim_chunk(**args)
        return await self.store.publish_chunk_plan(
            **args, expected_version=baseline["version"], plan=plan
        )

    def plan(
        self, source=None, index=0, *, entities=(), relations=(), evidences=(), **fields
    ):
        source = source or self.source_id

        def endpoints(row):
            return row | {
                "from_entity": self.key(row["from_entity"]),
                "to_entity": self.key(row["to_entity"]),
            }

        return PublishChunkPlan(
            episode={"uuid": f"episode-{source}-{index}", "name": f"{source}:{index}"},
            entities=[row | {"uuid": self.key(row["uuid"])} for row in entities],
            relations=[endpoints(row) for row in relations],
            evidences=[endpoints(row) for row in evidences],
            **fields,
        )

    async def review(self, review_id, case_version, action, review_version=1, **fields):
        return await self.store.resolve_review(
            **self.scope,
            review_id=review_id,
            expected_version=case_version,
            expected_review_version=review_version,
            action=action,
            note="复核",
            **fields,
        )

    async def undo(self, result):
        return await self.store.undo_decision(
            **self.scope,
            decision_id=result["decision_id"],
            expected_version=result["version"],
        )

    async def props(self, label, identity):
        rows = await self.query(
            f"MATCH (n:{label} {{group_id:$group_id,id:$id}}) RETURN properties(n) AS props",
            id=identity,
        )
        return rows[0]["props"] if rows else None


@pytest_asyncio.fixture
async def cases(tmp_path):
    settings = get_settings()
    store = V2Neo4jStore.from_settings(settings)
    groups = []

    async def create(*, namespace=None, case_id=None):
        namespace = namespace or f"v2test_{uuid4().hex[:8]}"
        case_id = case_id or f"case-{uuid4().hex[:8]}"
        group_id = settings.model_copy(update={"case_namespace": namespace}).group_id(
            case_id
        )
        case = Case(store, group_id, case_id)
        groups.append(case)
        await case.query(
            "CREATE (:IG_Case {group_id:$group_id,id:$case_id,namespace:$namespace,"
            "version:1,schema_version:'2.0',source_deletion_version:0})",
            namespace=namespace,
        )
        return case

    try:
        await store.ensure_v2_schema()
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr("app.v2_main.BACKEND_DIR", tmp_path)
            yield create
    finally:
        try:
            for case in groups:
                await case.query("MATCH (n {group_id:$group_id}) DETACH DELETE n")
                assert await case.query(
                    "MATCH (n {group_id:$group_id}) RETURN count(n) AS n"
                ) == [{"n": 0}]
        finally:
            await store.close()


def entity(uuid, kind="Person"):
    return {"uuid": uuid, "name": uuid, "entity_type": kind}


def relation(id_, start="X", end="Z", **props):
    return {
        "id": id_,
        "from_entity": start,
        "to_entity": end,
        "relation_type": "RELATED_TO",
        "predicate": "认识",
        "statement": "一方认识另一方",
        "display_valid_at_ts": 10,
        "modality": "stated",
        "auto_tags": ["相识"],
        "embedding": [1.0, 0.0],
        **props,
    }


def evidence(id_, target, start="X", end="Z"):
    return {
        "id": id_,
        "relation_id": target,
        "from_entity": start,
        "to_entity": end,
        "excerpt": "测试文本",
        "origin_key": "origin",
        "modality": "stated",
    }


async def test_composite_uniqueness_and_identity_validation(cases, monkeypatch):
    case, other = await cases(), await cases()
    await case.store.ensure_v2_schema()
    for label, key in (
        ("VT_Relation", "id"),
        ("VT_Evidence", "id"),
        ("VT_ReviewItem", "id"),
        ("IG_Chunk", "id"),
        ("Episodic", "name"),
    ):
        query = f"CREATE (:{label} {{group_id:$group_id,{key}:$key}})"
        await case.query(query, key=case.key(label))
        await other.query(query, key=case.key(label))
        with pytest.raises(ConstraintError):
            await case.query(query, key=case.key(label))

    def no_query():
        pytest.fail("Invalid identity reached Neo4j")

    monkeypatch.setattr(case.store._driver, "session", no_query)
    for bad in (" ", "", None, 12):
        with pytest.raises(ValueError, match="group_id"):
            await case.store.get_active_root_map(bad)
        with pytest.raises(ValueError, match="source_id"):
            await case.store.claim_chunk(**{**case.attempt(), "source_id": bad})
        rows = {
            "episode": {"uuid": "episode", "name": bad},
            "entities": [entity(bad)],
            "relations": [relation(bad)],
            "evidences": [evidence(bad, "target")],
            "reviews": [{"id": bad}],
        }
        for field, row in rows.items():
            with pytest.raises(ValueError, match="non-blank"):
                await case.store.publish_chunk_plan(
                    **case.attempt(),
                    expected_version=1,
                    plan=replace(case.plan(), **{field: row}),
                )


async def test_f1_c2_entity_lookup_seeks_by_group_and_uuid(cases):
    case = await cases()
    async with case.store._driver.session() as session:
        cursor = await session.run(
            """CYPHER 5 EXPLAIN MATCH (n:Entity {group_id:$group_id,uuid:$uuid})
               RETURN n""",
            group_id=case.group_id,
            uuid=case.key("entity"),
        )
        summary = await cursor.consume()
    [lookup] = summary.plan["children"]
    assert "IndexSeek" in lookup["operatorType"]
    assert all(key in lookup["args"]["Details"] for key in ("group_id", "uuid"))


async def test_default_sources_coexist_under_global_chunk_key(cases):
    first, second = await cases(), await cases()
    suffix = uuid4().hex
    label, constraint = f"TestChunk_{suffix}", f"test_chunk_key_{suffix}"
    await first.query(
        f"CREATE CONSTRAINT {constraint} FOR (c:{label}) "
        "REQUIRE (c.source_id, c.chunk_index) IS UNIQUE"
    )
    try:
        for case in (first, second):
            await case.source()
            assert await case.query(
                f"MATCH (c:IG_Chunk {{group_id:$group_id}}) SET c:{label} "
                "RETURN c.chunk_index AS i"
            ) == [{"i": 0}]
        assert await first.query(
            f"MATCH (c:{label}) WHERE c.group_id IN [$group_id, $second] "
            "RETURN count(DISTINCT c.source_id) AS sources",
            second=second.group_id,
        ) == [{"sources": 2}]
    finally:
        # The cases fixture deletes both groups, including their labelled chunks.
        await first.query(f"DROP CONSTRAINT {constraint}")


async def test_claim_order_plan_recompute_and_stale_target_rollback(cases, monkeypatch):
    case = await cases()
    other_id = case.key("other")
    await case.source(chunks=2)
    await case.source(other_id)
    with pytest.raises(AppError, match="preceding chunk"):
        await case.store.claim_chunk(**case.attempt(index=1))
    competing = ("worker", "competing-worker")
    outcomes = await asyncio.gather(
        *(case.store.claim_chunk(**case.attempt(token=token)) for token in competing),
        return_exceptions=True,
    )
    [(token, claim)] = [
        (token, result)
        for token, result in zip(competing, outcomes, strict=True)
        if isinstance(result, dict)
    ]
    [rejected] = [result for result in outcomes if isinstance(result, AppError)]
    assert rejected.code == "stale_version"
    assert claim["version"] == 1
    assert claim["chunk"]["text"] == "测试文本"
    assert claim["chunk"]["claim_token"] == claim["chunk"]["attempt_id"] == token
    assert isinstance(claim["chunk"]["claimed_at_ts"], int)
    with pytest.raises(AppError, match="Another chunk"):
        await case.store.claim_chunk(**case.attempt(other_id))
    preview = await case.store.preview_source_deletion(**case.scope, source_id=other_id)
    assert preview["can_delete"] and preview["blocked_reason"] is None
    with pytest.raises(AppError) as superseded:
        await case.store.claim_chunk(**case.attempt(token="replacement"))
    assert superseded.value.code == "stale_version"
    new_attempt = case.attempt(token="replacement")
    await case.store.claim_chunk(**new_attempt, replace_attempt_token=token)
    with pytest.raises(AppError, match="superseded"):
        await case.store.publish_chunk_plan(
            **case.attempt(token=token), expected_version=1, plan=case.plan()
        )

    await case.query("MATCH (c:IG_Case {group_id:$group_id}) SET c.version=2")
    current = case.plan(
        entities=[entity("X"), entity("Z")],
        relations=[relation("r")],
        evidences=[evidence("e", "r")],
        replay_audit={"fingerprint": "source-v1", "pairs": []},
    )
    for expected, publication in (
        (1, current),
        (2, replace(current, mention_entity_ids=["missing"])),
    ):
        with pytest.raises(AppError) as stale:
            await case.store.publish_chunk_plan(
                **new_attempt, expected_version=expected, plan=publication
            )
        assert stale.value.code == "stale_version"
        assert await case.query(
            "MATCH (n {group_id:$group_id}) WHERE n:Entity OR n:Episodic OR n:VT_Relation OR n:VT_Evidence RETURN count(n) AS count"
        ) == [{"count": 0}]
        assert (await case.props("IG_Source", case.source_id))["current_chunk"] == 0
        assert "completion_receipt_json" not in await case.props(
            "IG_Chunk", case.key("s:0")
        )

    recomputed = await case.store.claim_chunk(**new_attempt)
    assert recomputed["version"] == 2
    create_reviews = case.store._write_reviews

    async def abort_publication(*args):
        await create_reviews(*args)
        raise RuntimeError("after graph writes")

    with monkeypatch.context() as patch:
        patch.setattr(case.store, "_write_reviews", abort_publication)
        with pytest.raises(RuntimeError, match="after graph writes"):
            await case.store.publish_chunk_plan(
                **new_attempt, expected_version=2, plan=current
            )
    assert await case.props("VT_Relation", "r") is None
    assert await case.props("VT_Evidence", "e") is None
    assert "completion_receipt_json" not in await case.props(
        "IG_Chunk", case.key("s:0")
    )
    receipt = await case.store.publish_chunk_plan(
        **new_attempt, expected_version=2, plan=current
    )
    assert receipt["version"] == 3
    assert (
        json.loads((await case.props("IG_Chunk", case.key("s:0")))["replay_audit_json"])
        == current.replay_audit
    )
    assert (await case.props("IG_Source", case.source_id))["status"] == "extracting"
    next_attempt = case.attempt(index=1)
    assert (await case.store.claim_chunk(**next_attempt))["version"] == 3
    with pytest.raises(AppError) as collision:
        await case.store.publish_chunk_plan(
            **next_attempt,
            expected_version=3,
            plan=case.plan(index=1, relations=[relation("r")]),
        )
    assert collision.value.details == {"reason": "publication_identity_exists"}
    assert (await case.props("IG_Source", case.source_id))["current_chunk"] == 1


async def test_checkpoints_and_projection_updates_are_scoped_and_versioned(cases):
    case, other = await cases(), await cases()
    for current, source_id in ((case, case.source_id), (other, other.key("other"))):
        await current.source(source_id, chunks=2)
        await current.publish(
            current.plan(
                source=source_id,
                entities=[entity("X"), entity("Z")],
                relations=[
                    relation("r", statement_override="人工陈述", evidence_count=1)
                ],
                evidences=[evidence("original", "r")],
            ),
            source_id=source_id,
        )
    args = case.attempt(index=1)
    before = await case.store.claim_chunk(**args)
    checkpoint = {"claims": {"one": {"input_fingerprint": "first"}}}
    with pytest.raises(AppError, match="superseded"):
        await case.store.save_chunk_replay_audit(
            **(args | {"attempt_token": "wrong"}), replay_audit=checkpoint
        )
    assert (
        await case.store.save_chunk_replay_audit(**args, replay_audit=checkpoint)
        is None
    )
    after = await case.store.claim_chunk(**args)
    assert before["version"] == after["version"] == 2
    assert json.loads(after["chunk"]["replay_audit_json"]) == checkpoint
    assert "replay_audit_json" not in await other.props(
        "IG_Chunk", other.key("other:1")
    )

    publication = case.plan(
        index=1,
        evidences=[evidence("reversed", "r", start="Z", end="X")],
        relation_updates={"r": {"evidence_count": 2, "statement": "人工陈述"}},
        target_versions={"VT_Relation": {"r": 1}},
        replay_audit=checkpoint,
    )
    with pytest.raises(AppError, match="original endpoints"):
        await case.store.publish_chunk_plan(
            **args, expected_version=2, plan=publication
        )
    symmetric = replace(
        publication,
        evidences=[publication.evidences[0] | {"symmetric_endpoints": True}],
    )
    with pytest.raises(AppError, match="targets changed"):
        await case.store.publish_chunk_plan(
            **args,
            expected_version=2,
            plan=replace(symmetric, target_versions={"VT_Relation": {"r": 0}}),
        )
    assert await case.props("VT_Evidence", "reversed") is None
    receipt = await case.store.publish_chunk_plan(
        **args, expected_version=2, plan=symmetric
    )
    assert await case.store.save_chunk_replay_audit(**args, replay_audit={}) == receipt
    inputs = await read_relation_projection_inputs(case.store, case.group_id, {"r"})
    relation_props = inputs["r"]["relation"]
    assert relation_props["evidence_count"] == relation_props["version"] == 2
    assert (
        relation_props["statement_override"]
        == relation_props["statement"]
        == "人工陈述"
    )
    assert inputs["r"]["has_material_open_conflict"] is False
    observations = {row["id"]: row for row in inputs["r"]["evidence"]}
    assert {row["record_kind"] for row in observations.values()} == {"source_excerpt"}
    assert relation_props["analyst_record"] is None
    assert not relation_props["is_unsourced_hypothesis"]
    assert (
        observations["reversed"]["raw_from_entity"],
        observations["reversed"]["raw_to_entity"],
    ) == (case.key("Z"), case.key("X"))
    assert {row["group_id"] for row in observations.values()} == {case.group_id}
    assert (
        len(
            (await read_relation_projection_inputs(other.store, other.group_id, {"r"}))[
                "r"
            ]["evidence"]
        )
        == 1
    )


async def test_lost_commit_ack_replays_exact_receipt_after_later_publication(
    cases, monkeypatch
):
    case = await cases()
    await case.source(chunks=2)
    args = case.attempt()
    await case.store.claim_chunk(**args)
    publication = case.plan(
        entities=[entity("X"), entity("Z")],
        relations=[relation("r")],
        evidences=[evidence("e", "r")],
    )
    from neo4j import AsyncTransaction

    commit = AsyncTransaction.commit

    async def lose_ack(tx):
        await commit(tx)
        raise ConnectionError("lost commit acknowledgment")

    with monkeypatch.context() as patch:
        patch.setattr(AsyncTransaction, "commit", lose_ack)
        with pytest.raises(ConnectionError, match="lost commit"):
            await case.store.publish_chunk_plan(
                **args, expected_version=1, plan=publication
            )
    original = json.loads(
        (await case.props("IG_Chunk", case.key("s:0")))["completion_receipt_json"]
    )
    assert await case.store.claim_chunk(**args) == {"receipt": original}
    await case.publish(case.plan(index=1), index=1)
    assert (await case.props("IG_Source", case.source_id))["status"] == "committed"
    assert await case.store.publish_chunk_plan(**args, expected_version=1) == original
    with pytest.raises(AppError, match="superseded"):
        await case.store.publish_chunk_plan(
            **case.attempt(token="wrong"), expected_version=1
        )
    assert await case.query(
        "MATCH (n {group_id:$group_id}) WHERE n:VT_Relation OR n:VT_Evidence "
        "RETURN count(n) AS count"
    ) == [{"count": 2}]
    assert await case.query(
        "MATCH (c:IG_Case {group_id:$group_id}), (ep:Episodic {group_id:$group_id,name:$episode}) "
        "RETURN c.version AS version, ep.valid_at.epochMillis AS reference",
        episode=case.key("s:0"),
    ) == [{"version": 3, "reference": 10}]


async def test_scoped_candidate_recall_prefers_directed_endpoints_then_local_cosine(
    cases,
):
    case, other = await cases(), await cases()
    for current, suffix in ((case, ""), (other, "-foreign")):
        source_id = f"source-{uuid4().hex}"
        await current.source(source_id)
        await current.publish(
            # Matching endpoint IDs in both groups exercises the scope filter.
            case.plan(
                source=source_id,
                entities=[entity(i) for i in ("X", "Y", "Z", "W", "Q")],
                relations=[
                    relation("exact" + suffix, embedding=[0.0, 1.0]),
                    relation("strong" + suffix, "X", "Y"),
                    relation("reverse" + suffix, "Z", "X", embedding=[0.6, 0.8]),
                    relation("excluded" + suffix, "W", "Q"),
                ],
            ),
            source_id,
        )
    rows = await case.store.recall_candidate_relations(
        group_id=case.group_id,
        from_entity=case.key("X"),
        to_entity=case.key("Z"),
        embedding=[1.0, 0.0],
        limit=4,
    )
    assert [row["relation"]["id"] for row in rows] == ["exact", "strong", "reverse"]
    assert [row["exact_endpoints"] for row in rows] == [True, False, False]
    assert [row["score"] for row in rows] == pytest.approx([0.5, 1.0, 0.8])


async def test_f1_f4_recall_reserves_shared_anchor_slots_and_ranks_active_exact_first(
    cases,
):
    case = await cases()
    await case.source()
    await case.publish(
        case.plan(
            entities=[entity(i) for i in ("X", "Y", "Z")],
            relations=[
                *(relation(f"ended-{i}", invalid_at_ts=30) for i in range(5)),
                relation(
                    "refuted",
                    verification_state="refuted",
                    verification_origin="manual",
                ),
                *(relation(f"active-{i:02}", embedding=[0.0, 1.0]) for i in range(16)),
                relation("replacement", "X", "Y"),
            ],
        )
    )
    recall = {
        "group_id": case.group_id,
        "from_entity": case.key("X"),
        "to_entity": case.key("Z"),
        "embedding": [1.0, 0.0],
    }
    rows = await case.store.recall_candidate_relations(**recall)
    assert len(rows) == 20
    assert [row["relation"]["id"] for row in rows] == [
        *(f"active-{i:02}" for i in range(16)),
        "refuted",
        "ended-0",
        "ended-1",
        "replacement",
    ]
    [one] = await case.store.recall_candidate_relations(**recall, limit=1)
    assert one["relation"]["id"] == "active-00"


async def test_f4_read_review_keys_include_history_and_scope_all_roles(cases):
    case, other = await cases(), await cases()
    for current in (case, other):
        source_id = f"source-{uuid4().hex}"
        await current.source(source_id)
        await current.publish(
            current.plan(
                source=source_id,
                entities=[entity("X"), entity("Z")],
                relations=[relation(i) for i in ("a", "b", "c")],
                evidences=[evidence("end", "a")],
                reviews=[
                    {
                        "id": "conflict",
                        "kind": "conflict",
                        "conflict_relation_ids": ["b", "a" if current is case else "c"],
                    },
                    {
                        "id": "relation",
                        "kind": "timeline_proposal",
                        "target_relation_id": "c",
                        "trigger_relation_id": "a",
                    },
                    {
                        "id": "evidence",
                        "kind": "timeline_proposal",
                        "target_relation_id": "a",
                        "trigger_evidence_id": "end",
                        "proposed_invalid_at_ts": 20 if current is case else 30,
                    },
                ],
            ),
            source_id,
        )
    resolved = await case.review(
        "conflict", 2, "adjudicate", verification_states={"b": "verified"}
    )
    await case.review("relation", resolved["version"], "dismiss")
    read = case.store.read_review_keys
    relation_key = ("timeline", "c", "relation", "a")
    evidence_key = ("timeline", "a", "evidence", 20)
    assert await read(case.group_id, {"a"}) == (
        {("conflict", ("a", "b")), relation_key, evidence_key},
        {evidence_key},
    )
    assert await read(case.group_id, {"c"}) == ({relation_key}, set())
    assert await read(case.group_id, set()) == (set(), set())


async def test_merge_during_ingest_preserves_original_members_and_split_undo(cases):
    case = await cases()
    o_id, w_id, x_id, y_id = map(case.key, ("O", "W", "X", "Y"))
    await case.source(chunks=2)
    await case.query(
        "CREATE (:Entity:Person {group_id:$group_id,uuid:$x,name:'X',vt_origin:'manual',vt_manual_notes:'保留'})",
        x=x_id,
    )
    await case.publish(
        case.plan(
            entities=[
                entity("Y"),
                entity("Z"),
                entity("W"),
                entity("O", "Organization"),
            ],
            relations=[relation("Y-relation", "Y", "Z")],
        )
    )
    args = case.attempt(index=1)
    baseline = await case.store.claim_chunk(**args)
    with pytest.raises(AppError, match="same type"):
        await case.store.merge_entities(
            **case.scope,
            member_id=x_id,
            target_id=o_id,
            expected_version=2,
        )
    await case.store.merge_entities(
        **case.scope,
        member_id=x_id,
        target_id=y_id,
        expected_version=2,
    )
    with pytest.raises(AppError, match="cycle"):
        await case.store.merge_entities(
            **case.scope,
            member_id=y_id,
            target_id=x_id,
            expected_version=3,
        )
    await case.store.merge_entities(
        **case.scope,
        member_id=w_id,
        target_id=y_id,
        expected_version=3,
    )
    incoming = case.plan(
        index=1,
        entities=[
            {"uuid": "X", "name": "X", "summary": "摘要", "vt_manual_notes": "erase"}
        ],
        relations=[relation("X-relation")],
        evidences=[evidence("X-evidence", "X-relation")],
    )
    with pytest.raises(AppError) as stale:
        await case.store.publish_chunk_plan(
            **args, expected_version=baseline["version"], plan=incoming
        )
    assert stale.value.code == "stale_version"
    await case.store.publish_chunk_plan(**args, expected_version=4, plan=incoming)
    assert (await case.store.get_active_root_map(case.group_id))[x_id] == y_id
    recalled = await case.store.recall_candidate_relations(
        group_id=case.group_id,
        from_entity=w_id,
        to_entity=w_id,
        embedding=[1.0, 0.0],
    )
    assert {row["relation"]["id"] for row in recalled} == {"X-relation", "Y-relation"}
    assert await case.query(
        "MATCH (n:Entity {group_id:$group_id,uuid:$x}) "
        "RETURN n.vt_origin AS origin, n.vt_manual_notes AS notes, n.summary AS summary",
        x=x_id,
    ) == [{"origin": "manual", "notes": "保留", "summary": "摘要"}]
    split = await case.store.split_entity_member(
        **case.scope, member_id=x_id, expected_version=5
    )
    roots = await case.store.get_active_root_map(case.group_id)
    assert (roots[x_id], roots[y_id], roots[w_id]) == (
        x_id,
        y_id,
        y_id,
    )
    assert (await case.props("VT_Relation", "X-relation"))["raw_from_entity"] == x_id
    assert (await case.props("VT_Evidence", "X-evidence"))["raw_from_entity"] == x_id
    assert (await case.props("VT_Relation", "Y-relation"))["raw_from_entity"] == y_id
    await case.undo(split)
    assert (await case.store.get_active_root_map(case.group_id))[x_id] == y_id


async def test_multi_entity_merge_rejects_invalid_groups_without_writes(cases):
    case = await cases()
    m_id, o_id, w_id, x_id, y_id = map(case.key, ("M", "O", "W", "X", "Y"))
    other = await cases(case_id=case.case_id)
    await other.source(other.key("foreign-source"))
    await other.publish(
        other.plan(other.key("foreign-source"), entities=[entity("foreign")]),
        other.key("foreign-source"),
    )
    await case.source()
    await case.publish(
        case.plan(
            entities=[entity(i) for i in ("X", "Y", "W", "M")]
            + [entity("O", "Organization")]
        )
    )
    await case.store.merge_entities(
        **case.scope,
        member_id=m_id,
        target_id=y_id,
        expected_version=2,
    )
    before = await case.store.read_case_graph_raw(**case.scope)
    decisions = await case.store.list_decisions(**case.scope)
    for aliases, target, version, code in (
        ([w_id, y_id], x_id, 2, "stale_version"),
        ([w_id, w_id], x_id, 3, "invalid_state"),
        ([w_id, x_id], x_id, 3, "invalid_state"),
        ([w_id, other.key("foreign")], x_id, 3, "not_found"),
        ([w_id, "missing"], x_id, 3, "not_found"),
        ([w_id, o_id], x_id, 3, "invalid_state"),
        ([w_id, m_id], x_id, 3, "invalid_state"),
        ([w_id, x_id], m_id, 3, "invalid_state"),
    ):
        with pytest.raises(AppError) as rejected:
            await case.store.merge_entities(
                **case.scope,
                member_ids=aliases,
                target_id=target,
                canonical_name="无效名称",
                expected_version=version,
            )
        assert rejected.value.code == code
    assert await case.store.read_case_graph_raw(**case.scope) == before
    assert await case.store.list_decisions(**case.scope) == decisions
    assert await other.store.get_active_root_map(other.group_id) == {
        other.key("foreign"): other.key("foreign")
    }


@pytest.mark.parametrize(
    "internal", [False, True], ids=["coincident-pairs", "internal"]
)
async def test_conflict_adjudication_uses_current_merge_topology(cases, internal):
    case = await cases()
    await case.source()
    await case.publish(
        case.plan(
            entities=[entity(i) for i in ("X", "Y", "Z")],
            relations=[
                relation("a", "X", "Y" if internal else "Z"),
                relation("b", "Y", "X" if internal else "Z"),
                relation("c", "Z", "Z"),
            ],
            reviews=[
                {
                    "id": review_id,
                    "kind": "conflict",
                    "conflict_relation_ids": ["a", "c" if internal else "b"],
                }
                for review_id in ("hold-then-adjudicate", "dismiss")
            ],
        )
    )
    merged = await case.store.merge_entities(
        **case.scope,
        member_id=case.key("Y"),
        target_id=case.key("X"),
        expected_version=2,
    )
    version = merged["version"]
    review_id = "hold-then-adjudicate"
    states = {"verification_states": {"a": "verified"}}
    with pytest.raises(AppError) as stale:
        await case.review(review_id, version, "adjudicate", **states)
    assert (stale.value.code, stale.value.details) == (
        "stale_version",
        {"reason": "conflict_topology_changed", "version": version},
    )
    stored = await case.props("VT_ReviewItem", review_id)
    assert stored["version"] == 1 and not stored.get("stale")
    held = await case.review(review_id, version, "hold")
    dismissed = await case.review("dismiss", held["version"], "dismiss")
    split = await case.store.split_entity_member(
        **case.scope, member_id=case.key("Y"), expected_version=dismissed["version"]
    )
    resolved = await case.review(
        review_id, split["version"], "adjudicate", review_version=2, **states
    )
    assert resolved["version"] == split["version"] + 1
    assert (await case.props("VT_ReviewItem", review_id))["status"] == "resolved"


async def test_one_to_many_review_roles_approval_conversion_and_cas_undo(cases):
    case = await cases()
    await case.source()
    await case.publish(
        case.plan(
            entities=[entity("X"), entity("Z")],
            relations=[relation(i) for i in "abcd"],
            evidences=[evidence("incoming", "a"), evidence("own-end", "d")],
            reviews=[
                {"id": "ab", "kind": "conflict", "conflict_relation_ids": ["a", "b"]},
                {"id": "ac", "kind": "conflict", "conflict_relation_ids": ["a", "c"]},
                {
                    "id": "ad",
                    "kind": "timeline_proposal",
                    "target_relation_id": "d",
                    "trigger_relation_id": "a",
                    "proposed_invalid_at_ts": 20,
                },
                {
                    "id": "dd",
                    "kind": "timeline_proposal",
                    "target_relation_id": "d",
                    "trigger_evidence_id": "own-end",
                },
            ],
        )
    )
    rows = await case.query(
        "MATCH (r:VT_ReviewItem {group_id:$group_id})-[role]->(n {group_id:$group_id}) "
        "RETURN r.id AS review, type(role) AS role, n.id AS target"
    )
    assert {(r["review"], r["role"], r["target"]) for r in rows} == {
        ("ab", "CONFLICT_MEMBER", "a"),
        ("ab", "CONFLICT_MEMBER", "b"),
        ("ac", "CONFLICT_MEMBER", "a"),
        ("ac", "CONFLICT_MEMBER", "c"),
        ("ad", "TARGET", "d"),
        ("ad", "TRIGGER_RELATION", "a"),
        ("dd", "TARGET", "d"),
        ("dd", "TRIGGER_EVIDENCE", "own-end"),
    }
    with pytest.raises(AppError) as stale:
        await case.review("ad", 2, "dismiss", review_version=0)
    assert stale.value.details == {"reason": "review_version_changed", "version": 2}
    for target in ("a", "d"):
        await case.query(
            "MATCH (e:VT_Evidence {group_id:$group_id,id:'own-end'}) "
            "SET e.relation_id=$target",
            target=target,
        )
        if target == "a":
            with pytest.raises(AppError) as changed:
                await case.review("dd", 2, "dismiss")
            assert changed.value.details == {
                "reason": "review_trigger_changed",
                "version": 2,
            }
    with pytest.raises(AppError, match="effective start"):
        await case.review("ad", 2, "approve", approved_invalid_at_ts=10)
    approved = await case.review("ad", 2, "approve", approved_invalid_at_ts=30)
    assert (await case.props("VT_Relation", "d"))["invalid_at_ts"] == 30
    audit = await case.props("IG_Decision", approved["decision_id"])
    assert json.loads(audit["before_json"])["relations"]["d"] == {"invalid_at_ts": None}
    assert json.loads(audit["after_json"])["relations"]["d"] == {"invalid_at_ts": 30}
    reverted = await case.undo(approved)
    assert "invalid_at_ts" not in await case.props("VT_Relation", "d")
    assert (await case.props("VT_ReviewItem", "ad"))["status"] == "open"
    with pytest.raises(AppError) as repeated:
        await case.undo(reverted)
    assert repeated.value.code == "not_undoable"

    restored_sibling = await case.props("VT_ReviewItem", "dd")
    with pytest.raises(AppError, match="counterpart"):
        await case.review(
            "dd", 4, "convert_to_conflict", review_version=restored_sibling["version"]
        )
    converted = await case.review(
        "dd",
        4,
        "convert_to_conflict",
        review_version=restored_sibling["version"],
        counterpart_relation_id="b",
    )
    decision = await case.props("IG_Decision", converted["decision_id"])
    conflict_id = json.loads(decision["after_json"])["created_review_id"]
    rows = await case.query(
        "MATCH (:VT_ReviewItem {group_id:$group_id,id:$id})-[:CONFLICT_MEMBER]->"
        "(r:VT_Relation {group_id:$group_id}) RETURN r.id AS id ORDER BY id",
        id=conflict_id,
    )
    assert rows == [{"id": "b"}, {"id": "d"}]
    await case.undo(converted)
    assert await case.props("VT_ReviewItem", conflict_id) is None

    held = await case.review("ac", 6, "hold")
    assert (await case.props("VT_ReviewItem", "ac"))["status"] == "open"
    dismissed = await case.review("ac", held["version"], "dismiss", review_version=2)
    assert (await case.props("VT_ReviewItem", "ac"))["status"] == "dismissed"
    verdict = await case.review(
        "ab",
        dismissed["version"],
        "adjudicate",
        verification_states={"a": "verified", "b": "refuted"},
    )
    assert (await case.props("VT_Relation", "a"))["verification_origin"] == "manual"
    await case.query(
        "MATCH (r:VT_Relation {group_id:$group_id,id:'b'}) "
        "SET r.verification_state='unverified',r.version=r.version+1"
    )
    await case.query(
        "MATCH (r:VT_Relation {group_id:$group_id,id:'b'}) "
        "SET r.verification_state='refuted',r.version=r.version+1"
    )
    with pytest.raises(AppError) as aba:
        await case.undo(verdict)
    assert aba.value.code == "not_undoable"
    assert aba.value.details == {"reason": "target_revision_changed"}
    decisions = await case.store.list_decisions(**case.scope)
    audit = next(row for row in decisions if row["id"] == verdict["decision_id"])
    assert audit["undo"] == {"eligible": False, "reason": "target_changed"}
    assert (await case.props("VT_Relation", "a"))["verification_state"] == "verified"
    assert (await case.props("VT_ReviewItem", "ab"))["status"] == "resolved"


@pytest.mark.parametrize("opt_in", [False, True])
async def test_rule_2a_default_cascade_or_explicit_manual_retention(cases, opt_in):
    case = await cases()
    second_id = case.key("second")
    await case.source()
    await case.source(second_id)
    await case.publish(
        case.plan(
            entities=[
                entity(name)
                for name in ("X", "Z", "last-only", "orphan", "shared", "manual")
            ],
            relations=[
                relation(
                    "last",
                    start="last-only",
                    verification_state="verified",
                    verification_origin="manual",
                    statement_override="手工说明",
                    tags_override=["核实"],
                ),
                relation("unverified"),
                relation("survives"),
            ],
            evidences=[
                evidence("last-e", "last", start="last-only"),
                evidence("unverified-e", "unverified"),
                evidence("shared-e", "survives"),
            ],
            reviews=[
                {
                    "id": "conflict",
                    "kind": "conflict",
                    "conflict_relation_ids": ["last", "survives"],
                },
                {
                    "id": "proposal",
                    "kind": "timeline_proposal",
                    "target_relation_id": "last",
                    "trigger_evidence_id": "last-e",
                    "proposed_invalid_at_ts": 20,
                },
            ],
        )
    )
    approved = await case.review("proposal", 2, "approve")
    await case.publish(
        case.plan(
            source=second_id,
            mention_entity_ids=[case.key("shared")],
            evidences=[evidence("other-e", "survives")],
        ),
        second_id,
    )
    await case.query(
        """MATCH (m:Entity {group_id:$group_id,uuid:$orphan}),
                 (p:Entity {group_id:$group_id,uuid:$shared}),
                 (manual:Entity {group_id:$group_id,uuid:$manual})
           SET manual.vt_origin='manual'
           CREATE (m)-[:VT_MERGED_INTO {merge_id:'merge'}]->(p)
           CREATE (:IG_EntityOverlay {group_id:$group_id,entity_id:$orphan})
           CREATE (:IG_Layout {group_id:$group_id,id:$case_id,version:1,positions_json:$layout})""",
        orphan=case.key("orphan"),
        shared=case.key("shared"),
        manual=case.key("manual"),
        layout=json.dumps(
            {case.key(name): {"x": 1, "y": 2} for name in ("orphan", "shared")}
        ),
    )

    async def entity_ids():
        return {
            row["id"]
            for row in await case.query(
                "MATCH (e:Entity {group_id:$group_id}) RETURN e.uuid AS id"
            )
        }

    original_entities = await entity_ids()
    preview = await case.store.preview_source_deletion(
        **case.scope, source_id=case.source_id
    )
    assert preview["deleted_relation_ids"] == ["last", "unverified"]
    assert preview["retained_relation_ids"] == ["survives"]
    assert preview["retainable_relation_ids"] == ["last"]
    assert preview["affected_review_ids"] == ["conflict", "proposal"]
    # Both lose their only mention. Opting in keeps the endpoint of the last relation.
    assert preview["deleted_entity_ids"] == [case.key("last-only"), case.key("orphan")]
    assert preview["affected_merge_ids"] == ["merge"]
    args = {**case.scope, "source_id": case.source_id}
    retained_preview = await case.store.preview_source_deletion(
        **args, retain_relation_ids=["last"]
    )
    assert retained_preview == preview | {
        "deleted_entity_ids": [case.key("orphan")],
        "deleted_relation_ids": ["unverified"],
        "retained_relation_ids": ["last", "survives"],
        "affected_review_ids": ["proposal"],
    }
    with pytest.raises(AppError) as invalid_preview:
        await case.store.preview_source_deletion(
            **args, retain_relation_ids=["unverified"]
        )
    assert (invalid_preview.value.status_code, invalid_preview.value.code) == (
        422,
        "invalid_state",
    )
    with pytest.raises(AppError) as stale:
        await case.store.delete_source(**args, expected_version=preview["version"] - 1)
    assert (stale.value.status_code, stale.value.code) == (409, "stale_version")
    with pytest.raises(AppError) as ineligible:
        await case.store.delete_source(
            **args,
            expected_version=preview["version"],
            retain_relation_ids=["unverified"],
        )
    assert (ineligible.value.status_code, ineligible.value.code) == (
        422,
        "invalid_state",
    )
    assert await case.props("IG_Source", case.source_id) is not None
    deleted = await case.store.delete_source(
        **args,
        expected_version=preview["version"],
        retain_relation_ids=["last"] if opt_in else [],
    )
    assert deleted["deleted_relation_ids"] == (
        ["unverified"] if opt_in else ["last", "unverified"]
    )
    plan = retained_preview if opt_in else preview
    assert original_entities - await entity_ids() == set(plan["deleted_entity_ids"])
    assert deleted["deleted_entity_ids"] == plan["deleted_entity_ids"]
    assert deleted["affected_merge_ids"] == ["merge"]
    assert not await case.query(
        "MATCH (:Entity {group_id:$group_id})-[m:VT_MERGED_INTO]->(:Entity {group_id:$group_id}) RETURN m"
    )
    assert not await case.query(
        "MATCH (o:IG_EntityOverlay {group_id:$group_id,entity_id:$id}) RETURN o",
        id=case.key("orphan"),
    )
    layout = await case.props("IG_Layout", case.case_id)
    assert json.loads(layout["positions_json"]) == {
        case.key("shared"): {"x": 1, "y": 2}
    }
    assert deleted["affected_review_ids"] == (
        ["proposal"] if opt_in else ["conflict", "proposal"]
    )
    last = await case.props("VT_Relation", "last")
    if opt_in:
        assert last["origin"] == "manual" and last["evidence_deleted"] is True
        assert last["statement_override"] == "手工说明" and last["tags_override"] == [
            "核实"
        ]
        assert last["verification_state"] == "verified"
        assert {"statement", "auto_tags", "embedding"}.isdisjoint(last)
    else:
        assert last is None
    assert await case.props("VT_Relation", "unverified") is None
    assert await case.props("VT_Evidence", "other-e") is not None
    assert await case.props("VT_Evidence", "last-e") is None
    assert await case.props("IG_Source", case.source_id) is None
    assert await case.props("IG_Chunk", case.key("s:0")) is None
    assert await case.props("VT_ReviewItem", "proposal") is None
    assert (await case.props("IG_Case", case.case_id))[
        "source_deletion_version"
    ] == deleted["version"]
    with pytest.raises(AppError) as removed_provenance:
        await case.undo(approved | {"version": deleted["version"]})
    assert removed_provenance.value.code == "not_undoable"
    decisions = await case.store.list_decisions(**case.scope)
    audit = next(row for row in decisions if row["id"] == approved["decision_id"])
    assert audit["undo"] == {"eligible": False, "reason": "target_missing"}


@pytest.mark.parametrize(
    "support",
    [
        "member_mention",
        "retained_relation",
        "indirect",
        "none",
        "manual_root",
        "root_mention",
    ],
)
async def test_f1_rule_2a_c1_source_deletion_preserves_supported_merge_paths(
    cases, support, monkeypatch
):
    case = await cases()
    root, member, leaf, endpoint = map(case.key, ("root", "member", "leaf", "end"))
    await case.source()
    if support == "manual_root":
        await case.store.create_manual_entity(
            **case.scope, entity_id=root, name="人工根", type="Person"
        )
    entities = [entity("root"), entity("end")]
    if support != "member_mention":
        entities.append(entity("member"))
    relations = [relation("root-relation", "root", "end")]
    evidences = [evidence("root-evidence", "root-relation", "root", "end")]
    retain = []
    if support == "retained_relation":
        retain = ["member-relation"]
        relations.append(
            relation(
                "member-relation",
                "member",
                "end",
                verification_state="verified",
                verification_origin="manual",
                statement_override="保留成员关系",
            )
        )
        evidences.append(
            evidence("member-evidence", "member-relation", "member", "end")
        )
    await case.publish(
        case.plan(entities=entities, relations=relations, evidences=evidences)
    )

    second = case.key("second")
    second_plan = {
        "member_mention": {"entities": [entity("member")]},
        "indirect": {"entities": [entity("leaf")]},
        "root_mention": {"mention_entity_ids": [root]},
    }.get(support)
    if second_plan is not None:
        await case.source(second)
        await case.publish(case.plan(source=second, **second_plan), second)

    deletion = {**case.scope, "source_id": case.source_id}
    original = await case.store.preview_source_deletion(
        **deletion, retain_relation_ids=retain
    )
    version = original["version"]
    if support == "indirect":
        inner = await case.store.merge_entities(
            **case.scope, member_id=leaf, target_id=member, expected_version=version
        )
        version = inner["version"]
    merge = await case.store.merge_entities(
        **case.scope,
        member_id=member,
        target_id=root,
        expected_version=version,
        canonical_name="规范名称",
    )

    other = await cases()
    await other.query(
        """CREATE (:Entity {group_id:$group_id,uuid:$member})
                  -[:VT_MERGED_INTO {merge_id:'other'}]->(:Entity {group_id:$group_id,uuid:$root})""",
        member=member,
        root=root,
    )
    roots_before = await case.store.get_active_root_map(case.group_id)
    with pytest.raises(AppError) as stale:
        await case.store.delete_source(
            **deletion, expected_version=original["version"], retain_relation_ids=retain
        )
    assert stale.value.code == "stale_version"
    assert await case.props("IG_Source", case.source_id) is not None
    assert await case.store.get_active_root_map(case.group_id) == roots_before

    deleted_entities = {
        "member_mention": [endpoint],
        "retained_relation": [],
        "indirect": [endpoint],
        "none": sorted([endpoint, member, root]),
        "manual_root": sorted([endpoint, member]),
        "root_mention": sorted([endpoint, member]),
    }[support]
    merge_survives = member not in deleted_entities
    affected_merges = [] if merge_survives else [merge["decision_id"]]
    preview = await case.store.preview_source_deletion(
        **deletion, retain_relation_ids=retain
    )
    assert preview["deleted_entity_ids"] == deleted_entities
    assert preview["affected_merge_ids"] == affected_merges
    if support == "member_mention":
        with monkeypatch.context() as patch:
            patch.setattr(
                case.store,
                "_record_decision",
                AsyncMock(side_effect=RuntimeError("source deletion audit failed")),
            )
            with pytest.raises(RuntimeError, match="source deletion audit failed"):
                await case.store.delete_source(
                    **deletion, expected_version=preview["version"]
                )
        assert await case.props("IG_Source", case.source_id) is not None
        assert await case.props("VT_Relation", "root-relation") is not None
        assert await case.store.get_active_root_map(case.group_id) == roots_before
        assert await case.store.preview_source_deletion(**deletion) == preview
    result = await case.store.delete_source(
        **deletion, expected_version=preview["version"], retain_relation_ids=retain
    )
    assert result["version"] == preview["version"] + 1
    assert result["deleted_entity_ids"] == deleted_entities
    assert result["affected_merge_ids"] == affected_merges
    assert await case.props("IG_Source", case.source_id) is None
    assert await case.props("VT_Relation", "root-relation") is None
    assert await case.store.get_active_root_map(other.group_id) == {
        member: root,
        root: root,
    }
    assert await case.store.get_active_root_map(case.group_id) == {
        key: value for key, value in roots_before.items() if key not in deleted_entities
    }
    decisions = await case.store.list_decisions(**case.scope)
    audit = next(row for row in decisions if row["id"] == merge["decision_id"])
    if merge_survives:
        assert audit["undo"] == {"eligible": True, "reason": None}
    else:
        assert audit["undo"] == {"eligible": False, "reason": "target_missing"}
    if retain:
        assert (await case.props("VT_Relation", "member-relation"))[
            "evidence_deleted"
        ] is True
    if support in {"member_mention", "retained_relation"}:
        await case.undo(merge | {"version": result["version"]})
        assert (await case.store.get_active_root_map(case.group_id))[member] == member
    if support == "indirect":
        second_deletion = deletion | {"source_id": second}
        second_preview = await case.store.preview_source_deletion(**second_deletion)
        second_result = await case.store.delete_source(
            **second_deletion, expected_version=second_preview["version"]
        )
        assert (
            second_preview["deleted_entity_ids"]
            == second_result["deleted_entity_ids"]
            == sorted([leaf, member, root])
        )
        assert second_result["affected_merge_ids"] == sorted(
            [inner["decision_id"], merge["decision_id"]]
        )
        assert await case.store.get_active_root_map(case.group_id) == {}


def dated_evidence(id_, target, start, tier):
    return evidence(id_, target) | {
        "statement": "一方认识另一方",
        "located": "auto",
        "eligible_for_rule_1a": True,
        "valid_at_ts": start,
        "reference_time_ts": start,
        "source_tier": tier,
    }


async def test_f1_source_deletion_ignores_other_sources_processing(cases):
    case = await cases()
    later_id = case.key("later")
    await case.source()
    await case.source(later_id)
    await case.publish(case.plan())
    await case.store.claim_chunk(**case.attempt(later_id))
    stopped = await case.store.preview_source_deletion(**case.scope, source_id=later_id)
    assert (stopped["can_delete"], stopped["blocked_reason"]) == (False, "source_busy")
    preview = await case.store.preview_source_deletion(
        **case.scope, source_id=case.source_id
    )
    assert preview["can_delete"]
    result = await case.store.delete_source(
        **case.scope, source_id=case.source_id, expected_version=preview["version"]
    )
    assert result["version"] == preview["version"] + 1
    assert (await case.props("IG_Chunk", f"{later_id}:0"))["status"] == "processing"


async def test_f1_f3_e02_e14_be09_source_erasure_reprojects_and_audits(cases):
    case = await cases()
    later_id = case.key("later")
    await case.source()
    await case.source(later_id)
    await case.publish(
        case.plan(
            entities=[entity("X"), entity("Z")],
            relations=[
                relation("shared", valid_at_ts=10, invalid_at_ts=20),
                relation("last"),
            ],
            evidences=[
                dated_evidence("early", "shared", 10, 1),
                evidence("last-e", "last"),
            ],
        )
    )
    await case.publish(
        case.plan(later_id, evidences=[dated_evidence("late", "shared", 30, 2)]),
        later_id,
    )
    args = {**case.scope, "source_id": case.source_id}
    preview = await case.store.preview_source_deletion(**args)
    assert preview["can_delete"] and preview["retained_relation_ids"] == ["shared"]
    result = await case.store.delete_source(**args, expected_version=preview["version"])
    surviving = await case.props("VT_Relation", "shared")
    assert surviving["display_valid_at_ts"] == 30
    assert "invalid_at_ts" not in surviving
    assert await case.props("IG_Source", case.source_id) is None
    [audit] = await case.store.list_decisions(case.group_id, case.case_id)
    assert (audit["action"], audit["object_type"], audit["object_id"]) == (
        "delete_source",
        "source",
        case.source_id,
    )
    assert json.loads(audit["before_json"]) == {"source_id": case.source_id}
    after = json.loads(audit["after_json"])
    assert after["version"] == result["version"]
    for key in ("deleted_relation_ids", "retained_relation_ids", "affected_review_ids"):
        assert after[key] == result[key]
    with pytest.raises(AppError) as irreversible:
        await case.undo(result | {"decision_id": audit["id"]})
    assert irreversible.value.code == "not_undoable"

    read = case.store.read_relation_evidence_raw
    with pytest.raises(AppError) as stale:
        await read(
            case.group_id, case.case_id, "last", snapshot_version=preview["version"]
        )
    assert (stale.value.status_code, stale.value.code) == (409, "stale_version")
    assert (
        await read(
            case.group_id, case.case_id, "last", snapshot_version=result["version"]
        )
        is None
    )


async def test_f4_e04_be08_approval_stales_siblings_and_undo_records_inverse(cases):
    case = await cases()
    await case.source()
    await case.publish(
        case.plan(
            entities=[entity("X"), entity("Z")],
            relations=[relation(i) for i in ("target", "trigger", "already-ended")]
            + [relation("ended", invalid_at_ts=19)],
            reviews=[
                {
                    "id": id_,
                    "kind": "timeline_proposal",
                    "target_relation_id": target,
                    "trigger_relation_id": "trigger",
                    "proposed_invalid_at_ts": end,
                }
                for id_, target, end in (
                    ("first", "target", 20),
                    ("sibling", "target", 30),
                    ("old", "ended", 30),
                    ("bad-start", "already-ended", 10),
                )
            ],
        )
    )
    for stale_proposal in ("old", "bad-start"):
        with pytest.raises(AppError) as stale:
            await case.review(stale_proposal, 2, "approve")
        assert stale.value.code == "stale_version"
    approved = await case.review("first", 2, "approve")
    sibling = await case.props("VT_ReviewItem", "sibling")
    assert (sibling["stale"], sibling["stale_reason"], sibling["version"]) == (
        True,
        "relation_time_changed",
        2,
    )
    with pytest.raises(AppError) as stale:
        await case.review("sibling", approved["version"], "approve", review_version=2)
    assert stale.value.code == "stale_version"
    undone = await case.undo(approved)
    restored = await case.props("VT_ReviewItem", "sibling")
    assert not restored.get("stale") and restored["version"] == 3
    assert "invalid_at_ts" not in await case.props("VT_Relation", "target")
    decisions = {
        row["action"]: row
        for row in await case.store.list_decisions(case.group_id, case.case_id)
    }
    original, inverse = decisions["approve"], decisions["undo:approve"]
    assert original["undone_by_decision_id"] == inverse["id"]
    assert inverse["caused_by_decision_id"] == original["id"]
    assert original["undo"] == {"eligible": False, "reason": "already_undone"}
    assert inverse["undo"] == {"eligible": False, "reason": "irreversible"}
    assert original["undone_version"] == undone["version"]
    with pytest.raises(AppError) as irreversible:
        await case.undo(undone | {"decision_id": inverse["id"]})
    assert irreversible.value.code == "not_undoable"


async def test_f4_approval_stales_only_incompatible_proposals_and_undo_restores_them(
    cases,
):
    case = await cases()
    await case.source()
    published = await case.publish(
        case.plan(
            entities=[entity("X"), entity("Z")],
            relations=[relation(i) for i in ("target", "trigger", "other")],
            reviews=[
                {
                    "id": identity,
                    "kind": "timeline_proposal",
                    "target_relation_id": target,
                    "trigger_relation_id": trigger,
                    "proposed_invalid_at_ts": end,
                    **fields,
                }
                for identity, target, trigger, end, fields in (
                    ("approve", "target", "trigger", 20, {}),
                    ("dependent", "other", "target", 30, {}),
                    ("matching", "target", "other", 20, {}),
                    (
                        "already-stale",
                        "target",
                        "trigger",
                        30,
                        {"stale": True, "stale_reason": "previous_change"},
                    ),
                )
            ],
        )
    )
    review_ids = ("approve", "dependent", "matching", "already-stale")
    before = {i: await case.props("VT_ReviewItem", i) for i in review_ids}
    target = await case.props("VT_Relation", "target")
    approved = await case.review("approve", published["version"], "approve")
    after = {i: await case.props("VT_ReviewItem", i) for i in review_ids}
    assert after["approve"]["status"] == "resolved"
    assert (
        after["dependent"]["stale"],
        after["dependent"]["stale_reason"],
        after["dependent"]["version"],
    ) == (
        True,
        "relation_time_changed",
        before["dependent"]["version"] + 1,
    )
    for identity in ("matching", "already-stale"):
        assert after[identity] == before[identity]
    assert await case.props("VT_Relation", "target") == target | {
        "invalid_at_ts": 20,
        "version": target["version"] + 1,
    }

    [decision] = await case.store.list_decisions(**case.scope)
    for field in ("before_json", "after_json"):
        assert json.loads(decision[field])["reviews"].keys() == {"dependent"}
    assert [
        row["id"]
        for row in json.loads(decision["target_revisions_json"])
        if row["label"] == "VT_ReviewItem"
    ] == ["approve", "dependent"]

    await case.undo(approved)
    for identity in review_ids:
        previous = before[identity]
        assert await case.props("VT_ReviewItem", identity) == previous | {
            "version": previous["version"]
            + (2 if identity in {"approve", "dependent"} else 0)
        }
    assert await case.props("VT_Relation", "target") == target | {
        "version": target["version"] + 2
    }


@pytest_asyncio.fixture
async def succession(cases):
    case = await cases()
    await case.source(chunks=2)
    await case.publish(
        case.plan(
            entities=[entity("X"), entity("Z")],
            relations=[
                relation("middle", display_valid_at_ts=20),
                relation("later", display_valid_at_ts=30),
                relation(
                    "peer", verification_state="verified", verification_origin="auto"
                ),
            ],
            evidences=[dated_evidence("peer-excerpt", "peer", 10, 1)],
        )
    )
    earlier = await case.store.create_manual_relation(
        **case.scope,
        expected_version=2,
        from_entity=case.key("X"),
        to_entity=case.key("Z"),
        relation_type="RELATED_TO",
        predicate="负责",
        statement="一方负责协调另一方",
        modality="stated",
        valid_at_ts=10,
        confidence="low",
    )
    first = earlier["id"]
    members = [first, "middle", "later"]
    published = await case.publish(
        case.plan(
            index=1,
            reviews=[
                {
                    "id": "succession",
                    "kind": "conflict",
                    "conflict_relation_ids": members,
                },
                {
                    "id": "peer-conflict",
                    "kind": "conflict",
                    "conflict_relation_ids": [first, "peer"],
                },
                *(
                    {
                        "id": id_,
                        "kind": "timeline_proposal",
                        "target_relation_id": target,
                        "trigger_relation_id": trigger,
                        "proposed_invalid_at_ts": end,
                    }
                    for id_, target, trigger, end in (
                        ("two-roles", first, "middle", 25),
                        ("dependent", "peer", first, 20),
                        ("compatible", first, "later", 30),
                    )
                ),
            ],
        ),
        index=1,
    )
    return case, published["version"], first, dict.fromkeys(members, "verified")


async def test_f4_succession_rejects_invalid_overrides_without_writes(succession):
    case, version, first, states = succession
    before = await case.store.read_case_graph_raw(**case.scope)
    for review_id, action, verdicts, ends in (
        ("succession", "adjudicate", states, {first: 10}),
        ("succession", "adjudicate", states, {first: True}),
        ("succession", "adjudicate", states | {"foreign": "verified"}, {"foreign": 30}),
        ("succession", "adjudicate", states | {first: "refuted"}, {first: 30}),
        ("succession", "adjudicate", {"later": "verified"}, {first: 30}),
        ("succession", "adjudicate", states, dict.fromkeys(states, 40)),
        ("succession", "dismiss", states, {first: 30}),
        ("two-roles", "adjudicate", states, {first: 30}),
    ):
        with pytest.raises(AppError) as rejected:
            await case.review(
                review_id,
                version,
                action,
                verification_states=verdicts,
                invalid_at_ts_by_relation=ends,
            )
        assert (rejected.value.status_code, rejected.value.code) == (
            422,
            "invalid_state",
        )
    assert await case.store.read_case_graph_raw(**case.scope) == before
    assert await case.store.list_decisions(**case.scope) == []


@pytest.mark.parametrize("end_overrides", [None, {}])
async def test_f4_no_end_overrides_keeps_legacy_adjudication(succession, end_overrides):
    case, version, first, states = succession
    previous = await case.props("VT_ReviewItem", "two-roles")
    await case.review(
        "succession",
        version,
        "adjudicate",
        verification_states=states,
        invalid_at_ts_by_relation=end_overrides,
    )
    assert (await case.props("VT_Relation", first)).get("invalid_at_ts") is None
    assert await case.props("VT_ReviewItem", "two-roles") == previous
    [decision] = await case.store.list_decisions(**case.scope)
    for field in ("before_json", "after_json"):
        changes = json.loads(decision[field])
        assert changes.keys() == {"review", "review_id", "relations"}
        assert "invalid_at_ts" not in changes["relations"][first]


@pytest.mark.parametrize("aba_edit", [False, True], ids=["undo", "aba"])
async def test_f4_succession_audits_times_proposals_and_rule_1a(succession, aba_edit):
    case, version, first, states = succession
    original = {i: await case.props("VT_Relation", i) for i in (*states, "peer")}
    assert original["peer"]["verification_state"] == "verified"
    changed_proposals = {
        i: await case.props("VT_ReviewItem", i) for i in ("two-roles", "dependent")
    }
    compatible = await case.props("VT_ReviewItem", "compatible")
    adjudicated = await case.review(
        "succession",
        version,
        "adjudicate",
        verification_states=states,
        invalid_at_ts_by_relation={first: 30, "middle": 30},
    )
    assert adjudicated["version"] == version + 1
    relations = {i: await case.props("VT_Relation", i) for i in original}
    for i in states:
        assert (
            relations[i]["verification_state"],
            relations[i]["verification_origin"],
        ) == (
            "verified",
            "manual",
        )
        assert relations[i].get("invalid_at_ts") == (None if i == "later" else 30)
    assert relations[first]["confidence"] == "low"
    assert relations["peer"]["verification_state"] == "unverified"
    assert (await case.props("VT_ReviewItem", "succession"))["status"] == "resolved"
    assert await case.props("VT_ReviewItem", "compatible") == compatible
    for i, previous in changed_proposals.items():
        row = await case.props("VT_ReviewItem", i)
        assert (row["stale"], row["stale_reason"], row["version"]) == (
            True,
            "relation_time_changed",
            previous["version"] + 1,
        )

    [decision] = await case.store.list_decisions(**case.scope)
    assert decision["id"] == adjudicated["decision_id"]
    assert decision["undo"] == {"eligible": True, "reason": None}
    before, after = (json.loads(decision[f"{k}_json"]) for k in ("before", "after"))
    for i in (first, "middle"):
        assert before["relations"][i]["invalid_at_ts"] is None
        assert after["relations"][i]["invalid_at_ts"] == 30
    assert before["relations"]["peer"] == {"verification_state": "verified"}
    assert after["relations"]["peer"] == {"verification_state": "unverified"}
    assert (
        before["reviews"].keys() == after["reviews"].keys() == changed_proposals.keys()
    )
    assert sorted(
        row["id"]
        for row in json.loads(decision["target_revisions_json"])
        if row["label"] == "VT_ReviewItem"
    ) == ["dependent", "succession", "two-roles"]

    if aba_edit:
        for offset, end in enumerate((31, 30)):
            await case.store.patch_relation_times(
                **case.scope,
                relation_id=first,
                expected_version=relations[first]["version"] + offset,
                invalid_at_ts=end,
            )
        decision = next(
            row
            for row in await case.store.list_decisions(**case.scope)
            if row["id"] == adjudicated["decision_id"]
        )
        assert (await case.props("VT_Relation", first))["invalid_at_ts"] == 30
        assert decision["undo"] == {"eligible": False, "reason": "target_changed"}
        before_undo = await case.store.read_case_graph_raw(**case.scope)
        with pytest.raises(AppError) as rejected:
            await case.store.undo_decision(
                **case.scope, decision_id=adjudicated["decision_id"]
            )
        assert rejected.value.status_code == 409
        assert rejected.value.details == {"reason": "target_revision_changed"}
        assert await case.store.read_case_graph_raw(**case.scope) == before_undo
        return

    undone = await case.undo(adjudicated)
    assert undone["version"] == adjudicated["version"] + 1
    assert (await case.props("VT_ReviewItem", "succession"))["status"] == "open"
    assert await case.props("VT_ReviewItem", "compatible") == compatible
    for i, previous in changed_proposals.items():
        restored = await case.props("VT_ReviewItem", i)
        assert restored == previous | {"version": previous["version"] + 2}
    for i, previous in original.items():
        restored = await case.props("VT_Relation", i)
        assert restored == previous | {"version": previous["version"] + 2}


async def test_f4_unrelated_chunk_keeps_audited_target_eligible(cases):
    case = await cases()
    await case.source(chunks=2)
    await case.publish(
        case.plan(entities=[entity("X"), entity("Z")], relations=[relation("r")])
    )
    edited = await case.store.patch_relation_times(
        **case.scope, relation_id="r", expected_version=1, invalid_at_ts=20
    )
    other = await case.publish(case.plan(index=1, entities=[entity("W")]), index=1)
    assert other["version"] > edited["version"]
    [audit] = await case.store.list_decisions(**case.scope)
    assert audit["id"] == edited["decision_id"]
    assert audit["undo"] == {"eligible": True, "reason": None}
    reverted = await case.store.undo_decision(
        **case.scope, decision_id=edited["decision_id"]
    )
    assert reverted["version"] == other["version"] + 1
    assert "invalid_at_ts" not in await case.props("VT_Relation", "r")


async def test_undo_rejects_stale_case_pin_before_mutating_decision(cases):
    case = await cases()
    await case.source(chunks=2)
    await case.publish(
        case.plan(entities=[entity("X"), entity("Z")], relations=[relation("r")])
    )
    edited = await case.store.patch_relation_times(
        **case.scope, relation_id="r", expected_version=1, invalid_at_ts=20
    )
    later = await case.publish(case.plan(index=1, entities=[entity("W")]), index=1)
    before = await case.props("VT_Relation", "r")

    with pytest.raises(AppError) as error:
        await case.undo(edited)

    assert error.value.code == "stale_version"
    assert error.value.details == {
        "reason": "graph_version_changed",
        "version": later["version"],
    }
    assert await case.props("VT_Relation", "r") == before
    [audit] = await case.store.list_decisions(**case.scope)
    assert audit["id"] == edited["decision_id"]
    assert audit["undo"] == {"eligible": True, "reason": None}
    assert (await case.store.get_case_versions(**case.scope))[0] == later["version"]


async def test_split_by_merge_id_checks_case_pin_before_lookup(cases):
    case = await cases()
    await case.source()
    await case.publish(case.plan(entities=[entity("X"), entity("Z")]))
    merge = await case.store.merge_entities(
        **case.scope,
        member_id=case.key("X"),
        target_id=case.key("Z"),
        expected_version=2,
    )
    merge_id = merge["decision_id"]
    assert await case.store.find_merge_member(
        **case.scope, merge_id=merge_id
    ) == case.key("X")

    split = await case.store.split_merge_member(
        **case.scope, merge_id=merge_id, expected_version=merge["version"]
    )
    assert (await case.store.get_active_root_map(case.group_id))[
        case.key("X")
    ] == case.key("X")

    with pytest.raises(AppError) as stale:
        await case.store.split_merge_member(
            **case.scope, merge_id=merge_id, expected_version=merge["version"]
        )
    assert stale.value.code == "stale_version"
    assert stale.value.details["reason"] == "graph_version_changed"
    with pytest.raises(AppError) as missing:
        await case.store.split_merge_member(
            **case.scope, merge_id=merge_id, expected_version=split["version"]
        )
    assert missing.value.code == "not_found"


async def test_expired_draft_and_import_refund_rollback_together(cases, monkeypatch):
    case = await cases()
    metadata = Neo4jStore.from_settings(get_settings(), driver=case.store.driver)
    await case.query(
        """
        CREATE (:IG_ImageDraft {group_id:$group_id,id:'draft',case_id:$case_id,expires_at_ts:1}),
               (:IG_SourceImport {group_id:$group_id,id:'manifest',received_bytes:10}),
               (:IG_SourceImportItem {group_id:$group_id,id:'item',import_id:'manifest',
                                     reserved_draft_id:'draft',size:10,digest:'digest'})
        """
    )
    with monkeypatch.context() as patch:
        patch.setattr(
            metadata,
            "reject_import_upload",
            AsyncMock(side_effect=RuntimeError("refund failed")),
        )
        with pytest.raises(RuntimeError, match="refund failed"):
            await metadata.delete_expired_image_draft(case.group_id, "draft", 2)
    assert await case.props("IG_ImageDraft", "draft") is not None
    assert (await case.props("IG_SourceImport", "manifest"))["received_bytes"] == 10

    assert (await metadata.delete_expired_image_draft(case.group_id, "draft", 2))[
        "id"
    ] == "draft"
    assert await case.props("IG_ImageDraft", "draft") is None
    assert (await case.props("IG_SourceImport", "manifest"))["received_bytes"] == 0
    assert (await case.props("IG_SourceImportItem", "item"))["error"] == "draft_expired"


async def test_pending_and_soft_deleted_sources_do_not_block_registration(cases):
    case = await cases()
    metadata = Neo4jStore.from_settings(get_settings(), driver=case.store.driver)
    await case.query(
        """
        CREATE (:IG_Source {group_id:$group_id,case_id:$case_id,id:'pending',content_hash:'hash',deletion_pending:true}),
               (:IG_Source {group_id:$group_id,case_id:$case_id,id:'deleted',content_hash:'hash',deleted:true}),
               (:IG_Source {group_id:$group_id,case_id:$case_id,id:'timestamp',content_hash:'hash',deleted_at_ts:9})
        """
    )
    source = await metadata.create_source_with_chunks(
        group_id=case.group_id,
        source_props={"id": "active", "case_id": case.case_id, "content_hash": "hash"},
        chunks=[{"id": "active:0", "chunk_index": 0, "text": "text"}],
    )
    assert source["id"] == "active"
    assert (await case.props("IG_Chunk", "active:0"))["source_id"] == "active"
    with pytest.raises(AppError) as duplicate:
        await metadata.create_source_with_chunks(
            group_id=case.group_id,
            source_props={"id": "new", "case_id": case.case_id, "content_hash": "hash"},
            chunks=[],
        )
    assert duplicate.value.code == "duplicate_source"
    assert duplicate.value.details["existing_source_id"] == "active"


async def test_queued_source_cancel_accepts_current_explicit_pin(cases):
    case = await cases()
    await case.source()
    await case.query(
        "MATCH (s:IG_Source {group_id:$group_id,id:$source}) SET s.status='queued'",
        source=case.source_id,
    )
    result = await case.store.delete_source(
        **case.scope, source_id=case.source_id, expected_version=1, cancel=True
    )
    assert result["version"] == 2
    assert await case.props("IG_Source", case.source_id) is None
    assert (await case.props("IG_DeletedSource", case.source_id))["canceled"]


async def test_case_summaries_count_only_active_sources(cases):
    namespace = f"v2test_{uuid4().hex[:8]}"
    active, pending = await cases(namespace=namespace), await cases(namespace=namespace)
    metadata = Neo4jStore.from_settings(get_settings(), driver=active.store.driver)
    for case in (active, pending):
        await case.query(
            """
            MATCH (c:IG_Case {group_id:$group_id})
            SET c.template='general', c.owner_id='owner', c.deletion_pending=$pending
            CREATE (:IG_Source {group_id:$group_id,id:'active'}),
                   (:IG_Source {group_id:$group_id,id:'pending',deletion_pending:true}),
                   (:IG_Source {group_id:$group_id,id:'deleted',deleted:true}),
                   (:IG_Source {group_id:$group_id,id:'timestamp',deleted_at_ts:9})
            """,
            pending=case is pending,
        )
    rows = await metadata.list_case_summaries(namespace=namespace, owner_id="owner")
    assert {row["id"]: row["source_count"] for row in rows} == {
        active.case_id: 1,
        pending.case_id: 1,
    }
    assert next(row for row in rows if row["id"] == pending.case_id)["deletion_pending"]


async def test_raw_snapshot_rejects_version_drift(cases, monkeypatch):
    case = await cases()
    versions = await case.store.get_case_versions(**case.scope)
    version, deletion_version, layout_version = versions
    monkeypatch.setattr(
        case.store,
        "_case_versions",
        AsyncMock(
            side_effect=[versions, (version + 1, deletion_version, layout_version)]
        ),
    )
    with pytest.raises(AppError) as stale:
        await case.store.read_case_graph_raw(**case.scope)
    assert stale.value.details == {"reason": "snapshot_changed_during_read"}


async def test_f2_be01_e10_e13_raw_graph_preserves_analyst_fields_and_mentions(cases):
    case = await cases()
    await case.source()
    await case.publish(
        case.plan(
            entities=[entity(i) for i in ("X", "Z", "mentioned")],
            relations=[relation("dated", valid_at_ts=10)],
            evidences=[dated_evidence("e", "dated", 10, 1)],
        )
    )
    edited = await case.store.patch_relation_times(
        **case.scope, relation_id="dated", expected_version=1, valid_at_ts=20
    )
    manual = await case.store.create_manual_relation(
        **case.scope,
        expected_version=edited["version"],
        from_entity=case.key("X"),
        to_entity=case.key("Z"),
        relation_type="RELATED_TO",
        predicate="相关",
        statement="存在关联。",
        modality="stated",
        valid_at_ts=10,
        verification_state="verified",
        confidence="high",
    )
    raw = await case.store.read_case_graph_raw(case.group_id, case.case_id)
    entities = {row["uuid"]: row for row in raw["entities"]}
    assert entities[case.key("mentioned")]["first_mention_ts"] == 10
    relations = {row["id"]: row for row in raw["relations"]}
    assert relations["dated"]["valid_at_ts_override"] == 20
    assert relations[manual["id"]]["confidence"] == "high"
    for version, confidence, origin in ((1, "low", "manual"), (2, None, "auto")):
        await case.store.patch_relation(
            **case.scope,
            relation_id=manual["id"],
            expected_version=version,
            confidence=confidence,
        )
        row = await case.props("VT_Relation", manual["id"])
        assert (row.get("confidence"), row["confidence_origin"]) == (confidence, origin)


async def test_f1_e17_writes_canonical_tier_once_and_reads_legacy_tier(cases):
    case = await cases()
    pending_id = case.key("pending")
    directory = Neo4jStore.from_settings(get_settings())
    try:
        pending = await directory.create_source_with_chunks(
            group_id=case.group_id,
            source_props={
                "id": pending_id,
                "case_id": case.case_id,
                "tier": 3,
                "tier_origin": "pending",
            },
            chunks=[],
        )
        assert pending["reliability_tier"] == 3
        for tier in (2, 1):
            result = await update_source_tier(
                directory,
                group_id=case.group_id,
                source_id=pending_id,
                tier=tier,
                tier_origin="auto",
            )
            assert result["tier"] == result["reliability_tier"] == 2
        await case.query(
            "CREATE (:IG_Source {group_id:$group_id,case_id:$case_id,id:$legacy,tier:1})",
            legacy=case.key("legacy"),
        )
        graph = await case.store.read_case_graph_raw(case.group_id, case.case_id)
        assert {r["id"]: r["reliability_tier"] for r in graph["sources"]} == {
            case.key("legacy"): 1,
            pending_id: 2,
        }
    finally:
        await directory.close()


async def test_f1_source_display_title_is_scoped_atomic_and_non_undoable(
    cases, monkeypatch
):
    case = await cases()
    other = await cases(case_id=case.case_id)
    await case.source()
    await other.source(other.key("foreign-group"))
    await case.query(
        """
        MATCH (s:IG_Source {group_id:$group_id,case_id:$case_id,id:$source})
        SET s += {title:'原始标题', tier:2, notes:'原始备注', content_hash:'original',
                  origin_key:'original-origin', status:'extracting'}
        WITH s
        UNWIND [
            {id:$group_id+'-foreign-case',case_id:'some-other-case'},
            {id:$group_id+'-pending-deletion',deletion_pending:true},
            {id:$group_id+'-deleted',deleted:true},
            {id:$group_id+'-deleted-at',deleted_at_ts:1}
        ] AS fields
        CREATE (blocked:IG_Source {group_id:$group_id,case_id:$case_id})
        SET blocked += fields
        """,
        source=case.source_id,
    )
    original = await case.props("IG_Source", case.source_id)
    chunk = await case.props("IG_Chunk", case.key("s:0"))
    store = case.store
    scope = case.scope | {"source_id": case.source_id}

    assert (
        await store.patch_source_title(**scope, expected_version=1, title="原始标题")
        == 1
    )
    for source_id in (
        "missing",
        case.key("foreign-case"),
        other.key("foreign-group"),
        case.key("pending-deletion"),
        case.key("deleted"),
        case.key("deleted-at"),
    ):
        with pytest.raises(AppError) as exc:
            await store.patch_source_title(
                **case.scope, source_id=source_id, expected_version=1, title="更名"
            )
        assert exc.value.code == "not_found"
    assert await store.list_decisions(case.group_id, case.case_id) == []

    record_decision = store._record_decision

    async def fail_after_audit(*args, **kwargs):
        await record_decision(*args, **kwargs)
        raise RuntimeError("rollback rename")

    with monkeypatch.context() as scoped:
        scoped.setattr(store, "_record_decision", fail_after_audit)
        with pytest.raises(RuntimeError, match="rollback rename"):
            await store.patch_source_title(**scope, expected_version=1, title="更名")
    assert await case.props("IG_Source", case.source_id) == original
    assert (await store.get_case_versions(case.group_id, case.case_id))[0] == 1
    assert await store.list_decisions(case.group_id, case.case_id) == []

    assert (
        await store.patch_source_title(**scope, expected_version=1, title="更名") == 2
    )
    assert (
        await store.patch_source_title(**scope, expected_version=2, title="更名") == 2
    )
    with pytest.raises(AppError) as exc:
        await store.patch_source_title(**scope, expected_version=1, title="更名")
    assert (exc.value.code, exc.value.details) == (
        "stale_version",
        {"reason": "graph_version_changed", "version": 2},
    )
    assert await case.props("IG_Source", case.source_id) == original | {
        "display_title": "更名"
    }
    [decision] = await store.list_decisions(case.group_id, case.case_id)
    assert decision["action"] == "rename_source"
    assert (decision["object_type"], decision["object_id"]) == (
        "source",
        case.source_id,
    )
    assert json.loads(decision["before_json"]) == {"title": "原始标题"}
    assert json.loads(decision["after_json"]) == {"title": "更名"}
    with pytest.raises(AppError) as exc:
        await case.undo({"decision_id": decision["id"], "version": 2})
    assert exc.value.code == "not_undoable"

    assert (
        await store.patch_source_title(**scope, expected_version=2, title="原始标题")
        == 3
    )
    assert await case.props("IG_Source", case.source_id) == original
    assert await case.props("IG_Chunk", case.key("s:0")) == chunk
    assert len(await store.list_decisions(case.group_id, case.case_id)) == 2


async def test_f1_e18_case_erasure_rejects_scoped_edge_with_foreign_endpoint(cases):
    case, other = await cases(), await cases()
    await case.query(
        "MATCH (foreign:IG_Case {group_id:$foreign}) "
        "CREATE (legacy)-[:VT_TEST_ERASURE {group_id:$group_id}]->(foreign)",
        foreign=other.group_id,
    )
    try:
        async with case.store.case_transaction(case.group_id, case.case_id) as tx:
            with pytest.raises(RuntimeError, match="out-of-scope relationship"):
                await delete_case_graph(tx, case.group_id)
        assert await case.query(
            "MATCH ()-[r:VT_TEST_ERASURE {group_id:$group_id}]->() RETURN count(r) AS edges"
        ) == [{"edges": 1}]
    finally:
        await case.query(
            "MATCH (legacy)-[r:VT_TEST_ERASURE {group_id:$group_id}]->() DELETE r, legacy"
        )


@pytest.mark.parametrize("edge_only", [False, True])
async def test_case_erasure_rejects_relationship_with_unscoped_endpoint(
    cases, edge_only
):
    case = await cases()
    anchor = case.key("unscoped")
    if edge_only:
        await case.query(
            "CREATE (:VT_TestUnscoped {anchor:$anchor})"
            "-[:VT_TEST_ERASURE {group_id:$group_id}]->"
            "(:VT_TestUnscoped {anchor:$anchor})",
            anchor=anchor,
        )
    else:
        await case.query(
            "MATCH (n:IG_Case {group_id:$group_id}) "
            "CREATE (n)-[:VT_TEST_ERASURE {group_id:$group_id}]->"
            "(:VT_TestUnscoped {anchor:$anchor})",
            anchor=anchor,
        )
    try:
        async with case.store.case_transaction(case.group_id, case.case_id) as tx:
            with pytest.raises(RuntimeError, match="out-of-scope relationship"):
                await delete_case_graph(tx, case.group_id)
        assert await case.query(
            "MATCH ()-[r:VT_TEST_ERASURE {group_id:$group_id}]->() RETURN count(r) AS edges"
        ) == [{"edges": 1}]
    finally:
        await case.query(
            "MATCH (n:VT_TestUnscoped {anchor:$anchor}) DETACH DELETE n", anchor=anchor
        )
