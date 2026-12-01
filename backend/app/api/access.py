"""Account and case access checks before FastAPI parses protected requests [M2][M3][08]."""

from __future__ import annotations

import asyncio
import re
from collections import Counter
from collections.abc import AsyncIterator
from typing import Any

from anyio import CancelScope
from fastapi import Request
from fastapi.responses import JSONResponse, StreamingResponse
from python_multipart.multipart import parse_options_header
from starlette.datastructures import Headers, MutableHeaders
from starlette.exceptions import HTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.auth import get_request_user
from app.config import Settings
from app.errors import AppError

_SESSION_POLL_SECONDS = 5.0
# Layout writes can carry a full position map. Intake and auth enforce their own limits.
_API_BODY_LIMIT = 4 * 1024 * 1024
_MULTIPART_UPLOAD = re.compile(
    r"POST /api/v1/cases/[^/]+/(?:sources|image-drafts)"
    r"|PUT /api/v1/cases/[^/]+/source-imports/[^/]+/items/[^/]+/files"
)


class _RequestTooLarge(AppError, HTTPException):
    # FastAPI preserves HTTPException during body parsing. AppError selects our envelope.
    def __init__(self, limit: int) -> None:
        HTTPException.__init__(self, 413, "Request body exceeds the byte limit")
        self.code = "invalid_state"
        self.message = self.detail
        self.details = {"reason": "request_too_large", "max_bytes": limit}


def auth_enabled(settings: Settings) -> bool:
    return settings.app_mode == "live" and settings.auth_required


async def _require_user(request: Request):
    user = await get_request_user(request)
    if user is None:
        raise AppError(401, "unauthorized", "Authentication required")
    return user


def request_owner_id(request: Request) -> str | None:
    return getattr(request.state, "owner_id", None)


class PrivateAPIResponses:
    """Bound API request bodies and apply the protected response cache policy."""

    def __init__(
        self, app: ASGIApp, *, settings: Settings, docs_paths: set[str]
    ) -> None:
        self.app = app
        self.settings = settings
        self.docs_paths = docs_paths
        self.streams: Counter[tuple[str, str]] = Counter()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = scope["path"]
        root = scope.get("root_path", "")
        if root and path.startswith(f"{root}/"):
            path = path[len(root) :]
        private = (
            path.startswith("/api/v1/")
            and path != "/api/v1/health"
            and not path.startswith("/api/v1/auth/")
        )
        method = scope["method"]
        if private and method in {"POST", "PUT", "PATCH", "DELETE"}:
            upload = _MULTIPART_UPLOAD.fullmatch(f"{method} {path}") and (
                parse_options_header(Headers(scope=scope).get("content-type"))[0]
                == b"multipart/form-data"
            )
            if not upload:
                original_receive = receive
                received = 0

                async def limited_receive() -> Message:
                    nonlocal received
                    message = await original_receive()
                    if message["type"] == "http.request":
                        received += len(message.get("body", b""))
                        if received > _API_BODY_LIMIT:
                            raise _RequestTooLarge(_API_BODY_LIMIT)
                    return message

                receive = limited_receive

        if not auth_enabled(self.settings):
            await self.app(scope, receive, send)
            return

        protect_docs = path in self.docs_paths

        async def private_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["Cache-Control"] = "private, no-store"
            await send(message)

        if protect_docs:
            try:
                await _require_user(Request(scope))
            except AppError as exc:
                response = JSONResponse(exc.to_payload(), status_code=exc.status_code)
                await response(scope, receive, private_send)
                return
        stream = re.fullmatch(
            r"/api/v1/cases/([^/]+)/(events|agent/sessions/[^/]+/turns)", path
        )
        if stream and method == ("GET" if stream[2] == "events" else "POST"):
            user = await get_request_user(Request(scope))
            if user:
                key = (user.id, stream[1])
                if self.streams[key] >= 8:
                    error = AppError(429, "invalid_state", "Too many case streams")
                    await JSONResponse(error.to_payload(), status_code=429)(
                        scope, receive, private_send
                    )
                    return
                self.streams[key] += 1
                try:
                    await self.app(scope, receive, private_send)
                finally:
                    self.streams[key] -= 1
                    if not self.streams[key]:
                        del self.streams[key]
                return
        await self.app(
            scope, receive, private_send if private or protect_docs else send
        )


async def _session_frames(
    request: Request, frames: AsyncIterator[str], owner_id: str
) -> AsyncIterator[str]:
    async def session_active() -> bool:
        user = await get_request_user(request, cache_seconds=_SESSION_POLL_SECONDS)
        return user is not None and user.id == owner_id

    try:
        if not await session_active():
            return
        while True:
            pending = asyncio.ensure_future(anext(frames))
            try:
                while True:
                    ready, _ = await asyncio.wait(
                        {pending}, timeout=_SESSION_POLL_SECONDS
                    )
                    if not await session_active():
                        return
                    if ready:
                        break
                chunk = pending.result()
            except StopAsyncIteration:
                return
            finally:
                if not pending.done():
                    pending.cancel()
                with CancelScope(shield=True):
                    await asyncio.gather(pending, return_exceptions=True)
            yield chunk
    finally:
        close = getattr(frames, "aclose", None)
        if close is not None:
            with CancelScope(shield=True):
                await close()


class SessionStreamingResponse(StreamingResponse):
    def __init__(
        self,
        request: Request,
        frames: AsyncIterator[str],
        **kwargs: Any,
    ):
        owner_id = request_owner_id(request)
        if owner_id is not None:
            frames = _session_frames(request, frames, owner_id)
        super().__init__(frames, **kwargs)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            if close := getattr(self.body_iterator, "aclose", None):
                with CancelScope(shield=True):
                    await close()
