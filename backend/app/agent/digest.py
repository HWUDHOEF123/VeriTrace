"""Deterministic root-to-parent digest [F6]."""

from pydantic import MISSING

from app.agent.ledger import issued_tags
from app.agent.material_reads import MaterialReads
from app.agent.prompt import estimate_tokens
from app.agent.schemas import (
    AgentStoredNode,
    RelationTag,
    StoredStepNode,
    StoredUserNode,
)
from app.agent.tools._common import Scope, format_case_time
from app.agent.tree import REDACTED
from app.v2_schemas import SnapshotV2


def dialogue_path(
    path: list[AgentStoredNode], tool_markers: tuple[str, ...]
) -> list[AgentStoredNode]:
    text_nodes = {
        node.id: node
        for node in path
        if node.kind == "user" or node.kind == "assistant"
    }
    safe = {
        key
        for key, node in text_nodes.items()
        if node.payload.text != REDACTED
        and not any(marker in node.payload.text for marker in tool_markers)
    }
    completed = {
        node.turn_id
        for node in text_nodes.values()
        if node.kind == "assistant" and node.id in safe and node.turn_id in safe
    }
    return [node for node in path if node.turn_id in completed]


def binding_path(
    path: list[AgentStoredNode],
    snapshot: SnapshotV2,
    material: MaterialReads | None,
) -> list[StoredStepNode]:
    """Reuse immutable bindings only after checking the current evidence scope."""
    if not path:
        return []
    scope = Scope(snapshot, False)
    visible_evidence = {
        (ev.id, ev.source_id, ev.chunk_index)
        for relation in scope.relations.values()
        if relation.id not in scope.hidden_relations
        for ev in relation.evidences
    }
    legacy = {
        node.id
        for node in path
        if node.kind == "user"
        and node.payload.evidence_cutoff_date not in (MISSING, None)
    }
    steps = []
    for node in path:
        if (
            node.kind != "step"
            or node.status != "done"
            or node.turn_id in legacy
            or node.payload.result_json.get("message") == REDACTED
        ):
            continue
        verified = []
        for binding in node.payload.issued_tags:
            if isinstance(binding, RelationTag):
                relation = scope.relations.get(binding.relation_id)
                if relation is not None and relation.id not in scope.hidden_relations:
                    verified.append(binding)
                continue
            if (
                binding.source_id not in scope.sources
                or binding.source_id not in node.source_ids
                or binding.read_version != snapshot.version
                or binding.chunk_index is MISSING
                or binding.chunk_index < 0
            ):
                continue
            quote = node.payload.quotes.get(binding.tag, "")
            if binding.char_range is MISSING:
                if material is None and binding.evidence_id is not MISSING and quote:
                    verified.append(binding)
                continue
            start, end = binding.char_range
            if (
                0 <= start < end
                and len(quote) == min(end - start, 600)
                and (
                    material.allows_source_tag(binding, quote)
                    if material is not None
                    else binding.evidence_id is MISSING
                    or (binding.evidence_id, binding.source_id, binding.chunk_index)
                    in visible_evidence
                    or any(
                        len(r.evidences) < r.evidence_count
                        for r in scope.relations.values()
                        if r.id not in scope.hidden_relations
                    )
                )
            ):
                verified.append(binding)
        if verified:
            steps.append(
                node.model_copy(
                    update={
                        "payload": node.payload.model_copy(
                            update={"issued_tags": verified}
                        )
                    }
                )
            )
    return steps


def _scope_label(question: StoredUserNode, timezone: str) -> str:
    payload = question.payload
    if payload.evidence_cutoff_date not in (MISSING, None):
        return f"仅用截至 {payload.evidence_cutoff_date} 的材料"
    if payload.time_scope == "timeline":
        ts = payload.view.as_of_ts
        try:
            time = format_case_time(ts, timezone, exact=True)
        except OverflowError:
            time = f"{ts} 毫秒（超出日历显示范围）"
        return f"时间轴 · {time}"
    return "全案分析"


def build_digest(
    path: list[AgentStoredNode],
    bindings_path: list[StoredStepNode],
    snapshot: SnapshotV2,
    timezone: str,
    budget: int,
) -> str:
    questions = {node.id: node for node in path if node.kind == "user"}
    turns = [
        (
            _scope_label(questions[node.turn_id], timezone),
            questions[node.turn_id].payload.text,
            node.payload.text,
        )
        for node in path
        if node.kind == "assistant"
    ]
    bindings = issued_tags(bindings_path)
    scope = Scope(snapshot, False)
    tags, writes = [], []
    for tag in sorted(bindings, key=lambda name: (name[0], int(name[1:]))):
        binding = bindings[tag]
        if isinstance(binding, RelationTag):
            relation = scope.relations[binding.relation_id]
            desc = f"关系 {relation.statement or relation.predicate}（版本 {binding.relation_version}）"
        else:
            desc = f"信源 {scope.sources[binding.source_id].title}"
            if binding.chunk_index is not MISSING:
                desc += f"，第 {binding.chunk_index + 1} 块"
            desc += f"（读取版本 {binding.read_version}）"
        tags.append(f"- [{tag}] {desc}")
    for node in path:
        if node.kind in {"action", "proposal"}:
            kind = "动作" if node.kind == "action" else "提议"
            writes.append(f"- {kind} · {node.payload.kind} · {node.status}")

    drift = ""
    if path and path[-1].case_version != snapshot.version:
        drift = f"图谱已从 v{path[-1].case_version} 更新到 v{snapshot.version}\n\n"
    omitted = 0

    def render() -> str:
        blocks = [
            f"范围：{label}\n问题：{question}\n回答：\n{answer}"
            for label, question, answer in turns
        ]
        if omitted:
            blocks.insert(0, f"（已省略 {omitted} 个回合）")
        return drift + "\n\n".join(
            title + "\n" + (separator.join(lines) if lines else "（无）")
            for title, separator, lines in (
                ("## 已完成回合", "\n\n", blocks),
                ("## 可核对的标签", "\n", tags),
                ("## 动作与提议", "\n", writes),
            )
        )

    digest = render()
    for index, (label, question, answer) in enumerate(turns):
        if estimate_tokens(digest) <= budget:
            return digest
        turns[index] = (label, question, answer[:300])
        digest = render()
    while turns and estimate_tokens(digest) > budget:
        turns.pop(0)
        omitted += 1
        digest = render()
    # Very long branches can exhaust the budget with tag and action lines alone.
    for lines in (tags, writes):
        while lines and estimate_tokens(digest) > budget:
            lines.pop()
            digest = render()
    return digest if estimate_tokens(digest) <= budget else ""
