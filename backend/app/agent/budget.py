"""Track F6 read progress and fit model requests to the turn budget."""

from collections.abc import Sequence
from dataclasses import dataclass, field

from pydantic import MISSING

from app.agent.dossier_shared import DossierBlocks
from app.agent.prompt import (
    _BRIEF_HEADING,
    _DIGEST_HEADING,
    _DOSSIER_HEADING,
    estimate_tokens,
    json_text,
)
from app.agent.schemas import AgentStoredNode, SourceTag
from app.config import Settings

_OMITTED_TOOL = (
    '{"code":"request_budget","message":"Tool result omitted for context budget"}'
)


@dataclass
class _ReadProgress:
    records: set[tuple[int, str, str]] = field(default_factory=set)
    ranges: dict[tuple[int, str, int], list[tuple[int, int]]] = field(
        default_factory=dict
    )

    def add(self, nodes: Sequence[AgentStoredNode]) -> bool:
        progress = False
        for node in nodes:
            if (
                node.kind != "step"
                or node.status != "done"
                or node.payload.name == "lookup"
            ):
                continue
            step = node.payload
            ids = [
                row["id"] for row in step.result_json.get("items", ()) if "id" in row
            ]
            if step.name == "case_overview":
                ids.append("")
            records = {(node.case_version, step.name, key) for key in ids}
            progress |= bool(records - self.records)
            self.records.update(records)
            for tag in step.issued_tags:
                if not isinstance(tag, SourceTag) or (
                    tag.chunk_index is MISSING or tag.char_range is MISSING
                ):
                    continue
                key = (tag.read_version, tag.source_id, tag.chunk_index)
                start, end = tag.char_range
                ranges = self.ranges.get(key, [])
                if any(left <= start and end <= right for left, right in ranges):
                    continue
                merged = []
                for left, right in ranges:
                    if end < left or right < start:
                        merged.append((left, right))
                    else:
                        start, end = min(start, left), max(end, right)
                self.ranges[key] = [*merged, (start, end)]
                progress = True
        return progress


def prepare_request(
    settings: Settings,
    messages,
    definitions,
    steps,
    dossier: DossierBlocks,
    *,
    final_reason=None,
):
    budget = settings.agent_request_token_budget
    completion = settings.agent_max_completion_tokens

    def size(request, tools):
        return estimate_tokens(json_text(request)) + (
            estimate_tokens(json_text(tools)) if tools else 0
        )

    if (
        final_reason is None
        and steps < settings.agent_max_steps
        and size(messages, definitions) + completion <= budget
    ):
        return False, messages, definitions

    request = [message.copy() for message in messages]
    system, brief, dossier_message, digest, _question, *native = request
    system["content"] += "\n" + (
        final_reason or "探索预算已用完，直接作答并说明哪些探索没有完成。"
    )
    offered = definitions if size(request, definitions) + completion <= budget else []

    def fits():
        return size(request, offered) + completion <= budget

    if fits():
        return True, request, offered
    system["content"] += (
        "\n请求预算限制了可用上下文。只根据保留的材料判断；依据不足时明确说明这一限制，"
        "不要将省略的内容当作不存在，也不要假定不同引文来自独立信源。"
    )
    for section, heading in ((digest, _DIGEST_HEADING), (brief, _BRIEF_HEADING)):
        section["content"] = heading
        if fits():
            return True, request, offered

    def set_dossier(blocks):
        dossier_message["content"] = "\n".join((_DOSSIER_HEADING, "\n\n".join(blocks)))

    # The current question, native tool calls, reasoning and their paired responses stay in order.
    set_dossier(())
    for message in reversed(native):
        if fits():
            break
        if message["role"] == "tool" and (
            estimate_tokens(json_text(message["content"]))
            > estimate_tokens(json_text(_OMITTED_TOOL))
        ):
            message["content"] = _OMITTED_TOOL
    if not fits():
        return None

    set_dossier(dossier.blocks)
    if fits():
        return True, request, offered

    retained = set()

    def retain(index):
        candidate = retained | {index}
        set_dossier(dossier.blocks[i] for i in sorted(candidate))
        if fits():
            retained.add(index)

    for index in dossier.evidence_indices:
        retain(index)
    if (
        dossier.evidence_indices
        and not retained
        and not any(
            message["role"] == "tool" and message["content"] != _OMITTED_TOOL
            for message in native
        )
    ):
        return None
    # Cross-references are only useful when all their cited passages are present.
    for index, dependencies in dossier.annotations:
        if dependencies <= retained:
            retain(index)
    set_dossier(dossier.blocks[i] for i in sorted(retained))
    return True, request, offered
