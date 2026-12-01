"""F1/F2/F4 pipeline integration with real Neo4j and scripted model responses."""

import json
from collections import Counter
from dataclasses import dataclass, replace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
import pytest_asyncio

from app.config import get_settings
from app.errors import AppError
from app.graph.extractor import GraphExtractor, Neo4jScopedEntityReader
from app.intake.files import LocalFileStore
from app.intake.service import IntakeService
from app.intake.tiering import parse_calendar_timestamp
from app.intake.v2_pipeline import V2ChunkIngestionPipeline
from app.neo4j_store import Neo4jStore
from app.review.matcher import RelationMatcher
from app.snapshot.read_port import V2StoreSnapshotReadPort
from app.snapshot.v2_builder import build_v2_snapshot
from app.v2_schemas import ConfirmImageDraftRequest, CreateSourceRequest
from app.v2_store import V2Neo4jStore
from tests.fakes.graph_store import read_relation_projection_inputs
from tests.test_v2_extractor import REFERENCE_TS, ScriptedEmbedder, _client, _metadata
from tests.test_v2_store_neo4j import Case, entity

pytestmark = [pytest.mark.neo4j, pytest.mark.asyncio]


@pytest_asyncio.fixture
async def pipeline_cases():
    settings = get_settings()
    store = V2Neo4jStore.from_settings(settings)
    cases = []

    async def create():
        namespace, case_id = f"v2pipe_{uuid4().hex[:8]}", f"case-{uuid4().hex[:8]}"
        case = Case(
            store,
            settings.model_copy(update={"case_namespace": namespace}).group_id(case_id),
            case_id,
        )
        cases.append(case)
        await case.query(
            "CREATE (:IG_Case {group_id:$group_id,id:$case_id,namespace:$namespace,"
            "version:1,schema_version:'2.0',source_deletion_version:0})",
            namespace=namespace,
        )
        return case

    try:
        await store.ensure_v2_schema()
        yield create
    finally:
        try:
            for case in cases:
                await case.query("MATCH (n {group_id:$group_id}) DETACH DELETE n")
                assert await case.query(
                    "MATCH (n {group_id:$group_id}) RETURN count(n) AS count"
                ) == [{"count": 0}]
        finally:
            await store.close()


async def _source(case, *texts, source_id=None, tier=1):
    await case.query(
        """
        CREATE (:IG_Source {group_id:$group_id,id:$source_id,case_id:$case_id,
                reference_time_ts:$reference_ts,reliability_tier:$tier,
                current_chunk:0,status:'pending'})
        WITH $texts AS texts UNWIND range(0,size(texts)-1) AS i
        CREATE (:IG_Chunk {group_id:$group_id,id:$source_id+':'+toString(i),
                source_id:$source_id,chunk_index:i,text:texts[i],status:'pending'})
        """,
        source_id=source_id or case.source_id,
        reference_ts=REFERENCE_TS,
        tier=tier,
        texts=list(texts),
    )


async def _nodes(case, label):
    rows = await case.query(
        f"MATCH (n:{label} {{group_id:$group_id}}) RETURN properties(n) AS props"
    )
    return [row["props"] for row in rows]


async def _reviews(case):
    return await case.query(
        """
        MATCH (review:VT_ReviewItem {group_id:$group_id})-[role]->(n {group_id:$group_id})
        RETURN review.kind AS kind, type(role) AS role, n.id AS target
        """
    )


@dataclass(frozen=True)
class Claim:
    statement: str
    start: str
    end: str
    predicate: str = "works_with"
    invalid_at: str | None = None
    valid_at: str | None = None
    asserted_by: str | None = None


class Script(ScriptedEmbedder):
    def __init__(
        self, case, claims_by_text, *, judgments=None, low_similarity=(), names=()
    ):
        self.requests = 0
        self.reads = []
        claims = [claim for chunk in claims_by_text.values() for claim in chunk]
        all_names = sorted(
            {name for claim in claims for name in (claim.start, claim.end)} | set(names)
        )
        self.name_vectors = {
            name: [float(i == j) for j in range(len(all_names))]
            for i, name in enumerate(all_names)
        }
        super().__init__(self.name_vectors.copy())
        self.low_similarity = set(low_similarity)
        self.recall = AsyncMock(wraps=case.store.recall_candidate_relations)
        reader = Neo4jScopedEntityReader(case.store._driver)
        read = reader.read_entities

        async def capture_reads(*, group_id, names):
            records = await read(group_id=group_id, names=names)
            self.reads.append((group_id, [record["uuid"] for record in records]))
            assert all(record["group_id"] == group_id for record in records)
            return records

        reader.read_entities = capture_reads

        def respond(request):
            self.requests += 1
            system, user = [message["content"] for message in request["messages"]]
            if system.startswith("Extract metadata only"):
                claim_input = json.loads(user)
                claim = next(
                    claim
                    for claim in claims_by_text[claim_input["source"]]
                    if claim.statement == claim_input["statement"]
                )
                return _metadata(
                    claim_input["claim_id"],
                    predicate=claim.predicate,
                    invalid_at=claim.invalid_at,
                    valid_at=claim.valid_at,
                    asserted_by=claim.asserted_by,
                )
            text = next(
                text
                for text in sorted(claims_by_text, key=len, reverse=True)
                if text in user
            )
            current = claims_by_text[text]
            if system.startswith("You are an expert fact extractor"):
                return {
                    "edges": [
                        {
                            "source_entity_name": claim.start,
                            "target_entity_name": claim.end,
                            "relation_type": "RELATED_TO",
                            "fact": claim.statement,
                        }
                        for claim in current
                    ]
                }
            assert not system.startswith("You are an entity deduplication assistant")
            names = sorted(
                {name for claim in current for name in (claim.start, claim.end)}
            )
            return {
                "extracted_entities": [
                    {"name": name, "entity_type_id": 1} for name in names
                ]
            }

        def classify(claim, candidates):
            return {
                "pairs": [
                    {
                        "candidate_id": candidate.id,
                        "reason": "对比",
                        **(judgments or {}).get(
                            (claim.statement, candidate.statement),
                            {"label": "DISTINCT"},
                        ),
                    }
                    for candidate in candidates
                ]
            }

        self.classify = AsyncMock(side_effect=classify)
        self.matcher = RelationMatcher(self, model_version="script", prompt_version="1")
        self.extractor = GraphExtractor(
            entity_reader=reader,
            llm_client=_client(respond),
            embedder=self,
        )
        self.extract = AsyncMock(wraps=self.extractor.extract_raw)
        self.resolve = AsyncMock(wraps=self.extractor.resolve)
        self.summaries = AsyncMock(wraps=self.extractor.refresh_entity_summaries)
        self.extractor.extract_raw = self.extract
        self.extractor.resolve = self.resolve
        self.extractor.refresh_entity_summaries = self.summaries
        self.store = case.store

    async def classify_pairs(self, claim, candidates):
        return await self.classify(claim, candidates)

    async def create_batch(self, texts):
        assert 0 < len(texts) <= 10
        if not all(text in self.name_vectors for text in texts):
            self.batches.append(texts)
        return [
            self.by_name.get(
                text, [0.0, 1.0] if text in self.low_similarity else [1.0, 0.0]
            )
            for text in texts
        ]

    def pipeline(self, hook=None):
        return V2ChunkIngestionPipeline(
            store=self.store,
            extractor=self.extractor,
            matcher=self.matcher,
            embedder=self,
            before_publish_hook=hook,
        )


async def test_full_two_chunks_promote_and_review_with_same_chunk_duplicate(
    pipeline_cases,
):
    case = await pipeline_cases()
    a = Claim("甲与乙共同管理仓库。", "甲", "乙")
    b = Claim("丙拥有仓库钥匙。", "甲", "丙")
    c = Claim("甲负责夜班。", "甲", "丁")
    change = Claim("甲的交接记录显示钥匙由丁保管。", "甲", "丁")
    first = "仓库有两名管理员。\n" + b.statement + "\n" + c.statement
    second = a.statement + "\n" + change.statement
    await _source(case, first, second)
    proposed = REFERENCE_TS + 86_400_000
    script = Script(
        case,
        {first: [a, b, c], second: [a, change, change]},
        judgments={
            (change.statement, b.statement): {"label": "CONFLICT"},
            (change.statement, c.statement): {
                "label": "TIMELINE_CHANGE",
                "proposed_invalid_at_ts": proposed,
            },
        },
        low_similarity=("仓库有两名管理员。",),
    )
    # Only the first observation of A is orthogonal to every first-chunk sentence.
    embed = script.create_batch

    async def embeddings(texts):
        vectors = await embed(texts)
        if texts == [a.statement, b.statement, c.statement]:
            vectors[0] = [0.0, -1.0]
        return vectors

    script.create_batch = embeddings
    pipeline = script.pipeline()
    first_receipt = await pipeline.ingest_chunk(**case.attempt())
    assert first_receipt["version"] == 2
    before = {row["statement"]: row for row in await _nodes(case, "VT_Relation")}
    assert before[a.statement]["verification_state"] == "unverified"
    assert before[b.statement]["verification_state"] == "verified"
    assert len(await _nodes(case, "Entity")) == 4
    assert len(await _nodes(case, "VT_Evidence")) == 3
    assert len(await _nodes(case, "Episodic")) == 1
    assert await case.query(
        "MATCH (:Episodic {group_id:$group_id})-[:MENTIONS]->(:Entity {group_id:$group_id}) "
        "RETURN count(*) AS mentions"
    ) == [{"mentions": 4}]

    assert (await pipeline.ingest_chunk(**case.attempt(index=1)))["version"] == 3
    relations = {row["statement"]: row for row in await _nodes(case, "VT_Relation")}
    assert len(relations) == 4
    corroborated = relations[a.statement]
    assert corroborated["id"] == before[a.statement]["id"]
    assert corroborated["verification_state"] == "verified"
    assert corroborated["evidence_count"] == 2
    assert corroborated["independent_origin_count"] == 1
    assert corroborated["version"] == 2
    assert relations[b.statement]["verification_state"] == "unverified"
    assert "invalid_at_ts" not in relations[c.statement]
    assert relations[change.statement]["evidence_count"] == 2
    assert len(await _nodes(case, "VT_Evidence")) == 6
    assert len(await _nodes(case, "VT_ReviewItem")) == 2
    reviews = await _reviews(case)
    assert {(row["role"], row["target"]) for row in reviews} == {
        ("CONFLICT_MEMBER", relations[b.statement]["id"]),
        ("CONFLICT_MEMBER", relations[change.statement]["id"]),
        ("TARGET", relations[c.statement]["id"]),
        ("TRIGGER_RELATION", relations[change.statement]["id"]),
    }
    proposals = [
        row
        for row in await _nodes(case, "VT_ReviewItem")
        if row["kind"] == "timeline_proposal"
    ]
    assert proposals[0]["proposed_invalid_at_ts"] == proposed
    assert len(script.summaries.await_args.kwargs["newly_accepted_claim_ids"]) == 1
    entities = {row["name"]: row for row in await _nodes(case, "Entity")}
    assert entities["甲"]["summary"].count(a.statement) == 1
    assert (
        entities["甲"]["summary"].count(change.statement)
        == entities["丁"]["summary"].count(change.statement)
        == 1
    )
    assert (await case.props("IG_Source", case.source_id))["status"] == "committed"
    assert (await case.props("IG_Source", case.source_id))["current_chunk"] == 2


async def test_f1_same_excerpt_restatements_fold_but_distinct_roles_stay_atomic(
    pipeline_cases,
):
    case = await pipeline_cases()
    text = "甲在乙机构主持培训并负责档案。"
    later = "甲在乙机构开展新的工作。"
    training = Claim("甲在乙机构主持培训。", "甲", "乙", "leads_training")
    repeated = replace(training, statement="乙机构的培训由甲主持。")
    archives = Claim("甲负责乙机构的档案。", "甲", "乙", "manages_archives")
    subsequent = Claim(later, "甲", "乙", "works_for")
    await _source(case, text, later)
    script = Script(case, {text: [training, repeated, archives], later: [subsequent]})
    pipeline = script.pipeline()
    await pipeline.ingest_chunk(**case.attempt())
    relations = {row["predicate"]: row for row in await _nodes(case, "VT_Relation")}
    assert {name: row["evidence_count"] for name, row in relations.items()} == {
        "leads_training": 2,
        "manages_archives": 1,
    }
    assert len(script.summaries.await_args.kwargs["newly_accepted_claim_ids"]) == 2
    assert script.classify.await_count == 1
    incoming, staged = script.classify.await_args.args
    assert incoming.supporting_excerpt == staged[0].supporting_excerpt == text
    assert (
        incoming.source_reference_time_ts
        == staged[0].source_reference_time_ts
        == REFERENCE_TS
    )

    support_batch = AsyncMock(wraps=case.store.read_relations_evidence_batch_raw)
    case.store.read_relations_evidence_batch_raw = support_batch
    try:
        await pipeline.ingest_chunk(**case.attempt(index=1))
    finally:
        del case.store.read_relations_evidence_batch_raw
    support_batch.assert_awaited_once()
    incoming, recalled = script.classify.await_args.args
    assert incoming.supporting_excerpt == later
    assert len(recalled) == 2
    assert {candidate.supporting_excerpt for candidate in recalled} == {text}
    assert {candidate.source_reference_time_ts for candidate in recalled} == {
        REFERENCE_TS
    }


async def test_f1_f4_cross_chunk_review_dedup_and_non_resurrection(pipeline_cases):
    case = await pipeline_cases()
    earlier = Claim("甲负责仓库。", "甲", "乙")
    opposing = Claim("丙负责工具。", "甲", "丙")
    trigger = Claim("甲移交仓库和工具。", "甲", "丁")
    seed = earlier.statement + opposing.statement
    repeat = trigger.statement + "相关记录。"
    corroboration = trigger.statement + "另一份记录。"
    await _source(case, seed, trigger.statement, repeat)
    await _source(case, corroboration, source_id=case.key("corroboration"))
    script = Script(
        case,
        {
            seed: [earlier, opposing],
            **{text: [trigger] for text in (trigger.statement, repeat, corroboration)},
        },
        judgments={
            (trigger.statement, earlier.statement): {
                "label": "TIMELINE_CHANGE",
                "proposed_invalid_at_ts": REFERENCE_TS + 86_400_000,
            },
            (trigger.statement, opposing.statement): {"label": "CONFLICT"},
        },
    )
    pipeline = script.pipeline()
    await pipeline.ingest_chunk(**case.attempt())
    await pipeline.ingest_chunk(**case.attempt(index=1))
    reviews = {row["kind"]: row["id"] for row in await _nodes(case, "VT_ReviewItem")}
    assert reviews.keys() == {"conflict", "timeline_proposal"}
    receipt = await pipeline.ingest_chunk(**case.attempt(index=2))
    assert {row["id"] for row in await _nodes(case, "VT_ReviewItem")} == set(
        reviews.values()
    )

    relations = {row["statement"]: row for row in await _nodes(case, "VT_Relation")}
    trigger_id = relations[trigger.statement]["id"]
    adjudicated = await case.review(
        reviews["conflict"],
        receipt["version"],
        "adjudicate",
        verification_states={trigger_id: "verified"},
    )
    await case.review(reviews["timeline_proposal"], adjudicated["version"], "dismiss")
    await pipeline.ingest_chunk(**case.attempt(case.key("corroboration")))
    assert {
        (row["id"], row["status"]) for row in await _nodes(case, "VT_ReviewItem")
    } == {
        (reviews["conflict"], "resolved"),
        (reviews["timeline_proposal"], "dismissed"),
    }
    assert (await case.props("VT_Relation", trigger_id))["evidence_count"] == 3
    assert (await case.props("VT_Relation", relations[opposing.statement]["id"]))[
        "verification_state"
    ] == "verified"


async def test_f4_evidence_end_dedup_uses_open_status(pipeline_cases):
    case = await pipeline_cases()
    first = Claim("甲保管钥匙。", "甲", "乙")
    ending = replace(first, invalid_at="2026-02-05")
    chunks = [first.statement, *(f"{first.statement}记录 {i}。" for i in range(3))]
    await _source(case, *chunks)
    pipeline = Script(
        case, dict(zip(chunks, ([first], [ending], [ending], [ending]), strict=True))
    ).pipeline()
    for index in range(3):
        receipt = await pipeline.ingest_chunk(**case.attempt(index=index))
    [open_review] = await _nodes(case, "VT_ReviewItem")
    assert open_review["status"] == "open"
    await case.review(open_review["id"], receipt["version"], "dismiss")
    await pipeline.ingest_chunk(**case.attempt(index=3))
    assert sorted(row["status"] for row in await _nodes(case, "VT_ReviewItem")) == [
        "dismissed",
        "open",
    ]


async def test_f1_f4_out_of_order_timeline_targets_the_earlier_state(pipeline_cases):
    case = await pipeline_cases()
    earlier = Claim("甲在乙处担任助理。", "甲", "乙", valid_at="2026-02-01")
    later = Claim("甲在乙处晋升经理。", "甲", "乙", valid_at="2026-04-01")
    await _source(case, later.statement, earlier.statement)
    pipeline = Script(
        case,
        {later.statement: [later], earlier.statement: [earlier]},
        judgments={
            (earlier.statement, later.statement): {
                "label": "TIMELINE_CHANGE",
                "proposed_invalid_at": "2026-04-01",
            },
        },
    ).pipeline()
    await pipeline.ingest_chunk(**case.attempt())
    await pipeline.ingest_chunk(**case.attempt(index=1))
    relations = {
        row["statement"]: row["id"] for row in await _nodes(case, "VT_Relation")
    }
    assert {(row["role"], row["target"]) for row in await _reviews(case)} == {
        ("TARGET", relations[earlier.statement]),
        ("TRIGGER_RELATION", relations[later.statement]),
    }


@pytest.mark.parametrize("old_end", ["2026-11-15", None], ids=["ended", "open"])
async def test_f1_f4_rejoin_is_a_new_segment_and_ends_replacement(
    pipeline_cases, old_end
):
    case = await pipeline_cases()
    old = Claim("甲在乙机构任职。", "甲", "乙机构", valid_at="1993", invalid_at=old_end)
    replacement = Claim("丙接任乙机构职务。", "丙", "乙机构", valid_at="2026-11-16")
    rejoin = replace(old, valid_at="2026-11-23", invalid_at=None)
    rejoin_text = rejoin.statement + "最新记录。"
    await _source(case, old.statement, replacement.statement, rejoin_text)
    pipeline = Script(
        case,
        {
            old.statement: [old],
            replacement.statement: [replacement],
            rejoin_text: [rejoin],
        },
        judgments={
            (rejoin.statement, old.statement): {"label": "SAME_RELATION"},
            (rejoin.statement, replacement.statement): {
                "label": "TIMELINE_CHANGE",
                "proposed_invalid_at": "2026-11-23",
            },
        },
    ).pipeline()
    await pipeline.ingest_chunk(**case.attempt())
    [original] = await _nodes(case, "VT_Relation")
    await pipeline.ingest_chunk(**case.attempt(index=1))
    await pipeline.ingest_chunk(**case.attempt(index=2))
    relations = {row["id"]: row for row in await _nodes(case, "VT_Relation")}
    assert relations.pop(original["id"]) == original
    rejoined, substitute = sorted(
        relations.values(), key=lambda row: row["valid_at_ts"], reverse=True
    )
    assert rejoined["statement"] == rejoin.statement
    assert rejoined["evidence_count"] == 1
    assert rejoined["valid_at_ts"] == parse_calendar_timestamp("2026-11-23", "UTC")
    assert {(row["role"], row["target"]) for row in await _reviews(case)} == {
        ("TARGET", substitute["id"]),
        ("TRIGGER_RELATION", rejoined["id"]),
    }


async def test_f1_staged_and_published_candidates_share_two_bucket_cap(pipeline_cases):
    case = await pipeline_cases()
    published_exact = [Claim(f"甲与乙的记录 {i}。", "甲", "乙") for i in range(12)]
    staged_exact = [Claim(f"甲与乙的记录 {i}。", "甲", "乙") for i in range(12, 25)]
    non_exact = [Claim(f"甲与丙的记录 {i}。", "甲", "丙") for i in range(11)]
    trigger = Claim("甲与乙的最终记录。", "甲", "乙")
    seed = "".join(claim.statement for claim in published_exact)
    chunk = "".join(claim.statement for claim in (*staged_exact, *non_exact, trigger))
    await _source(case, seed, chunk)
    script = Script(
        case, {seed: published_exact, chunk: [*staged_exact, *non_exact, trigger]}
    )
    pipeline = script.pipeline()
    await pipeline.ingest_chunk(**case.attempt())
    await pipeline.ingest_chunk(**case.attempt(index=1))
    assert max(len(call.args[1]) for call in script.classify.await_args_list) == 20
    incoming, candidates = script.classify.await_args.args
    assert incoming.statement == trigger.statement
    assert Counter(
        (candidate.raw_from_entity, candidate.raw_to_entity)
        == (incoming.raw_from_entity, incoming.raw_to_entity)
        for candidate in candidates
    ) == {True: 10, False: 10}


async def test_symmetric_evidence_end_proposal_preserves_analyst_fields(pipeline_cases):
    case = await pipeline_cases()
    statement = "甲与乙互为同事。"
    first, second = statement, f"{statement}交接记录。"
    forward = Claim(statement, "甲", "乙", predicate="works_with")
    reverse = Claim(
        statement, "乙", "甲", predicate="works_with", invalid_at="2026-02-02"
    )
    await _source(case, first, second)
    script = Script(case, {first: [forward], second: [reverse]})
    script.matcher = RelationMatcher(
        script,
        model_version="script",
        prompt_version="1",
        symmetric_predicates={"works_with"},
    )
    pipeline = script.pipeline()
    await pipeline.ingest_chunk(**case.attempt())
    await case.query(
        """
        MATCH (r:VT_Relation {group_id:$group_id})
        SET r.verification_state='refuted', r.verification_origin='manual',
            r.confidence='low', r.confidence_origin='manual', r.statement_override='人工改写'
        """
    )
    await pipeline.ingest_chunk(**case.attempt(index=1))
    [relation] = await _nodes(case, "VT_Relation")
    assert relation["statement"] == relation["statement_override"] == "人工改写"
    assert relation["verification_state"] == "refuted"
    assert relation["confidence"] == "low"
    assert "invalid_at_ts" not in relation
    [evidence] = [
        row for row in await _nodes(case, "VT_Evidence") if row["chunk_index"] == 1
    ]
    assert (evidence["raw_from_entity"], evidence["raw_to_entity"]) == (
        relation["raw_to_entity"],
        relation["raw_from_entity"],
    )
    assert {(row["role"], row["target"]) for row in await _reviews(case)} == {
        ("TARGET", relation["id"]),
        ("TRIGGER_EVIDENCE", evidence["id"]),
    }
    assert script.summaries.await_count == 1


async def test_stale_plan_recalls_merged_root_without_reextracting(
    pipeline_cases, monkeypatch
):
    case = await pipeline_cases()
    member_x_id = case.key("member-x")
    previous, incoming = Claim("Y与Z协作。", "Y", "Z"), Claim("X与Q协作。", "X", "Q")
    await _source(case, previous.statement)
    await _source(case, incoming.statement, source_id=case.key("next"))
    script = Script(case, {claim.statement: [claim] for claim in (previous, incoming)})
    await script.pipeline().ingest_chunk(**case.attempt())
    [prior] = await _nodes(case, "VT_Relation")
    await case.query(
        "CREATE (:Entity:Person {group_id:$group_id,uuid:$member,name:'X',summary:'',"
        "created_at:datetime(),name_embedding:$embedding,version:1})",
        embedding=script.name_vectors["X"],
        member=member_x_id,
    )
    [target] = await case.query(
        "MATCH (n:Entity {group_id:$group_id,name:'Y'}) RETURN n.uuid AS id"
    )
    script.extract.reset_mock()
    script.resolve.reset_mock()
    script.classify.reset_mock()
    script.batches.clear()
    recalls = []

    async def recall(**kwargs):
        candidates = await script.recall(**kwargs)
        recalls.append([row["relation"]["id"] for row in candidates])
        return candidates

    monkeypatch.setattr(case.store, "recall_candidate_relations", recall)
    attempts = []

    async def merge(attempt):
        attempts.append(attempt)
        if attempt == 1:
            result = await case.store.merge_entities(
                **case.scope,
                member_id=member_x_id,
                target_id=target["id"],
                expected_version=2,
            )
            assert result["version"] == 3

    receipt = await script.pipeline(merge).ingest_chunk(
        **case.attempt(case.key("next"))
    )
    assert receipt["version"] == 4
    assert attempts == [1, 2]
    assert recalls == [[], [prior["id"]]]
    script.extract.assert_awaited_once()
    script.resolve.assert_awaited_once()
    assert script.classify.await_count == 1
    assert script.batches == [[incoming.statement], [incoming.statement]]
    [relation] = [
        r for r in await _nodes(case, "VT_Relation") if r["id"] != prior["id"]
    ]
    [evidence] = [
        e
        for e in await _nodes(case, "VT_Evidence")
        if e["relation_id"] == relation["id"]
    ]
    assert relation["raw_from_entity"] == evidence["raw_from_entity"] == member_x_id
    assert await case.store.get_active_root_map(case.group_id) == {
        row["uuid"]: target["id"] if row["uuid"] == member_x_id else row["uuid"]
        for row in await _nodes(case, "Entity")
    }


def _conflict(case):
    first = Claim("甲保管钥匙。", "甲", "乙")
    second = Claim("乙保管钥匙。", "甲", "乙")
    text = first.statement + second.statement
    return text, Script(
        case,
        {text: [first, second]},
        judgments={(second.statement, first.statement): {"label": "CONFLICT"}},
    )


async def test_lost_commit_ack_returns_original_receipt_without_model_calls(
    pipeline_cases, monkeypatch
):
    case = await pipeline_cases()
    text, script = _conflict(case)
    await _source(case, text)
    publish = case.store.publish_chunk_plan
    committed = []

    async def lose_ack(**kwargs):
        committed.append(await publish(**kwargs))
        raise ConnectionError("commit acknowledgment lost")

    monkeypatch.setattr(case.store, "publish_chunk_plan", lose_ack)
    args = case.attempt()
    with pytest.raises(ConnectionError, match="acknowledgment lost"):
        await script.pipeline().ingest_chunk(**args)
    counts = (script.requests, script.classify.await_count, len(script.batches))
    assert (
        json.loads(
            (await case.props("IG_Chunk", case.key("s:0")))["completion_receipt_json"]
        )
        == committed[0]
    )
    assert await script.pipeline().ingest_chunk(**args) == committed[0]
    assert (script.requests, script.classify.await_count, len(script.batches)) == counts
    assert script.resolve.await_count == len(committed) == 1
    script.extract.assert_awaited_once()
    assert [
        len(await _nodes(case, label))
        for label in ("VT_Relation", "VT_Evidence", "VT_ReviewItem")
    ] == [2, 2, 1]
    with pytest.raises(AppError, match="superseded"):
        await script.pipeline().ingest_chunk(**case.attempt(token="different-token"))


@pytest.mark.parametrize("text_only_checkpoint", [False, True])
async def test_publish_rollback_leaves_reusable_unpublished_checkpoint(
    pipeline_cases, monkeypatch, text_only_checkpoint
):
    case = await pipeline_cases()
    text, script = _conflict(case)
    await _source(case, text)
    write = case.store._write_reviews

    async def abort(*args):
        await write(*args)
        raise RuntimeError("after writing all graph objects")

    with monkeypatch.context() as patch:
        patch.setattr(case.store, "_write_reviews", abort)
        with pytest.raises(RuntimeError, match="after writing"):
            await script.pipeline().ingest_chunk(**case.attempt())
    labels = ("Entity", "Episodic", "VT_Relation", "VT_Evidence", "VT_ReviewItem")
    assert [len(await _nodes(case, label)) for label in labels] == [0] * len(labels)
    chunk = await case.props("IG_Chunk", case.key("s:0"))
    assert chunk["status"] == "processing" and "completion_receipt_json" not in chunk
    staged = json.loads(chunk["replay_audit_json"])
    assert len(staged["claims"]) == 2 and "prepared" in staged
    assert chunk["raw_extraction_json"]
    offsets = staged["prepared"]["excerpts"]
    if text_only_checkpoint:
        staged["prepared"]["excerpts"] = [text[start:end] for start, end in offsets]
        await case.query(
            "MATCH (ch:IG_Chunk {group_id:$group_id, id:$id}) "
            "SET ch.replay_audit_json=$audit, ch.raw_extraction_json=null",
            id=case.key("s:0"),
            audit=json.dumps(staged),
        )
    assert (await case.props("IG_Source", case.source_id))["current_chunk"] == 0
    counts = (script.requests, script.classify.await_count, len(script.batches))

    assert (await script.pipeline().ingest_chunk(**case.attempt()))["version"] == 2
    assert [len(await _nodes(case, label)) for label in labels] == [2, 1, 2, 2, 1]
    script.extract.assert_awaited_once()
    script.resolve.assert_awaited_once()
    assert (script.requests, script.classify.await_count, len(script.batches)) == counts
    final = json.loads(
        (await case.props("IG_Chunk", case.key("s:0")))["replay_audit_json"]
    )
    assert final == {key: staged[key] for key in ("input_fingerprint", "claims")}
    assert sorted(
        (row["excerpt_start"], row["excerpt_end"], row["excerpt"])
        for row in await _nodes(case, "VT_Evidence")
    ) == sorted((start, end, text[start:end]) for start, end in offsets)


async def test_resume_reextracts_when_checkpoint_references_a_deleted_entity(
    pipeline_cases,
):
    case = await pipeline_cases()
    first, second = "丙提到甲。", "甲和乙相识。"
    await _source(case, first, second)
    script = Script(
        case, {first: [Claim(first, "丙", "甲")], second: [Claim(second, "甲", "乙")]}
    )
    committed = await script.pipeline().ingest_chunk(**case.attempt())
    [original] = [
        row["uuid"] for row in await _nodes(case, "Entity") if row["name"] == "甲"
    ]

    async def interrupt(_number):
        raise RuntimeError("interrupted after preparing the second chunk")

    with pytest.raises(RuntimeError, match="interrupted"):
        await script.pipeline(interrupt).ingest_chunk(**case.attempt(index=1))
    saved = json.loads(
        (await case.props("IG_Chunk", case.key("s:1")))["replay_audit_json"]
    )
    assert any(
        entity["uuid"] == original and not entity["is_new"]
        for entity in saved["prepared"]["extraction"]["entities"]
    )
    metadata = Neo4jStore.from_settings(get_settings())
    try:
        _, source = await metadata.fail_v2_chunk(
            case.group_id, case.source_id, case.key("s:1"), "worker", "interrupted"
        )
    finally:
        await metadata.close()
    assert source["status"] == "partial"
    preview = await case.store.preview_object_deletion(
        **case.scope, entity_ids=[original]
    )
    assert preview["version"] == committed["version"] and preview["can_delete"]
    deletion = await case.store.delete_objects(
        **case.scope,
        expected_target_versions=preview["target_versions"],
        entity_ids=[original],
    )

    resumed = await script.pipeline().ingest_chunk(
        **case.attempt(index=1, token="resume"), replace_attempt_token="worker"
    )
    assert resumed["version"] == deletion["version"] + 1
    assert script.resolve.await_count == 3
    assert script.extract.await_count == 2
    assert (await case.props("IG_Source", case.source_id))["status"] == "committed"
    assert {row["name"] for row in await _nodes(case, "Entity")} == {"甲", "乙", "丙"}
    assert original not in {row["uuid"] for row in await _nodes(case, "Entity")}
    audit = json.loads(
        (await case.props("IG_Chunk", case.key("s:1")))["replay_audit_json"]
    )
    assert audit["diagnostics"] == ["resolution_invalidated"]


async def test_ambiguous_matches_persist_only_live_candidates_in_snapshot(
    pipeline_cases,
):
    case = await pipeline_cases()
    statements = ("甲保管乙的仓库钥匙。", "甲负责乙的门钥匙。", "乙的钥匙交由甲保管。")
    await _source(case, *statements)
    await case.query(
        "MATCH (c:IG_Case {group_id:$group_id}) SET c.name='测试', c.template='general', "
        "c.template_version='2.0.0', c.timezone='Asia/Shanghai'"
    )
    script = Script(
        case,
        {text: [Claim(text, "甲", "乙")] for text in statements},
        judgments={
            (statements[2], text): {"label": "SAME_RELATION"} for text in statements[:2]
        },
    )
    pipeline = script.pipeline()
    for index in range(3):
        await pipeline.ingest_chunk(**case.attempt(index=index))
    by_text = {row["statement"]: row for row in await _nodes(case, "VT_Relation")}
    candidates = {by_text[text]["id"] for text in statements[:2]}
    new = by_text[statements[2]]
    assert set(new["possible_duplicate_of"]) == candidates
    assert await _reviews(case) == []
    metadata = Neo4jStore.from_settings(get_settings())
    try:
        port = V2StoreSnapshotReadPort(
            case.store, metadata, lambda _: pytest.fail("Unexpected source read")
        )
        snapshot = build_v2_snapshot(await port.read_raw_case_graph(**case.scope))
        assert {r.id: r.possible_duplicate_of for r in snapshot.relations}[
            new["id"]
        ] == new["possible_duplicate_of"]
        gone = by_text[statements[0]]
        await case.store.delete_objects(
            **case.scope,
            relation_ids=[gone["id"]],
            expected_target_versions={gone["id"]: gone["version"]},
        )
        snapshot = build_v2_snapshot(await port.read_raw_case_graph(**case.scope))
        assert {r.id: r.possible_duplicate_of for r in snapshot.relations}[
            new["id"]
        ] == [by_text[statements[1]]["id"]]
    finally:
        await metadata.close()


async def test_retrospective_excerpt_start_is_persisted_for_snapshot_projection(
    pipeline_cases,
):
    case = await pipeline_cases()
    text = "甲与乙已于 2020 年停止合作。"
    await _source(case, text)
    script = Script(case, {text: [Claim(text, "甲", "乙")]})
    inferred_start, end = 1_577_836_800_000, 1_609_459_200_000

    async def retrospective(raw, **kwargs):
        result = await script.resolve(raw, **kwargs)
        [claim] = result.claims
        return replace(
            result,
            claims=[
                replace(
                    claim,
                    valid_at_ts=None,
                    valid_at_inferred=True,
                    display_valid_at_ts=inferred_start,
                    invalid_at_ts=end,
                )
            ],
        )

    script.extractor.resolve = retrospective
    await script.pipeline().ingest_chunk(**case.attempt())
    raw = await case.store.read_case_graph_raw(**case.scope)
    [relation], [excerpt] = raw["relations"], raw["evidences"]
    assert relation["valid_at_ts"] is None and relation["valid_at_inferred"]
    assert (relation["display_valid_at_ts"], relation["invalid_at_ts"]) == (
        inferred_start,
        end,
    )
    assert excerpt["inferred_start_ts"] == inferred_start


async def test_identical_text_isolated_across_cases(pipeline_cases, monkeypatch):
    left, right = await pipeline_cases(), await pipeline_cases()
    text, script = _conflict(left)
    await _source(left, text)
    await _source(right, text, source_id=right.key("right"))
    groups = []

    async def recall(**kwargs):
        rows = await script.recall(**kwargs)
        groups.append(
            (kwargs["group_id"], [row["relation"]["group_id"] for row in rows])
        )
        return rows

    monkeypatch.setattr(left.store, "recall_candidate_relations", recall)
    pipeline = script.pipeline()
    await pipeline.ingest_chunk(**left.attempt())
    left_entities = {row["uuid"] for row in await _nodes(left, "Entity")}
    await pipeline.ingest_chunk(**right.attempt(right.key("right")))
    assert left_entities.isdisjoint(
        row["uuid"] for row in await _nodes(right, "Entity")
    )
    assert [hits for group, hits in script.reads if group == right.group_id]
    assert all(
        not (left_entities & set(hits))
        for group, hits in script.reads
        if group == right.group_id
    )
    assert groups == [
        (group, []) for group in [left.group_id] * 2 + [right.group_id] * 2
    ]
    for label, count in (("VT_Relation", 2), ("VT_ReviewItem", 1)):
        left_ids, right_ids = [
            {row["id"] for row in await _nodes(case, label)} for case in (left, right)
        ]
        assert len(left_ids) == len(right_ids) == count
        assert left_ids.isdisjoint(right_ids)


async def test_unlocated_excerpt_keeps_whole_chunk_and_blocks_rule_1a(pipeline_cases):
    case = await pipeline_cases()
    claim = Claim("甲保管钥匙。", "甲", "乙")
    sentences = [f"无匹配内容{index}。" for index in range(12)]
    text = "".join(sentences)
    await _source(case, text)
    script = Script(case, {text: [claim]}, low_similarity=sentences)
    await script.pipeline().ingest_chunk(**case.attempt())
    [evidence] = await _nodes(case, "VT_Evidence")
    [relation] = await _nodes(case, "VT_Relation")
    assert evidence["excerpt"] == text
    assert evidence["located"] == "none"
    assert evidence["eligible_for_rule_1a"] is False
    assert evidence["diagnostics"] == ["unlocated_excerpt"]
    assert relation["verification_state"] == "unverified"
    assert Counter(
        sentence for batch in script.batches for sentence in batch
    ) == Counter([claim.statement, *sentences])


async def test_sentence_embedding_quota_denial_stops_ingestion(
    pipeline_cases, monkeypatch
):
    case = await pipeline_cases()
    text = "甲接收物品。"
    await _source(case, text)
    script = Script(case, {text: [Claim("甲保管物品。", "甲", "乙")]})
    embed = script.create_batch
    exhausted = AppError(
        429,
        "invalid_state",
        "Embedding quota exhausted",
        details={"reason": "embedding_quota_exhausted"},
    )

    async def create_batch(texts):
        if texts == [text]:
            raise exhausted
        return await embed(texts)

    monkeypatch.setattr(script, "create_batch", create_batch)
    with pytest.raises(AppError) as raised:
        await script.pipeline().ingest_chunk(**case.attempt())
    assert raised.value is exhausted
    script.extract.assert_awaited_once()
    script.resolve.assert_not_awaited()
    assert await _nodes(case, "VT_Evidence") == []


@pytest.mark.parametrize("second_commits", [True, False])
async def test_f1_e01_worker_reconciles_lost_ack_and_uses_durable_progress(
    pipeline_cases, monkeypatch, second_commits
):
    case = await pipeline_cases()
    text, script = _conflict(case)
    await _source(case, text, text)
    await case.query(
        "MATCH (c:IG_Case {group_id:$group_id}), (s:IG_Source {group_id:$group_id}) "
        "SET c.timezone='UTC', s.status='queued', s.chunk_count=2"
    )
    publish = case.store.publish_chunk_plan

    async def flaky_publish(**kwargs):
        if kwargs["chunk_id"] == case.key("s:1") and not second_commits:
            raise ConnectionError("commit did not occur")
        await publish(**kwargs)
        raise ConnectionError("commit acknowledgment lost")

    monkeypatch.setattr(case.store, "publish_chunk_plan", flaky_publish)
    settings = get_settings().model_copy(
        update={"case_namespace": case.group_id.split("__")[0]}
    )
    directory = Neo4jStore.from_settings(settings)
    publish_event = AsyncMock()
    intake = IntakeService(
        settings=settings,
        store=directory,
        pipeline=script.pipeline(),
        file_store=None,
        event_publisher=publish_event,
    )
    try:
        await intake._process_source(case.case_id, case.source_id)
    finally:
        await directory.close()
    assert script.resolve.await_count == 2
    assert script.extract.await_count == 2
    assert [
        payload["version"]
        for _, event, payload in (call.args for call in publish_event.await_args_list)
        if event == "graph.changed"
    ] == ([2, 3] if second_commits else [2])
    source = await case.props("IG_Source", case.source_id)
    assert (source["status"], source["current_chunk"]) == (
        ("committed", 2) if second_commits else ("partial", 1)
    )
    assert (await case.props("IG_Chunk", case.key("s:1")))["status"] == (
        "done" if second_commits else "error"
    )


@pytest.mark.parametrize("kind", ["note", "document", "image"])
async def test_f1_assessment_is_persisted_and_emitted_before_chunk_zero(
    pipeline_cases, tmp_path, kind
):
    case = await pipeline_cases()
    await case.query(
        "MATCH (c:IG_Case {group_id:$group_id}) SET c.timezone='Asia/Taipei'"
    )
    settings = get_settings().model_copy(
        update={"case_namespace": case.group_id.split("__")[0]}
    )
    directory = Neo4jStore.from_settings(settings)
    date = "2024-06-01"
    text = f"{date} 甲保管乙的钥匙。"
    script = Script(case, {text: [Claim("甲保管乙的钥匙。", "甲", "乙")]})
    provider = AsyncMock()
    provider.classify_json.return_value = {
        "tier": 3,
        "reference_date": None if kind == "image" else date,
        "date_evidence": date,
        "suggested_title": "钥匙保管记录",
    }
    publish_event = AsyncMock()
    intake = IntakeService(
        settings=settings,
        store=directory,
        pipeline=script.pipeline(),
        file_store=LocalFileStore(tmp_path),
        tier_provider=provider,
        event_publisher=publish_event,
        now_ms_fn=lambda: 123,
    )
    intake._enqueue_source = AsyncMock()
    try:
        if kind == "image":
            await directory.upsert_image_draft(
                group_id=case.group_id,
                case_id=case.case_id,
                draft_id="draft",
                status="awaiting_review",
                expires_at_ts=1000,
                reviewed_text=text,
                images=[
                    {"image_id": "img", "detected_dates": ["12:00", "2024年6月1日"]}
                ],
            )
            result = await intake.confirm_image_draft(
                case.case_id,
                "draft",
                ConfirmImageDraftRequest(title="手工标题", reliability_tier=1),
            )
        elif kind == "document":
            result = await intake.create_source_from_upload(
                case.case_id,
                filename="document.txt",
                content=text.encode(),
            )
        else:
            result = await intake.create_source(
                case.case_id,
                CreateSourceRequest(kind="note", text=text, title="  "),
            )
        pending = await intake.get_source(case.case_id, result.source_id)
        assert (pending.reference_time_origin, pending.reference_time_ts) == (
            "pending",
            123,
        )
        await intake._process_source(case.case_id, result.source_id)
        source = await intake.get_source(case.case_id, result.source_id)
        assert source.status == "committed"
        assert (
            source.reference_time_origin == "automatic" and source.reference_time_reason
        )
        assert source.reference_time_ts == 1717171200000
        assert source.reliability_tier == (1 if kind == "image" else 3)
        assert (
            source.title
            == {
                "note": "钥匙保管记录",
                "document": "document",
                "image": "手工标题",
            }[kind]
        )
        [observation] = await _nodes(case, "VT_Evidence")
        assert observation["reference_time_ts"] == source.reference_time_ts
        provider.classify_json.assert_awaited_once()
        events = [
            (event, payload)
            for _, event, payload in (
                call.args for call in publish_event.await_args_list
            )
        ]
        [metadata_event] = [
            payload
            for event, payload in events
            if event == "source.progress" and "reference_time_origin" in payload
        ]
        assert metadata_event == {
            "source_id": result.source_id,
            "status": "queued",
            "stage": "assessing_metadata",
            "current_chunk": 0,
            "chunk_count": 1,
            "error": None,
            "title": source.title,
            "reference_time_ts": source.reference_time_ts,
            "reference_time_origin": source.reference_time_origin,
            "reference_time_reason": source.reference_time_reason,
            "reliability_tier": source.reliability_tier,
            "tier_origin": source.tier_origin,
            "tier_reason": None if kind == "image" else source.tier_reason,
        }
        subsequent = events[events.index(("source.progress", metadata_event)) + 1]
        assert subsequent[0] == "source.progress"
        assert subsequent[1]["status"] == "extracting"
    finally:
        await directory.close()


async def test_f2_e02_incompatible_attached_start_preserves_interval(pipeline_cases):
    case = await pipeline_cases()
    statement = "甲保管乙的钥匙。"
    first, second = statement, f"{statement}补充说明。"
    await _source(case, first, source_id=case.key("first"), tier=2)
    await _source(case, second, source_id=case.key("second"), tier=1)
    script = Script(
        case,
        {
            first: [
                Claim(
                    statement,
                    "甲",
                    "乙",
                    valid_at="2026-01-01",
                    invalid_at="2026-02-01",
                )
            ],
            second: [Claim(statement, "甲", "乙", valid_at="2026-03-01")],
        },
        judgments={(statement, statement): {"label": "SAME_RELATION"}},
    )
    pipeline = script.pipeline()
    await pipeline.ingest_chunk(**case.attempt(case.key("first")))
    [original] = await _nodes(case, "VT_Relation")
    await pipeline.ingest_chunk(**case.attempt(case.key("second")))
    relations = {row["id"]: row for row in await _nodes(case, "VT_Relation")}
    relation = relations.pop(original["id"])
    [rejoined] = relations.values()
    assert relation["evidence_count"] == rejoined["evidence_count"] == 1
    assert rejoined["valid_at_ts"] == parse_calendar_timestamp("2026-03-01", "UTC")
    for key in (
        "valid_at_ts",
        "valid_at_inferred",
        "display_valid_at_ts",
        "invalid_at_ts",
    ):
        assert relation[key] == original[key]


@pytest.mark.parametrize("authored_speaker", [None, "调查员录入的发言人"])
async def test_f2_e03_manual_fields_survive_evidence_and_erasure(
    pipeline_cases, authored_speaker
):
    case = await pipeline_cases()
    seed_id = case.key("seed")
    await _source(case, "实体资料", source_id=seed_id)
    await case.publish(
        case.plan(
            seed_id,
            entities=[entity(name) | {"summary": ""} for name in ("甲", "乙")],
        ),
        seed_id,
    )
    manual = await case.store.create_manual_relation(
        **case.scope,
        expected_version=2,
        from_entity=case.key("甲"),
        to_entity=case.key("乙"),
        relation_type="RELATED_TO",
        predicate="works_with",
        statement="分析员提出的解释。",
        asserted_by=authored_speaker,
        tags=["人工标签"],
        modality="stated",
        valid_at_ts=REFERENCE_TS,
        verification_state="unverified",
    )
    manual_id = manual["id"]
    initial = (
        await read_relation_projection_inputs(case.store, case.group_id, {manual_id})
    )[manual_id]
    assert initial["relation"]["is_unsourced_hypothesis"]
    assert initial["evidence"] == []
    text = "甲保管乙的钥匙。"
    await _source(case, text)
    script = Script(
        case,
        {text: [Claim(text, "甲", "乙", asserted_by="补充信源的发言人")]},
        judgments={
            (text, "分析员提出的解释。"): {"label": "SAME_RELATION"},
        },
    )
    await script.pipeline().ingest_chunk(**case.attempt())
    attached = await case.props("VT_Relation", manual["id"])
    assert attached["evidence_count"] == 1
    assert (attached["verification_state"], attached["verification_origin"]) == (
        "verified",
        "auto",
    )
    assert (attached["statement"], attached["tags"]) == (
        "分析员提出的解释。",
        ["人工标签"],
    )
    assert attached["asserted_by"] == (authored_speaker or "补充信源的发言人")
    await case.store.delete_source(
        **case.scope, source_id=case.source_id, expected_version=4
    )
    unsourced = await case.props("VT_Relation", manual["id"])
    assert unsourced["evidence_count"] == 0
    assert not unsourced["evidence_deleted"]
    restored = (
        await read_relation_projection_inputs(case.store, case.group_id, {manual_id})
    )[manual_id]
    assert restored["relation"]["verification_state"] == "unverified"
    assert restored["relation"]["is_unsourced_hypothesis"]
    assert (
        restored["relation"]["analyst_record"] == initial["relation"]["analyst_record"]
    )
    assert (unsourced["statement"], unsourced["tags"]) == (
        "分析员提出的解释。",
        ["人工标签"],
    )
    assert unsourced.get("asserted_by") == authored_speaker


async def test_rule_2a_drops_attribution_after_replacement_source_is_deleted(
    pipeline_cases,
):
    case = await pipeline_cases()
    replacement_id = case.key("replacement")
    initial, replacement = "甲持有乙的钥匙。", "甲负责保管乙的钥匙。"
    await _source(case, initial)
    script = Script(
        case,
        {
            initial: [Claim(initial, "甲", "乙", asserted_by="原信源的发言人")],
            replacement: [Claim(replacement, "甲", "乙", asserted_by="新信源的发言人")],
        },
        judgments={(replacement, "调查员修订"): {"label": "SAME_RELATION"}},
    )
    pipeline = script.pipeline()
    await pipeline.ingest_chunk(**case.attempt())
    [row] = await _nodes(case, "VT_Relation")
    relation_id = row["id"]
    edited = await case.store.patch_relation(
        **case.scope,
        relation_id=relation_id,
        expected_version=row["version"],
        statement="调查员修订",
        verification_state="verified",
    )
    await case.store.delete_source(
        **case.scope,
        source_id=case.source_id,
        expected_version=edited["version"],
        retain_relation_ids=[relation_id],
    )
    await _source(case, replacement, source_id=replacement_id)
    attached = await pipeline.ingest_chunk(**case.attempt(replacement_id))
    [row] = await _nodes(case, "VT_Relation")
    assert row["id"] == relation_id and row["evidence_count"] == 1
    assert row["asserted_by"] == "新信源的发言人"
    [raw] = (await case.store.read_case_graph_raw(**case.scope))["relations"]
    assert "asserted_by_override" not in raw
    await case.store.delete_source(
        **case.scope,
        source_id=replacement_id,
        expected_version=attached["version"],
    )
    [retained] = await _nodes(case, "VT_Relation")
    assert retained["id"] == relation_id and retained["evidence_count"] == 0
    assert retained["evidence_deleted"] and "asserted_by" not in retained
    assert retained["statement_override"] == "调查员修订"


async def test_conflict_materiality_tracks_attached_and_deleted_source(pipeline_cases):
    case = await pipeline_cases()
    followup_id, seed_id = map(case.key, ("followup", "seed"))
    await _source(case, "实体资料", source_id=seed_id)
    await case.publish(
        case.plan(
            seed_id,
            entities=[entity(name) | {"summary": ""} for name in ("甲", "乙")],
        ),
        seed_id,
    )
    manual_text, fact_text, followup = "甲有钥匙。", "甲没有钥匙。", "甲保管乙的钥匙。"
    manual = await case.store.create_manual_relation(
        **case.scope,
        expected_version=2,
        from_entity=case.key("甲"),
        to_entity=case.key("乙"),
        relation_type="RELATED_TO",
        predicate="works_with",
        statement=manual_text,
        modality="stated",
        valid_at_ts=REFERENCE_TS,
    )
    manual_id = manual["id"]
    await _source(case, fact_text)
    script = Script(
        case,
        {
            fact_text: [Claim(fact_text, "甲", "乙")],
            followup: [Claim(followup, "甲", "乙")],
        },
        judgments={
            (fact_text, manual_text): {"label": "CONFLICT"},
            (followup, manual_text): {"label": "SAME_RELATION"},
        },
    )
    first = await script.pipeline().ingest_chunk(**case.attempt())
    [fact] = [
        row for row in await _nodes(case, "VT_Relation") if row["id"] != manual_id
    ]
    assert fact["verification_state"] == "verified"
    [conflict] = await _nodes(case, "VT_ReviewItem")
    assert (conflict["creation_origin"], conflict["status"]) == ("auto", "open")
    await _source(case, followup, source_id=followup_id)
    second = await script.pipeline().ingest_chunk(**case.attempt(followup_id))
    assert second["version"] == first["version"] + 1
    assert (await case.props("VT_Relation", fact["id"]))[
        "verification_state"
    ] == "unverified"
    assert (await case.props("VT_Relation", manual_id))["evidence_count"] == 1

    await case.store.delete_source(
        **case.scope, source_id=followup_id, expected_version=second["version"]
    )
    assert (await case.props("VT_Relation", fact["id"]))[
        "verification_state"
    ] == "verified"
    assert (await case.props("VT_ReviewItem", conflict["id"]))["status"] == "open"
    manual_row = await case.props("VT_Relation", manual_id)
    assert manual_row["evidence_count"] == 0 and not manual_row["evidence_deleted"]

    await case.store.patch_relation(
        **case.scope,
        relation_id=manual_id,
        expected_version=manual_row["version"],
        verification_state="verified",
    )
    assert (await case.props("VT_Relation", fact["id"]))[
        "verification_state"
    ] == "unverified"
    await case.store.patch_relation(
        **case.scope,
        relation_id=manual_id,
        expected_version=manual_row["version"] + 1,
        verification_state=None,
    )
    assert (await case.props("VT_Relation", fact["id"]))[
        "verification_state"
    ] == "verified"


@pytest.mark.parametrize("starts_refuted", [False, True])
async def test_automatic_conflict_with_manually_refuted_member_does_not_block_rule_1a(
    pipeline_cases, starts_refuted
):
    case = await pipeline_cases()
    seed_id = case.key("seed")
    await _source(case, "实体资料", source_id=seed_id)
    await case.publish(
        case.plan(
            seed_id,
            entities=[entity(name) | {"summary": ""} for name in ("甲", "乙")],
        ),
        seed_id,
    )
    manual_text, fact_text = "甲有钥匙。", "甲没有钥匙。"
    manual = await case.store.create_manual_relation(
        **case.scope,
        expected_version=2,
        from_entity=case.key("甲"),
        to_entity=case.key("乙"),
        relation_type="RELATED_TO",
        predicate="works_with",
        statement=manual_text,
        modality="stated",
        valid_at_ts=REFERENCE_TS,
        verification_state="refuted" if starts_refuted else "verified",
    )
    await _source(case, fact_text)
    script = Script(
        case,
        {fact_text: [Claim(fact_text, "甲", "乙")]},
        judgments={
            (fact_text, manual_text): {"label": "CONFLICT"},
        },
    )
    await script.pipeline().ingest_chunk(**case.attempt())
    [fact] = [
        row for row in await _nodes(case, "VT_Relation") if row["id"] != manual["id"]
    ]
    if starts_refuted:
        assert fact["verification_state"] == "verified"
        assert await _nodes(case, "VT_ReviewItem") == []
        return
    assert fact["verification_state"] == "unverified"
    [conflict] = await _nodes(case, "VT_ReviewItem")
    assert conflict["status"] == "open"

    for index, (state, expected) in enumerate(
        (("refuted", "verified"), ("verified", "unverified"), ("refuted", "verified"))
    ):
        await case.store.patch_relation(
            **case.scope,
            relation_id=manual["id"],
            expected_version=1 + index,
            verification_state=state,
        )
        assert (await case.props("VT_Relation", fact["id"]))[
            "verification_state"
        ] == expected
        assert (await case.props("VT_ReviewItem", conflict["id"]))["status"] == "open"


@pytest.mark.parametrize("attribution_field", ["speaker", "asserted_by"])
async def test_f2_e05_fetched_reprints_share_the_underlying_origin(
    pipeline_cases, attribution_field
):
    case = await pipeline_cases()
    statement = "甲保管乙的钥匙。"
    claims = {}
    for i, attribution in enumerate(
        ("Café Wire", "  CAFE\u0301 wire ", "Independent News")
    ):
        source = case.key(f"s{i}")
        text = f"{statement}发布渠道 {i}。"
        await _source(case, text, source_id=source, tier=2)
        await case.query(
            "MATCH (s:IG_Source {group_id:$group_id,id:$id}) SET s.url=$url,s.speaker=$speaker",
            id=source,
            url=f"https://reprint{i}.example/article",
            speaker=attribution if attribution_field == "speaker" else None,
        )
        claims[text] = [
            Claim(
                statement,
                "甲",
                "乙",
                asserted_by=(
                    attribution if attribution_field == "asserted_by" else None
                ),
            )
        ]
    pipeline = Script(
        case, claims, judgments={(statement, statement): {"label": "SAME_RELATION"}}
    ).pipeline()
    for i, count in enumerate((1, 1, 2)):
        await pipeline.ingest_chunk(**case.attempt(case.key(f"s{i}")))
        [relation] = await _nodes(case, "VT_Relation")
        assert relation["independent_origin_count"] == count
        assert relation["verification_state"] == (
            "verified" if count == 2 else "unverified"
        )


@pytest.mark.parametrize("multi_page", [False, True])
async def test_f1_e06_e09_image_evidence_keeps_image_id_and_source_offsets(
    pipeline_cases, multi_page
):
    case = await pipeline_cases()
    text = "甲保管乙的钥匙。"
    offset = 200
    await _source(case, text)
    images = ["img-first", "img-second"] if multi_page else ["img-first"]
    await case.query(
        "MATCH (s:IG_Source {group_id:$group_id}), (ch:IG_Chunk {group_id:$group_id}) "
        "SET s.image_ids_json=$images, ch.start=$offset, "
        "s.image_page_starts_json=$pages",
        images=json.dumps(images),
        offset=offset,
        pages=json.dumps([[0, "img-first"], [180, "img-second"]])
        if multi_page
        else None,
    )
    await (
        Script(case, {text: [Claim(text, "甲", "乙")]})
        .pipeline()
        .ingest_chunk(**case.attempt())
    )
    [stored] = await _nodes(case, "VT_Evidence")
    assert stored["image_id"] == images[-1]
    [detail] = (
        await case.store.read_relation_evidence_raw(
            case.group_id, case.case_id, stored["relation_id"]
        )
    )["evidences"]
    assert (detail["excerpt_start"], detail["excerpt_end"]) == (
        offset,
        offset + len(text),
    )
    assert detail["excerpt"] == text and detail["image_id"] == images[-1]
    await case.query("MATCH (e:VT_Evidence {group_id:$group_id}) REMOVE e.image_id")
    [legacy] = (
        await case.store.read_relation_evidence_raw(
            case.group_id, case.case_id, stored["relation_id"]
        )
    )["evidences"]
    assert legacy["image_id"] == images[0]
