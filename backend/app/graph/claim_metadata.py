"""Pure claim metadata normalization for GraphExtractor [05][07]."""

import re
import unicodedata
from collections.abc import Collection, Sequence
from datetime import tzinfo
from typing import Any

from pydantic import BaseModel, Field

from app.graph.extractor_types import ExtractedClaimMetadata, MetadataEnvelopeError
from app.graph.ontology import (
    CORE_EDGE_TYPES,
    DEFAULT_GRAPHITI_EDGE_NAME,
    MAX_AUTO_TAGS,
    VALID_MODALITIES,
)
from app.graph.time_bounds import (
    END_BASES,
    EndBasis,
    TimeBound,
    epoch_ms,
    parse_time_bound,
)
from app.v2_schemas import Modality, normalize_fact_tags

_METADATA_BATCH_SIZE = 8


class _ClaimMetadataResponse(BaseModel):
    claim_id: str
    modality: Modality
    asserted_by: str | None
    auto_tags: list[str] = Field(max_length=MAX_AUTO_TAGS)
    valid_at: str | None
    invalid_at: str | None
    predicate: str | None = None
    end_basis: EndBasis | None = None
    relative_before_anchor: bool = False


class _ClaimMetadataBatchResponse(BaseModel):
    claims: list[_ClaimMetadataResponse] = Field(max_length=_METADATA_BATCH_SIZE)


def unwrap_schema_object(
    raw: object, fields: Collection[str], *, max_depth: int = 2
) -> dict[str, Any] | None:
    """Open a bounded schema envelope without discarding competing response fields."""
    for depth in range(max_depth + 1):
        if not isinstance(raw, dict):
            return None
        wrappers = (raw.keys() & {"properties", "attributes"}).difference(fields)
        if not wrappers:
            return raw
        if depth == max_depth or len(wrappers) != 1 or raw.keys() & fields:
            return None
        raw = raw[wrappers.pop()]
    return None


_unwrap_metadata = unwrap_schema_object


def _metadata_date(
    payload: dict[str, Any],
    key: str,
    case_tz: tzinfo,
    blocking: list[str],
    advisory: list[str],
    *,
    end_basis: EndBasis | None = None,
) -> tuple[int | None, TimeBound | None]:
    value = payload.get(key)
    if value is None:
        if key not in payload:
            blocking.append(f"missing_{key}")
        return None, None
    try:
        bound = parse_time_bound(value, case_tz, end_basis=end_basis)
        timestamp = epoch_ms(bound.instant)
    except (ValueError, OverflowError):
        blocking.append(f"invalid_{key}")
        return None, None
    if bound.local_clock:
        advisory.append(f"local_{key}_interpreted")
    return timestamp, bound


def _metadata_tags(value: object, advisory: list[str]) -> list[str]:
    if not isinstance(value, list):
        advisory.append("invalid_auto_tags")
        return []

    tags: list[str] = []
    invalid = len(value) > MAX_AUTO_TAGS
    for item in value:
        try:
            tag = normalize_fact_tags([item])[0]
            if not any(
                unicodedata.name(char, "").startswith("CJK UNIFIED IDEOGRAPH")
                for char in tag
            ) or any(unicodedata.category(char) == "Cf" for char in tag):
                raise ValueError("Expected a Chinese tag without format controls")
            tags.append(tag)
        except ValueError:
            invalid = True
    if invalid:
        advisory.append("invalid_auto_tags")
    return normalize_fact_tags(tags)[:MAX_AUTO_TAGS]


def _parse_claim_metadata(
    edge_uuid: str,
    edge_name: str,
    relation_type: str,
    payload: dict[str, Any] | None,
    case_tz: tzinfo,
    reference_ts: int,
    failure: str,
) -> tuple[ExtractedClaimMetadata, str]:
    blocking: list[str] = []
    advisory: list[str] = []
    if edge_name.strip().upper() not in {*CORE_EDGE_TYPES, DEFAULT_GRAPHITI_EDGE_NAME}:
        advisory.append("invalid_relation_type")

    modality: Modality = "stated"
    asserted_by = None
    tags: list[str] = []
    start = end = None
    inferred_start = reference_ts
    predicate = relation_type.lower()
    if payload is None:
        blocking.append(failure)
    else:
        value = payload.get("modality")
        if isinstance(value, str) and value in VALID_MODALITIES:
            modality = value
        else:
            blocking.append("invalid_modality")

        value = payload.get("asserted_by")
        if (
            isinstance(value, str)
            and value.strip()
            and not any(
                unicodedata.category(char) in {"Cc", "Cf", "Cs"}
                for char in value.strip()
            )
        ):
            asserted_by = value.strip()
        elif value is not None or "asserted_by" not in payload:
            advisory.append("invalid_asserted_by")

        tags = _metadata_tags(payload.get("auto_tags"), advisory)
        relative_before_anchor = payload.get("relative_before_anchor", False)
        end_basis = payload.get("end_basis")
        if type(relative_before_anchor) is not bool:
            blocking.append("invalid_relative_before_anchor")
        if end_basis not in END_BASES:
            blocking.append("invalid_end_basis")
        if relative_before_anchor is True:
            blocking.append("relative_before_anchor")
        else:
            start, _ = _metadata_date(payload, "valid_at", case_tz, blocking, advisory)
            if end_basis in END_BASES:
                end, end_bound = _metadata_date(
                    payload,
                    "invalid_at",
                    case_tz,
                    blocking,
                    advisory,
                    end_basis=end_basis or "through",
                )
                if (
                    start is None
                    and end_bound is not None
                    and end is not None
                    and end <= reference_ts
                ):
                    try:
                        inferred_start = end_bound.retrospective_start(case_tz)
                    except (ValueError, OverflowError):
                        blocking.append("invalid_invalid_at")
                        end = None
        display_start = start if start is not None else inferred_start
        if end is not None and (display_start is None or end <= display_start):
            blocking.append("invalid_interval")
            end = None
            inferred_start = reference_ts
        value = payload.get("predicate")
        if isinstance(value, str) and re.fullmatch(r"[a-z][a-z0-9_]*", value):
            predicate = value

    return ExtractedClaimMetadata(
        claim_id=edge_uuid,
        modality=modality,
        asserted_by=asserted_by,
        auto_tags=tags,
        valid_at_ts=start,
        invalid_at_ts=end,
        inferred_start_ts=inferred_start if start is None else None,
        blocking_diagnostics=blocking,
        advisory_diagnostics=advisory,
    ), predicate


def _parse_claim_metadata_batch(
    response: object,
    edges: Sequence[tuple[str, str]],
    categories: dict[str, str],
    case_tz: tzinfo,
    reference_ts: int,
) -> list[tuple[ExtractedClaimMetadata, str]]:
    envelope = _unwrap_metadata(response, {"claims"})
    rows = envelope.get("claims") if envelope is not None else None
    if not isinstance(rows, list):
        raise MetadataEnvelopeError("invalid_metadata_envelope")
    malformed = False
    by_id: dict[str, list[dict[str, Any]]] = {}
    allowed_ids = {edge_uuid for edge_uuid, _ in edges}
    for row in rows:
        payload = _unwrap_metadata(row, _ClaimMetadataResponse.model_fields)
        if payload is None:
            malformed = True
            continue
        claim_id = payload.get("claim_id")
        if isinstance(claim_id, str) and claim_id in allowed_ids:
            by_id.setdefault(claim_id, []).append(payload)

    result = []
    for edge_uuid, edge_name in edges:
        matches = by_id.get(edge_uuid, [])
        failure = (
            "invalid_metadata_envelope"
            if malformed and not matches
            else "invalid_claim_id"
        )
        result.append(
            _parse_claim_metadata(
                edge_uuid,
                edge_name,
                categories[edge_uuid],
                matches[0] if len(matches) == 1 else None,
                case_tz,
                reference_ts,
                failure,
            )
        )
    return result
