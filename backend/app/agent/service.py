"""Session orchestration, turn admission, and SSE lifetime [F6]."""

import asyncio
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field

from pydantic import MISSING, ValidationError

from app.agent.ledger import EXACT_QUOTE_DIGESTS, quote_digest
from app.agent.loop import AgentLoop, Turn
from app.agent.prompt import json_text
from app.agent.schemas import (
    AgentErrorData,
    AgentErrorEvent,
    AgentSession,
    AgentSSEEvent,
    AgentTurnData,
    AgentTurnErrorCode,
    AgentTurnEvent,
    AgentTurnRequest,
    CreateAgentSessionRequest,
    PatchAgentSessionRequest,
    SourceTag,
    StoredUserNode,
    UserPayload,
    encode_agent_event,
)
from app.agent.tree import (
    REDACTED,
    AgentScope,
    TurnStopped,
    invalid_state,
    project_session,
)
from app.errors import AppError, fixture_read_only, not_found
from app.provider_metering import QuotaReason, bill_provider_to, quota_reason
from app.providers import supported_thinking_levels
from app.v2_schemas import CaseInfoV2

logger = logging.getLogger(__name__)
ERROR_MESSAGES: dict[AgentTurnErrorCode, str] = {
    "canceled": "The turn was canceled.",
    "provider_error": "The model request could not be completed.",
    "provider_truncated": "The model reached its completion limit.",
    "source_deleted": "A source used by the turn was deleted.",
    "turn_timeout": "The turn timed out.",
    "deepseek_quota_exhausted": "The account's DeepSeek allowance is exhausted.",
    "embedding_quota_exhausted": "The account's embedding allowance is exhausted.",
}


@dataclass
class RunningTurn:
    turn: Turn
    queue: asyncio.Queue[AgentSSEEvent] = field(default_factory=asyncio.Queue)
    task: asyncio.Task | None = None
    started: bool = False
    finalizing: bool = False
    stop_code: AgentTurnErrorCode | None = None
    terminal: bool = False

    def emit(self, event: AgentSSEEvent) -> None:
        if not self.terminal:
            self.terminal = event.event in {"done", "error"}
            self.queue.put_nowait(event)

    def stop(self, code: AgentTurnErrorCode = "canceled") -> None:
        if self.terminal or self.finalizing or self.stop_code is not None:
            return
        self.stop_code = code
        if code == "source_deleted":
            self.discard_private_frames()
        if self.started and self.task is not None:
            self.task.cancel()

    def discard_private_frames(self) -> None:
        turn_frame = None
        while not self.queue.empty():
            frame = self.queue.get_nowait()
            if frame.event == "turn":
                turn_frame = frame
        if turn_frame is not None:
            self.queue.put_nowait(turn_frame)

    async def close(self) -> None:
        self.stop()
        if self.task is not None:
            await asyncio.shield(self.task)

    async def frames(self) -> AsyncIterator[str]:
        while True:
            try:
                async with asyncio.timeout(15):
                    frame = await self.queue.get()
            except TimeoutError:
                yield ": ping\n\n"
                continue
            if frame.event in {"done", "error"}:
                if self.task is not None:
                    await asyncio.shield(self.task)
                yield encode_agent_event(frame)
                return
            yield encode_agent_event(frame)


class AgentService:
    def __init__(self, loop: AgentLoop, *, writes=None) -> None:
        self.loop = loop
        self.store = loop.store
        self.writes = writes
        self._admitting: list[str] = []
        self.active: dict[tuple[str, str], RunningTurn] = {}

    async def list_sessions(self, scope: AgentScope):
        return await self.store.agent_list_sessions(scope)

    async def create_session(
        self, scope: AgentScope, body: CreateAgentSessionRequest
    ) -> AgentSession:
        title = "" if body.title is MISSING else body.title.strip()
        fields = await self.store.agent_create_session(
            scope, self.loop.new_id(), self.loop.now(), title
        )
        return project_session(fields, [], None)

    async def read_session(
        self, scope: AgentScope, session_id: str, leaf: str | None = None
    ) -> AgentSession:
        session, nodes, _ = await self.store.agent_session_tree(scope, session_id)
        return project_session(
            session, nodes, leaf if leaf is not None else session["last_leaf_id"]
        )

    async def patch_session(
        self, scope: AgentScope, session_id: str, body: PatchAgentSessionRequest
    ) -> AgentSession:
        fields = body.model_dump()
        if scope.is_sample and fields.get("mode", "read_only") != "read_only":
            raise fixture_read_only()
        if "title" in fields:
            fields["title"] = fields["title"].strip()
        if fields:
            await self.store.agent_patch_session(
                scope, session_id, fields, self.loop.now()
            )
        return await self.read_session(scope, session_id)

    async def delete_session(self, scope: AgentScope, session_id: str) -> None:
        await self.store.agent_session_tree(scope, session_id)
        if running := self.active.get((scope.group_id, session_id)):
            await running.close()
        await self.store.agent_delete_session(scope, session_id)

    async def quote(
        self, scope: AgentScope, node_id: str, tag: str, *, full_range: bool = False
    ) -> str:
        step, source_ids = await self.store.agent_quote_step(scope, node_id, tag)
        text = step["quotes"][tag]
        if not full_range or text == REDACTED:
            return text

        unavailable = not_found("Agent quote not found")
        matches = [
            item
            for item in (step.get("issued_tags") or [])
            if isinstance(item, dict) and item.get("tag") == tag
        ]
        if len(matches) != 1:
            raise unavailable
        try:
            binding = SourceTag.model_validate_json(json_text(matches[0]))
        except ValidationError:
            raise unavailable from None
        if (
            binding.source_id not in source_ids
            or binding.chunk_index is MISSING
            or binding.chunk_index < 0
            or binding.char_range is MISSING
        ):
            raise unavailable
        start, end = binding.char_range
        if not 0 <= start < end:
            raise unavailable
        if len(text) == end - start:
            return text
        if len(text) != 600 or end - start <= 600:
            raise unavailable

        page = step.get("result_json", {})
        digests = page.get(EXACT_QUOTE_DIGESTS) if isinstance(page, dict) else None
        digest = digests.get(tag) if isinstance(digests, dict) else None
        if digest is None and (
            binding.evidence_id is not MISSING or step["name"] != "read_source"
        ):
            # Legacy evidence and search tags may use different offset conventions.
            raise unavailable
        original = page.get("text") if isinstance(page, dict) else None
        if (
            digest is None
            and isinstance(original, str)
            and page.get("status") == "ok"
            and page.get("tag") == tag
            and page.get("source_id") == binding.source_id
            and page.get("chunk_index") == binding.chunk_index
            and (page.get("char_start"), page.get("char_end")) == (start, end)
            and len(original) == end - start
            and original.startswith(text)
        ):
            return original

        chunk = await self._original_quote_chunk(scope, binding)
        # Deleting any source used by this step redacts all of its quotes.
        latest = await self.store.agent_quote_step(scope, node_id, tag)
        if latest[0]["quotes"][tag] == REDACTED:
            return REDACTED
        if latest != (step, source_ids) or chunk is None or end > len(chunk):
            raise unavailable
        original = chunk[start:end]
        if not original.startswith(text) or (
            digest is not None and quote_digest(original) != digest
        ):
            raise unavailable
        return original

    async def _original_quote_chunk(
        self, scope: AgentScope, binding: SourceTag
    ) -> str | None:
        if not scope.is_sample:
            chunk = await self.store.agent_original_chunk(scope, binding)
            if chunk is not None:
                return chunk
        try:
            chunks = await self.loop.reads.read_source_chunks(
                case_id=scope.case_id,
                group_id=scope.group_id,
                owner_id=scope.owner_id,
                source_id=binding.source_id,
                snapshot_version=binding.read_version,
                start_chunk_index=binding.chunk_index,
                limit=1,
            )
        except AppError as exc:
            if exc.code in {"not_found", "stale_version"}:
                return None
            raise
        if chunks and chunks[0].chunk_index == binding.chunk_index:
            return chunks[0].text
        return None

    async def start_turn(
        self,
        scope: AgentScope,
        session_id: str,
        case: CaseInfoV2,
        body: AgentTurnRequest,
        *,
        sample_version: int,
        get_brief: Callable[[], Awaitable[str]],
        started: float | None = None,
    ) -> RunningTurn:
        if (
            body.evidence_cutoff_date is not MISSING
            and body.evidence_cutoff_date is not None
        ):
            raise AppError(
                422,
                "invalid_state",
                "请刷新工作台后重新提问，本轮取证范围随画布时间点确定。",
                {"reason": "legacy_evidence_cutoff"},
            )
        key = (scope.group_id, session_id)
        if key in self.active:
            # Authorize ownership before disclosing whether another turn is active.
            await self.store.agent_session_tree(scope, session_id)
            raise invalid_state("turn_running", "A turn is already running")
        cfg = self.loop.settings
        thinking = (
            case.settings.thinking.qa_default
            if body.thinking is MISSING
            else body.thinking
        )
        if thinking not in (
            supported_thinking_levels(cfg.llm_provider_profile) or ["off"]
        ):
            raise AppError(422, "invalid_state", "Unsupported thinking level")
        clock = asyncio.get_running_loop()
        started = clock.time() if started is None else started
        now = self.loop.now()
        user_id = self.loop.new_id()
        node = StoredUserNode(
            id=user_id,
            session_id=session_id,
            turn_id=user_id,
            seq=0,
            parent_id=body.parent_id,
            case_version=sample_version,
            status="running",
            created_at_ts=now,
            source_ids=[],
            payload=UserPayload.model_validate(
                body.model_dump(exclude={"parent_id", "thinking", "expected_mode"})
            ),
        )
        owner = scope.owner_id
        active_count = sum(
            run.turn.scope.owner_id == owner for run in self.active.values()
        )
        if (
            active_count + self._admitting.count(owner)
            >= cfg.agent_max_active_turns_per_owner
        ):
            await self.store.agent_session_tree(scope, session_id)
            raise invalid_state("agent_busy", "Account turn limit reached")
        # Reserve before the database await so overlapping admissions share the cap.
        self._admitting.append(owner)
        try:
            user, version = await self.store.agent_begin_turn(
                scope,
                node,
                sample_version,
                now + int(cfg.agent_turn_timeout_s * 1000) + 5000,
                body.expected_mode,
            )
        finally:
            self._admitting.remove(owner)
        running = RunningTurn(
            Turn(
                scope,
                user,
                version,
                thinking,
                case.timezone,
                not case.read_only
                and not scope.is_sample
                and user.payload.mode != "read_only",
                started,
                started + cfg.agent_turn_timeout_s,
                get_brief,
            )
        )
        self.active[key] = running
        running.emit(AgentTurnEvent(data=AgentTurnData(user_node_id=user_id)))
        running.task = asyncio.create_task(self._run(running, key))
        return running

    def source_deleted(self, group_id: str, source_id: str) -> None:
        for (gid, _), running in self.active.items():
            turn = running.turn
            if gid == group_id and (
                source_id in turn.sources or source_id in turn.history_sources
            ):
                running.stop("source_deleted")

    async def _watch_sources(self, running: RunningTurn) -> None:
        turn = running.turn
        while True:
            await asyncio.sleep(0.5)
            if turn.sources or turn.history_sources:
                try:
                    await self.loop.check_sources(turn)
                except TurnStopped as exc:
                    running.stop(exc.code)
                    return
                except Exception as exc:  # noqa: BLE001 - Keep the deletion watcher alive.
                    logger.warning(
                        "agent source watcher failed: %s", type(exc).__name__
                    )

    async def _run(self, running: RunningTurn, key: tuple[str, str]) -> None:
        turn = running.turn
        running.started = True
        watch = None
        code: AgentTurnErrorCode | None = None
        stop_code: QuotaReason | None = None
        try:
            if running.stop_code is not None:
                raise TurnStopped(running.stop_code)
            if not turn.scope.is_sample:
                watch = asyncio.create_task(self._watch_sources(running))
            with bill_provider_to(turn.scope.owner_id):
                async with asyncio.timeout_at(turn.deadline):
                    await self.loop.run(turn, running.emit)
        except TurnStopped as exc:
            code = exc.code
        except TimeoutError:
            code = "turn_timeout"
        except asyncio.CancelledError:
            code = running.stop_code or "canceled"
        except Exception as exc:  # noqa: BLE001 - Convert runtime failures to the SSE contract.
            code = stop_code = quota_reason(exc)
            if code is None:
                logger.warning(
                    "agent failure turn=%s exception=%s",
                    turn.user.id,
                    type(exc).__name__,
                )
                code = "provider_error"
        finally:
            running.finalizing = True
            if watch is not None:
                watch.cancel()
                await asyncio.gather(watch, return_exceptions=True)
            if code is not None and not running.terminal:
                if code == "source_deleted":
                    running.discard_private_frames()
                try:
                    await self.store.agent_fail_turn(
                        turn.scope,
                        turn.user,
                        canceled=code == "canceled",
                        stop_code=stop_code,
                    )
                except Exception as exc:  # noqa: BLE001 - Deliver the terminal frame despite cleanup failure.
                    logger.warning(
                        "agent cleanup turn=%s exception=%s",
                        turn.user.id,
                        type(exc).__name__,
                    )
                running.emit(
                    AgentErrorEvent(
                        data=AgentErrorData(code=code, message=ERROR_MESSAGES[code])
                    )
                )
            self.active.pop(key, None)
            logger.info(
                "agent turn=%s provider=%s model=%s thinking=%s mode=%s status=%s steps=%d "
                "elapsed_ms=%d first_output_ms=%s first_token_ms=%s",
                turn.user.id,
                type(self.loop.provider).__name__,
                self.loop.settings.llm_model,
                turn.thinking,
                turn.user.payload.mode,
                code or "done",
                turn.steps,
                turn.elapsed_ms(),
                turn.first_output_ms,
                turn.first_token_ms,
            )

    async def cancel_case(self, case_id: str) -> None:
        await self._cancel(
            [run for run in self.active.values() if run.turn.scope.case_id == case_id]
        )

    async def close(self) -> None:
        await self._cancel(list(self.active.values()))

    @staticmethod
    async def _cancel(runners: list[RunningTurn]) -> None:
        for running in runners:
            running.stop()
        await asyncio.gather(
            *(asyncio.shield(run.task) for run in runners if run.task is not None)
        )
