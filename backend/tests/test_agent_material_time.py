"""F6 event-time and exact chunk-relative offset regressions."""

from datetime import UTC, datetime

import pytest

from app.agent.material_time import assertion_start, locate_excerpt
from app.agent.tools.base import AgentSourceChunk
from app.v2_schemas import ChunkSpan, SourceV2
from tests import agent_read_fixtures

neutral = agent_read_fixtures.neutral


def epoch(iso):
    return int(datetime.fromisoformat(iso).replace(tzinfo=UTC).timestamp() * 1000)


def source(origin="manual", when="2025-03-01", **extra):
    fields = {} if origin is None else {"reference_time_origin": origin}
    return SourceV2.model_validate(
        {
            "id": "source",
            "kind": "document",
            "title": "通告",
            "source_type": "document",
            "reliability_tier": 2,
            "synthetic": False,
            "reference_time_ts": epoch(when),
            "status": "committed",
            "current_chunk": 1,
            "chunk_count": 1,
            **fields,
            **extra,
        }
    )


@pytest.mark.parametrize("start", [None, 0, 123])
def test_linked_event_start_uses_relation_fallback_without_source_time(neutral, start):
    relation = neutral.reads.snapshot.relations[0]
    evidence = neutral.reads.evidence[relation.id][0].model_copy(
        update={"valid_at_ts": start, "reference_time_ts": 987}
    )
    assert assertion_start(evidence, relation) == (
        relation.display_valid_at_ts if start is None else start
    )


@pytest.mark.parametrize("padding", ["档案𠮷：", " · "])
def test_full_excerpt_has_exact_chunk_relative_unicode_offsets(neutral, padding):
    detail = neutral.reads.evidence["r1"][0]
    excerpt = "已交付：" + "设备𠮷" * 250
    chunk = AgentSourceChunk(3, padding + excerpt + "后文", source_start=10)
    detail = detail.model_copy(
        update={
            "chunk_index": 3,
            "excerpt": excerpt,
            "chunk": ChunkSpan(index=3, start=10, end=10 + len(chunk.text)),
        }
    )
    span = locate_excerpt(detail, chunk)
    assert span == (len(padding), len(padding) + len(excerpt))
    assert chunk.text[slice(*span)] == excerpt
    assert (
        locate_excerpt(detail, AgentSourceChunk(4, chunk.text, source_start=10)) is None
    )
    assert (
        locate_excerpt(detail, AgentSourceChunk(3, chunk.text, source_start=11)) is None
    )
    assert locate_excerpt(detail, AgentSourceChunk(3, excerpt + excerpt)) is None
