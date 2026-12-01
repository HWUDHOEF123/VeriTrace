"""Pure F2 projection of evidence, analyst fields and Rule 1A."""

from collections.abc import Iterable, Mapping
from hashlib import sha256
from typing import Any, Literal
from unicodedata import normalize
from urllib.parse import urlsplit, urlunsplit

from pydantic import MISSING

from app.v2_schemas import VerificationState

from .models import (
    Confidence,
    EvidenceRecord,
    IndependentExcerpt,
    Modality,
    ProjectedRelationFields,
    RelationStateInput,
    ReliabilityTier,
)

CONFIDENCE_BY_TIER: tuple[Confidence, ...] = ("high", "medium", "low")


def independent_chains(
    evidences: Iterable[IndependentExcerpt],
    *,
    members: dict[str, str] | None = None,
) -> dict[str, ReliabilityTier]:
    """Group excerpts by shared source lineage or origin, within each modality.

    Each key is the strongest excerpt's ID, with ties broken by source and ID.
    Evidence records use Rule 1A eligibility. QA supplies its display excerpts.
    """
    parents: dict[tuple[Modality, str, str], tuple[Modality, str, str]] = {}

    def root(key: tuple[Modality, str, str]) -> tuple[Modality, str, str]:
        parents.setdefault(key, key)
        while parents[key] != key:
            parents[key] = parents[parents[key]]
            key = parents[key]
        return key

    def source_key(item: IndependentExcerpt) -> tuple[Modality, str, str]:
        return item.modality, "source", item.lineage_id or item.source_id

    ordered = sorted(
        (
            item
            for item in evidences
            if not isinstance(item, EvidenceRecord)
            or (item.eligible_for_rule_1a and item.located != "none")
        ),
        key=lambda item: (item.source_tier, item.source_id, item.id),
    )
    for item in ordered:
        if item.origin_key:
            source = root(source_key(item))
            origin = root((item.modality, "origin", item.origin_key))
            parents[origin] = source

    representatives: dict[tuple[Modality, str, str], IndependentExcerpt] = {}
    for item in ordered:
        chain = root(source_key(item))
        representative = representatives.setdefault(chain, item)
        if members is not None:
            members[item.id] = representative.id
    return {item.id: item.source_tier for item in representatives.values()}


def is_unsourced_hypothesis(
    relation: Mapping[str, Any],
    evidence_count: int,
    *,
    pending_projection: bool = False,
) -> bool:
    # An automatic relation with zero excerpts is unverified under Rule 1A.
    state = relation.get("verification_state")
    if pending_projection and (relation.get("verification_origin") or "auto") == "auto":
        state = "unverified"
    return (
        relation.get("origin") == "manual"
        and relation.get("analyst_record") is not None
        and evidence_count == 0
        and state == "unverified"
        and not relation.get("evidence_deleted")
    )


def is_conflict_exempt(relation: Mapping[str, Any], evidence_count: int) -> bool:
    return (
        relation.get("verification_state") == "refuted"
        and relation.get("verification_origin") == "manual"
    ) or is_unsourced_hypothesis(relation, evidence_count, pending_projection=True)


def material_conflict_members(
    conflicts: Iterable[Mapping[str, Any]], exempt_members: set[str]
) -> set[str]:
    material = set()
    for conflict in conflicts:
        members = set(conflict["conflict_relation_ids"])
        if len(members) < 2:
            continue
        origin = conflict.get("creation_origin")
        if origin == "auto":
            opposing_claims = members - exempt_members
            if opposing_claims:
                material.update(
                    members if len(opposing_claims) > 1 else members - opposing_claims
                )
        elif origin == "manual" or conflict.get("material") is not False:
            material.update(members)
    return material


def compute_origin_key(canonical_origin: str | None = None) -> str:
    """Key the underlying canonical URL or attribution shared by reprints.

    Intake supplies known provenance. Unknown sources share one chain because
    distinct copies, source IDs and chunk IDs cannot establish independence.
    """
    value = normalize("NFC", canonical_origin or "").strip()
    if not value:
        return "unknown"
    if value.lower().startswith(("http://", "https://")):
        try:
            url = urlsplit(value)
            port = url.port
        except ValueError:
            return "unknown"
        if not url.hostname or url.username is not None:
            return "unknown"
        host = url.hostname
        if ":" in host:
            host = f"[{host}]"
        if port is not None and port != {"http": 80, "https": 443}[url.scheme]:
            host = f"{host}:{port}"
        value = urlunsplit((url.scheme, host, url.path or "/", url.query, ""))
    else:
        value = " ".join(value.casefold().split())
    return f"origin:{sha256(value.encode()).hexdigest()}"


def derive_confidence(
    tier: ReliabilityTier | None, modality: Modality
) -> Confidence | None:
    if tier is None:
        return None
    downgrade = 1 if modality in ("suspected", "planned") else 0
    return CONFIDENCE_BY_TIER[min(tier - 1 + downgrade, 2)]


def project_relation(
    state: RelationStateInput,
    *,
    chain_members: dict[str, str] | None = None,
    on_incompatible_interval: Literal["preserve", "clear", "raise"] = "preserve",
) -> ProjectedRelationFields:
    evidence = sorted(
        state.evidences, key=lambda item: (item.source_tier, item.origin_key, item.id)
    )
    primary = evidence[0] if evidence else None
    statement = primary.statement if primary else state.statement
    modality = state.modality_override or (
        primary.modality if primary else state.modality
    )
    asserted_by = primary.asserted_by if primary else state.asserted_by
    tags = primary.auto_tags if primary else state.tags
    if not evidence and state.evidence_deleted:
        statement, asserted_by, tags = None, None, ()
    elif state.asserted_by_override is not MISSING:
        asserted_by = state.asserted_by_override

    valid_at_ts = state.valid_at_ts_override
    if valid_at_ts is None:
        valid_at_ts = next(
            (item.valid_at_ts for item in evidence if item.valid_at_ts is not None),
            state.valid_at_ts,
        )
    display_valid_at_ts = valid_at_ts
    if display_valid_at_ts is None:
        display_valid_at_ts = min(
            (
                item.reference_time_ts
                if item.inferred_start_ts is None
                else item.inferred_start_ts
                for item in evidence
            ),
            default=state.display_valid_at_ts,
        )
        if display_valid_at_ts is None:
            raise ValueError("An unsourced relation requires display_valid_at_ts")
    invalid_at_ts = state.invalid_at_ts
    if state.invalid_at_ts_override is not MISSING:
        invalid_at_ts = state.invalid_at_ts_override
    if invalid_at_ts is not None and invalid_at_ts <= display_valid_at_ts:
        if on_incompatible_interval == "clear":
            invalid_at_ts = None
        elif (
            on_incompatible_interval == "preserve"
            and state.valid_at_ts_override is None
            and state.display_valid_at_ts is not None
            and state.display_valid_at_ts < invalid_at_ts
        ):
            # The date on the attached observation is independent of the effective interval.
            valid_at_ts = state.valid_at_ts
            display_valid_at_ts = state.display_valid_at_ts
        else:
            raise ValueError("invalid_at_ts must be greater than display_valid_at_ts")

    supporting_evidence = [item for item in evidence if item.modality == modality]
    origins = independent_chains(supporting_evidence, members=chain_members)
    verification_state: VerificationState = state.verification_state
    if state.verification_origin == "auto":
        verified = (
            not state.has_material_open_conflict
            and modality != "suspected"
            and (
                1 in origins.values()
                or sum(tier <= 2 for tier in origins.values()) >= 2
            )
        )
        verification_state = "verified" if verified else "unverified"

    best_source_tier = (
        supporting_evidence[0].source_tier if supporting_evidence else None
    )
    confidence = state.confidence
    if state.confidence_origin == "auto":
        confidence = derive_confidence(best_source_tier, modality)
    return ProjectedRelationFields(
        statement=statement
        if state.statement_override is None
        else state.statement_override,
        modality=modality,
        asserted_by=asserted_by,
        tags=list(tags) if state.tags_override is None else list(state.tags_override),
        valid_at_ts=valid_at_ts,
        valid_at_inferred=valid_at_ts is None,
        display_valid_at_ts=display_valid_at_ts,
        invalid_at_ts=invalid_at_ts,
        verification_state=verification_state,
        verification_origin=state.verification_origin,
        confidence=confidence,
        confidence_origin=state.confidence_origin,
        evidence_count=len(evidence),
        independent_origin_count=len(origins),
        best_source_tier=best_source_tier,
    )
