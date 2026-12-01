"""VeriTrace 2.1 wire models for 08-data-contract-api.md and F6."""

from __future__ import annotations

import unicodedata
from collections.abc import Sequence
from pathlib import PureWindowsPath
from typing import Annotated, Any, Literal

from pydantic import (
    MISSING,
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    FiniteFloat,
    GetJsonSchemaHandler,
    PrivateAttr,
    SecretStr,
    StringConstraints,
    field_validator,
    model_validator,
)
from pydantic.json_schema import JsonSchemaValue
from pydantic_core import CoreSchema

ThinkingLevel = Literal["off", "low", "medium", "high"]
EntityType = Literal["Person", "Organization", "Location", "Object", "Event", "Concept"]
VerificationState = Literal["unverified", "verified", "refuted"]
OriginKind = Literal["auto", "manual"]
RelationOrigin = Literal["extracted", "manual"]
Modality = Literal["stated", "suspected", "planned", "denied"]
Confidence = Literal["high", "medium", "low"]
ReviewKind = Literal["conflict", "timeline_proposal"]
ReviewStatus = Literal["open", "resolved", "dismissed"]
ReliabilityTier = Literal[1, 2, 3]
SourceStatus = Annotated[
    Literal["queued", "extracting", "committed", "partial", "failed"],
    BeforeValidator(
        lambda value: "extracting" if value in ("parsing", "applying_policy") else value
    ),
]
DraftStatus = Annotated[
    Literal["transcribing", "awaiting_review", "failed", "expired"],
    BeforeValidator(lambda value: "transcribing" if value == "uploading" else value),
]
SourceStage = Literal[
    "queued",
    "assessing_metadata",
    "extracting_graph",
    "embedding",
    "matching_conflicts",
    "publishing",
]
SourceKind = Literal["document", "image", "note"]
SourceRecordKind = Literal["source_excerpt", "analyst_record"]
TierOrigin = Literal["pending", "manual", "automatic", "fallback"]
ReferenceTimeOrigin = Literal["pending", "manual", "automatic", "fallback"]

_NonBlank = Annotated[str, Field(pattern=r"\S")]


def _utf8_password(value: SecretStr) -> SecretStr:
    try:
        value.get_secret_value().encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError("Invalid password encoding") from None
    return value


_AccountPassword = Annotated[
    SecretStr, Field(min_length=6, max_length=128), AfterValidator(_utf8_password)
]


class Credentials(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    username: str = Field(min_length=3, max_length=32)
    password: _AccountPassword

    @field_validator("username", mode="before")
    @classmethod
    def _normalize_username(cls, value: object) -> str:
        if not isinstance(value, str) or len(value) > 128:
            raise ValueError("Invalid username")
        name = unicodedata.normalize("NFKC", value)
        if not all(c.isalnum() or c in "._-" for c in name):
            raise ValueError("Invalid username")
        return name


class RegisterRequest(Credentials):
    invite_code: SecretStr | None = None


class ChangePasswordRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    current_password: _AccountPassword
    new_password: _AccountPassword


def _require_integer_tier(value: object) -> int:
    if type(value) is not int:
        raise ValueError("Reliability tier must be an integer")
    return value


_Tier = Annotated[ReliabilityTier, BeforeValidator(_require_integer_tier)]


def _normalize_known_aliases(raw: list[list[str]]) -> list[list[str]]:
    """Strip alias strings, drop blanks, deduplicate preserving order, and drop empty groups."""
    normalized: list[list[str]] = []
    for group in raw:
        seen: set[str] = set()
        items: list[str] = []
        for item in group:
            cleaned = item.strip()
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                items.append(cleaned)
        if items:
            normalized.append(items)
    return normalized


def normalize_fact_tags(values: Sequence[object]) -> list[str]:
    """Normalize valid tags and preserve the first spelling and order."""
    tags: list[str] = []
    seen: set[str] = set()
    for value in values:
        if not isinstance(value, str) or any(
            unicodedata.category(char) in {"Cc", "Cs"} for char in value
        ):
            raise ValueError(
                "Tags must be strings without control or surrogate characters"
            )
        tag = " ".join(unicodedata.normalize("NFC", value).split())
        if not 1 <= len(tag) <= 24:
            raise ValueError("Each normalized tag must contain 1 to 24 characters")
        key = tag.casefold()
        if key not in seen:
            tags.append(tag)
            seen.add(key)
    return tags


class _WireModel(BaseModel):
    model_config = ConfigDict(
        extra="forbid", strict=True, json_schema_serialization_defaults_required=True
    )

    @classmethod
    def __get_pydantic_json_schema__(
        cls, core_schema: CoreSchema, handler: GetJsonSchemaHandler
    ) -> JsonSchemaValue:
        schema = handler(core_schema)
        if handler.mode == "serialization":
            # Pydantic marks defaults as required even when MISSING omits them.
            resolved = handler.resolve_ref_schema(schema)
            omitted = {
                name
                for name, field in cls.model_fields.items()
                if field.default is MISSING
            }
            if "required" in resolved:
                required = [
                    name for name in resolved["required"] if name not in omitted
                ]
                if required:
                    resolved["required"] = required
                else:
                    resolved.pop("required")
        return schema


class ThinkingSettings(_WireModel):
    extraction: ThinkingLevel = "off"
    classification: ThinkingLevel = "off"
    qa_default: ThinkingLevel = "off"


class CaseSettingsV2(_WireModel):
    thinking: ThinkingSettings
    known_aliases: list[list[str]]

    @field_validator("known_aliases")
    @classmethod
    def _normalize_aliases(cls, values: list[list[str]]) -> list[list[str]]:
        return _normalize_known_aliases(values)


class CaseInfoV2(_WireModel):
    id: _NonBlank
    name: str
    template: Literal["general"] = "general"
    template_version: str
    timezone: str
    settings: CaseSettingsV2
    read_only: bool
    is_sample: bool
    deletion_pending: bool


class CaseSummary(CaseInfoV2):
    source_count: int
    open_review_count: int
    updated_at_ts: int | None


class MergedMemberRef(_WireModel):
    id: _NonBlank
    name: str
    type: EntityType
    merge_id: _NonBlank


class ManualEntityMetadata(_WireModel):
    name: str
    type: EntityType
    aliases: list[str]
    notes: str | None


class EntityV2(_WireModel):
    id: _NonBlank
    name: str
    display_name: str | None
    type: EntityType
    subtype: str | MISSING = MISSING
    unclassified: bool
    aliases: list[str]
    merged_ids: list[_NonBlank]
    merged_members: list[MergedMemberRef]
    summary: str
    first_seen_ts: int
    first_seen_override_ts: int | None
    origin: Literal["graphiti", "manual", "manual_linked"]
    manual_notes: str | None
    manual_created_at_ts: int | None
    manual_metadata: ManualEntityMetadata | None
    hidden: bool


class DerivedFromRef(_WireModel):
    kind: Literal["relation", "source"]
    id: _NonBlank


class EvidenceSummary(_WireModel):
    id: _NonBlank
    record_kind: Literal["source_excerpt"] = "source_excerpt"
    source_id: _NonBlank
    origin_key: str
    episode_id: _NonBlank
    chunk_index: int
    reliability_tier: _Tier
    reference_time_ts: int
    title: str
    excerpt: str
    located: Literal["auto", "none"]
    image_id: _NonBlank | MISSING = MISSING
    transcription_origin: Literal["machine", "reviewed"] | MISSING = MISSING
    synthetic: bool


class ChunkSpan(_WireModel):
    index: int
    start: int
    end: int


class EvidenceDetail(EvidenceSummary):
    raw_from_entity: _NonBlank
    raw_to_entity: _NonBlank
    statement: str
    modality: Modality
    asserted_by: str | None
    auto_tags: list[str]
    valid_at_ts: int | None
    invalid_at_ts: int | None
    chunk: ChunkSpan


class RelationEvidenceResponse(_WireModel):
    relation_id: _NonBlank
    evidences: list[EvidenceDetail]


class RelationEvidenceBatchRequest(_WireModel):
    relation_ids: list[_NonBlank] = Field(min_length=1, max_length=200)


class RelationEvidenceBatch(_WireModel):
    version: int
    relations: list[RelationEvidenceResponse]


class AnalystRecord(_WireModel):
    id: _NonBlank
    record_kind: Literal["analyst_record"] = "analyst_record"
    statement: str
    modality: Modality
    note: str | None = None
    created_at_ts: int | None = None


def _require_valid_end(start: int, end: int | None) -> None:
    if end is not None and end <= start:
        raise ValueError("Relation end must be after its effective start")


class Relation(_WireModel):
    _authored_fields: frozenset[str] = PrivateAttr(default_factory=frozenset)

    id: _NonBlank
    from_entity: _NonBlank
    to_entity: _NonBlank
    raw_from_entity: _NonBlank
    raw_to_entity: _NonBlank
    relation_type: str
    predicate: str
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
    origin: RelationOrigin
    evidence_deleted: bool
    evidence_count: int
    has_synthetic_evidence: bool = False
    independent_origin_count: int
    best_source_tier: _Tier | None
    evidences: list[EvidenceSummary]
    analyst_record: AnalystRecord | None = None
    is_unsourced_hypothesis: bool = False
    derived_from: list[DerivedFromRef]
    possible_duplicate_of: list[_NonBlank] = Field(default_factory=list)
    open_review_ids: list[_NonBlank]
    has_open_conflict: bool
    has_open_timeline_proposal: bool
    hidden: bool
    version: int

    @model_validator(mode="after")
    def _check_interval(self) -> Relation:
        _require_valid_end(self.display_valid_at_ts, self.invalid_at_ts)
        if "has_synthetic_evidence" not in self.model_fields_set:
            # Older snapshots may only have the evidence preview.
            self.has_synthetic_evidence = any(item.synthetic for item in self.evidences)
        return self


def _require_conflict_members(ids: list[str]) -> None:
    if len(ids) < 2 or len(set(ids)) != len(ids):
        raise ValueError("A conflict requires at least two distinct relation IDs")


class ReviewItem(_WireModel):
    id: _NonBlank
    kind: ReviewKind
    status: ReviewStatus
    reason: str
    resolution_note: str | None
    created_at_ts: int
    updated_at_ts: int
    resolved_at_ts: int | None
    version: int
    conflict_relation_ids: list[_NonBlank]
    target_relation_id: _NonBlank | None
    trigger_relation_id: _NonBlank | None
    trigger_evidence_id: _NonBlank | None
    proposed_invalid_at_ts: int | None
    suggested_winner_id: _NonBlank | None
    stale: bool
    stale_reason: str | None

    @model_validator(mode="after")
    def _check_review_roles(self) -> ReviewItem:
        if self.kind == "conflict":
            _require_conflict_members(self.conflict_relation_ids)
            if any(
                value is not None
                for value in (
                    self.target_relation_id,
                    self.trigger_relation_id,
                    self.trigger_evidence_id,
                    self.proposed_invalid_at_ts,
                )
            ):
                raise ValueError(
                    "A conflict cannot have a timeline target, trigger or end"
                )
            if (
                self.suggested_winner_id is not None
                and self.suggested_winner_id not in self.conflict_relation_ids
            ):
                raise ValueError("Suggested winner must be a conflict member")
        else:
            if self.target_relation_id is None or (
                (self.trigger_relation_id is None) == (self.trigger_evidence_id is None)
            ):
                raise ValueError(
                    "A timeline proposal requires a target and exactly one trigger"
                )
            if self.conflict_relation_ids or self.suggested_winner_id is not None:
                raise ValueError(
                    "A timeline proposal cannot have conflict members or a winner"
                )
        if self.stale and not (self.stale_reason or "").strip():
            raise ValueError("A stale review requires a reason")
        return self


class SourceWarning(_WireModel):
    reason: str
    pages: list[Annotated[int, Field(ge=1)]] | MISSING = MISSING


class SourceV2(_WireModel):
    id: _NonBlank
    kind: SourceKind
    title: str
    source_type: str
    reliability_tier: _Tier = Field(frozen=True, json_schema_extra={"readOnly": True})
    tier_origin: TierOrigin | MISSING = MISSING
    tier_reason: str | MISSING = MISSING
    speaker: str | MISSING = MISSING
    synthetic: bool
    reference_time_ts: int
    reference_time_origin: ReferenceTimeOrigin | MISSING = MISSING
    reference_time_reason: str | MISSING = MISSING
    url: str | MISSING = MISSING
    notes: str | MISSING = MISSING
    status: SourceStatus
    stage: SourceStage | None = None
    current_chunk: int
    chunk_count: int
    error: str | MISSING = MISSING
    warnings: list[SourceWarning] | MISSING = Field(
        default=MISSING, exclude_if=lambda value: not value
    )
    replaces_source_id: _NonBlank | MISSING = MISSING
    image_ids: list[_NonBlank] | MISSING = MISSING


class SourceContentChunk(_WireModel):
    index: int
    char_start: int
    char_end: int
    text: str


class SourceContentResponse(_WireModel):
    source_id: str
    title: str
    kind: SourceKind
    text: str
    chunks: list[SourceContentChunk]


class LayoutPosition(_WireModel):
    x: FiniteFloat
    y: FiniteFloat


class LayoutState(_WireModel):
    version: int
    positions: dict[_NonBlank, LayoutPosition]


class TimelineMilestone(_WireModel):
    ts: int
    kind: Literal["peak", "t1", "conflict", "timeline_proposal"]
    count: int = Field(ge=1)
    relation_count: int = Field(ge=0)
    relation_ids: list[_NonBlank] = Field(default_factory=list, max_length=8)
    source_ids: list[_NonBlank] = Field(default_factory=list, max_length=8)


class TimelineSummary(_WireModel):
    min_ts: int | None = None
    max_ts: int | None = None
    milestones: list[TimelineMilestone] = Field(default_factory=list, max_length=12)

    @model_validator(mode="before")
    @classmethod
    def _discard_retired_export_field(cls, data: object) -> object:
        # Older case exports saved the complete timeline response. [08]
        if isinstance(data, dict) and "dense_window" in data:
            data = {**data}
            del data["dense_window"]
        return data


class SnapshotV2(_WireModel):
    schema_version: Literal["2.1"] = "2.1"
    case: CaseInfoV2
    version: int
    entities: list[EntityV2]
    relations: list[Relation]
    reviews: list[ReviewItem]
    sources: list[SourceV2]
    layout: LayoutState
    timeline: TimelineSummary = Field(default_factory=TimelineSummary)
    _evidence_chains: dict[str, dict[str, str]] = PrivateAttr(default_factory=dict)
    # None marks wire-only snapshots. In live snapshots, absent rows are ineligible.
    _rule_1a_sources: dict[str, dict[str, tuple[str, str | None]]] | None = PrivateAttr(
        default=None
    )
    # F6 consumes the same per-review Rule 1A projection at this snapshot pin.
    _material_conflict_member_ids: dict[str, set[str]] = PrivateAttr(
        default_factory=dict
    )


class ImageDraftEntry(_WireModel):
    image_id: _NonBlank
    original_text: str
    description_zh: str
    detected_dates: list[str]
    error: str | None = Field(default=None, exclude_if=lambda value: value is None)


class ImageDraft(_WireModel):
    id: _NonBlank
    status: DraftStatus
    expires_at_ts: int
    images: list[ImageDraftEntry]
    machine_text: str
    reviewed_text: str | MISSING = MISSING
    review_version: str | MISSING = MISSING
    confirmed_source_id: _NonBlank | MISSING = MISSING


class SourceImportItem(_WireModel):
    id: _NonBlank
    kind: Literal["document", "image"]
    paths: list[str]
    title: str
    reference_time_ts: int | None = None
    exif_capture_time: str | None = None
    notes: str | None
    reliability_tier: _Tier | None
    speaker: str | None
    review: bool
    status: Literal[
        "awaiting_upload",
        "transcribing",
        "awaiting_review",
        "queued",
        "processing",
        "committed",
        "duplicate",
        "failed",
        "partial",
    ]
    source_id: _NonBlank | None
    draft_id: _NonBlank | None
    error: str | None


class SourceImport(_WireModel):
    id: _NonBlank
    name: str
    created_at_ts: int
    items: list[SourceImportItem]


class HealthResponse(_WireModel):
    status: Literal["ok"]
    app_mode: Literal["live", "fixture"]
    auth_required: bool
    version: str | MISSING = Field(
        default=MISSING, frozen=True, json_schema_extra={"readOnly": True}
    )
    build: str | MISSING = Field(
        default=MISSING, frozen=True, json_schema_extra={"readOnly": True}
    )


class ProviderLLMInfo(_WireModel):
    model: str
    embedding_model: str | None = None
    thinking_levels: list[ThinkingLevel]
    recipient_hosts: list[str]


class CaseBrief(_WireModel):
    version: int
    text: str
    updated_at_ts: int


class VersionResponse(_WireModel):
    version: int


class UndoDecisionRequest(_WireModel):
    version: int | MISSING = MISSING


class PatchRelationResponse(VersionResponse):
    decision_id: str | None


class PatchCaseResponse(VersionResponse):
    brief: CaseBrief | MISSING = MISSING


class _EdgeTypeEntry(_WireModel):
    source: EntityType
    target: EntityType
    relations: list[str]


class _TierEntry(_WireModel):
    tier: _Tier
    label: str
    description: str


class _SourceTypeEntry(_WireModel):
    id: _NonBlank
    label: str
    default_tier: _Tier
    description: str


class TemplateConfig(_WireModel):
    id: Literal["general"]
    version: str
    name: str
    description: str
    default_granularity: Literal["minute", "hour", "day", "month"]
    default_timezone: str
    entity_subtypes: dict[str, str] = Field(default_factory=dict)
    edge_type_map: list[_EdgeTypeEntry] = Field(default_factory=list)
    tiers: list[_TierEntry]
    source_types: list[_SourceTypeEntry] = Field(default_factory=list)
    extraction_instructions: str


class DecisionUndo(_WireModel):
    eligible: bool
    reason: (
        Literal[
            "already_undone",
            "irreversible",
            "target_changed",
            "target_missing",
            "legacy_incompatible",
        ]
        | None
    )


class DecisionRecordV2(_WireModel):
    id: _NonBlank
    case_id: _NonBlank
    object_type: str
    object_id: _NonBlank
    action: str
    actor: Literal["policy", "analyst"]
    inputs: dict[str, Any]
    before: dict[str, Any] | None
    after: dict[str, Any] | None
    note: str | None
    caused_by_decision_id: _NonBlank | None
    undone: bool
    undone_by_decision_id: _NonBlank | None
    created_at_ts: int
    undo: DecisionUndo


def normalize_relation_tags(values: Sequence[object]) -> list[str]:
    """Normalize the first spelling of up to eight analyst tags."""
    if len(values) > 8:
        raise ValueError("At most eight tags are allowed")
    return normalize_fact_tags(values)


_AnalystTags = Annotated[
    list[str], Field(max_length=8), AfterValidator(normalize_relation_tags)
]


class CreateRelationRequest(_WireModel):
    version: int
    from_entity: _NonBlank
    to_entity: _NonBlank
    auto_complete: bool = False
    relation_type: _NonBlank | None = None
    predicate: _NonBlank | None = None
    statement: _NonBlank
    modality: Modality | None = None
    note: str | None = None
    asserted_by: str | None = None
    tags: _AnalystTags = Field(default_factory=list)
    valid_at_ts: int | None = None
    fallback_valid_at_ts: int | None = None
    invalid_at_ts: int | None = None
    verification_state: VerificationState = "unverified"
    confidence: Confidence | None = None
    derived_from: list[DerivedFromRef] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check_endpoints_and_interval(self) -> CreateRelationRequest:
        if self.from_entity == self.to_entity:
            raise ValueError("Relation endpoints must be distinct")
        if not self.auto_complete:
            for field in ("relation_type", "predicate", "modality", "valid_at_ts"):
                if getattr(self, field) is None:
                    raise ValueError(f"{field} is required without auto_complete")
        if self.valid_at_ts is not None:
            _require_valid_end(self.valid_at_ts, self.invalid_at_ts)
        return self


class PatchRelationRequest(_WireModel):
    version: int
    statement: str | MISSING = MISSING
    tags: _AnalystTags | MISSING = MISSING
    verification_state: VerificationState | None | MISSING = MISSING
    confidence: Confidence | None | MISSING = MISSING


class PatchRelationTimesRequest(_WireModel):
    version: int
    valid_at_ts: int | None | MISSING = MISSING
    invalid_at_ts: int | None | MISSING = MISSING


class CheckRelationConflictsRequest(_WireModel):
    version: int


class CheckRelationConflictsResponse(_WireModel):
    relation_id: _NonBlank
    version: int
    created_review_ids: list[_NonBlank]
    existing_review_ids: list[_NonBlank]


class ConflictCreateRequest(_WireModel):
    version: int
    conflict_relation_ids: list[_NonBlank] = Field(min_length=2)
    reason: _NonBlank

    @field_validator("conflict_relation_ids")
    @classmethod
    def _check_members(cls, ids: list[str]) -> list[str]:
        _require_conflict_members(ids)
        return ids


class _ReviewResolution(_WireModel):
    version: int
    note: str | None = None
    expected_target_versions: dict[_NonBlank, int] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @field_validator("note")
    @classmethod
    def _normalize_note(cls, note: str | None) -> str | None:
        return (note or "").strip() or None


class AdjudicateReviewRequest(_ReviewResolution):
    action: Literal["adjudicate"]
    verification_states: dict[_NonBlank, VerificationState]
    invalid_at_ts_by_relation: dict[_NonBlank, int] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class ApproveReviewRequest(_ReviewResolution):
    action: Literal["approve"]
    approved_invalid_at_ts: int | MISSING = MISSING


class ConvertReviewToConflictRequest(_ReviewResolution):
    action: Literal["convert_to_conflict"]
    counterpart_relation_id: _NonBlank | MISSING = MISSING


class DismissOrHoldReviewRequest(_ReviewResolution):
    action: Literal["dismiss", "hold"]


ReviewResolveRequest = Annotated[
    AdjudicateReviewRequest
    | ApproveReviewRequest
    | ConvertReviewToConflictRequest
    | DismissOrHoldReviewRequest,
    Field(discriminator="action"),
]


class SourceDeletionPreviewV2(_WireModel):
    version: int | None
    can_delete: bool
    blocked_reason: Literal["source_busy", "unsafe_source_deletion"] | None
    deleted_relation_ids: list[_NonBlank]
    retained_relation_ids: list[_NonBlank]
    retainable_relation_ids: list[_NonBlank]
    deleted_entity_ids: list[_NonBlank]
    affected_review_ids: list[_NonBlank]
    affected_merge_ids: list[_NonBlank]


class SourceDeletionRequestV2(_WireModel):
    retain_relation_ids: list[_NonBlank] = Field(default_factory=list)


class SourceDeletePreviewRequest(SourceDeletionRequestV2):
    pass


class ObjectDeleteTargets(_WireModel):
    entity_ids: list[_NonBlank] = Field(default_factory=list)
    relation_ids: list[_NonBlank] = Field(default_factory=list)

    @model_validator(mode="after")
    def _require_targets(self) -> ObjectDeleteTargets:
        if not (self.entity_ids or self.relation_ids):
            raise ValueError("At least one deletion target is required")
        return self


class ObjectDeletionRequestV2(ObjectDeleteTargets):
    expected_target_versions: dict[_NonBlank, int]
    version: int | MISSING = MISSING


class ObjectDeletionPreviewV2(_WireModel):
    version: int | None
    can_delete: bool
    blocked_reason: str | None
    deleted_entity_ids: list[_NonBlank]
    deleted_relation_ids: list[_NonBlank]
    affected_review_ids: list[_NonBlank]
    affected_merge_ids: list[_NonBlank]
    target_versions: dict[_NonBlank, int]


TranscriptionOrigin = Literal["machine", "reviewed"]


class CaseLayoutState(LayoutState):
    undo_decision_id: str | None


_ManualEntityName = Annotated[
    str,
    StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=120),
]


class ManualEntityInput(_WireModel):
    name: _ManualEntityName
    type: EntityType
    aliases: list[_ManualEntityName] = Field(default_factory=list, max_length=32)
    notes: (
        Annotated[
            str,
            StringConstraints(
                strict=True, strip_whitespace=True, min_length=1, max_length=4000
            ),
        ]
        | None
    ) = None


class ErrorResponse(_WireModel):
    code: str
    message: str
    details: dict[str, Any] | MISSING = MISSING


class CreateImageDraftResponse(_WireModel):
    draft_id: str


class CreateSourceResponse(_WireModel):
    source_id: str


class ReimportSourceResponse(CreateSourceResponse):
    replaces_source_id: _NonBlank


_CaseName = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)
]


class RenameCaseRequest(_WireModel):
    name: _CaseName


class PatchCaseBriefRequest(_WireModel):
    text: str
    expected_version: int = Field(ge=0)


class PatchCaseRequest(_WireModel):
    model_config = ConfigDict(json_schema_extra={"minProperties": 2})

    version: int = Field(ge=0)
    name: _CaseName | MISSING = MISSING
    known_aliases: list[list[str]] | MISSING = MISSING
    brief: PatchCaseBriefRequest | MISSING = MISSING

    @model_validator(mode="after")
    def _require_change(self):
        if self.model_fields_set == {"version"}:
            raise ValueError("At least one case metadata field is required")
        return self


class PatchSourceTitleRequest(_WireModel):
    version: int = Field(ge=0)
    title: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)
    ]


class ReimportSourceRequest(_WireModel):
    title: (
        Annotated[
            str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)
        ]
        | MISSING
    ) = MISSING
    reference_time_ts: int | None = None
    reliability_tier: _Tier | None = None
    speaker: str | None = None
    url: str | None = None
    notes: str | None = None


class UpdateBriefRequest(_WireModel):
    text: str
    expected_version: int | None = None


class PutManualEntityRequest(ManualEntityInput):
    pass


class UpdateManualEntityRequest(PutManualEntityRequest):
    version: int = Field(strict=True)


class SourceUploadFields(_WireModel):
    kind: Literal["document", "note"]
    title: str | None = None
    source_type: str | None = None
    reference_time_ts: int | None = None
    exif_capture_time: str | None = None
    reliability_tier: _Tier | None = None
    speaker: str | None = None
    synthetic: bool = False
    url: str | None = None
    notes: str | None = None

    @field_validator("title")
    @classmethod
    def _strip_title(cls, title: str | None) -> str | None:
        return (title or "").strip() or None


class CreateSourceRequest(SourceUploadFields):
    text: _NonBlank


class CreateUrlSourceRequest(_WireModel):
    url: _NonBlank
    title: str | None = None
    reference_time_ts: int | None = None
    reliability_tier: _Tier | None = None
    speaker: str | None = None
    notes: str | None = None

    @field_validator("title", "speaker", "notes")
    @classmethod
    def _strip_optional(cls, value: str | None) -> str | None:
        return (value or "").strip() or None


class CreateSourceImportItem(_WireModel):
    id: _NonBlank
    kind: Literal["document", "image"]
    paths: list[Annotated[str, StringConstraints(min_length=1, max_length=1024)]] = (
        Field(min_length=1, max_length=10)
    )
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
    reference_time_ts: int | None = None
    exif_capture_time: str | None = None
    notes: str | None = None
    reliability_tier: _Tier | None = None
    speaker: str | None = None
    review: bool = False

    @model_validator(mode="after")
    def _validate_paths(self):
        if self.kind == "document" and len(self.paths) != 1:
            raise ValueError("Document items require exactly one file")
        for path in self.paths:
            if (
                PureWindowsPath(path).drive
                or "\\" in path
                or any(part in {"", ".", ".."} for part in path.split("/"))
                or any(ord(ch) < 32 or ord(ch) == 127 for ch in path)
            ):
                raise ValueError("Expected a relative file path with safe components")
        return self


class CreateSourceImportRequest(_WireModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
    items: list[CreateSourceImportItem] = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def _validate_items(self):
        if len({item.id for item in self.items}) != len(self.items):
            raise ValueError("Item IDs must be unique within an import")
        if sum(len(item.paths) for item in self.items) > 100:
            raise ValueError("An import may contain at most 100 files")
        return self


class UpdateImageDraftRequest(_WireModel):
    reviewed_text: str
    expected_review_version: str | None = None


class ConfirmImageDraftRequest(_WireModel):
    title: _NonBlank
    source_type: str | None = None
    reference_time_ts: int | None = None
    exif_capture_time: str | None = None
    reliability_tier: _Tier | None = None
    speaker: str | None = None
    synthetic: bool = False
    skip_review: bool = False
    url: str | None = None
    notes: str | None = None
    expected_review_version: str | None = None


class SSEHelloPayload(_WireModel):
    version: int
    cursor: str


SSEResyncReason = Literal[
    "generation_mismatch",
    "invalid_cursor",
    "buffer_empty",
    "buffer_evicted",
    "queue_overflow",
    "layout_changed",
]


class SSEResyncPayload(_WireModel):
    version: int
    reason: SSEResyncReason


class SSEGraphChangedPayload(_WireModel):
    version: int


class SSESourceProgressPayload(_WireModel):
    source_id: str
    # The assessment fields are sent only when metadata commits.
    reliability_tier: _Tier | None | MISSING = MISSING
    tier_origin: TierOrigin | None | MISSING = MISSING
    tier_reason: str | None | MISSING = MISSING
    title: str | None | MISSING = MISSING
    reference_time_ts: int | None | MISSING = MISSING
    reference_time_origin: ReferenceTimeOrigin | None | MISSING = MISSING
    reference_time_reason: str | None | MISSING = MISSING
    status: SourceStatus
    stage: SourceStage | None
    current_chunk: int
    chunk_count: int
    error: str | None


class SSELayoutChangedPayload(_WireModel):
    layout_version: int


class SSEDraftProgressPayload(_WireModel):
    draft_id: str
    status: DraftStatus


class SSECaseDeletedPayload(_WireModel):
    pass


class SSECaseDeletionPendingPayload(_WireModel):
    pass


class PutSettingsRequest(_WireModel):
    thinking: ThinkingSettings


class PatchSettingsRequest(_WireModel):
    version: int = Field(ge=0)
    known_aliases: list[list[str]] | MISSING = MISSING
    thinking: ThinkingSettings | MISSING = MISSING


class VisibilityTarget(_WireModel):
    id: _NonBlank
    hidden: bool


class UpdateVisibilityRequest(_WireModel):
    version: int = Field(ge=0)
    entities: list[VisibilityTarget] = Field(default_factory=list, max_length=200)
    relations: list[VisibilityTarget] = Field(default_factory=list, max_length=200)

    @model_validator(mode="after")
    def _collapse_duplicates(self):
        if not self.entities and not self.relations:
            raise ValueError("At least one visibility target is required")
        for targets in (self.entities, self.relations):
            unique = {target.id: target for target in targets}
            if any(unique[target.id].hidden != target.hidden for target in targets):
                raise ValueError("Conflicting visibility for the same target")
            targets[:] = unique.values()
        return self


class UpdateLayoutRequest(_WireModel):
    layout_version: int = Field(ge=0)
    positions: dict[_NonBlank, LayoutPosition]


class PatchLayoutRequest(UpdateLayoutRequest):
    snapshot_version: int = Field(ge=0)
    operation: Literal["anchor", "move", "align", "distribute", "relayout"]


class UndoLayoutRequest(_WireModel):
    layout_version: int = Field(ge=0)
    decision_id: _NonBlank
