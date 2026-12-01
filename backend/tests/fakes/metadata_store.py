from __future__ import annotations

from typing import Any, TypedDict, Unpack

from app.neo4j_store import Neo4jStore, require_group_id
from app.store.meta.base import _dumps


class _TierMetadata(TypedDict, total=False):
    tier_origin: str | None
    tier_reason: str | None


async def delete_group_data(store: Neo4jStore, group_id: str) -> None:
    """Delete ONLY nodes and relationships belonging to ``group_id``."""
    gid = require_group_id(group_id)
    await store.execute_query_scoped(
        "MATCH (n {group_id: $group_id}) DETACH DELETE n",
        group_id=gid,
    )


async def upsert_source(
    store: Neo4jStore,
    *,
    group_id: str,
    source_id: str,
    case_id: str,
    kind: str,
    title: str,
    source_type: str,
    tier: int,
    speaker: str | None,
    speculative: bool,
    synthetic: bool,
    reference_time_ts: int,
    url: str | None,
    status: str,
    current_chunk: int,
    chunk_count: int,
    error: str | None = None,
    content_hash: str | None = None,
    image_ids: list[str] | None = None,
    brief_version: int | None = None,
    idempotency_key: str | None = None,
    pinned_template_version: str | None = None,
    pinned_template_id: str | None = None,
    tier_origin: str | None = None,
    tier_reason: str | None = None,
    pinned_thinking_extraction: str | None = None,
    pinned_thinking_classification: str | None = None,
    normalized_text_path: str | None = None,
    notes: str | None = None,
    transcription_origin: str | None = None,
    updated_at_ts: int = 0,
    created_at_ts: int = 0,
) -> dict[str, Any]:
    props = await store._upsert_node(
        "IG_Source",
        group_id=group_id,
        node_id=source_id,
        props={
            "case_id": case_id,
            "kind": kind,
            "title": title,
            "source_type": source_type,
            "tier": tier,
            "reliability_tier": tier,
            "speaker": speaker,
            "speculative": speculative,
            "synthetic": synthetic,
            "reference_time_ts": reference_time_ts,
            "url": url,
            "status": status,
            "current_chunk": current_chunk,
            "chunk_count": chunk_count,
            "error": error,
            "content_hash": content_hash,
            "image_ids_json": _dumps(image_ids) if image_ids is not None else None,
            "brief_version": brief_version,
            "idempotency_key": idempotency_key,
            "pinned_template_version": pinned_template_version,
            "pinned_template_id": pinned_template_id,
            "tier_origin": tier_origin,
            "tier_reason": tier_reason,
            "pinned_thinking_extraction": pinned_thinking_extraction,
            "pinned_thinking_classification": pinned_thinking_classification,
            "normalized_text_path": normalized_text_path,
            "notes": notes,
            "transcription_origin": transcription_origin,
            "updated_at_ts": updated_at_ts,
            "created_at_ts": created_at_ts,
        },
    )
    return store._decode_source(props)


async def update_source_tier(
    store: Neo4jStore,
    *,
    group_id: str,
    source_id: str,
    tier: int,
    **metadata: Unpack[_TierMetadata],
) -> dict[str, Any] | None:
    """Finalize a pending rating once, including its legacy support mirror."""
    gid = require_group_id(group_id)
    rows = await store.execute_query_scoped(
        "MATCH (c:IG_Case {group_id:$group_id}) "
        "SET c._mutation_lock=true REMOVE c._mutation_lock "
        "WITH c WHERE NOT coalesce(c.deletion_pending,false) "
        "MATCH (s:IG_Source {group_id: $group_id, id: $source_id}) "
        "WITH s, coalesce(s.tier_origin = 'pending', s.reliability_tier IS NULL) AS pending "
        "FOREACH (_ IN CASE WHEN pending THEN [1] ELSE [] END | "
        "SET s.tier = $tier, s.reliability_tier = $tier, s += $metadata) "
        "WITH s, pending "
        "OPTIONAL MATCH (sup:IG_FactSupport {group_id: $group_id, source_id: $source_id}) "
        "WHERE pending "
        "FOREACH (_ IN CASE WHEN sup IS NOT NULL THEN [1] ELSE [] END | "
        "SET sup.tier = $tier) "
        "RETURN properties(s) AS props",
        group_id=gid,
        params={"source_id": source_id, "tier": tier, "metadata": metadata},
    )
    return store._decode_source(dict(rows[0]["props"])) if rows else None
