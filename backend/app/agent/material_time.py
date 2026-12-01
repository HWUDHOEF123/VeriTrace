"""Event-time eligibility and exact chunk-relative excerpt location [F6]."""

from app.agent.tools.base import AgentSourceChunk
from app.v2_schemas import EvidenceDetail, Relation


def assertion_start(evidence: EvidenceDetail, relation: Relation) -> int:
    if evidence.valid_at_ts is not None:
        return evidence.valid_at_ts
    return relation.display_valid_at_ts


def locate_excerpt(
    evidence: EvidenceDetail, chunk: AgentSourceChunk
) -> tuple[int, int] | None:
    if (
        evidence.located != "auto"
        or not evidence.excerpt
        or evidence.chunk.index != evidence.chunk_index
        or chunk.chunk_index != evidence.chunk_index
        or not chunk.full_chunk
        or chunk.char_start != 0
        or (
            chunk.source_start is not None
            and (chunk.source_start, chunk.source_start + len(chunk.text))
            != (evidence.chunk.start, evidence.chunk.end)
        )
    ):
        return None
    start = chunk.text.find(evidence.excerpt)
    if start < 0 or chunk.text.find(evidence.excerpt, start + 1) >= 0:
        return None
    return start, start + len(evidence.excerpt)
