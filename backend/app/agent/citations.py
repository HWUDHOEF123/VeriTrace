"""Validate branch-scoped citation membership and current provenance [F6]."""

import re

from pydantic import MISSING

from app.agent.schemas import (
    AgentCitationFlag,
    AgentCitationItem,
    AgentCitations,
    IssuedTag,
    RelationTag,
    SourceTag,
)
from app.v2_schemas import SnapshotV2

_TAG = re.compile(r"\[([RS]\d+)\]")
_LIST = re.compile(r"^ {0,3}(?:[-+*]|\d+[.)])\s+(.+?)\s*$")
_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
_HEADING = re.compile(r"^ {0,3}##[ \t]+(.*)$")


def _markdown_lines(text: str):
    fence = None
    for index, line in enumerate(text.splitlines()):
        marker = _FENCE.match(line)
        if fence:
            if (
                marker
                and marker[1][0] == fence[0]
                and len(marker[1]) >= len(fence)
                and not line[marker.end() :].strip()
            ):
                fence = None
            continue
        if marker:
            fence = marker[1]
            yield index, ""
            continue
        yield index, line


def split_next_steps(text: str) -> tuple[str, list[str]]:
    lines = list(_markdown_lines(text))
    headings = [
        (index, match[1].strip())
        for index, line in lines
        if (match := _HEADING.match(line))
    ]
    if not headings or headings[-1][1] != "下一步":
        return text.strip(), []
    start = headings[-1][0]
    section = [line for index, line in lines if index > start]
    items = [item[1] for line in section if (item := _LIST.match(line))]
    if not items:
        paragraphs = re.split(r"\n\s*\n", "\n".join(section))
        items = [p.strip() for p in paragraphs if p.strip()]
    return "".join(text.splitlines(keepends=True)[:start]).rstrip(), items[:3]


class CitationSnapshot:
    def __init__(self, snapshot: SnapshotV2) -> None:
        self.snapshot = snapshot
        self.relations = {item.id: item for item in snapshot.relations}
        self.sources = {item.id: item for item in snapshot.sources}
        self.evidences = {
            ev.id: ev for rel in snapshot.relations for ev in rel.evidences
        }

    def checkable(self, binding: IssuedTag) -> bool:
        if isinstance(binding, RelationTag):
            return binding.relation_id in self.relations
        return binding.source_id in self.sources

    def item(self, tag: str, binding: IssuedTag | None) -> AgentCitationItem:
        flags: list[AgentCitationFlag] = []
        if isinstance(binding, RelationTag):
            relation = self.relations.get(binding.relation_id)
            if relation is None:
                flags.extend(("invalid", "deleted"))
            else:
                if relation.verification_state == "refuted":
                    flags.append("refuted")
                if relation.is_unsourced_hypothesis:
                    flags.append("hypothesis")
                if relation.evidence_count == 0:
                    flags.append("unsourced")
                if relation.has_synthetic_evidence:
                    flags.append("synthetic")
                if relation.version != binding.relation_version:
                    flags.append("changed")
            return AgentCitationItem(
                tag=tag, relation_id=binding.relation_id, flags=flags
            )
        if isinstance(binding, SourceTag):
            source = self.sources.get(binding.source_id)
            if source is None:
                flags.extend(("invalid", "deleted"))
            elif source.synthetic:
                # The snapshot may cap out the excerpt but still has its source.
                flags.append("synthetic")
            elif (
                binding.evidence_id is not MISSING
                and (evidence := self.evidences.get(binding.evidence_id)) is not None
                and evidence.synthetic
            ):
                flags.append("synthetic")
            return AgentCitationItem(
                tag=tag,
                source_id=binding.source_id,
                chunk_index=binding.chunk_index,
                flags=flags,
            )
        return AgentCitationItem(tag=tag, flags=["invalid"])


def validate_citations(
    answer: str, bindings: dict[str, IssuedTag], current: CitationSnapshot
) -> AgentCitations:
    return AgentCitations(
        items=[
            current.item(tag, bindings.get(tag))
            for tag in dict.fromkeys(_TAG.findall(answer))
        ],
        judgments=[],
    )
