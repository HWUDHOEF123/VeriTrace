"""Staged F1–F3 extraction data without Graphiti runtime types."""

from dataclasses import dataclass
from typing import Any

from pydantic import AwareDatetime, BaseModel, Field

from app.v2_schemas import Modality, ThinkingLevel


class MetadataEnvelopeError(ValueError):
    """The claim metadata response did not contain a usable batch envelope."""


@dataclass(slots=True)
class ExtractedEntityDraft:
    uuid: str
    name: str
    entity_type: str
    labels: tuple[str, ...]
    summary: str
    name_embedding: list[float] | None
    attributes: dict[str, Any]
    is_new: bool
    resolved_from_uuids: tuple[str, ...]


class ExtractedClaimMetadata(BaseModel):
    claim_id: str
    modality: Modality
    asserted_by: str | None
    auto_tags: list[str]
    valid_at_ts: int | None
    invalid_at_ts: int | None
    inferred_start_ts: int | None
    blocking_diagnostics: list[str] = Field(default_factory=list)
    advisory_diagnostics: list[str] = Field(default_factory=list)

    @property
    def diagnostics(self) -> list[str]:
        return self.blocking_diagnostics + self.advisory_diagnostics

    @property
    def valid_for_auto_verify(self) -> bool:
        return not self.blocking_diagnostics


class RawEntity(BaseModel):
    uuid: str
    name: str
    labels: list[str]
    name_embedding: list[float] | None


class RawClaim(BaseModel):
    source_node_uuid: str
    target_node_uuid: str
    relation_type: str
    predicate: str
    statement: str
    metadata: ExtractedClaimMetadata
    embedding: list[float]


class RawExtraction(BaseModel):
    """Graph-independent checkpoint for a single chunk [07]."""

    group_id: str
    episode_uuid: str
    episode_name: str
    content: str
    reference_time: AwareDatetime
    created_at: AwareDatetime
    thinking_level: ThinkingLevel
    nodes: list[RawEntity]
    materialized_nodes: list[RawEntity]
    claims: list[RawClaim]
    sentence_spans: list[tuple[int, int]]
    sentence_embeddings: list[list[float]]


@dataclass(slots=True)
class ExtractedClaimDraft:
    claim_id: str
    raw_from_entity: str
    raw_to_entity: str
    relation_type: str
    predicate: str
    statement: str
    modality: Modality
    asserted_by: str | None
    auto_tags: list[str]
    valid_at_ts: int | None
    valid_at_inferred: bool
    display_valid_at_ts: int
    invalid_at_ts: int | None
    diagnostics: list[str]
    valid_for_auto_verify: bool
    # The projection consumes this per-excerpt fallback only when no start was stated [05].
    inferred_start_ts: int | None = None


@dataclass(slots=True)
class ExtractionResult:
    episode_uuid: str
    episode_name: str
    group_id: str
    entities: list[ExtractedEntityDraft]
    uuid_map: dict[str, str]
    claims: list[ExtractedClaimDraft]
    mentioned_entity_uuids: list[str]
    diagnostics: list[str]
