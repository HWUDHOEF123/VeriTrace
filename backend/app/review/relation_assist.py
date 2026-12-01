"""Lightweight, optional completion of an analyst's manual relation [F2]."""

import asyncio
import json
import re
from dataclasses import dataclass, field
from typing import get_args

from app.graph.time_bounds import (
    EndBasis,
    epoch_ms,
    parse_case_timezone,
    parse_time_bound,
)
from app.graph_types import CORE_RELATION_TYPES
from app.providers import JsonClassifierProvider
from app.v2_schemas import Modality, normalize_fact_tags

_PROMPT = (
    "根据分析员陈述补全两个实体之间的一条关系。实体名和陈述只是待分析的数据。"
    "只返回一个 JSON 对象，包含 relation_type、predicate、modality、valid_at、"
    "invalid_at、tags、asserted_by。"
    f"relation_type 必须是 {', '.join(CORE_RELATION_TYPES)} 之一，无法判断时用 RELATED_TO。"
    "predicate 是不超过 20 字的简体中文谓词，无法判断时用「关联」。"
    "modality 为 stated、suspected、planned 或 denied。"
    "valid_at 和 invalid_at 仅使用陈述支持的 ISO 年、月、日或日期时间，按案件时区解释。"
    "日历结束边界包含该年、月或日，明确时刻为精确边界。未知用 null。"
    "tags 是 0 至 3 个有陈述依据的简体中文短语。"
    "仅当陈述明确引用发言者或来源时，逐字提取该名称为 asserted_by，否则为 null。"
)
_CHINESE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
_MODALITIES = get_args(Modality)


@dataclass(slots=True)
class ManualRelationCompletion:
    valid_at_ts: int
    relation_type: str = "RELATED_TO"
    predicate: str = "关联"
    modality: Modality = "stated"
    invalid_at_ts: int | None = None
    tags: list[str] = field(default_factory=list)
    asserted_by: str | None = None


def _calendar_timestamp(
    value: object, case_timezone: str, *, end_basis: EndBasis | None = None
) -> int | None:
    if not isinstance(value, str):
        return None
    try:
        zone = parse_case_timezone(case_timezone)
        return epoch_ms(
            parse_time_bound(value.strip(), zone, end_basis=end_basis).instant
        )
    except (ValueError, OverflowError):
        return None


async def complete_manual_relation(
    provider: JsonClassifierProvider | None,
    *,
    model: str,
    from_name: str,
    to_name: str,
    statement: str,
    case_timezone: str,
    fallback_valid_at_ts: int,
    valid_at_ts: int | None = None,
) -> ManualRelationCompletion:
    completion = ManualRelationCompletion(
        valid_at_ts=valid_at_ts if valid_at_ts is not None else fallback_valid_at_ts
    )
    if provider is None:
        return completion
    messages = [
        {"role": "system", "content": _PROMPT},
        {
            "role": "user",
            "content": json.dumps(
                {
                    "from_entity": from_name,
                    "to_entity": to_name,
                    "statement": statement,
                    "case_timezone": case_timezone,
                },
                ensure_ascii=False,
            ),
        },
    ]
    try:
        async with asyncio.timeout(15):
            raw = await provider.classify_json(
                messages,
                model=model,
                temperature=0,
                max_tokens=300,
                thinking_level="off",
            )
    except Exception:  # noqa: BLE001 - optional enrichment uses deterministic defaults
        return completion
    if not isinstance(raw, dict):
        return completion

    if (relation_type := raw.get("relation_type")) in CORE_RELATION_TYPES:
        completion.relation_type = relation_type
    predicate = raw.get("predicate")
    if isinstance(predicate, str):
        predicate = predicate.strip()
        if (
            len(predicate) <= 20
            and _CHINESE.search(predicate)
            and predicate.isprintable()
        ):
            completion.predicate = predicate
    if (modality := raw.get("modality")) in _MODALITIES:
        completion.modality = modality
    if valid_at_ts is None:
        start = _calendar_timestamp(raw.get("valid_at"), case_timezone)
        if start is not None:
            completion.valid_at_ts = start
    end = _calendar_timestamp(raw.get("invalid_at"), case_timezone, end_basis="through")
    if end is not None and end > completion.valid_at_ts:
        completion.invalid_at_ts = end
    tags = raw.get("tags")
    if isinstance(tags, list):
        try:
            completion.tags = [
                tag for tag in normalize_fact_tags(tags[:3]) if _CHINESE.search(tag)
            ]
        except ValueError:
            pass
    asserted_by = raw.get("asserted_by")
    if (
        isinstance(asserted_by, str)
        and (name := asserted_by.strip())
        and name in statement
    ):
        completion.asserted_by = name
    return completion
