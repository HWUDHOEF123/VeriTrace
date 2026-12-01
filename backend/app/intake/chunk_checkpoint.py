"""Fingerprint and reuse graph-independent chunk extraction work [F1]."""

import json
import logging
from collections.abc import Sequence
from hashlib import sha256

from app.config import Settings
from app.graph.extractor import CLAIM_METADATA_PROMPT_VERSION
from app.graph.extractor_types import RawExtraction
from app.templates.registry import GENERAL_TEMPLATE_ID, get_template
from app.v2_store import Props

logger = logging.getLogger(__name__)


def _extraction_inputs(
    group_id: str,
    source: Props,
    chunk: Props,
    case_timezone: str,
    case_brief: str,
    known_aliases: Sequence[tuple[str, Sequence[str]]],
) -> dict:
    return {
        "group_id": group_id,
        "source_id": source["id"],
        "chunk_index": chunk["chunk_index"],
        "content": chunk["text"],
        "case_timezone": case_timezone,
        "case_brief": case_brief,
        "known_aliases": known_aliases,
        "thinking_level": source.get("pinned_thinking_extraction", "off"),
    }


def _raw_fingerprint(
    inputs: dict, reference_ts: int, source: Props, settings: Settings
) -> str:
    metadata = {
        name: source.get(name)
        for name in (
            "kind",
            "title",
            "title_origin",
            "tier_origin",
            "tier_reason",
            "reference_time_origin",
            "reference_time_reason",
            "brief_version",
            "pinned_thinking_classification",
            "speaker",
            "origin_key",
            "url",
            "transcription_origin",
        )
    }
    template = get_template(GENERAL_TEMPLATE_ID)
    return sha256(
        json.dumps(
            [
                inputs,
                reference_ts,
                source.get("reliability_tier", source.get("tier")),
                metadata,
                template.version,
                template.extraction_instructions,
                CLAIM_METADATA_PROMPT_VERSION,
                settings.llm_base_url,
                settings.llm_model,
                settings.llm_provider_profile,
                settings.llm_structured_output,
                settings.embedding_base_url,
                settings.embedding_model,
                settings.embedding_dim,
            ],
            sort_keys=True,
        ).encode()
    ).hexdigest()


def _saved_raw(chunk: Props, fingerprint: str) -> RawExtraction | None:
    try:
        checkpoint = json.loads(chunk.get("raw_extraction_json") or "{}")
        if checkpoint.get("input_fingerprint") == fingerprint:
            return RawExtraction.model_validate(checkpoint["raw"])
    except (AttributeError, KeyError, ValueError):
        logger.warning("Ignoring invalid raw extraction for chunk %s", chunk["id"])
    return None


def _raw_checkpoint(raw: RawExtraction, fingerprint: str) -> str:
    return json.dumps(
        {"input_fingerprint": fingerprint, "raw": raw.model_dump(mode="json")}
    )
