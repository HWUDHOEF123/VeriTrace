"""Versioned case template registry (pure Pydantic configs, no executable logic)."""

from __future__ import annotations

from app.errors import not_found
from app.templates.models import (
    TemplateConfig,
    TierDescription,
)

GENERAL_TEMPLATE_ID = "general"

_GENERAL = TemplateConfig(
    id=GENERAL_TEMPLATE_ID,
    version="2.0.0",
    name="通用调查",
    description="从来源中提取实体、事实及其发生时间。",
    default_granularity="day",
    default_timezone="UTC",
    tiers=[
        TierDescription(tier=1, label="T1 · 高可靠度", description="可核实的直接记录"),
        TierDescription(
            tier=2, label="T2 · 中可靠度", description="来源可追溯的间接记录"
        ),
        TierDescription(
            tier=3, label="T3 · 低可靠度", description="依据不足或尚待核实"
        ),
    ],
    extraction_instructions=(
        "请用简体中文（zh-CN）编写事实与实体摘要。每条事实只表达一个可独立被否定、截止或核实的主张。"
        "同一主体兼任多个职务、作出多项承诺或处于多个可分别结束的状态时，分别提取。"
        "标题与正文、图像描述与 OCR 转录重复同一主张时，只提取一次。"
        "同一实体使用其原文规范名称，保留别名。优先使用具体的核心关系类型。"
        "有文本依据但不符合具体关系类型的事实，仍须以 RELATED_TO 保留。"
        "区分主张的语气和来源的可靠度。对否认、计划、推测和明确陈述，"
        "分别使用 denied、planned、suspected 和 stated。记录转述者 asserted_by。"
        "用语气、asserted_by 和原文证据保留传闻、公告的转述口径，避免另建重复的 RELATED_TO；"
        "发布或撤回本身有独立调查价值时，可以另外提取该行为。"
        "按原文区分已发生与尚未发生的事件，保留每个主张明确给出的起止时间。"
    ),
)


def list_templates() -> list[TemplateConfig]:
    return [_GENERAL]


def get_template(template_id: str, version: str | None = None) -> TemplateConfig:
    if template_id != _GENERAL.id or version not in (None, _GENERAL.version):
        raise not_found(f"Template '{template_id}' version '{version}' not found")
    return _GENERAL
