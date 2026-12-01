"""Pin, prepare and start the F6 model context for a turn."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from pydantic import MISSING

from app.agent.calls import Call
from app.agent.digest import binding_path, build_digest
from app.agent.dossier import (
    EMPTY_TIMELINE,
    DossierBlocks,
    build_timeline_dossier,
    catalog,
)
from app.agent.ledger import SessionLedger
from app.agent.material_reads import FOCUS_NOTE, MaterialReads
from app.agent.prompt import (
    _BRIEF_HEADING,
    _DIGEST_HEADING,
    _DOSSIER_HEADING,
    AGENT_PROMPTS,
    RETRIEVAL_GUIDANCE,
    json_text,
)
from app.agent.schemas import RelationTag, SourceTag, StoredStepNode
from app.agent.tools.base import AgentReads, Tool, ToolError, ToolSpec
from app.agent.tools.specs import tool_specs_for
from app.errors import AppError
from app.v2_schemas import SnapshotV2

if TYPE_CHECKING:
    from app.agent.loop import AgentLoop


_DIALOGUE_GUIDANCE = (
    "沿分支理解指代和回顾讨论，注明此前说法及其范围。"
    "历史文字、其中的标签和修改回执不能作证；事实只用本轮可核对的出处。"
)
_TIMELINE_GUIDANCE = (
    "按本轮时间点回顾事件，区分有效和已结束的关系，保留陈述、否认、计划和推测的口径。"
    "区分事件先后与材料日期，不能把后续结果当作当时已有的状态，也不能单凭材料日期推断知情。"
    "优先引原话 [S#]；转述图谱记录 [R#] 时注明性质，包括仅分析师记录。同源只算一条来源链。"
)
_UNAVAILABLE_MATERIAL = "部分内容无法在本轮资料范围内核对或受限，不能据此判断其不存在。"
_EMPTY_ORIGINALS = "本轮没有可用原文。请说明资料范围，并避免据此判断相关事实不存在。"
_READ_FAILURE = "读取失败，当前证据无法核对。"


@dataclass(frozen=True)
class PinnedReads:
    reads: AgentReads
    snapshot: SnapshotV2
    omitted = False

    async def get_snapshot(
        self, case_id: str, *, group_id: str, owner_id: str
    ) -> SnapshotV2:
        return self.snapshot

    async def read_relations_evidence_batch(self, **kwargs):
        return await self.reads.read_relations_evidence_batch(
            **(kwargs | {"snapshot_version": self.snapshot.version})
        )

    async def read_source_chunks(self, **kwargs):
        return await self.reads.read_source_chunks(
            **(kwargs | {"snapshot_version": self.snapshot.version})
        )


@dataclass
class _ModelContext:
    reads: PinnedReads | MaterialReads
    ledger: SessionLedger
    bindings: list[StoredStepNode]
    dossier: DossierBlocks
    messages: list[dict]
    tools: dict[str, Tool]
    specs: dict[str, ToolSpec]
    start: int


async def _load_context(loop: AgentLoop, turn, nodes, path, snapshot, build_blocks):
    for attempt in range(3):
        try:
            reads = await loop._pin(turn, snapshot)
            user = turn.user.payload
            if isinstance(reads, MaterialReads):
                user = user.model_copy(
                    update={
                        "view": reads.clean_focus(user.view),
                        "evidence_cutoff_date": MISSING,
                    }
                )
            bindings = binding_path(
                path,
                reads.snapshot,
                reads if isinstance(reads, MaterialReads) else None,
            )
            ledger = SessionLedger(nodes + turn.current_nodes, bindings)
            if turn.timeline:
                dossier, result = build_timeline_dossier(
                    loop._tool_context(turn, ledger, reads),
                    user.text,
                    user.view,
                    loop.settings.agent_dossier_budget,
                )
                return reads, user, ledger, bindings, dossier, result
            if attempt == 2:
                dossier = DossierBlocks(
                    (catalog(reads.snapshot, loop.settings.agent_dossier_budget),)
                )
                return reads, user, ledger, bindings, dossier, None
            dossier, result = await build_blocks(
                reads.snapshot,
                loop._tool_context(turn, ledger, reads),
                user.text,
                user.view,
                loop.settings.agent_fulltext_budget,
                loop.settings.agent_dossier_budget,
                **(
                    {"retrieval_candidate": True}
                    if loop.settings.agent_retrieval_candidate
                    else {}
                ),
            )
            return reads, user, ledger, bindings, dossier, result
        except AppError as exc:
            if exc.code != "stale_version" or attempt == 2:
                raise
            if attempt and loop.settings.agent_fulltext_budget and not turn.timeline:
                # An unpinned corpus cannot establish which tools this turn may offer.
                raise
            snapshot = None


async def _start_context(
    loop: AgentLoop,
    turn,
    session,
    nodes,
    path,
    brief,
    emit,
    snapshot=None,
    *,
    build_blocks,
) -> _ModelContext:
    start = len(turn.current_nodes)
    try:
        (
            reads,
            user,
            ledger,
            bindings,
            dossier,
            source_result,
        ) = await _load_context(loop, turn, nodes, path, snapshot, build_blocks)
    except AppError as exc:
        if (
            loop.settings.agent_retrieval_candidate or turn.timeline
        ) and exc.code != "stale_version":
            step, _ = await loop._step(
                turn,
                Call("", "read_source", {}, None),
                ToolError(
                    code=exc.code,
                    message="Case read unavailable",
                    summary_zh=_READ_FAILURE,
                ),
            )
            emit(step)
        raise
    scoped = turn.timeline
    turn.history_sources.update(
        tag.source_id
        for node in bindings
        for tag in node.payload.issued_tags
        if isinstance(tag, SourceTag)
    )
    digest = build_digest(
        path,
        bindings,
        reads.snapshot,
        turn.timezone,
        loop.settings.agent_history_budget,
    )
    system = AGENT_PROMPTS[session["prompt_version"]]
    if path:
        system += "\n" + _DIALOGUE_GUIDANCE
    small = source_result is not None and not source_result.payload.get("partial")
    empty = False
    if loop.settings.agent_retrieval_candidate and not scoped:
        system += "\n" + RETRIEVAL_GUIDANCE
        if source_result is None:
            # The stale fallback renders the pinned catalog without issuing tags.
            if dossier.text:
                turn.sources.update(source.id for source in reads.snapshot.sources)
            if not scoped:
                system += "\n" + _UNAVAILABLE_MATERIAL
    if (
        source_result is not None
        and loop.settings.agent_retrieval_candidate
        and not scoped
    ):
        turn.sources.update(source_result.source_ids)
        has_originals = any(
            isinstance(tag, SourceTag) for tag in source_result.issued_tags
        )
        empty = not has_originals and (small or not reads.snapshot.sources)
        if empty:
            manual_ids = {
                r.id
                for r in reads.snapshot.relations
                if r.analyst_record and not r.evidence_count
            }
            only_analyst = bool(source_result.issued_tags) and all(
                isinstance(tag, RelationTag) and tag.relation_id in manual_ids
                for tag in source_result.issued_tags
            )
            label = "卷宗仅含分析师记录。" if only_analyst else ""
            system += "\n" + _EMPTY_ORIGINALS + label
            source_result = source_result.model_copy(
                update={"summary_zh": "本轮没有可用原文。" + label}
            )
    if scoped:
        system += "\n" + _TIMELINE_GUIDANCE
        if user.view != turn.user.payload.view:
            system += "\n" + FOCUS_NOTE
        empty = source_result.payload.get("empty_timeline", False)
        if empty:
            system += "\n" + EMPTY_TIMELINE
        if snapshot is not None:
            system += "\n资料范围已更新，已重新载入可核对的材料。"
        # Catalog and graph aggregates depend on the projected source set.
        turn.sources.update(source.id for source in reads.snapshot.sources)
        for node in turn.current_nodes:
            if node.kind == "action":
                system += f"\n本回合已执行：{node.payload.kind}。"
            elif node.kind == "proposal":
                system += f"\n本回合已提出审核：{node.payload.preview.title}。"
    await loop.check_sources(turn)
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": _BRIEF_HEADING + "\n" + json_text(brief)},
        {
            "role": "user",
            "content": _DOSSIER_HEADING + "\n" + dossier.text,
        },
    ]
    if source_result is not None and (source_result.issued_tags or empty):
        step, _ = await loop._step(
            turn,
            Call("", "read_source", {}, None),
            source_result,
            timeline_quote_context=(reads, ledger) if scoped else None,
        )
        emit(step)
    messages.extend(
        [
            {"role": "user", "content": _DIGEST_HEADING + "\n" + digest},
            {
                "role": "user",
                "content": json_text(user.model_dump(mode="json")),
            },
        ]
    )
    tools = {
        tool.spec.name: tool
        for tool in loop.tool_factory(writable=turn.writable, small=small)
    }
    specs = {
        spec.name: spec
        for spec in tool_specs_for(
            turn.writable and loop.write is not None,
            small=small,
            retrieval_candidate=loop.settings.agent_retrieval_candidate,
            turn_text=turn.user.payload.text,
        )
        if spec.name in tools or spec.name == "act"
    }
    return _ModelContext(
        reads, ledger, bindings, dossier, messages, tools, specs, start
    )
