"""Case-scoped F6 session, quote, and streaming turn routes [08]."""

import asyncio
from contextlib import AsyncExitStack
from typing import Annotated
from weakref import WeakValueDictionary

from anyio import CancelScope, create_task_group
from fastapi import Depends, Request, Response
from starlette.responses import StreamingResponse

from app.agent.schemas import (
    AgentErrorData,
    AgentErrorEvent,
    AgentSession,
    AgentSessionSummary,
    AgentSourceQuote,
    AgentSourceQuoteFullRange,
    AgentTurnRequest,
    ConfirmProposalResponse,
    CreateAgentSessionRequest,
    PatchAgentSessionRequest,
    encode_agent_event,
)
from app.agent.service import ERROR_MESSAGES, RunningTurn
from app.agent.tree import AgentScope
from app.api.access import SessionStreamingResponse, request_owner_id
from app.api.gateways import CaseReads
from app.api.http_support import SSE_RESPONSE, case_group_id
from app.api.routes import CASE_PATH, case_router
from app.errors import fixture_read_only, not_found
from app.v2_schemas import VersionResponse

router = case_router()
AGENT_PATH = CASE_PATH + "/agent"
SESSIONS = AGENT_PATH + "/sessions"
SESSION = SESSIONS + "/{session_id}"


def _scope(request: Request, case_id: str, reads: CaseReads) -> AgentScope:
    return AgentScope(
        case_id,
        case_group_id(request, case_id),
        request_owner_id(request) or "local",
        reads.is_sample,
    )


Scope = Annotated[AgentScope, Depends(_scope)]


def _agent_lock(state, scope: AgentScope) -> asyncio.Lock:
    if not scope.is_sample:
        return state.case_locks[scope.case_id]
    locks = getattr(state, "sample_agent_locks", None)
    if locks is None:
        state.sample_agent_locks = locks = WeakValueDictionary()
    return locks.setdefault((scope.case_id, scope.owner_id), asyncio.Lock())


def _agent_writes(request: Request, scope: AgentScope):
    if scope.is_sample:
        raise fixture_read_only()
    writes = request.app.state.agent_service.writes
    if writes is None:
        raise fixture_read_only()
    return writes


class AgentTurnResponse(SessionStreamingResponse):
    def __init__(self, request: Request, running: RunningTurn) -> None:
        self.running = running
        super().__init__(
            request,
            running.frames(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    async def __call__(self, scope, receive, send) -> None:
        # Listen even for ASGI 2.4 where StreamingResponse normally sees only send failures.
        try:
            async with create_task_group() as group:

                async def disconnect():
                    await self.listen_for_disconnect(receive)
                    group.cancel_scope.cancel()

                group.start_soon(disconnect)
                try:
                    await self.stream_response(send)
                except OSError:
                    pass
                finally:
                    group.cancel_scope.cancel()
        finally:
            with CancelScope(shield=True):
                try:
                    await self.body_iterator.aclose()
                finally:
                    await self.running.close()


@router.get(SESSIONS)
async def list_sessions(request: Request, scope: Scope) -> list[AgentSessionSummary]:
    return await request.app.state.agent_service.list_sessions(scope)


@router.post(SESSIONS, status_code=201)
async def create_session(
    request: Request, scope: Scope, body: CreateAgentSessionRequest
) -> AgentSession:
    return await request.app.state.agent_service.create_session(scope, body)


@router.get(SESSION)
async def read_session(
    request: Request, scope: Scope, session_id: str, leaf: str | None = None
) -> AgentSession:
    if leaf == "":
        raise not_found("Agent node not found")
    return await request.app.state.agent_service.read_session(scope, session_id, leaf)


@router.patch(SESSION)
async def patch_session(
    request: Request,
    scope: Scope,
    session_id: str,
    body: PatchAgentSessionRequest,
) -> AgentSession:
    return await request.app.state.agent_service.patch_session(scope, session_id, body)


@router.delete(SESSION, status_code=204)
async def delete_session(request: Request, scope: Scope, session_id: str) -> Response:
    async with _agent_lock(request.app.state, scope):
        await request.app.state.agent_service.delete_session(scope, session_id)
    return Response(status_code=204)


@router.get(AGENT_PATH + "/nodes/{node_id}/quote/{tag}")
async def quote(
    request: Request,
    response: Response,
    scope: Scope,
    node_id: str,
    tag: str,
    full_range: bool = False,
) -> AgentSourceQuote | AgentSourceQuoteFullRange:
    text = await request.app.state.agent_service.quote(
        scope, node_id, tag, full_range=full_range
    )
    response.headers["Cache-Control"] = "private, no-store"
    if full_range:
        return AgentSourceQuoteFullRange(text=text)
    return AgentSourceQuote(text=text)


@router.post(
    SESSION + "/turns", response_class=StreamingResponse, responses=SSE_RESPONSE
)
async def turn(
    request: Request,
    scope: Scope,
    session_id: str,
    body: AgentTurnRequest,
    reads: CaseReads,
) -> StreamingResponse:
    async def get_brief() -> str:
        return (await reads.get_brief()).text

    state = request.app.state
    started = asyncio.get_running_loop().time()
    async with AsyncExitStack() as admission:
        try:
            async with asyncio.timeout_at(
                started + state.settings.agent_turn_timeout_s
            ):
                await admission.enter_async_context(_agent_lock(state, scope))
                case = await reads.get_case()
                sample_version = (
                    await reads.get_graph_version() if scope.is_sample else 0
                )
        except TimeoutError:
            frame = AgentErrorEvent(
                data=AgentErrorData(
                    code="turn_timeout", message=ERROR_MESSAGES["turn_timeout"]
                )
            )
            return StreamingResponse(
                iter([encode_agent_event(frame)]),
                media_type="text/event-stream",
                headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
            )
        # Let the admission transaction report its outcome even near the deadline.
        running = await state.agent_service.start_turn(
            scope,
            session_id,
            case,
            body,
            sample_version=sample_version,
            get_brief=get_brief,
            started=started,
        )
    return AgentTurnResponse(request, running)


@router.post(AGENT_PATH + "/proposals/{node_id}/confirm")
async def confirm_proposal(
    request: Request, scope: Scope, node_id: str
) -> ConfirmProposalResponse:
    return await _agent_writes(request, scope).confirm(scope, node_id)


@router.post(AGENT_PATH + "/proposals/{node_id}/dismiss", status_code=204)
async def dismiss_proposal(request: Request, scope: Scope, node_id: str) -> Response:
    await _agent_writes(request, scope).dismiss(scope, node_id)
    return Response(status_code=204)


@router.post(AGENT_PATH + "/actions/{node_id}/undo")
async def undo_action(request: Request, scope: Scope, node_id: str) -> VersionResponse:
    return await _agent_writes(request, scope).undo(scope, node_id)
