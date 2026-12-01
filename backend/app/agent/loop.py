"""One native model conversation and one monotonic deadline per F6 turn."""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable, Sequence
from contextlib import aclosing
from dataclasses import dataclass, field
from uuid import uuid4

from app.agent.budget import _ReadProgress, prepare_request
from app.agent.calls import Call, function_specs
from app.agent.citations import CitationSnapshot, split_next_steps, validate_citations
from app.agent.context import _READ_FAILURE, PinnedReads, _ModelContext, _start_context
from app.agent.digest import binding_path, dialogue_path
from app.agent.dossier import DossierBlocks, build_dossier_blocks
from app.agent.ledger import (
    EXACT_QUOTE_DIGESTS,
    SessionLedger,
    issued_tags,
    quote_digest,
)
from app.agent.material_reads import MaterialReads
from app.agent.prompt import json_text
from app.agent.schemas import (
    ActAppliedResult,
    ActProposedResult,
    AgentActionData,
    AgentActionEvent,
    AgentCitationsEvent,
    AgentDoneData,
    AgentDoneEvent,
    AgentProposalData,
    AgentProposalEvent,
    AgentReasoningEvent,
    AgentSSEEvent,
    AgentStepData,
    AgentStepEvent,
    AgentStoredNode,
    AgentTextData,
    AgentTokenEvent,
    AssistantPayloadInternal,
    RelationTag,
    StepPayloadInternal,
    StoredActionNode,
    StoredAssistantNode,
    StoredProposalNode,
    StoredStepNode,
    StoredUserNode,
)
from app.agent.stream_guard import AnswerBuffer, _retry_reason
from app.agent.tools.base import (
    AgentReads,
    Tool,
    ToolContext,
    ToolError,
    ToolResult,
)
from app.agent.tools.lookup import LookupTool
from app.agent.tree import AgentScope, TurnStopped, completed_parent
from app.config import Settings
from app.errors import AppError
from app.providers import (
    MAX_AGENT_CALLS_PER_ROUND,
    TOOL_MARKUP_BY_PROFILE,
    AgentCompletion,
    AgentDelta,
    AgentProvider,
)
from app.v2_schemas import SnapshotV2, ThinkingLevel

__all__ = [
    "AgentLoop",
    "DossierBlocks",
    "Emit",
    "PinnedReads",
    "RepeatedHypothesis",
    "Turn",
    "WriteCall",
    "WriteExecutor",
    "WriteReceipt",
    "build_dossier_blocks",
]

logger = logging.getLogger(__name__)
Emit = Callable[[AgentSSEEvent], None]

_BUDGET_LIMIT = "请求预算不足，当前回合无法纳入足够材料，无法作出有据的判断。"
_ANSWER_RETRY = "不能再调用工具。直接回答，可回顾此前讨论，事实仅用本轮获得的材料。说明未完成的探索，不要复述计划。"
_RETRIEVAL_STOP = "连续读取未获得新材料或记录。请直接作答，说明仍无法核对的地方。"
_TIMELINE_DRIFT_STOP = (
    "资料范围连续更新。请根据已提供的材料直接作答，并说明仍无法核对的地方。"
)
_SCOPE_CHANGED = ToolError(
    code="stale_version",
    message="Pinned material changed",
    summary_zh="资料范围已更新，请重新查询。",
)


@dataclass(frozen=True)
class WriteCall:
    """A3 persists the returned receipt in the same transaction as the graph mutation."""

    scope: AgentScope
    user: StoredUserNode
    node_id: str
    parent_id: str
    seq: int
    args: dict
    source_ids: frozenset[str]
    deletion_version: int


@dataclass(frozen=True)
class WriteReceipt:
    node: StoredActionNode | StoredProposalNode
    result: ActAppliedResult | ActProposedResult


class RepeatedHypothesis:
    """A historical acknowledgment without a new action receipt."""


WriteExecutor = Callable[
    [WriteCall], Awaitable[WriteReceipt | RepeatedHypothesis | ToolError]
]


@dataclass
class Turn:
    scope: AgentScope
    user: StoredUserNode
    deletion_version: int
    thinking: ThinkingLevel
    timezone: str
    writable: bool
    started: float
    deadline: float
    get_brief: Callable[[], Awaitable[str]]
    sources: set[str] = field(default_factory=set)
    history_sources: set[str] = field(default_factory=set)
    request_sources: set[str] = field(default_factory=set)
    current_nodes: list[AgentStoredNode] = field(default_factory=list)
    scoped_write_receipts: dict[str | tuple[str, str], tuple[dict, dict]] = field(
        default_factory=dict
    )
    steps: int = 0
    first_token_ms: int | None = None
    first_output_ms: int | None = None

    @property
    def timeline(self) -> bool:
        return self.user.payload.time_scope == "timeline"

    @property
    def parent_id(self) -> str:
        return self.current_nodes[-1].id if self.current_nodes else self.user.id

    @property
    def seq(self) -> int:
        return len(self.current_nodes) + 1

    def elapsed_ms(self) -> int:
        return int((asyncio.get_running_loop().time() - self.started) * 1000)


class AgentLoop:
    def __init__(
        self,
        settings: Settings,
        provider: AgentProvider,
        reads: AgentReads,
        store,
        tool_factory: Callable[..., Sequence[Tool]],
        *,
        write: WriteExecutor | None = None,
        new_id: Callable[[], str] = lambda: uuid4().hex,
        now: Callable[[], int],
    ) -> None:
        self.settings = settings
        self.tool_markers = TOOL_MARKUP_BY_PROFILE.get(
            settings.llm_provider_profile, ()
        )
        self.marker_prefixes = tuple(
            marker[:end]
            for marker in self.tool_markers
            for end in range(1, len(marker))
        )
        self.provider = provider
        self.reads = reads
        self.store = store
        self.tool_factory = tool_factory
        self.write = write
        self.new_id = new_id
        self.now = now

    async def _snapshot(self, turn: Turn) -> SnapshotV2:
        scope = turn.scope
        return await self.reads.get_snapshot(
            scope.case_id, group_id=scope.group_id, owner_id=scope.owner_id
        )

    async def _pin(
        self, turn: Turn, snapshot: SnapshotV2 | None = None
    ) -> PinnedReads | MaterialReads:
        if snapshot is None:
            snapshot = await self._snapshot(turn)
        if not turn.timeline:
            return PinnedReads(self.reads, snapshot)

        from app.agent.material_reads import project_material_reads

        return await project_material_reads(
            self.reads,
            snapshot,
            case_id=turn.scope.case_id,
            group_id=turn.scope.group_id,
            owner_id=turn.scope.owner_id,
            as_of_ts=turn.user.payload.view.as_of_ts,
        )

    @staticmethod
    def _tool_context(
        turn: Turn, ledger: SessionLedger, reads: AgentReads
    ) -> ToolContext:
        return ToolContext(
            turn.scope.case_id,
            turn.scope.group_id,
            turn.scope.owner_id,
            turn.writable,
            turn.user.payload.origin,
            turn.user.payload.view.as_of_ts,
            turn.timezone,
            ledger,
            reads,
        )

    async def check_sources(self, turn: Turn) -> None:
        await self.store.agent_check_sources(
            turn.scope, turn.deletion_version, turn.sources | turn.history_sources
        )

    async def _append(self, turn: Turn, node: AgentStoredNode) -> None:
        await self.store.agent_append_node(
            turn.scope,
            node,
            turn.deletion_version,
            turn.sources | turn.history_sources,
            turn.request_sources if node.kind == "step" else turn.history_sources,
        )
        turn.current_nodes.append(node)

    async def run(self, turn: Turn, emit: Emit) -> None:
        session, nodes, ancestor_sources = await self.store.agent_session_tree(
            turn.scope, turn.user.session_id
        )
        path = dialogue_path(
            completed_parent(nodes, turn.user.parent_id),
            tuple(
                marker
                for markers in TOOL_MARKUP_BY_PROFILE.values()
                for marker in markers
            ),
        )
        scoped = turn.timeline
        turn.history_sources.update(
            source_id
            for node in path
            if node.kind == "assistant"
            for source_id in ancestor_sources.get(node.id, node.source_ids)
        )
        await self.check_sources(turn)
        brief = "" if scoped else (await turn.get_brief())[:4000]
        context = await _start_context(
            self,
            turn,
            session,
            nodes,
            path,
            brief,
            emit,
            build_blocks=build_dossier_blocks,
        )
        first_read_snapshot = context.reads.snapshot
        reset = False
        own_write_refresh = False
        stale_refreshes = 0
        batch = 0
        retrying = False
        candidate = self.settings.agent_retrieval_candidate
        progress = _ReadProgress()
        stalls = 0
        if candidate:
            progress.add(turn.current_nodes[context.start :])
        while True:
            force_timeline_answer = stale_refreshes >= 2
            if scoped and not force_timeline_answer:
                snapshot = await self._snapshot(turn)
                if snapshot.version < context.reads.snapshot.version:
                    raise TurnStopped("provider_error")
                if reset or snapshot.version != context.reads.snapshot.version:
                    # Free-form native messages may quote the prior projection.
                    if not own_write_refresh:
                        stale_refreshes += 1
                    context = await _start_context(
                        self,
                        turn,
                        session,
                        nodes,
                        path,
                        brief,
                        emit,
                        snapshot,
                        build_blocks=build_dossier_blocks,
                    )
                    if candidate:
                        progress = _ReadProgress()
                        progress.add(turn.current_nodes[context.start :])
                        stalls = 0
                    reset = False
                    own_write_refresh = False
                    continue
            await self.check_sources(turn)
            turn.request_sources = turn.sources | turn.history_sources
            request_messages = context.messages
            if retrying:
                request_messages = context.messages + [
                    {"role": "system", "content": _ANSWER_RETRY}
                ]
            prepared = prepare_request(
                self.settings,
                request_messages,
                [] if retrying else function_specs(context.specs),
                turn.steps,
                context.dossier,
                final_reason=(
                    _TIMELINE_DRIFT_STOP
                    if force_timeline_answer
                    else _RETRIEVAL_STOP
                    if stalls >= 2
                    else None
                ),
            )
            if prepared is None:
                self._token(turn, emit, _BUDGET_LIMIT)
                await self._answer(turn, context, _BUDGET_LIMIT, emit)
                return
            forced, request, offered = prepared
            forced = forced or retrying
            result, published = await self._complete(
                turn,
                emit,
                request,
                offered,
                forced,
                self.settings.agent_max_completion_tokens,
            )
            if result.finish_reason == "length":
                raise TurnStopped("provider_truncated")
            calls = result.assistant.get("tool_calls", [])
            if len(calls) > MAX_AGENT_CALLS_PER_ROUND or (forced and calls):
                raise TurnStopped("provider_error")
            if not calls:
                if result.finish_reason != "stop":
                    raise TurnStopped("provider_error")
                reason = await self._answer(
                    turn, context, result.assistant["content"], emit
                )
                if reason is None:
                    return
                if retrying:
                    raise TurnStopped("provider_error")
                if published:
                    # The client clears provisional answer text on a step receipt.
                    step, _ = await self._step(
                        turn,
                        Call("", "answer_retry", {}, None),
                        ToolError(
                            code=reason,
                            message="Invalid provider answer",
                            summary_zh=(
                                "已丢弃含工具标记的草稿，正在重新作答。"
                                if reason == "tool_markup"
                                else "已丢弃未完成的草稿，正在重新作答。"
                            ),
                        ),
                    )
                    emit(step)
                retrying = True
                logger.info(
                    "agent answer retry turn=%s reason=%s", turn.user.id, reason
                )
                continue
            if result.finish_reason != "tool_calls":
                raise TurnStopped("provider_error")
            context.messages.append(result.assistant)
            remaining = self.settings.agent_max_steps - turn.steps
            selected = [Call.parse(call, context.specs) for call in calls[:remaining]]
            batch += 1
            public_text = (result.assistant.get("content") or "").strip()
            if any(marker in public_text for marker in self.tool_markers):
                public_text = ""
            boundary = re.search(r"[。！？!?]|\.(?=\s|$)|\n", public_text)
            intent = public_text[: boundary.end() if boundary else None].strip()[:80]
            if scoped:
                reset = (
                    await self._snapshot(turn)
                ).version != context.reads.snapshot.version
            step_start = len(turn.current_nodes)
            outcomes, stale = await self._run_calls(
                turn,
                selected,
                context.tools,
                context.ledger,
                emit,
                batch=batch,
                intent=intent,
                snapshot=first_read_snapshot,
                scoped_reads=context.reads if scoped else None,
                reset=reset,
            )
            reset = reset or stale
            batch_nodes = turn.current_nodes[step_start:]
            if scoped:
                own_write_refresh = reset and any(
                    node.kind == "action" for node in batch_nodes
                )
                if any(
                    node.kind in {"action", "proposal"} or node.status == "done"
                    for node in batch_nodes
                ):
                    stale_refreshes = 0
            if candidate and not reset:
                new_records = progress.add(batch_nodes)
                if new_records or any(
                    call.name in {"lookup", "act"} and not call.error
                    for call in selected
                ):
                    stalls = 0
                elif any(call.name in context.specs for call in selected):
                    stalls += 1
            for call, result_json in outcomes:
                context.messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": call.id,
                        "content": json_text(result_json),
                    }
                )
            if any(not call.error for call in selected):
                first_read_snapshot = None
            for call in calls[remaining:]:
                context.messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": call["id"],
                        "content": '{"code":"step_budget","message":"Tool step budget exhausted"}',
                    }
                )

    @staticmethod
    def _token(turn, emit, text):
        if turn.first_token_ms is None:
            turn.first_token_ms = turn.elapsed_ms()
        if turn.first_output_ms is None:
            turn.first_output_ms = turn.first_token_ms
        emit(AgentTokenEvent(data=AgentTextData(text=text)))

    async def _complete(
        self, turn, emit, messages, tools, forced, max_tokens
    ) -> tuple[AgentCompletion, bool]:
        result = None
        answer = AnswerBuffer(self.tool_markers, self.marker_prefixes)
        first_event = True

        async with aclosing(
            self.provider.stream_agent(
                messages,
                tools=tools,
                tool_choice="none" if forced else "auto",
                thinking_level=turn.thinking,
                model=self.settings.llm_model,
                max_tokens=max_tokens,
                deadline=turn.deadline,
            )
        ) as stream:
            async for event in stream:
                if first_event:
                    await self.check_sources(turn)
                    first_event = False
                if isinstance(event, AgentDelta):
                    if event.kind == "reasoning" and turn.thinking != "off":
                        emit(AgentReasoningEvent(data=AgentTextData(text=event.text)))
                    elif (
                        event.kind == "content"
                        and (text := answer.add(event.text)) is not None
                    ):
                        self._token(turn, emit, text)
                else:
                    result = event
        if result is None:
            raise TurnStopped("provider_error")
        if (text := answer.finish(result.assistant, result.finish_reason)) is not None:
            self._token(turn, emit, text)
        return result, answer.published

    async def _read_call(
        self,
        turn: Turn,
        tool: Tool,
        ctx: ToolContext,
        call: Call,
        pinned_snapshot: SnapshotV2 | None = None,
    ):
        started = turn.elapsed_ms()
        try:
            result = await tool.run(ctx, call.args)
            if pinned_snapshot is not None and isinstance(result, ToolResult):
                if result.version != pinned_snapshot.version:
                    return _SCOPE_CHANGED
                manual = {
                    relation.id
                    for relation in pinned_snapshot.relations
                    if relation.analyst_record and not relation.evidence_count
                }
                rows = result.payload.get("items", ())
                for row in rows:
                    if row.get("id") in manual:
                        row["record_kind"] = "analyst_record"
                if self.settings.agent_retrieval_candidate:
                    if rows and all(
                        row.get("record_kind") == "analyst_record" for row in rows
                    ):
                        result.summary_zh += "结果仅含分析师记录。"
                    if call.name == "get":
                        result.source_ids = sorted(
                            set(result.source_ids)
                            | {row["id"] for row in rows if row.get("kind") == "source"}
                        )
            return result
        except AppError as exc:
            return ToolError(
                code=exc.code,
                message="Case read unavailable",
                summary_zh=(
                    _READ_FAILURE
                    if self.settings.agent_retrieval_candidate
                    else "无法读取当前图谱，请重查。"
                ),
            )
        finally:
            logger.info(
                "agent read turn=%s name=%s duration_ms=%d",
                turn.user.id,
                call.name,
                turn.elapsed_ms() - started,
            )

    async def _run_calls(
        self,
        turn,
        calls,
        tools,
        ledger,
        emit,
        *,
        batch,
        intent,
        snapshot=None,
        scoped_reads=None,
        reset=False,
    ):
        readers = [call for call in calls if call.name != "act" and not call.error]
        reads = {}
        if readers and not reset:
            pinned = (
                scoped_reads
                if scoped_reads is not None
                else await self._pin(turn, snapshot)
            )
            context = self._tool_context(turn, ledger, pinned)
            try:
                async with asyncio.TaskGroup() as group:
                    for call in readers:
                        reads[call.id] = group.create_task(
                            self._read_call(
                                turn,
                                tools[call.name],
                                context,
                                call,
                                pinned.snapshot
                                if scoped_reads is not None
                                or self.settings.agent_retrieval_candidate
                                else None,
                            )
                        )
            except ExceptionGroup as errors:
                # Source deletion must still discard private frames if a sibling fails too.
                failure = (
                    errors.subgroup(
                        lambda exc: (
                            isinstance(exc, TurnStopped)
                            and exc.code == "source_deleted"
                        )
                    )
                    or errors.subgroup(TurnStopped)
                    or errors.subgroup(TimeoutError)
                )
                if failure is None:
                    raise
                while isinstance(failure, BaseExceptionGroup):
                    failure = failure.exceptions[0]
                raise failure from errors
        reads_stale = reset or (
            scoped_reads is not None
            and any(
                isinstance(value, ToolError) and value.code == "stale_version"
                for value in (task.result() for task in reads.values())
            )
        )
        lookup = tools.get("lookup")
        if reads_stale:
            intent = ""
            if isinstance(lookup, LookupTool):
                lookup.objects.clear()
        changed = reads_stale
        results = []
        for call in calls:
            tick = turn.elapsed_ms()
            turn.steps += 1
            cache_timeline_receipt = (
                scoped_reads is not None
                and call.args.get("kind") != "create_hypothesis"
            )
            if call.error:
                result = call.error
            elif reads_stale:
                result = _SCOPE_CHANGED
            elif call.name == "act":
                if isinstance(lookup, LookupTool):
                    call = lookup.resolve(call)
                if cache_timeline_receipt and not call.error:
                    key = (call.args.get("kind"), json_text(call.args))
                    previous = turn.scoped_write_receipts.get(
                        call.id
                    ) or turn.scoped_write_receipts.get(key)
                    if previous is not None and previous[0] == call.args:
                        results.append((call, previous[1]))
                        continue
                result = call.error or await self._write_call(turn, call)
            else:
                result = reads[call.id].result()
            if isinstance(result, RepeatedHypothesis):
                payload = {"status": "already_executed", "applied": False}
                if scoped_reads is None:
                    payload["summary_zh"] = "本回合此前已执行此操作。"
                results.append((call, payload))
                continue
            if isinstance(result, WriteReceipt):
                event = self._write_event(result)
                if scoped_reads is not None:
                    payload = {
                        "status": result.result.status,
                        "applied": result.result.applied,
                    }
                    if result.node.case_version != scoped_reads.snapshot.version:
                        # A refreshed timeline context can replay the same native call.
                        if result.result.applied and cache_timeline_receipt:
                            turn.scoped_write_receipts[call.id] = (call.args, payload)
                            turn.scoped_write_receipts[
                                (call.args.get("kind"), json_text(call.args))
                            ] = (call.args, payload)
                        changed = True
                        if isinstance(lookup, LookupTool):
                            lookup.objects.clear()
                else:
                    payload = result.result.model_dump(mode="json")
            else:
                event, payload = await self._step(
                    turn,
                    call,
                    result,
                    batch=batch,
                    intent=intent,
                    timeline_quote_context=(scoped_reads, ledger)
                    if scoped_reads is not None
                    else None,
                )
                if scoped_reads is not None and call.name == "act" and not call.error:
                    payload = {"status": "unavailable", "applied": False}
                intent = ""
            if turn.first_output_ms is None and not isinstance(result, ToolError):
                turn.first_output_ms = turn.elapsed_ms()
            logger.info(
                "agent step turn=%s name=%s duration_ms=%d",
                turn.user.id,
                call.name,
                turn.elapsed_ms() - tick,
            )
            emit(event)
            results.append((call, payload))
        return results, changed

    async def _write_call(
        self, turn: Turn, call: Call
    ) -> WriteReceipt | RepeatedHypothesis | ToolError:
        await self.check_sources(turn)
        context = WriteCall(
            turn.scope,
            turn.user,
            self.new_id(),
            turn.parent_id,
            turn.seq,
            call.args,
            frozenset(turn.sources | turn.history_sources),
            turn.deletion_version,
        )
        if self.write is None:
            raise TurnStopped("provider_error")
        receipt = await self.write(context)
        if isinstance(receipt, WriteReceipt):
            node = receipt.node
            if (
                (node.id, node.parent_id, node.seq, node.session_id, node.turn_id)
                != (
                    context.node_id,
                    context.parent_id,
                    context.seq,
                    turn.user.session_id,
                    turn.user.id,
                )
                or receipt.result.node_id != node.id
                or receipt.result.applied != (node.kind == "action")
            ):
                raise TurnStopped("provider_error")
            turn.current_nodes.append(node)
        return receipt

    @staticmethod
    def _write_event(receipt: WriteReceipt) -> AgentSSEEvent:
        node, result = receipt.node, receipt.result
        if isinstance(node, StoredActionNode) and isinstance(result, ActAppliedResult):
            return AgentActionEvent(
                data=AgentActionData(
                    node_id=node.id,
                    kind=node.payload.kind,
                    summary_zh=result.summary_zh,
                    undo_available=node.status == "applied"
                    and node.payload.inverse is not None,
                )
            )
        if not isinstance(node, StoredProposalNode):
            raise TurnStopped("provider_error")
        return AgentProposalEvent(
            data=AgentProposalData(
                node_id=node.id,
                kind=node.payload.kind,
                preview=node.payload.preview,
            )
        )

    async def _step(
        self,
        turn: Turn,
        call: Call,
        result: ToolResult | ToolError,
        *,
        batch=None,
        intent="",
        timeline_quote_context: tuple[MaterialReads, SessionLedger] | None = None,
    ):
        if isinstance(result, ToolResult):
            turn.sources.update(result.source_ids)
            stored_result = result.payload
            model_result = stored_result | {
                "version": result.version,
                "excluded_hidden_count": result.excluded_hidden_count,
                "summary_zh": result.summary_zh,
            }
            if turn.timeline:
                model_result.pop("missing_ids", None)
            if timeline_quote_context is not None:
                # The full text is transient. Its digest attests the stored preview's exact range.
                reads, ledger = timeline_quote_context
                tagged = set(result.quotes)
                exact = {
                    binding.tag: quote_digest(quote)
                    for binding, quote, _ in ledger.source_bindings(result.version)
                    if binding.tag in tagged
                    and len(quote) > 600
                    and binding.char_range[1] - binding.char_range[0] == len(quote)
                    and quote[:600] == result.quotes[binding.tag]
                    and reads.allows_source_tag(binding, quote)
                }
                if exact:
                    stored_result = stored_result | {EXACT_QUOTE_DIGESTS: exact}
            tags, quotes, source_ids, version = (
                result.issued_tags,
                result.quotes,
                result.source_ids,
                result.version,
            )
            status = "done"
        else:
            stored_result = model_result = result.model_dump(mode="json")
            tags, quotes, source_ids, version = [], {}, [], turn.user.case_version
            status = "error"
        details = {"batch": batch} if batch is not None else {}
        if intent:
            details["intent"] = intent
            source_ids = sorted(set(source_ids) | turn.request_sources)
        node = StoredStepNode(
            id=self.new_id(),
            session_id=turn.user.session_id,
            turn_id=turn.user.id,
            parent_id=turn.parent_id,
            seq=turn.seq,
            created_at_ts=self.now(),
            case_version=version,
            source_ids=source_ids,
            status=status,
            payload=StepPayloadInternal(
                **details,
                name=call.name,
                args=call.args,
                summary_zh=result.summary_zh,
                issued_tags=tags,
                quotes=quotes,
                result_json=stored_result,
            ),
        )
        await self._append(turn, node)
        return AgentStepEvent(
            data=AgentStepData(
                **details,
                node_id=node.id,
                name=call.name,
                summary_zh=result.summary_zh,
                status=status,
                issued_tags=tags,
            )
        ), model_result

    async def _answer(self, turn, context: _ModelContext, answer, emit) -> str | None:
        if reason := _retry_reason(answer, self.tool_markers):
            return reason
        text, next_steps = split_next_steps(answer)
        snapshot = await self._snapshot(turn)
        await self.check_sources(turn)
        if turn.timeline:
            if snapshot.version < context.reads.snapshot.version:
                raise TurnStopped("provider_error")
            steps = context.bindings + turn.current_nodes[context.start :]
            if snapshot.version == context.reads.snapshot.version:
                current = CitationSnapshot(context.reads.snapshot)
                bindings = issued_tags(
                    binding_path(steps, current.snapshot, context.reads)
                )
            else:
                live = CitationSnapshot(snapshot)
                material = await self._pin(turn, snapshot)
                await self.check_sources(turn)
                current = CitationSnapshot(material.snapshot)
                bindings = {
                    tag.tag: tag
                    for node in steps
                    if node.kind == "step"
                    for tag in node.payload.issued_tags
                    # A cutoff exclusion has no deletion provenance.
                    if not live.checkable(tag)
                    or (
                        current.checkable(tag)
                        and (
                            isinstance(tag, RelationTag)
                            or material.allows_source_tag(
                                tag, node.payload.quotes.get(tag.tag, "")
                            )
                        )
                    )
                }
        else:
            current = CitationSnapshot(snapshot)
            bindings = {
                tag: binding
                for tag, binding in issued_tags(context.bindings).items()
                if isinstance(binding, RelationTag)
                or binding.read_version == snapshot.version
                or not current.checkable(binding)
            } | issued_tags(turn.current_nodes)
        citations = validate_citations(text, bindings, current)
        node = StoredAssistantNode(
            id=self.new_id(),
            session_id=turn.user.session_id,
            turn_id=turn.user.id,
            parent_id=turn.parent_id,
            seq=turn.seq,
            created_at_ts=self.now(),
            case_version=current.snapshot.version,
            source_ids=sorted(turn.sources),
            status="done",
            payload=AssistantPayloadInternal(
                text=text,
                citations=citations,
                next_steps=next_steps,
                model=self.settings.llm_model,
                thinking=turn.thinking,
            ),
        )
        await self._append(turn, node)
        emit(AgentCitationsEvent(data=citations))
        emit(
            AgentDoneEvent(
                data=AgentDoneData(
                    assistant_node_id=node.id,
                    steps=turn.steps,
                    next_steps=next_steps,
                    elapsed_ms=turn.elapsed_ms(),
                )
            )
        )
        return None
