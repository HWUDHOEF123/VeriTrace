"""Domain inputs and plans for v2 relation projection and matching."""

from collections.abc import Mapping
from typing import Annotated, Any, Literal

from pydantic import (
    MISSING,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StrictInt,
    StringConstraints,
    TypeAdapter,
)

from app.v2_schemas import VerificationState

OriginKind = Literal["auto", "manual"]
RelationOrigin = Literal["extracted", "manual"]
Modality = Literal["stated", "suspected", "planned", "denied"]
Confidence = Literal["high", "medium", "low"]
PairLabel = Literal["SAME_RELATION", "CONFLICT", "TIMELINE_CHANGE", "DISTINCT"]

ObjectId = Annotated[str, StringConstraints(pattern=r"\S")]
ReliabilityTier = Annotated[
    Literal[1, 2, 3], BeforeValidator(TypeAdapter(StrictInt).validate_python)
]


def review_dedup_key(review: Mapping[str, Any]) -> tuple[Any, ...]:
    if review["kind"] == "conflict":
        return ("conflict", tuple(sorted(review["conflict_relation_ids"])))
    if review["kind"] == "timeline_proposal":
        target = review["target_relation_id"]
        if (trigger := review.get("trigger_relation_id")) is not None:
            return ("timeline", target, "relation", trigger)
        if (
            review.get("trigger_evidence_id") is not None
            or review.get("trigger_kind") == "evidence"
        ):
            return (
                "timeline",
                target,
                "evidence",
                review.get("proposed_invalid_at_ts"),
            )
    raise ValueError("Review kind and roles do not form a deduplication key")


class IndependentExcerpt(BaseModel, frozen=True):
    id: ObjectId
    source_id: ObjectId
    origin_key: str
    source_tier: ReliabilityTier
    modality: Modality
    lineage_id: ObjectId | None = None


class EvidenceRecord(IndependentExcerpt):
    origin_key: ObjectId
    chunk_index: int
    episode_id: ObjectId
    raw_from_entity: ObjectId
    raw_to_entity: ObjectId
    statement: str
    asserted_by: str | None = None
    auto_tags: tuple[str, ...] = ()
    valid_at_ts: StrictInt | None = None
    invalid_at_ts: StrictInt | None = None
    reference_time_ts: StrictInt
    inferred_start_ts: StrictInt | None = None
    located: Literal["auto", "none"]
    eligible_for_rule_1a: bool
    diagnostics: tuple[str, ...] = ()


class RelationStateInput(BaseModel):
    """Stored fallback fields, authored overrides, and the surviving observations.

    The stored end is the initialized or analyst-approved bound. Observation
    ends on existing relations go through the review planner (F4).
    """

    origin: RelationOrigin
    evidence_deleted: bool = False
    statement: str | None = None
    modality: Modality = "stated"
    asserted_by: str | None = None
    tags: tuple[str, ...] = ()
    valid_at_ts: StrictInt | None = None
    display_valid_at_ts: StrictInt | None = None
    invalid_at_ts: StrictInt | None = None
    statement_override: str | None = None
    modality_override: Modality | None = None
    asserted_by_override: str | None | MISSING = MISSING
    tags_override: list[str] | None = None
    valid_at_ts_override: StrictInt | None = None
    invalid_at_ts_override: StrictInt | None | MISSING = MISSING
    verification_state: VerificationState = "unverified"
    verification_origin: OriginKind = "auto"
    confidence: Confidence | None = None
    confidence_origin: OriginKind = "auto"
    evidences: tuple[EvidenceRecord, ...] = ()
    has_material_open_conflict: bool = False


class ProjectedRelationFields(BaseModel):
    statement: str | None
    modality: Modality
    asserted_by: str | None
    tags: list[str]
    valid_at_ts: int | None
    valid_at_inferred: bool
    display_valid_at_ts: int
    invalid_at_ts: int | None
    verification_state: VerificationState
    verification_origin: OriginKind
    confidence: Confidence | None
    confidence_origin: OriginKind
    evidence_count: int
    independent_origin_count: int
    best_source_tier: ReliabilityTier | None


class IncomingClaim(BaseModel, frozen=True):
    """The claim ID is reserved as the relation ID if this claim creates one."""

    id: ObjectId
    raw_from_entity: ObjectId
    raw_to_entity: ObjectId
    relation_type: str | None = None
    predicate: str
    statement: str
    modality: Modality
    asserted_by: str | None = None
    valid_at_ts: StrictInt | None = None
    display_valid_at_ts: StrictInt | None = None
    invalid_at_ts: StrictInt | None = None
    source_tier: ReliabilityTier | None = None
    supporting_excerpt: str | None = Field(default=None, exclude_if=lambda v: v is None)
    source_reference_time_ts: StrictInt | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    effective_confidence: Confidence | None = Field(default=None, exclude=True)
    case_timezone: str = Field(default="UTC", exclude=True)


class CandidateRelation(BaseModel, frozen=True):
    id: ObjectId
    version: StrictInt
    raw_from_entity: ObjectId
    raw_to_entity: ObjectId
    relation_type: str | None = None
    predicate: str
    statement: str | None
    base_statement: str | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    modality: Modality
    asserted_by: str | None = None
    valid_at_ts: StrictInt | None = None
    display_valid_at_ts: StrictInt
    invalid_at_ts: StrictInt | None = None
    verification_state: VerificationState = "unverified"
    verification_origin: OriginKind = "auto"
    confidence: Confidence | None = None
    best_source_tier: ReliabilityTier | None = None
    supporting_excerpt: str | None = Field(default=None, exclude_if=lambda v: v is None)
    source_reference_time_ts: StrictInt | None = Field(
        default=None, exclude_if=lambda v: v is None
    )


class PairJudgment(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    candidate_id: ObjectId
    label: PairLabel
    reason: str = ""
    proposes_end: bool = False
    proposed_invalid_at_ts: int | None = None
    end_date_diagnostic: Literal["malformed_proposed_end"] | None = None
    contested_scope: str | None = None


class TimelineProposalPlan(BaseModel):
    target_relation_id: ObjectId
    trigger_kind: Literal["relation", "evidence"]
    trigger_relation_id: ObjectId | None = None
    proposed_invalid_at_ts: int | None
    reason: str
    diagnostics: list[str]


class ConflictProposalPlan(BaseModel):
    member_relation_ids: tuple[str, ...]
    reason: str
    suggested_winner_id: str | None


class ClaimMatchPlan(BaseModel):
    claim_id: ObjectId
    attach_to_relation_id: str | None
    create_new_relation: bool
    possible_duplicate_of: list[ObjectId]
    conflicts: list[ConflictProposalPlan]
    timeline_proposals: list[TimelineProposalPlan]
    pair_judgments: list[PairJudgment]
    diagnostics: list[str]


class ChunkReplayAudit(BaseModel):
    """JSON-serializable matching audit for one claim in a chunk."""

    input_fingerprint: str
    assessed_candidate_versions: dict[str, StrictInt]
    pair_judgments: list[PairJudgment]
    model_version: str
    prompt_version: str
    diagnostics: list[str]
