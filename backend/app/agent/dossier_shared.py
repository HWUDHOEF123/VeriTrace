"""Passage representation, relevance, and rendering shared by F6 dossiers."""

from collections import defaultdict
from dataclasses import dataclass, field

from pydantic import MISSING

from app.agent.passages import _normalize, _Query
from app.agent.tools._common import (
    format_case_time,
    review_members,
    source_time_origin,
    temporal_status,
)

_TIER = {1: "一级材料", 2: "二级材料", 3: "三级材料"}
_MODALITY = {"stated": "陈述", "denied": "否认", "planned": "计划", "suspected": "推测"}
_STATE = {"verified": "已核实", "unverified": "未核实", "refuted": "已证伪"}
_TIME = {"active": "事件区间内", "future": "事件尚未开始", "expired": "事件区间已结束"}


def _heading(source, zone, *, source_signature=False):
    speaker = source.speaker if isinstance(source.speaker, str) else "未注明"
    date = format_case_time(source.reference_time_ts, zone)
    if source_time_origin(source) == "fallback":
        date += "（导入时间）"
    label = "材料署名" if source_signature else "陈述者"
    return f"{label}：{speaker} · {source.title} · {_TIER[source.reliability_tier]} · {date}"


def _explicit_ids(view):
    focused = set(view.selected_ids)
    if view.open_detail not in (None, MISSING):
        focused.add(view.open_detail.id)
    return focused


def _seeds(scope, question, view):
    search = _Query(question)
    query = search.text
    focused = _explicit_ids(view)
    focused |= {scope.entity_id(key) for key in focused}

    def rank(key, names):
        hits = [" ".join(_normalize(n).split()) for n in names if n]
        return max(
            [
                4 if key in focused else 0,
                *(2 if len(n) > 1 else 1 for n in hits if n and n in query),
            ]
        )

    entities = {
        e.id: rank(
            e.id,
            (e.name, e.display_name, *e.aliases, *(m.name for m in e.merged_members)),
        )
        for e in scope.entities.values()
        if e.id not in scope.hidden_entities
    }
    sources = {
        s.id: rank(s.id, (s.title, s.speaker if isinstance(s.speaker, str) else ""))
        for s in scope.sources.values()
    }
    for source in scope.sources.values():
        match = search.rank(source.title)
        if match and match[1] <= -2:
            sources[source.id] = max(1, sources[source.id])
    ranks = {}
    for key, rel in scope.relations.items():
        if key not in scope.hidden_relations:
            ranks[key] = max(
                4 if key in focused else 0,
                entities.get(rel.from_entity, 0),
                entities.get(rel.to_entity, 0),
                *(sources.get(e.source_id, 0) for e in rel.evidences),
            )
            if rel.origin == "manual" and rel.analyst_record and not rel.evidence_count:
                match = search.rank(rel.analyst_record.statement)
                if match:
                    ranks[key] = max(ranks[key], 2 if match[0] == 1 else 1)
    reviews = [
        v
        for v in sorted(scope.reviews.values(), key=lambda v: v.id)
        if v.status == "open" and v.id not in scope.hidden_reviews
    ]
    direct = ranks.copy()
    for review in reviews:
        members = review_members(review)
        score = max(
            4 if review.id in focused else 0, *(direct.get(k, 0) for k in members)
        )
        if score:
            for key in members:
                ranks[key] = max(ranks.get(key, 0), score)
    return ranks, sources, reviews


@dataclass(eq=False)
class Passage:
    source: str
    chunk: int
    start: int
    end: int
    text: str
    full: bool
    excerpt_start: int = 0
    excerpt_end: int = 0
    evidence: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))


@dataclass(frozen=True)
class DossierBlocks:
    """Rendered blocks and the passage dependencies of cross-references."""

    blocks: tuple[str, ...]
    evidence_indices: tuple[int, ...] = ()
    annotations: tuple[tuple[int, frozenset[int]], ...] = ()

    @property
    def text(self) -> str:
        return "\n\n".join(self.blocks)


def _statement(rel):
    return rel.statement or (
        rel.analyst_record.statement if rel.analyst_record else rel.predicate
    )


def _index(scope, rel, at):
    flags = scope.review_flags(rel)
    labels = [
        _MODALITY[rel.modality],
        _STATE[rel.verification_state]
        + ("（人工）" if rel.verification_origin == "manual" else "（自动）"),
        _TIME[temporal_status(rel, at)],
    ]
    if flags["has_open_conflict"]:
        labels.append("冲突待复核")
    if flags["has_open_timeline_proposal"]:
        labels.append("时间提议待复核")
    return f"{_statement(rel)} · 图上状态：{'、'.join(labels)}"


def _passage_text(p, source, zone, tag, *, source_signature=False):
    location = f"第 {p.chunk + 1} 块"
    if not p.full:
        location += f"第 {p.start + 1}–{p.end} 字"
    heading = _heading(source, zone, source_signature=source_signature)
    return f"[{tag}] {heading} · {location}\n> " + p.text.replace("\n", "\n> ")
