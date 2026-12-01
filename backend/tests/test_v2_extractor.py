"""Offline F1–F3 contracts against stock Graphiti 0.31.2."""

import json
import os
import subprocess
import sys
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from graphiti_core.embedder.client import EmbedderClient
from graphiti_core.llm_client.config import LLMConfig
from graphiti_core.search.search_filters import SearchFilters

from app.graph import extractor as stock
from app.graph.extractor import (
    EmptyResponseError,
    GraphExtractor,
    Neo4jScopedEntityReader,
    RateLimitError,
    RawExtraction,
    _ReadOnlyGraphitiDriver,
)
from app.graph.extractor_types import MetadataEnvelopeError
from app.graph.llm_client import IntelGraphLLMClient

GROUP = "test__case"
REFERENCE_TIME = datetime(2026, 2, 1, tzinfo=UTC)
REFERENCE_TS = 1769904000000


def test_telemetry_is_disabled_before_graphiti_import_and_stock_functions_are_unchanged():
    script = """
import importlib.abc
import os
import sys

class RequireDisabledTelemetry(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname == 'graphiti_core':
            assert os.environ['GRAPHITI_TELEMETRY_ENABLED'] == 'false'

sys.meta_path.insert(0, RequireDisabledTelemetry())
from app.graph.extractor import GraphExtractor
from graphiti_core.telemetry import is_telemetry_enabled
assert not is_telemetry_enabled()
"""
    subprocess.run(
        [sys.executable, "-c", script],
        env={**os.environ, "GRAPHITI_TELEMETRY_ENABLED": "true"},
        check=True,
        capture_output=True,
        text=True,
    )
    _assert_stock_primitives()


def _assert_stock_primitives():
    from graphiti_core.utils import bulk_utils
    from graphiti_core.utils.maintenance import edge_operations, node_operations

    for module, name in (
        (node_operations, "extract_nodes"),
        (node_operations, "resolve_extracted_nodes"),
        (edge_operations, "extract_edges"),
        (bulk_utils, "resolve_edge_pointers"),
        (node_operations, "extract_attributes_from_nodes"),
    ):
        primitive = getattr(module, name)
        assert getattr(stock, name) is primitive
        assert primitive.__module__ == module.__name__
        assert primitive.__code__.co_filename == module.__file__


class ScriptedEmbedder(EmbedderClient):
    def __init__(self, by_name=None):
        self.by_name = by_name or {}
        self.batches = []

    async def create(self, input_data):
        pytest.fail("The stock resolver should batch name embeddings")

    async def create_batch(self, input_data_list):
        self.batches.append(input_data_list)
        # Chunk text vectors are unused by the legacy integration-test pipeline.
        dimension = len(next(iter(self.by_name.values()), [1.0]))
        return [self.by_name.get(name, [0.0] * dimension) for name in input_data_list]


def _client(handle_request):
    """Let the existing Neo4j scenarios script each observation independently."""

    def handle(request):
        system, user = request["messages"]
        if not system["content"].startswith("Extract metadata only"):
            return handle_request(request)
        payload = json.loads(user["content"])
        return {
            "claims": [
                handle_request(
                    {
                        **request,
                        "messages": [
                            system,
                            {**user, "content": json.dumps({**payload, **claim})},
                        ],
                    }
                )
                for claim in payload["claims"]
            ]
        }

    return _scripted_client(handle)


def _scripted_client(handle_request):
    async def create(**request):
        assert request["response_format"] == {"type": "json_object"}
        payload = handle_request(request)
        content = payload if isinstance(payload, str) else json.dumps(payload)
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content=content))]
        )

    sdk = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=create))
    )
    return IntelGraphLLMClient(
        LLMConfig(api_key="offline", model="scripted", temperature=0.0), client=sdk
    )


def _record(uuid, name, label, vector, *, group_id=GROUP, **attributes):
    return {
        "uuid": uuid,
        "group_id": group_id,
        "name": name,
        "summary": "",
        "labels": ["Entity", label],
        "created_at": REFERENCE_TIME,
        "name_embedding": vector,
        "attributes": {"uuid": uuid, "name_embedding": vector, **attributes},
    }


def _neo4j_double(stored):
    async def execute_query(query, *, group_id, names, routing_):
        assert "MATCH (n:Entity {group_id: $group_id})" in query
        assert "n.name IN $names" in query
        assert routing_ == "r"
        return (
            [
                record
                for record in stored
                if record["group_id"] == group_id
                and (
                    record["name_embedding"] is not None
                    if names is None
                    else record["name"] in names
                )
            ],
            None,
            None,
        )

    return SimpleNamespace(execute_query=AsyncMock(side_effect=execute_query))


def _metadata(claim_id, **overrides):
    return {
        "claim_id": claim_id,
        "modality": "stated",
        "asserted_by": None,
        "auto_tags": [],
        "valid_at": None,
        "invalid_at": None,
        **overrides,
    }


@pytest.mark.asyncio
async def test_stock_pipeline_preserves_members_and_summarizes_only_accepted_claims():
    raw_alias = "Reported Alias"
    vectors = {
        "Case Worker": [1.0, 0.0, 0.0, 0.0, 0.0],
        raw_alias: [0.0, 1.0, 0.0, 0.0, 0.0],
        "Member X": [0.0, 1.0, 0.0, 0.0, 0.0],
        "Warehouse 7": [0.0, 0.0, 1.0, 0.0, 0.0],
        "Incident Open": [0.0, 0.0, 0.0, 1.0, 0.0],
        "Root Y": [0.0, 0.0, 0.0, 0.0, 1.0],
    }
    db = _neo4j_double(
        [
            _record(
                "manual",
                "Case Worker",
                "Person",
                vectors["Case Worker"],
                vt_origin="manual",
            ),
            _record(
                "member-x",
                "Member X",
                "Person",
                vectors["Member X"],
                vt_merge_root="root-y",
            ),
            _record("root-y", "Root Y", "Person", vectors["Root Y"]),
            _record("warehouse", "Warehouse 7", "Location", vectors["Warehouse 7"]),
            _record(
                "foreign",
                "Incident Open",
                "Event",
                vectors["Incident Open"],
                group_id="other__case",
            ),
        ]
    )
    embedder = ScriptedEmbedder(vectors)
    accepted_text = "Member X位于7号仓库。"
    refuted_text = "Member X参与了开门事件。"
    deleted_text = "Case Worker发起开门事件。"
    vectors.update(
        {
            accepted_text: [1.0, 0.0, 1.0, 0.0, 0.0],
            refuted_text: [0.0, 1.0, 0.0, 1.0, 0.0],
            deleted_text: [0.0, 0.0, 1.0, 0.0, 1.0],
        }
    )
    chunk = f"{accepted_text}\n{refuted_text}\n{deleted_text}"
    metadata_inputs = []

    def edge(source, target, relation, statement):
        return {
            "source_entity_name": source,
            "target_entity_name": target,
            "relation_type": relation,
            "fact": statement,
        }

    def handle(request):
        assert request["extra_body"] == {"reasoning_effort": "medium"}
        system, user = [message["content"] for message in request["messages"]]
        assert "Simplified Chinese" in system
        if system.startswith("Extract metadata only"):
            arg = json.loads(user)
            metadata_inputs.extend(arg["claims"])
            assert arg["case_timezone"] == "Asia/Taipei"
            assert arg["source"] == chunk
            assert arg["claims"][0]["from"] == raw_alias
            assert arg["claims"][0]["from_type"] == "Person"
            return {
                "claims": [
                    _metadata(claim["claim_id"], predicate="was_inside")
                    for claim in arg["claims"]
                ]
            }
        if system.startswith("You are an expert fact extractor"):
            entities = json.loads(user.split("<ENTITIES>")[1].split("</ENTITIES>")[0])
            assert {entity["name"] for entity in entities} == {
                raw_alias,
                "Case Worker",
                "Incident Open",
            }
            assert "pinned case brief" in user
            assert "Asia/Taipei" in user
            return {
                "edges": [
                    edge(raw_alias, "Warehouse 7", "LOCATED_AT", accepted_text),
                    edge(raw_alias, "Warehouse 7", "LOCATED_AT", accepted_text),
                    edge(raw_alias, "Incident Open", "PARTICIPATED_IN", refuted_text),
                    edge(
                        "Case Worker", "Incident Open", "PARTICIPATED_IN", deleted_text
                    ),
                ]
            }
        if system.startswith("You are an entity deduplication assistant"):
            assert "Member X" in user
            assert "Root Y" not in user
            return {
                "entity_resolutions": [
                    {"id": 0, "name": "Member X", "duplicate_candidate_id": 0}
                ]
            }
        assert "pinned case brief" in user
        assert raw_alias in user
        return {
            "extracted_entities": [
                {"name": "Case Worker", "entity_type_id": 1},
                {"name": raw_alias, "entity_type_id": 1},
                {"name": "Incident Open", "entity_type_id": 5},
            ]
        }

    extractor = GraphExtractor(
        entity_reader=Neo4jScopedEntityReader(db),
        llm_client=_scripted_client(handle),
        embedder=embedder,
    )
    raw = await extractor.extract_raw(
        group_id=GROUP,
        source_id="source-A",
        chunk_index=3,
        content=chunk,
        reference_time=REFERENCE_TIME,
        case_timezone="Asia/Taipei",
        case_brief="pinned case brief",
        known_aliases=[("Member X", [raw_alias])],
        thinking_level="medium",
    )
    assert db.execute_query.await_count == 0
    assert len(metadata_inputs) == 4
    assert raw.materialized_nodes[0].name == "Warehouse 7"
    assert raw.sentence_embeddings == [
        vectors[accepted_text],
        vectors[refuted_text],
        vectors[deleted_text],
    ]
    assert [claim.embedding for claim in raw.claims] == [vectors[accepted_text]] * 2 + [
        vectors[refuted_text],
        vectors[deleted_text],
    ]
    embedding_batches = list(embedder.batches)
    raw = RawExtraction.model_validate_json(raw.model_dump_json())
    result = await extractor.resolve(raw, group_id=GROUP)
    assert embedder.batches == embedding_batches

    assert result.episode_uuid and result.episode_name == "source-A:3"
    assert result.group_id == GROUP
    entities = {entity.uuid: entity for entity in result.entities}
    event = next(entity for entity in result.entities if entity.name == "Incident Open")
    assert event.entity_type == "Event" and event.is_new
    assert (
        set(entities)
        == set(result.mentioned_entity_uuids)
        == {"manual", "member-x", "warehouse", event.uuid}
    )
    assert entities["manual"].attributes["vt_origin"] == "manual"
    assert not entities["manual"].is_new
    assert entities["member-x"].attributes["vt_merge_root"] == "root-y"
    assert not entities["member-x"].is_new and not entities["warehouse"].is_new
    assert entities["warehouse"].entity_type == "Location"
    assert len(result.uuid_map) == 4
    assert all(
        result.uuid_map[raw] == entity.uuid
        for entity in result.entities
        for raw in entity.resolved_from_uuids
    )
    assert result.diagnostics == []
    accepted, duplicate, refuted, deleted = result.claims
    assert len({claim.claim_id for claim in result.claims}) == 4
    assert (accepted.raw_from_entity, accepted.raw_to_entity) == (
        "member-x",
        "warehouse",
    )
    assert (duplicate.raw_from_entity, duplicate.raw_to_entity) == (
        "member-x",
        "warehouse",
    )
    assert all(claim.display_valid_at_ts == REFERENCE_TS for claim in result.claims)
    assert all(claim.valid_for_auto_verify for claim in result.claims)
    assert all(claim.predicate == "was_inside" for claim in result.claims)
    assert [item["claim_id"] for item in metadata_inputs] == [
        claim.claim_id for claim in result.claims
    ]
    requests = [call.kwargs["names"] for call in db.execute_query.await_args_list]
    assert requests == [
        ["Case Worker", raw_alias, "Incident Open"],
        None,
        ["Warehouse 7"],
    ]

    refreshed = await extractor.refresh_entity_summaries(
        result,
        reference_time=REFERENCE_TIME,
        newly_accepted_claim_ids=[claim.claim_id for claim in result.claims],
        same_relation_claim_ids=[duplicate.claim_id],
        refuted_claim_ids=[refuted.claim_id],
        deleted_claim_ids=[deleted.claim_id],
        thinking_level="medium",
    )
    assert {entity.uuid: entity.summary for entity in refreshed} == {
        "manual": "",
        "member-x": accepted_text,
        "warehouse": accepted_text,
        event.uuid: "",
    }
    assert all(not entity.summary for entity in result.entities)
    assert embedder.batches[-1] == ["Member X", "Warehouse 7"]
    assert db.execute_query.await_count == 3
    _assert_stock_primitives()


@pytest.mark.asyncio
async def test_read_driver_fails_closed_and_ranks_only_case_candidates():
    db = _neo4j_double(
        [
            _record("b", "Moderate", "Person", [0.8, 0.6]),
            _record("a", "Strongest", "Person", [1.0, 0.0]),
            _record("z", "Foreign", "Person", [1.0, 0.0], group_id="foreign__case"),
            _record("zero", "Zero", "Person", [0.0, 0.0]),
            _record("wrong_dim", "Wrong dimension", "Person", [1.0]),
        ]
    )
    reader = Neo4jScopedEntityReader(db)
    with pytest.raises(ValueError, match="group_id"):
        await reader.read_entities(group_id=" ", names=None)
    with pytest.raises(ValueError, match="group_id"):
        _ReadOnlyGraphitiDriver(reader, "")
    driver = _ReadOnlyGraphitiDriver(reader, GROUP)
    with pytest.raises(RuntimeError, match="Cypher"):
        await driver.execute_query(
            "MATCH (n:Entity) SET n.summary = '' RETURN n", routing_="r"
        )
    with pytest.raises(RuntimeError, match="sessions"):
        driver.session()
    with pytest.raises(RuntimeError, match="group_id"):
        await driver.node_get_by_names(None, driver, ["Foreign"], ["foreign__case"])
    with pytest.raises(RuntimeError, match="similarity read"):
        await driver.node_similarity_search(
            driver, [1.0, 0.0], SearchFilters(), [], 1, 0.6
        )
    db.execute_query.assert_not_awaited()

    candidates = await driver.node_similarity_search(
        driver, [1.0, 0.0], SearchFilters(), [GROUP], 2, 0.6
    )
    assert [candidate.uuid for candidate in candidates] == ["a", "b"]
    db.execute_query.assert_awaited_once()
    db.execute_query.side_effect = None
    db.execute_query.return_value = (
        [_record("leak", "Leak", "Person", None, group_id="foreign__case")],
        None,
        None,
    )
    with pytest.raises(RuntimeError, match="foreign group_id"):
        await driver.node_get_by_names(None, driver, ["Leak"], [GROUP])


def _metadata_extractor(
    respond,
    *,
    source_type="Person",
    target_type="Event",
    relation="PARTICIPATED_IN",
    statements=("甲参与会议。",),
    reader=None,
):
    def handle(request):
        assert request["extra_body"] == {"thinking": {"type": "disabled"}}
        system, user = [message["content"] for message in request["messages"]]
        if system.startswith("Extract metadata only"):
            assert "denied > suspected > planned > stated" in system
            assert all(f"{modality}:" in system for modality in stock.VALID_MODALITIES)
            assert "Attribution alone does not imply uncertainty" in system
            return respond(json.loads(user))
        if system.startswith("You are an expert fact extractor"):
            return {
                "edges": [
                    {
                        "source_entity_name": "甲",
                        "target_entity_name": "会议",
                        "relation_type": relation,
                        "fact": statement,
                    }
                    for statement in statements
                ]
            }
        types = list(stock.CORE_ENTITY_TYPES)
        return {
            "extracted_entities": [
                {"name": "甲", "entity_type_id": types.index(source_type) + 1},
                {"name": "会议", "entity_type_id": types.index(target_type) + 1},
            ]
        }

    return GraphExtractor(
        llm_client=_scripted_client(handle),
        embedder=ScriptedEmbedder(),
        entity_reader=reader,
    )


async def _extract_scripted_raw(
    extractor, *, case_timezone="Asia/Taipei", reference_time=REFERENCE_TIME
):
    return await extractor.extract_raw(
        group_id=GROUP,
        source_id="source-A",
        chunk_index=3,
        content="甲参与会议。",
        reference_time=reference_time,
        case_timezone=case_timezone,
    )


@pytest.fixture
def run_metadata():
    async def run(
        payload,
        *,
        source_type="Person",
        target_type="Event",
        relation="PARTICIPATED_IN",
        case_timezone="Asia/Taipei",
        reference_time=REFERENCE_TIME,
        resolve=False,
    ):
        expected_id = None

        def respond(batch):
            nonlocal expected_id
            [claim] = batch["claims"]
            expected_id = claim["claim_id"]
            return {"claims": [_with_claim_id(payload, expected_id)]}

        extractor = _metadata_extractor(
            respond,
            source_type=source_type,
            target_type=target_type,
            relation=relation,
            reader=Neo4jScopedEntityReader(_neo4j_double([])) if resolve else None,
        )
        raw = await _extract_scripted_raw(
            extractor, case_timezone=case_timezone, reference_time=reference_time
        )
        claim = raw.claims[0]
        assert claim.metadata.claim_id == expected_id
        if resolve:
            claim = (await extractor.resolve(raw, group_id=GROUP)).claims[0]
            return claim, claim.predicate
        return claim.metadata, claim.predicate

    return run


def _with_claim_id(payload, claim_id):
    if not isinstance(payload, dict):
        return payload
    return {
        key: (
            claim_id
            if key == "claim_id" and value == "claim-1"
            else _with_claim_id(value, claim_id)
            if key in {"properties", "attributes"}
            else value
        )
        for key, value in payload.items()
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "wrappers", [(), ("properties",), ("attributes", "properties")]
)
async def test_metadata_accepts_flat_and_two_envelopes_and_normalizes_dates(
    run_metadata, wrappers
):
    payload = _metadata(
        "claim-1",
        modality="planned",
        asserted_by=" 甲 ",
        auto_tags=["  参加会议  ", "议程讨论", "议程讨论"],
        valid_at="2026-01-31",
        invalid_at="2026-02-01T09:00:00+08:00",
        predicate="attends_meeting",
    )
    for wrapper in wrappers:
        payload = {"type": "object", "title": "Claim", wrapper: payload}
    metadata, predicate = await run_metadata(payload)
    assert metadata.modality == "planned" and metadata.asserted_by == "甲"
    assert metadata.auto_tags == ["参加会议", "议程讨论"]
    assert metadata.valid_at_ts == REFERENCE_TS - 32 * 3600000
    assert metadata.invalid_at_ts == REFERENCE_TS + 3600000
    assert predicate == "attends_meeting"
    assert metadata.valid_for_auto_verify and not metadata.diagnostics


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("payload", "diagnostic"),
    [
        (
            {"properties": {"attributes": {"properties": _metadata("claim-1")}}},
            "invalid_metadata_envelope",
        ),
        (
            {"attributes": [], "properties": _metadata("claim-1")},
            "invalid_metadata_envelope",
        ),
        (
            _metadata("foreign-id", modality="denied", auto_tags=["未经证实"]),
            "invalid_claim_id",
        ),
        (_metadata(7), "invalid_claim_id"),
        (_metadata("claim-1", valid_at="invalid"), "invalid_valid_at"),
        (
            _metadata("claim-1", valid_at="2026-02-01T12:00:00+08:99"),
            "invalid_valid_at",
        ),
        (_metadata("claim-1", invalid_at="2026-02-31T00:00:00Z"), "invalid_invalid_at"),
        (
            _metadata("claim-1", valid_at="2026-03-01", invalid_at="2026-02-05"),
            "invalid_interval",
        ),
        (_metadata("claim-1", modality=[]), "invalid_modality"),
        (_metadata("claim-1", auto_tags=["English only"]), "invalid_auto_tags"),
        (
            _metadata("claim-1", auto_tags=["地点", "人物", "时间", "事件"]),
            "invalid_auto_tags",
        ),
        (_metadata("claim-1", auto_tags=["参\u200b会"]), "invalid_auto_tags"),
        (_metadata("claim-1", asserted_by=42), "invalid_asserted_by"),
        ({"claim_id": "claim-1"}, "missing_valid_at"),
    ],
)
async def test_metadata_rejects_invalid_fields_without_a_broken_interval(
    run_metadata, payload, diagnostic
):
    metadata, _ = await run_metadata(payload)
    if diagnostic in {"invalid_auto_tags", "invalid_asserted_by"}:
        assert metadata.valid_for_auto_verify
        assert diagnostic in metadata.advisory_diagnostics
    else:
        assert not metadata.valid_for_auto_verify
        assert diagnostic in metadata.blocking_diagnostics
    assert metadata.invalid_at_ts is None
    if diagnostic in {"invalid_claim_id", "invalid_metadata_envelope"}:
        assert metadata.modality == "stated"
        assert metadata.auto_tags == []


@pytest.mark.asyncio
async def test_metadata_rejects_reversed_signature(run_metadata):
    metadata, _ = await run_metadata(
        _metadata("claim-1"),
        source_type="Event",
        target_type="Person",
        resolve=True,
    )
    assert not metadata.valid_for_auto_verify
    assert metadata.diagnostics == ["invalid_endpoint_signature"]


@pytest.mark.asyncio
async def test_metadata_case_local_time_is_advisory(run_metadata):
    metadata, _ = await run_metadata(
        _metadata("claim-1", valid_at="2026-02-01T12:00:00")
    )
    assert metadata.valid_at_ts == REFERENCE_TS + 4 * 3_600_000
    assert metadata.valid_for_auto_verify
    assert metadata.advisory_diagnostics == ["local_valid_at_interpreted"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("2026-07-01T13:05:22", datetime(2026, 7, 1, 17, 5, 22, tzinfo=UTC)),
        ("2026-01-01 13:05", datetime(2026, 1, 1, 18, 5, tzinfo=UTC)),
    ],
)
async def test_metadata_local_times_follow_daylight_saving(
    run_metadata, value, expected
):
    metadata, _ = await run_metadata(
        _metadata("claim-1", valid_at=value), case_timezone="America/New_York"
    )
    assert metadata.valid_at_ts == int(expected.timestamp() * 1000)
    assert metadata.valid_for_auto_verify
    assert metadata.advisory_diagnostics == ["local_valid_at_interpreted"]


@pytest.mark.asyncio
async def test_metadata_rejects_nonexistent_local_time(run_metadata):
    metadata, _ = await run_metadata(
        _metadata("claim-1", valid_at="2026-03-08T02:30"),
        case_timezone="America/New_York",
    )
    assert metadata.valid_at_ts is None
    assert metadata.blocking_diagnostics == ["invalid_valid_at"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("date_text", "start", "end"),
    [
        ("2020", "2020-01-01T00:00:00Z", "2021-01-01T00:00:00Z"),
        ("2020-02", "2020-02-01T00:00:00Z", "2020-03-01T00:00:00Z"),
        ("2020-02-29", "2020-02-29T00:00:00Z", "2020-03-01T00:00:00Z"),
    ],
)
async def test_metadata_converts_source_period_to_half_open_interval(
    run_metadata, date_text, start, end
):
    metadata, _ = await run_metadata(
        _metadata("claim-1", valid_at=date_text, invalid_at=date_text),
        case_timezone="UTC",
    )
    assert metadata.valid_at_ts == int(datetime.fromisoformat(start).timestamp() * 1000)
    assert metadata.invalid_at_ts == int(datetime.fromisoformat(end).timestamp() * 1000)
    assert metadata.inferred_start_ts is None
    assert metadata.valid_for_auto_verify


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("basis", "end"),
    [
        ("effective_from", "2020-02-01T00:00:00Z"),
        ("through", "2020-03-01T00:00:00Z"),
        (None, "2020-03-01T00:00:00Z"),
        ("unknown", None),
    ],
)
async def test_metadata_converts_end_basis(run_metadata, basis, end):
    metadata, _ = await run_metadata(
        _metadata("claim-1", valid_at="2020-01", invalid_at="2020-02", end_basis=basis),
        case_timezone="UTC",
    )
    assert metadata.invalid_at_ts == (
        int(datetime.fromisoformat(end).timestamp() * 1000) if end else None
    )
    assert metadata.blocking_diagnostics == ([] if end else ["invalid_end_basis"])


@pytest.mark.asyncio
async def test_metadata_relative_before_anchor_discards_model_supplied_anchor_interval(
    run_metadata,
):
    claim, _ = await run_metadata(
        _metadata(
            "claim-1", valid_at="1993", invalid_at="1993", relative_before_anchor=True
        ),
        resolve=True,
    )
    assert claim.valid_at_ts is None and claim.invalid_at_ts is None
    assert claim.valid_at_inferred
    assert claim.display_valid_at_ts == claim.inferred_start_ts == REFERENCE_TS
    assert not claim.valid_for_auto_verify
    assert claim.diagnostics == ["relative_before_anchor"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("value", "start", "end"),
    [
        ("2020", "2020-01-01T00:00+08:00", "2021-01-01T00:00+08:00"),
        ("2020-02", "2020-02-01T00:00+08:00", "2020-03-01T00:00+08:00"),
        ("2020-02-29", "2020-02-29T00:00+08:00", "2020-03-01T00:00+08:00"),
        ("2020-03-01T00:00+08:00", "2020-02-29T00:00+08:00", "2020-03-01T00:00+08:00"),
        ("2026-02-01T08:00:00+08:00", "2026-02-01T00:00+08:00", "2026-02-01T00:00Z"),
    ],
)
async def test_retrospective_end_only_claim_keeps_end_and_infers_period_start(
    run_metadata, value, start, end
):
    claim, _ = await run_metadata(_metadata("claim-1", invalid_at=value), resolve=True)
    assert claim.valid_at_ts is None and claim.valid_at_inferred
    assert (
        claim.display_valid_at_ts
        == claim.inferred_start_ts
        == int(datetime.fromisoformat(start).timestamp() * 1000)
    )
    assert claim.invalid_at_ts == int(datetime.fromisoformat(end).timestamp() * 1000)
    assert claim.valid_for_auto_verify
    assert claim.diagnostics == []


@pytest.mark.asyncio
async def test_metadata_drops_only_bad_tags_and_normalizes_edge_name(run_metadata):
    metadata, predicate = await run_metadata(
        _metadata("claim-1", auto_tags=["AI", "会议", "参与讨论"], asserted_by=""),
        relation="ATTENDED",
    )
    assert metadata.valid_for_auto_verify
    assert metadata.auto_tags == ["会议", "参与讨论"]
    assert metadata.asserted_by is None
    assert predicate == "related_to"
    assert set(metadata.advisory_diagnostics) == {
        "invalid_relation_type",
        "invalid_auto_tags",
        "invalid_asserted_by",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("name", [" 甲 ", "\u3000甲\u3000", " \n甲\n "])
async def test_stock_resolver_reuses_embedding_for_padded_name(name):
    def respond(request):
        if request["messages"][0]["content"].startswith(
            "You are an expert fact extractor"
        ):
            return {"edges": []}
        return {
            "extracted_entities": [
                {"name": value, "entity_type_id": 1}
                for value in (name, name, "甲", " ")
            ]
        }

    embedder = ScriptedEmbedder({"甲": [1.0]})
    extractor = GraphExtractor(
        entity_reader=Neo4jScopedEntityReader(_neo4j_double([])),
        llm_client=_scripted_client(respond),
        embedder=embedder,
    )
    raw = await _extract_scripted_raw(extractor)
    assert [node.name for node in raw.nodes] == [name]
    batches = list(embedder.batches)
    result = await extractor.resolve(raw, group_id=GROUP)
    assert [(entity.name, entity.name_embedding) for entity in result.entities] == [
        (name, [1.0])
    ]
    assert embedder.batches == batches


@pytest.mark.asyncio
async def test_raw_can_be_resolved_again_after_a_member_is_deleted():
    stored = [_record("durable", "甲", "Event", None)]
    reader = SimpleNamespace(
        read_entities=AsyncMock(
            side_effect=Neo4jScopedEntityReader(_neo4j_double(stored)).read_entities
        )
    )
    extractor = _metadata_extractor(
        lambda batch: {"claims": [_metadata(c["claim_id"]) for c in batch["claims"]]},
        reader=reader,
    )
    raw = await _extract_scripted_raw(extractor)
    reader.read_entities.assert_not_awaited()
    assert raw.claims[0].metadata.valid_for_auto_verify

    first = await extractor.resolve(raw, group_id=GROUP)
    assert [node.uuid for node in first.entities if not node.is_new] == ["durable"]
    assert first.claims[0].raw_from_entity == "durable"
    assert not first.claims[0].valid_for_auto_verify
    assert first.claims[0].diagnostics == ["invalid_endpoint_signature"]

    stored.clear()
    second = await extractor.resolve(raw, group_id=GROUP)
    assert all(node.is_new for node in second.entities)
    assert second.claims[0].raw_from_entity == raw.claims[0].source_node_uuid
    assert second.claims[0].valid_for_auto_verify
    assert second.episode_uuid == first.episode_uuid == raw.episode_uuid
    with pytest.raises(ValueError, match="must share a group_id"):
        await extractor.resolve(raw, group_id="foreign__case")


@pytest.mark.asyncio
async def test_metadata_batches_preserve_valid_claims_when_a_row_is_malformed():
    received = []

    def respond(batch):
        claims = batch["claims"]
        received.append(len(claims))
        results = [
            _metadata(claim["claim_id"], modality="suspected") for claim in claims
        ]
        if len(results) == 8:
            results[1] = {"properties": {"attributes": {"properties": results[1]}}}
            results.append(_metadata("foreign"))
        return {
            "type": "object",
            "attributes": {
                "title": "Claims",
                "properties": {"claims": list(reversed(results))},
            },
        }

    extractor = _metadata_extractor(
        respond, statements=[f"甲参与会议{n}。" for n in range(9)]
    )
    raw = await _extract_scripted_raw(extractor)
    assert received == [8, 1]
    assert len(raw.claims) == 9
    assert [
        n
        for n, claim in enumerate(raw.claims)
        if not claim.metadata.valid_for_auto_verify
    ] == [1]
    bad = raw.claims[1].metadata
    assert bad.blocking_diagnostics == ["invalid_metadata_envelope"]
    assert all(
        claim.metadata.modality == "suspected"
        for n, claim in enumerate(raw.claims)
        if n != 1
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("response", ['{"claims":', {"claims": {}}, {"other": []}])
async def test_invalid_metadata_envelope_reaches_the_intake_retry(response):
    with pytest.raises(MetadataEnvelopeError, match="invalid_metadata_envelope"):
        await _extract_scripted_raw(_metadata_extractor(lambda _: response))


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [RateLimitError("limited"), TimeoutError("timeout")])
async def test_metadata_provider_errors_reach_intake(error):
    def respond(_):
        raise error

    with pytest.raises(type(error)) as failure:
        await _extract_scripted_raw(_metadata_extractor(respond))
    assert failure.value is error


@pytest.mark.asyncio
async def test_blank_metadata_response_is_a_provider_failure():
    with pytest.raises(EmptyResponseError):
        await _extract_scripted_raw(_metadata_extractor(lambda _: "  "))


@pytest.mark.asyncio
async def test_stock_resolver_rebuilds_missing_checkpoint_name_embedding():
    extractor = _metadata_extractor(
        lambda batch: {"claims": [_metadata(batch["claims"][0]["claim_id"])]},
        reader=Neo4jScopedEntityReader(_neo4j_double([])),
    )
    raw = await _extract_scripted_raw(extractor)
    raw.nodes[0].name_embedding = None
    resolved = await extractor.resolve(raw, group_id=GROUP)
    assert len(resolved.claims) == 1
    assert all(node.name_embedding == [0.0] for node in resolved.entities)
