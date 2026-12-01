"""Version-locked, read-only Graphiti extraction for F1–F3."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Collection, Iterable, Sequence
from dataclasses import replace
from datetime import UTC, datetime, tzinfo
from importlib.metadata import version
from typing import Any, Protocol

from neo4j import AsyncDriver

from app.config import get_settings
from app.graph.claim_metadata import (
    _METADATA_BATCH_SIZE,
    _ClaimMetadataBatchResponse,
    _parse_claim_metadata_batch,
)
from app.graph.extractor_types import (
    ExtractedClaimDraft,
    ExtractedClaimMetadata,
    ExtractedEntityDraft,
    ExtractionResult,
    RawClaim,
    RawEntity,
    RawExtraction,
)
from app.graph.ontology import (
    CORE_EDGE_TYPE_MAP,
    CORE_EDGE_TYPES,
    CORE_ENTITY_TYPES,
    MAX_AUTO_TAG_LENGTH,
    MAX_AUTO_TAGS,
    VALID_MODALITIES,
    canonicalize_relation_name,
)
from app.graph.time_bounds import epoch_ms, parse_case_timezone
from app.intake.text import sentence_spans
from app.providers import MAX_EMBEDDING_BATCH_SIZE
from app.templates import GENERAL_TEMPLATE_ID, get_template
from app.v2_schemas import ThinkingLevel

get_settings()
if version("graphiti-core") != "0.31.2":
    raise RuntimeError("GraphExtractor requires graphiti-core==0.31.2")

from graphiti_core.cross_encoder.client import CrossEncoderClient
from graphiti_core.driver.driver import GraphDriver, GraphProvider
from graphiti_core.edges import EntityEdge
from graphiti_core.embedder.client import EmbedderClient
from graphiti_core.embedder.openai import OpenAIEmbedder, OpenAIEmbedderConfig
from graphiti_core.graphiti_types import GraphitiClients
from graphiti_core.helpers import semaphore_gather
from graphiti_core.llm_client.client import LLMClient
from graphiti_core.llm_client.config import (
    DEFAULT_MAX_TOKENS,
    LLMConfig,
    ModelSize,
)
from graphiti_core.llm_client.errors import EmptyResponseError, RateLimitError
from graphiti_core.llm_client.openai_generic_client import (
    OpenAIGenericClient,
)
from graphiti_core.nodes import (
    EntityNode,
    EpisodeType,
    EpisodicNode,
    get_entity_node_from_record,
)
from graphiti_core.prompts.models import Message
from graphiti_core.search.search_filters import SearchFilters
from graphiti_core.search.search_utils import calculate_cosine_similarity
from graphiti_core.tracer import NoOpTracer
from graphiti_core.utils.bulk_utils import resolve_edge_pointers
from graphiti_core.utils.maintenance.edge_operations import extract_edges
from graphiti_core.utils.maintenance.node_operations import (
    extract_attributes_from_nodes,
    extract_nodes,
    resolve_extracted_nodes,
)

__all__ = [
    "DEFAULT_MAX_TOKENS",
    "VALID_MODALITIES",
    "CrossEncoderClient",
    "EmptyResponseError",
    "GraphExtractor",
    "LLMConfig",
    "Message",
    "ModelSize",
    "Neo4jScopedEntityReader",
    "OpenAIEmbedder",
    "OpenAIEmbedderConfig",
    "OpenAIGenericClient",
    "RateLimitError",
    "RawExtraction",
]

CLAIM_METADATA_PROMPT_VERSION = "2"


def _require_aware(value: datetime) -> None:
    if value.utcoffset() is None:
        raise ValueError("A timezone offset is required")


def _require_group_id(group_id: str) -> None:
    if not isinstance(group_id, str) or not group_id.strip():
        raise ValueError("group_id must be a nonblank string")


class ScopedEntityReadPort(Protocol):
    """Read Graphiti-compatible member records in a single case.

    With names, return exact-name matches. With None, return embedding candidates.
    Both reads return original members, including manual and merged entities.
    """

    async def read_entities(
        self, *, group_id: str, names: Sequence[str] | None
    ) -> list[dict[str, Any]]: ...


class Neo4jScopedEntityReader:
    """Neo4j implementation of the extractor's fixed, parameterized read."""

    def __init__(self, driver: AsyncDriver) -> None:
        self._driver = driver

    async def read_entities(
        self, *, group_id: str, names: Sequence[str] | None
    ) -> list[dict[str, Any]]:
        _require_group_id(group_id)
        records, _, _ = await self._driver.execute_query(
            """
            MATCH (n:Entity {group_id: $group_id})
            WHERE ($names IS NULL AND n.name_embedding IS NOT NULL) OR n.name IN $names
            RETURN n.uuid AS uuid, n.name AS name, n.group_id AS group_id,
                   n.created_at AS created_at, n.summary AS summary,
                   n.name_embedding AS name_embedding, labels(n) AS labels,
                   properties(n) AS attributes
            ORDER BY n.uuid
            """,
            group_id=group_id,
            names=list(names) if names is not None else None,
            routing_="r",
        )
        return [dict(record) for record in records]


class _ReadOnlyGraphitiDriver(GraphDriver):
    """Only the two resolver reads in Graphiti 0.31.2 are exposed."""

    provider = GraphProvider.NEO4J

    def __init__(self, port: ScopedEntityReadPort | None, group_id: str) -> None:
        _require_group_id(group_id)
        self.port = port
        self.group_id = group_id
        self.graph_operations_interface = self
        self.search_interface = self
        self.persisted_uuids: set[str] = set()
        self._embedding_records: list[dict[str, Any]] | None = None
        self._embedding_lock = asyncio.Lock()

    async def execute_query(self, cypher_query_: str, **kwargs: Any) -> Any:
        raise RuntimeError("GraphExtractor forbids arbitrary Cypher")

    def session(self, database: str | None = None) -> Any:
        raise RuntimeError("GraphExtractor forbids database sessions")

    async def delete_all_indexes(self) -> None:
        raise RuntimeError("GraphExtractor forbids index writes")

    async def build_indices_and_constraints(
        self, delete_existing: bool = False
    ) -> None:
        raise RuntimeError("GraphExtractor forbids index writes")

    async def close(self) -> None:
        pass

    async def _read(
        self, group_ids: Sequence[str] | None, names: Sequence[str] | None
    ) -> list[dict[str, Any]]:
        if not group_ids or set(group_ids) != {self.group_id}:
            raise RuntimeError("GraphExtractor entity read must use its bound group_id")
        if self.port is None:
            raise RuntimeError("Graph-independent extraction forbids entity reads")
        records = await self.port.read_entities(group_id=self.group_id, names=names)
        if any(record.get("group_id") != self.group_id for record in records):
            raise RuntimeError("GraphExtractor entity read returned a foreign group_id")
        self.persisted_uuids.update(record["uuid"] for record in records)
        return records

    def _node(self, record: dict[str, Any]) -> EntityNode:
        # Graphiti's record decoder removes built-in properties in place.
        return get_entity_node_from_record(
            {
                **record,
                "attributes": dict(record["attributes"]),
                "labels": list(record["labels"]),
            },
            self.provider,
        )

    async def node_get_by_names(
        self,
        node_cls: type[EntityNode],
        driver: GraphDriver,
        names: list[str],
        group_ids: list[str],
    ) -> list[EntityNode]:
        return [self._node(record) for record in await self._read(group_ids, names)]

    async def node_similarity_search(
        self,
        driver: GraphDriver,
        search_vector: list[float],
        search_filter: SearchFilters,
        group_ids: list[str] | None,
        limit: int,
        min_score: float,
    ) -> list[EntityNode]:
        if (
            not group_ids
            or set(group_ids) != {self.group_id}
            or search_filter != SearchFilters()
        ):
            raise RuntimeError("Unsupported GraphExtractor similarity read")
        if not any(search_vector):
            return []

        async with self._embedding_lock:
            if self._embedding_records is None:
                self._embedding_records = await self._read(group_ids, None)

        ranked: list[tuple[float, dict[str, Any]]] = []
        for record in self._embedding_records:
            embedding = record.get("name_embedding")
            if (
                not embedding
                or len(embedding) != len(search_vector)
                or not any(embedding)
            ):
                continue
            # Graphiti's Neo4j threshold uses cosine mapped to [0, 1].
            score = (1 + calculate_cosine_similarity(search_vector, embedding)) / 2
            if score > min_score:
                ranked.append((score, record))
        ranked.sort(key=lambda item: (-item[0], item[1]["uuid"]))
        return [self._node(record) for _, record in ranked[:limit]]


def _entity_type(labels: Sequence[str]) -> str:
    return next((label for label in CORE_ENTITY_TYPES if label in labels), "Concept")


def _name_query(name: str) -> str:
    # Graphiti can pass padded names to the memoized embedder.
    return name.replace("\n", " ").strip()


class _MemoNameEmbedder(EmbedderClient):
    def __init__(self, embeddings: dict[str, list[float]]) -> None:
        self._embeddings = embeddings

    async def create(
        self, input_data: str | list[str] | Iterable[int] | Iterable[Iterable[int]]
    ) -> list[float]:
        if isinstance(input_data, list) and len(input_data) == 1:
            input_data = input_data[0]
        if not isinstance(input_data, str):
            raise TypeError("Resolver embeddings require a single entity name")
        return (await self.create_batch([input_data]))[0]

    async def create_batch(self, input_data_list: list[str]) -> list[list[float]]:
        vectors = []
        for text in input_data_list:
            name = _name_query(text)
            vector = self._embeddings.get(name)
            if vector is None:
                raise ValueError("Resolver requires a precomputed name embedding")
            vectors.append(vector)
        return vectors


def _episode(
    *, group_id: str, name: str, content: str, reference_time: datetime
) -> EpisodicNode:
    return EpisodicNode(
        group_id=group_id,
        name=name,
        content=content,
        valid_at=reference_time,
        created_at=datetime.now(UTC),
        source=EpisodeType.text,
        source_description="VeriTrace source chunk",
    )


class GraphExtractor:
    """Extract and resolve staged drafts using stock Graphiti primitives."""

    def __init__(
        self,
        *,
        entity_reader: ScopedEntityReadPort | None = None,
        llm_client: LLMClient,
        embedder: EmbedderClient,
    ) -> None:
        self._entity_reader = entity_reader
        self._llm_client = llm_client
        self._embedder = embedder

    def _clients(
        self, driver: _ReadOnlyGraphitiDriver, *, embedder: EmbedderClient | None = None
    ) -> GraphitiClients:
        from app.graph.llm_client import StubCrossEncoder

        return GraphitiClients(
            driver=driver,
            llm_client=self._llm_client,
            embedder=self._embedder if embedder is None else embedder,
            cross_encoder=StubCrossEncoder(),
            tracer=NoOpTracer(),
        )

    async def extract_raw(
        self,
        *,
        group_id: str,
        source_id: str,
        chunk_index: int,
        content: str,
        reference_time: datetime,
        case_timezone: str = "UTC",
        case_brief: str = "",
        known_aliases: Sequence[tuple[str, Sequence[str]]] = (),
        thinking_level: ThinkingLevel = "off",
    ) -> RawExtraction:
        """Stage prompt output and embeddings without access to the case graph [07]."""
        from app.graph.llm_client import (
            INTELGRAPH_LANGUAGE_INSTRUCTION,
            use_thinking_level,
        )

        clients = self._clients(_ReadOnlyGraphitiDriver(None, group_id))
        _require_aware(reference_time)
        case_tz = parse_case_timezone(case_timezone)
        episode = _episode(
            group_id=group_id,
            name=f"{source_id}:{chunk_index}",
            content=content,
            reference_time=reference_time,
        )
        instructions = (
            f"{get_template(GENERAL_TEMPLATE_ID).extraction_instructions}\n"
            f"{INTELGRAPH_LANGUAGE_INSTRUCTION}\n"
            f"Use the case time zone ({case_tz}) for local time expressions. "
            "Choose relation categories from the ontology, using RELATED_TO as the fallback. "
            "Use the case brief and known aliases for context only. Preserve verbatim "
            "member names; never replace a member with its merged root.\n"
            f"Case brief: {case_brief}\nKnown aliases: {json.dumps(known_aliases, ensure_ascii=False)}"
        )
        with use_thinking_level(thinking_level):
            nodes, _ = await extract_nodes(
                clients,
                episode,
                [],
                CORE_ENTITY_TYPES,
                custom_extraction_instructions=instructions,
            )
            nodes = [node for node in nodes if _name_query(node.name)]
            original_count = len(nodes)
            edges, materialized = await extract_edges(
                clients,
                episode,
                nodes.copy(),
                [],
                CORE_EDGE_TYPE_MAP,
                group_id=group_id,
                edge_types=CORE_EDGE_TYPES,
                custom_extraction_instructions=instructions,
            )
            nodes.extend(node for node in materialized if _name_query(node.name))
            nodes_by_id = {node.uuid: node for node in nodes}
            edges = [
                edge
                for edge in edges
                if edge.source_node_uuid in nodes_by_id
                and edge.target_node_uuid in nodes_by_id
            ]
            categories = {
                edge.uuid: canonicalize_relation_name(edge.name, CORE_EDGE_TYPES)
                for edge in edges
            }
            metadata = []
            for first in range(0, len(edges), _METADATA_BATCH_SIZE):
                metadata.extend(
                    await self._claim_metadata_batch(
                        episode,
                        edges[first : first + _METADATA_BATCH_SIZE],
                        nodes_by_id,
                        categories,
                        case_tz,
                    )
                )

        names = list(
            dict.fromkeys(filter(None, (_name_query(node.name) for node in nodes)))
        )
        name_embeddings = dict(zip(names, await self._embed(names), strict=True))
        raw_nodes = [
            RawEntity(
                uuid=node.uuid,
                name=node.name,
                labels=node.labels,
                name_embedding=name_embeddings.get(_name_query(node.name)),
            )
            for node in nodes
        ]
        spans = sentence_spans(content)
        claim_vectors = await self._embed([edge.fact for edge in edges])
        sentence_vectors = await self._embed(
            [content[start:end] for start, end in spans]
        )
        return RawExtraction(
            group_id=group_id,
            episode_uuid=episode.uuid,
            episode_name=episode.name,
            content=content,
            reference_time=reference_time,
            created_at=episode.created_at,
            thinking_level=thinking_level,
            nodes=raw_nodes[:original_count],
            materialized_nodes=raw_nodes[original_count:],
            claims=[
                RawClaim(
                    source_node_uuid=edge.source_node_uuid,
                    target_node_uuid=edge.target_node_uuid,
                    relation_type=categories[edge.uuid],
                    predicate=predicate,
                    statement=edge.fact,
                    metadata=parsed,
                    embedding=vector,
                )
                for edge, (parsed, predicate), vector in zip(
                    edges, metadata, claim_vectors, strict=True
                )
            ],
            sentence_spans=spans,
            sentence_embeddings=sentence_vectors,
        )

    async def _embed(self, texts: list[str]) -> list[list[float]]:
        vectors = []
        for first in range(0, len(texts), MAX_EMBEDDING_BATCH_SIZE):
            batch = texts[first : first + MAX_EMBEDDING_BATCH_SIZE]
            try:
                result = await self._embedder.create_batch(batch)
            except NotImplementedError:
                result = await semaphore_gather(
                    *(self._embedder.create(input_data=[text]) for text in batch)
                )
            if not result:
                raise EmptyResponseError("Embedding provider returned no vectors")
            if len(result) != len(batch):
                raise ValueError("Embedder must return one vector per input")
            vectors.extend(result)
        return vectors

    async def _claim_metadata_batch(
        self,
        episode: EpisodicNode,
        edges: list[EntityEdge],
        nodes: dict[str, EntityNode],
        categories: dict[str, str],
        case_tz: tzinfo,
    ) -> list[tuple[ExtractedClaimMetadata, str]]:
        try:
            response = await self._llm_client.generate_response(
                [
                    Message(
                        role="system",
                        content=(
                            "Extract metadata only for the provided claims, using the source as evidence. "
                            "Return a flat JSON object with a claims array. Return exactly one flat entry "
                            "per input claim_id and copy the ID verbatim. "
                            "Use explicit modality with precedence denied > suspected > planned > stated. "
                            "denied: explicitly negates, refutes, or rules out the qualified claim. "
                            "suspected: uncertainty, speculation or suspicion (据传、涉嫌、疑似、可能), "
                            "including uncertain plans. Attribution alone does not imply uncertainty. "
                            "planned: an unhedged intention, proposal or action scheduled for the future. "
                            "stated: an affirmative assertion of a current or past state or an action "
                            "already completed or in effect. "
                            "For example, 合同载明甲拟于下月交付 is planned; 日志排除甲启动进程 is denied; "
                            "按来源时间区分已生效和未来安排：任命今日生效、措施已开始执行 are stated; "
                            "任命拟于下月生效 is planned. 证人称甲可能拟转交文件 is suspected. "
                            "Return asserted_by as null when there is no attributed speaker. "
                            f"Return at most {MAX_AUTO_TAGS} distinct Simplified Chinese tags of at most "
                            f"{MAX_AUTO_TAG_LENGTH} characters, grounded in each claim, or []. "
                            "Preserve the source's time granularity in ISO: YYYY, YYYY-MM, YYYY-MM-DD, "
                            "or YYYY-MM-DDTHH:MM for times. Keep seconds and offsets if stated. "
                            "Leave the offset absent for local times without a stated offset. "
                            "Never add finer precision or infer a missing bound. "
                            "Always include both valid_at and invalid_at. Use null for unsupported dates. "
                            "For a sourced end, use end_basis=effective_from if the old state stops as of "
                            "that date, or end_basis=through if it lasts through the named period. "
                            "A clock time is exact under either basis. Otherwise use end_basis=null. "
                            "Set relative_before_anchor=true and both bounds to null if the source only "
                            "places a claim before a coarse anchor and gives no start or exact end, "
                            "for example, 某人在1993年创立机构前曾在另一机构工作. Otherwise use false. "
                            "Resolve relative expressions using the reference time in the case time zone. "
                            "For plans use the assertion time, never the scheduled occurrence time. "
                            "An end must reflect a sourced change, never a soft deadline. "
                            "Give a specific English snake_case predicate where the source supports it."
                        ),
                    ),
                    Message(
                        role="user",
                        content=json.dumps(
                            {
                                "claims": [
                                    {
                                        "claim_id": edge.uuid,
                                        "from": nodes[edge.source_node_uuid].name,
                                        "from_type": _entity_type(
                                            nodes[edge.source_node_uuid].labels
                                        ),
                                        "to": nodes[edge.target_node_uuid].name,
                                        "to_type": _entity_type(
                                            nodes[edge.target_node_uuid].labels
                                        ),
                                        "relation_type": categories[edge.uuid],
                                        "statement": edge.fact,
                                    }
                                    for edge in edges
                                ],
                                "reference_time": episode.valid_at.astimezone(
                                    case_tz
                                ).isoformat(),
                                "case_timezone": str(case_tz),
                                "source": episode.content,
                                "response_schema": _ClaimMetadataBatchResponse.model_json_schema(),
                            },
                            ensure_ascii=False,
                        ),
                    ),
                ],
                group_id=episode.group_id,
                prompt_name="veritrace.extract_claim_metadata",
            )
        except json.JSONDecodeError:
            response = None

        return _parse_claim_metadata_batch(
            response,
            [(edge.uuid, edge.name) for edge in edges],
            categories,
            case_tz,
            epoch_ms(episode.valid_at),
        )

    async def resolve(self, raw: RawExtraction, *, group_id: str) -> ExtractionResult:
        """Re-resolve raw member IDs against the graph at this chunk's turn [07]."""
        from app.graph.llm_client import use_thinking_level

        _require_group_id(group_id)
        if raw.group_id != group_id:
            raise ValueError("Raw extraction and resolution must share a group_id")
        if self._entity_reader is None:
            raise RuntimeError("Graph resolution requires a scoped entity reader")
        raw_entities = (*raw.nodes, *raw.materialized_nodes)
        name_embeddings = {
            _name_query(node.name): node.name_embedding
            for node in raw_entities
            if node.name_embedding is not None
        }
        # Older checkpoints can lack a vector for an otherwise valid name.
        missing_names = list(
            dict.fromkeys(
                name
                for node in raw_entities
                if (name := _name_query(node.name)) and name not in name_embeddings
            )
        )
        name_embeddings.update(
            zip(missing_names, await self._embed(missing_names), strict=True)
        )
        driver = _ReadOnlyGraphitiDriver(self._entity_reader, group_id)
        clients = self._clients(driver, embedder=_MemoNameEmbedder(name_embeddings))
        episode = _episode(
            group_id=group_id,
            name=raw.episode_name,
            content=raw.content,
            reference_time=raw.reference_time,
        )
        episode.uuid = raw.episode_uuid
        episode.created_at = raw.created_at

        def nodes_for_resolution(drafts: list[RawEntity]) -> list[EntityNode]:
            return [
                EntityNode(
                    uuid=node.uuid,
                    name=node.name,
                    group_id=group_id,
                    labels=list(node.labels),
                    name_embedding=(
                        node.name_embedding
                        if node.name_embedding is not None
                        else name_embeddings.get(_name_query(node.name))
                    ),
                    created_at=raw.created_at,
                )
                for node in drafts
            ]

        with use_thinking_level(raw.thinking_level):
            resolved, uuid_map, _ = await resolve_extracted_nodes(
                clients, nodes_for_resolution(raw.nodes), episode, [], CORE_ENTITY_TYPES
            )
            if raw.materialized_nodes:
                extra, extra_uuid_map, _ = await resolve_extracted_nodes(
                    clients,
                    nodes_for_resolution(raw.materialized_nodes),
                    episode,
                    [],
                    CORE_ENTITY_TYPES,
                    existing_nodes_override=resolved,
                )
                resolved.extend(extra)
                uuid_map.update(extra_uuid_map)

        resolved_by_id = {node.uuid: node for node in resolved}
        raw_ids_by_member: dict[str, list[str]] = {uuid: [] for uuid in resolved_by_id}
        for raw_uuid, member_uuid in uuid_map.items():
            raw_ids_by_member[member_uuid].append(raw_uuid)
        entities = {
            uuid: ExtractedEntityDraft(
                uuid=uuid,
                name=node.name,
                entity_type=_entity_type(node.labels),
                labels=tuple(node.labels),
                summary=node.summary,
                name_embedding=node.name_embedding,
                attributes=node.attributes,
                is_new=uuid not in driver.persisted_uuids,
                resolved_from_uuids=tuple(raw_ids_by_member[uuid]),
            )
            for uuid, node in resolved_by_id.items()
        }
        edges = resolve_edge_pointers(
            [
                EntityEdge(
                    uuid=claim.metadata.claim_id,
                    group_id=group_id,
                    name=claim.relation_type,
                    fact=claim.statement,
                    source_node_uuid=claim.source_node_uuid,
                    target_node_uuid=claim.target_node_uuid,
                    episodes=[raw.episode_uuid],
                    created_at=raw.created_at,
                )
                for claim in raw.claims
            ],
            uuid_map,
        )
        raw_by_id = {claim.metadata.claim_id: claim for claim in raw.claims}
        claims = []
        for edge in edges:
            claim = raw_by_id[edge.uuid]
            metadata = claim.metadata
            source_type = entities[edge.source_node_uuid].entity_type
            target_type = entities[edge.target_node_uuid].entity_type
            signatures = ((source_type, target_type), ("Entity", "Entity"))
            bad_signature = not any(
                claim.relation_type in CORE_EDGE_TYPE_MAP.get(pair, ())
                for pair in signatures
            )
            diagnostics = metadata.diagnostics
            if bad_signature:
                diagnostics.append("invalid_endpoint_signature")
            display_start = metadata.valid_at_ts
            if display_start is None:
                display_start = metadata.inferred_start_ts
            if display_start is None:
                raise ValueError("Raw claim is missing its inferred start")
            claims.append(
                ExtractedClaimDraft(
                    claim_id=edge.uuid,
                    raw_from_entity=edge.source_node_uuid,
                    raw_to_entity=edge.target_node_uuid,
                    relation_type=claim.relation_type,
                    predicate=claim.predicate,
                    statement=edge.fact,
                    modality=metadata.modality,
                    asserted_by=metadata.asserted_by,
                    auto_tags=list(metadata.auto_tags),
                    valid_at_ts=metadata.valid_at_ts,
                    valid_at_inferred=metadata.valid_at_ts is None,
                    display_valid_at_ts=display_start,
                    invalid_at_ts=metadata.invalid_at_ts,
                    diagnostics=diagnostics,
                    valid_for_auto_verify=metadata.valid_for_auto_verify
                    and not bad_signature,
                    inferred_start_ts=metadata.inferred_start_ts,
                )
            )
        return ExtractionResult(
            episode_uuid=raw.episode_uuid,
            episode_name=raw.episode_name,
            group_id=group_id,
            entities=list(entities.values()),
            uuid_map=uuid_map,
            claims=claims,
            mentioned_entity_uuids=list(entities),
            diagnostics=[
                f"{claim.claim_id}: {diagnostic}"
                for claim in claims
                for diagnostic in claim.diagnostics
            ],
        )

    async def refresh_entity_summaries(
        self,
        extraction: ExtractionResult,
        *,
        reference_time: datetime,
        newly_accepted_claim_ids: Collection[str],
        same_relation_claim_ids: Collection[str] = (),
        refuted_claim_ids: Collection[str] = (),
        deleted_claim_ids: Collection[str] = (),
        thinking_level: ThinkingLevel = "off",
    ) -> list[ExtractedEntityDraft]:
        """Return staged entity drafts with summaries updated from accepted edges only."""
        _require_group_id(extraction.group_id)
        eligible_ids = set(newly_accepted_claim_ids).difference(
            same_relation_claim_ids, refuted_claim_ids, deleted_claim_ids
        )
        accepted = [
            claim for claim in extraction.claims if claim.claim_id in eligible_ids
        ]
        if not accepted:
            return list(extraction.entities)

        _require_aware(reference_time)
        episode = _episode(
            group_id=extraction.group_id,
            name=extraction.episode_name,
            content="\n".join(claim.statement for claim in accepted),
            reference_time=reference_time,
        )
        edges = [
            EntityEdge(
                uuid=claim.claim_id,
                group_id=extraction.group_id,
                name=claim.relation_type,
                fact=claim.statement,
                source_node_uuid=claim.raw_from_entity,
                target_node_uuid=claim.raw_to_entity,
                episodes=[extraction.episode_uuid],
                created_at=episode.created_at,
            )
            for claim in accepted
        ]
        incident_ids = {
            uuid
            for edge in edges
            for uuid in (edge.source_node_uuid, edge.target_node_uuid)
        }
        nodes = [
            EntityNode(
                uuid=entity.uuid,
                name=entity.name,
                group_id=extraction.group_id,
                labels=list(entity.labels),
                summary=entity.summary,
                name_embedding=entity.name_embedding,
                attributes=entity.attributes,
                created_at=episode.created_at,
            )
            for entity in extraction.entities
            if entity.uuid in incident_ids
        ]
        clients = self._clients(
            _ReadOnlyGraphitiDriver(self._entity_reader, extraction.group_id)
        )
        from app.graph.llm_client import use_thinking_level

        with use_thinking_level(thinking_level):
            updated = await extract_attributes_from_nodes(
                clients,
                nodes,
                episode=episode,
                entity_types=CORE_ENTITY_TYPES,
                edges=edges,
            )
        updated_by_id = {node.uuid: node for node in updated}
        return [
            replace(
                entity,
                summary=node.summary,
                attributes=node.attributes,
                name_embedding=node.name_embedding,
            )
            if (node := updated_by_id.get(entity.uuid)) is not None
            else entity
            for entity in extraction.entities
        ]
