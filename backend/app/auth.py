"""[M2][M3] Private account and session storage for one worktree namespace."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
import re
import secrets
import sqlite3
import time
import unicodedata
from collections import Counter, deque
from functools import partial
from ipaddress import ip_address
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, SecretStr
from starlette.exceptions import HTTPException
from starlette.types import Message

from app.config import SESSION_COOKIE_NAME, Settings
from app.errors import AppError, fixture_read_only
from app.quota import (
    QUOTA_SCHEMA,
    QuotaLedger,
    QuotaStatus,
    grant_unlimited,
    identity_connection,
)
from app.v2_schemas import (
    ChangePasswordRequest,
    Credentials,
    ErrorResponse,
    RegisterRequest,
)

_BODY_LIMIT = 4096
_ATTEMPTS = 20
_WINDOW_SECONDS = 60
_PEER_FAILURE_LIMIT = 30
_GLOBAL_FAILURE_LIMIT = 200
_LIMITED_REGISTRATIONS = 5
_REGISTRATION_WINDOW_SECONDS = 3600
_PASSWORD_ADMISSION_LIMIT = 10
_PASSWORD_WAIT_SECONDS = 3.0
_TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}")


class AuthUser(BaseModel):
    id: str
    username: str


class AuthSession(BaseModel):
    user: AuthUser | None


class RedeemQuotaRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    invite_code: SecretStr


def _matches_code(provided: SecretStr | None, expected: SecretStr) -> bool:
    if not provided or not expected:
        return False
    return hmac.compare_digest(
        provided.get_secret_value().encode("utf-8", errors="surrogatepass"),
        expected.get_secret_value().encode("utf-8", errors="surrogatepass"),
    )


def _token_hash(token: str | None) -> bytes | None:
    if not token or not _TOKEN_PATTERN.fullmatch(token):
        return None
    return hashlib.sha256(token.encode("ascii")).digest()


def _password_key(password: SecretStr, salt: bytes) -> bytes:
    return hashlib.scrypt(
        password.get_secret_value().encode("utf-8"),
        salt=salt,
        n=2**15,
        r=8,
        p=3,
        maxmem=64 * 1024**2,
        dklen=32,
    )


def _throttled() -> AppError:
    return AppError(429, "invalid_state", "Too many authentication attempts")


def _authentication_required() -> AppError:
    return AppError(401, "unauthorized", "Authentication required")


def _username_key(username: str) -> str:
    return unicodedata.normalize("NFKC", username.casefold())


def _client_address(request: Request) -> str:
    peer = request.client.host if request.client else "unknown"
    forwarded = request.headers.getlist("x-forwarded-for")
    if forwarded and request.app.state.settings.auth_trust_proxy_headers:
        try:
            if ip_address(peer).is_loopback:
                return str(ip_address(forwarded[-1].rsplit(",", 1)[-1].strip()))
        except ValueError:
            pass
    return peer


class AuthService:
    def __init__(
        self,
        db_path: Path,
        *,
        cookie_secure: bool = False,
        cookie_name: str = SESSION_COOKIE_NAME,
        session_ttl_seconds: int = 7 * 86400,
    ):
        if not 1 <= session_ttl_seconds <= 30 * 86400:
            raise ValueError("Session lifetime must be between 1 second and 30 days")
        self.db_path = Path(db_path)
        self.cookie_secure = cookie_secure
        self.cookie_name = cookie_name
        self.session_ttl_seconds = session_ttl_seconds
        self._failures: deque[tuple[float, tuple[str, str]]] = deque()
        self._failure_counts: Counter[tuple[str, str | None]] = Counter()
        self._stream_users: dict[bytes, tuple[float, int, AuthUser]] = {}
        self._hash_slots = asyncio.Semaphore(2)
        self._admitted_password_requests = 0
        self._dummy_salt = secrets.token_bytes(16)

    def _db(self):
        return identity_connection(self.db_path)

    async def ready(self) -> None:
        """Create the private identity store during live startup, before serving."""
        await asyncio.to_thread(self._initialize)

    def _initialize(self) -> None:
        directory = self.db_path.parent
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Never change permissions on an existing, potentially shared parent directory.
        if directory.is_symlink() or directory.stat().st_mode & 0o077:
            raise PermissionError("Auth database requires a private directory")
        fd = os.open(self.db_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            os.fchmod(fd, 0o600)
        finally:
            os.close(fd)
        with self._db() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(
                """
                BEGIN IMMEDIATE;
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY, username TEXT NOT NULL,
                    username_key TEXT NOT NULL UNIQUE,
                    salt BLOB NOT NULL, password_key BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    token_hash BLOB PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
                    expires_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
                CREATE TABLE IF NOT EXISTS limited_registrations (
                    peer TEXT NOT NULL, registered_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS limited_registrations_time
                    ON limited_registrations(registered_at);
                CREATE INDEX IF NOT EXISTS limited_registrations_peer
                    ON limited_registrations(peer);
                """
                + QUOTA_SCHEMA
            )

    async def get_user(
        self, session_token: str | None, *, cache_seconds: float = 0
    ) -> AuthUser | None:
        digest = _token_hash(session_token)
        if digest is None:
            return None
        while True:
            cache = self._stream_users
            now = time.monotonic()
            if cache_seconds and (hit := cache.get(digest)):
                until, expiry, user = hit
                if now < until and time.time() < expiry:
                    return user
            result = await asyncio.to_thread(self._lookup, digest)
            if cache is self._stream_users:
                break
        if result is None:
            return None
        user, expiry = result
        if cache_seconds:
            for key in [key for key, entry in cache.items() if entry[0] <= now]:
                del cache[key]
            cache[digest] = (now + cache_seconds, expiry, user)
        return user

    def _lookup(self, digest: bytes) -> tuple[AuthUser, int] | None:
        with self._db() as conn:
            row = conn.execute(
                """
                SELECT u.id, u.username, s.expires_at FROM users u JOIN sessions s ON u.id=s.user_id
                WHERE s.token_hash=? AND s.expires_at>?
            """,
                (digest, int(time.time())),
            ).fetchone()
        return (AuthUser(id=row[0], username=row[1]), row[2]) if row else None

    def _check_attempt(self, key: tuple[str, str]) -> None:
        now = time.monotonic()
        while self._failures and self._failures[0][0] <= now:
            _, expired = self._failures.popleft()
            for counter_key in (expired, (expired[0], None)):
                self._failure_counts[counter_key] -= 1
                if not self._failure_counts[counter_key]:
                    del self._failure_counts[counter_key]
        if (
            self._failure_counts[key] >= _ATTEMPTS
            or self._failure_counts[(key[0], None)] >= _PEER_FAILURE_LIMIT
            or len(self._failures) >= _GLOBAL_FAILURE_LIMIT
        ):
            raise _throttled()

    def _failed(self, key: tuple[str, str]) -> None:
        self._failures.append((time.monotonic() + _WINDOW_SECONDS, key))
        self._failure_counts[key] += 1
        self._failure_counts[(key[0], None)] += 1

    def _require_upgrade_code(
        self, provided: SecretStr, expected: SecretStr, peer: str
    ) -> None:
        key = (peer, "")  # Signup and redemption share a budget across usernames.
        self._check_attempt(key)
        if not _matches_code(provided, expected):
            self._failed(key)
            raise AppError(
                403,
                "invalid_state",
                "Invalid upgrade code",
                {"reason": "invalid_upgrade_code"},
            )

    async def authenticate(
        self,
        credentials: Credentials,
        *,
        register: bool,
        peer: str,
        old_token: str | None,
        settings: Settings,
    ) -> tuple[AuthUser, str]:
        registration = settings.auth_registration if register else "open"
        if registration == "closed":
            raise AppError(
                403,
                "invalid_state",
                "Registration is closed",
                {"reason": "registration_closed"},
            )
        key = (peer, _username_key(credentials.username))
        self._check_attempt(key)
        invite = (
            credentials.invite_code
            if isinstance(credentials, RegisterRequest)
            else None
        )
        if registration == "invite" and not _matches_code(
            invite, settings.auth_invite_code
        ):
            self._failed(key)
            raise AppError(
                403,
                "invalid_state",
                "Registration requires an invitation",
                {"reason": "invite_required"},
            )
        upgrade = False
        if register and registration in {"open", "limited"} and invite:
            self._require_upgrade_code(invite, settings.auth_unlimited_code, peer)
            upgrade = True
        operation = self._authenticate
        if registration == "limited" or upgrade:
            operation = partial(
                operation,
                signup_peer=peer if registration == "limited" else None,
                unlimited=upgrade,
            )
        return await self._password_work(
            key, operation, credentials, register, _token_hash(old_token)
        )

    async def _password_work(self, key, operation, *args):
        if self._admitted_password_requests >= _PASSWORD_ADMISSION_LIMIT:
            raise _throttled()
        self._admitted_password_requests += 1
        acquired = False
        try:
            async with asyncio.timeout(_PASSWORD_WAIT_SECONDS):
                await self._hash_slots.acquire()
                acquired = True
            # Earlier attempts can exhaust the failure budget while this request waits.
            self._check_attempt(key)
            work = asyncio.get_running_loop().run_in_executor(None, operation, *args)
        except BaseException as exc:
            self._admitted_password_requests -= 1
            if acquired:
                self._hash_slots.release()
            elif isinstance(exc, TimeoutError):
                raise _throttled() from exc
            raise

        # Keep the slot occupied until scrypt finishes, even if the caller disconnects.
        def finished(future: asyncio.Future) -> None:
            self._admitted_password_requests -= 1
            self._hash_slots.release()
            if not future.cancelled():
                failure = future.exception()
                if (
                    isinstance(failure, AppError)
                    and failure.code == "invalid_state"
                    and failure.status_code in {401, 409}
                ):
                    self._failed(key)
                elif failure is None:
                    # Replace the cache so an in-flight read cannot restore a revoked token.
                    self._stream_users = {}

        work.add_done_callback(finished)
        return await asyncio.shield(work)

    async def create_user(self, credentials: Credentials) -> AuthUser:
        """Provision an account locally without issuing a session."""
        return await asyncio.to_thread(self._create_user, credentials)

    def _create_user(self, credentials: Credentials) -> AuthUser:
        salt = secrets.token_bytes(16)
        password_key = _password_key(credentials.password, salt)
        with self._db() as conn:
            return self._insert_user(conn, credentials, salt, password_key)

    def _insert_user(
        self,
        conn: sqlite3.Connection,
        credentials: Credentials,
        salt: bytes,
        password_key: bytes,
    ) -> AuthUser:
        user = AuthUser(id=uuid4().hex, username=credentials.username)
        name_key = _username_key(credentials.username)
        row_count = conn.execute(
            """
            INSERT INTO users(id, username, username_key, salt, password_key)
            VALUES(?, ?, ?, ?, ?) ON CONFLICT(username_key) DO NOTHING
        """,
            (
                user.id,
                user.username,
                name_key,
                salt,
                password_key,
            ),
        ).rowcount
        if not row_count:
            raise AppError(409, "invalid_state", "Username unavailable")
        return user

    def _authenticate(
        self,
        credentials: Credentials,
        register: bool,
        old_hash: bytes | None,
        *,
        signup_peer: str | None = None,
        unlimited: bool = False,
    ) -> tuple[AuthUser, str]:
        name_key = _username_key(credentials.username)
        with self._db() as conn:
            if register:
                salt = secrets.token_bytes(16)
                password_key = _password_key(credentials.password, salt)
            else:
                row = conn.execute(
                    """
                    SELECT id, username, salt, password_key FROM users WHERE username_key=?
                """,
                    (name_key,),
                ).fetchone()
                salt, expected = row[2:] if row else (self._dummy_salt, bytes(32))
                if (
                    not hmac.compare_digest(
                        _password_key(credentials.password, salt), expected
                    )
                    or not row
                ):
                    raise AppError(401, "invalid_state", "Invalid username or password")
                user = AuthUser(id=row[0], username=row[1])

            conn.execute("BEGIN IMMEDIATE")
            if register:
                if signup_peer is not None:
                    self._record_limited_registration(conn, signup_peer)
                user = self._insert_user(conn, credentials, salt, password_key)
                if unlimited:
                    grant_unlimited(conn, user.id)
            elif (
                conn.execute(
                    "SELECT 1 FROM users WHERE id=? AND password_key=?",
                    (user.id, expected),
                ).fetchone()
                is None
            ):
                raise AppError(401, "invalid_state", "Invalid username or password")

            now = int(time.time())
            token = secrets.token_urlsafe(32)
            conn.execute("DELETE FROM sessions WHERE token_hash=?", (old_hash,))
            conn.execute("DELETE FROM sessions WHERE expires_at<=?", (now,))
            conn.execute(
                "INSERT INTO sessions(token_hash, user_id, expires_at) VALUES(?, ?, ?)",
                (_token_hash(token), user.id, now + self.session_ttl_seconds),
            )
        return user, token

    def _record_limited_registration(self, conn: sqlite3.Connection, peer: str) -> None:
        now = int(time.time())
        conn.execute(
            "DELETE FROM limited_registrations WHERE registered_at<=?",
            (now - _REGISTRATION_WINDOW_SECONDS,),
        )
        (count,) = conn.execute(
            "SELECT count(*) FROM limited_registrations WHERE peer=?", (peer,)
        ).fetchone()
        if count >= _LIMITED_REGISTRATIONS:
            raise _throttled()
        conn.execute(
            "INSERT INTO limited_registrations(peer, registered_at) VALUES(?, ?)",
            (peer, now),
        )

    async def quota(self, session_token: str | None, settings: Settings) -> QuotaStatus:
        return await asyncio.to_thread(
            self._quota, _token_hash(session_token), settings
        )

    async def redeem_quota(
        self,
        session_token: str | None,
        peer: str,
        payload: RedeemQuotaRequest,
        settings: Settings,
    ) -> QuotaStatus:
        if await self.get_user(session_token) is None:
            raise _authentication_required()
        self._require_upgrade_code(
            payload.invite_code, settings.auth_unlimited_code, peer
        )
        return await asyncio.to_thread(
            self._quota, _token_hash(session_token), settings, True
        )

    def _quota(
        self, digest: bytes | None, settings: Settings, upgrade: bool = False
    ) -> QuotaStatus:
        if digest is None:
            raise _authentication_required()
        with self._db() as conn:
            conn.execute("BEGIN IMMEDIATE" if upgrade else "BEGIN")
            row = conn.execute(
                "SELECT user_id FROM sessions WHERE token_hash=? AND expires_at>?",
                (digest, int(time.time())),
            ).fetchone()
            if row is None:
                raise _authentication_required()
            (owner_id,) = row
            if upgrade:
                grant_unlimited(conn, owner_id)
            return QuotaLedger(settings).status(conn, owner_id)

    async def change_password(
        self, session_token: str | None, peer: str, payload: ChangePasswordRequest
    ) -> None:
        digest = _token_hash(session_token)
        user = await self.get_user(session_token)
        if digest is None or user is None:
            raise _authentication_required()
        key = (peer, _username_key(user.username))
        self._check_attempt(key)
        await self._password_work(key, self._change_password, digest, payload)

    def _change_password(self, digest: bytes, payload: ChangePasswordRequest) -> None:
        read_password = """
            SELECT u.id, u.salt, u.password_key FROM users u JOIN sessions s ON u.id=s.user_id
            WHERE s.token_hash=? AND s.expires_at>?
        """
        with self._db() as conn:
            row = conn.execute(read_password, (digest, int(time.time()))).fetchone()
            if row is None:
                raise _authentication_required()
            user_id, salt, expected = row
            if not hmac.compare_digest(
                _password_key(payload.current_password, salt), expected
            ):
                raise AppError(401, "invalid_state", "Invalid current password")
            salt = secrets.token_bytes(16)
            password_key = _password_key(payload.new_password, salt)

            conn.execute("BEGIN IMMEDIATE")
            current = conn.execute(read_password, (digest, int(time.time()))).fetchone()
            if current is None:
                raise _authentication_required()
            if current != row:
                raise AppError(401, "invalid_state", "Invalid current password")
            conn.execute(
                "UPDATE users SET salt=?, password_key=? WHERE id=?",
                (salt, password_key, user_id),
            )
            conn.execute(
                "DELETE FROM sessions WHERE user_id=? AND token_hash<>?",
                (user_id, digest),
            )

    async def revoke(self, session_token: str | None) -> None:
        digest = _token_hash(session_token)
        if digest is not None:
            work = asyncio.get_running_loop().run_in_executor(
                None, self._delete_session, digest
            )

            def finished(future: asyncio.Future) -> None:
                if not future.cancelled() and future.exception() is None:
                    self._stream_users = {}

            work.add_done_callback(finished)
            await asyncio.shield(work)

    def _delete_session(self, digest: bytes) -> None:
        with self._db() as conn:
            conn.execute("DELETE FROM sessions WHERE token_hash=?", (digest,))


def require_trusted_origin(request: Request) -> None:
    """Reject browser mutations from origins outside the configured deployment."""
    if request.method in {"GET", "HEAD", "OPTIONS"}:
        return
    origins = request.headers.getlist("origin")
    if not origins:
        return
    cfg: Settings = request.app.state.settings
    allowed = {
        f"http://{host}:{port}" if port != 80 else f"http://{host}"
        for host in ("localhost", "127.0.0.1")
        for port in (cfg.frontend_port, cfg.api_port)
    }
    if cfg.auth_trusted_origin:
        allowed.add(cfg.auth_trusted_origin)
    if len(origins) != 1 or origins[0] not in allowed:
        raise AppError(403, "invalid_state", "Untrusted request origin")


async def get_request_user(
    request: Request, *, cache_seconds: float = 0
) -> AuthUser | None:
    service: AuthService | None = getattr(request.app.state, "auth_service", None)
    if service is None:
        return None
    return await service.get_user(
        request.cookies.get(service.cookie_name), cache_seconds=cache_seconds
    )


def _service(request: Request) -> AuthService:
    service = getattr(request.app.state, "auth_service", None)
    if service is None:
        raise fixture_read_only()
    return service


class _AuthRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def guarded(request: Request) -> Response:
            size = 0

            async def limited_receive() -> Message:
                nonlocal size
                message = await request.receive()
                size += len(message.get("body", b""))
                if size > _BODY_LIMIT:
                    raise HTTPException(413)
                return message

            try:
                require_trusted_origin(request)
                if request.method == "POST":
                    _service(request)
                response = await handle(Request(request.scope, limited_receive))
            except (RequestValidationError, HTTPException, AppError) as exc:
                if isinstance(exc, AppError):
                    error = exc
                elif isinstance(exc, HTTPException) and exc.status_code == 413:
                    error = AppError(413, "invalid_state", "Credential body too large")
                else:
                    # Validation errors can contain the original password or raw JSON.
                    error = AppError(422, "invalid_state", "Invalid credential payload")
                response = JSONResponse(
                    error.to_payload(), status_code=error.status_code
                )
            response.headers["Cache-Control"] = "no-store"
            return response

        return guarded


router = APIRouter(
    prefix="/auth",
    tags=["auth"],
    route_class=_AuthRoute,
    responses={
        422: {"model": ErrorResponse, "description": "Invalid credential payload"}
    },
)


@router.get("/session")
async def session(request: Request) -> AuthSession:
    return AuthSession(user=await get_request_user(request))


@router.get("/quota")
async def quota(request: Request) -> QuotaStatus:
    service = getattr(request.app.state, "auth_service", None)
    if service is None:
        raise _authentication_required()
    return await service.quota(
        request.cookies.get(service.cookie_name), request.app.state.settings
    )


@router.post("/quota/redeem")
async def redeem_quota(request: Request, payload: RedeemQuotaRequest) -> QuotaStatus:
    service = _service(request)
    return await service.redeem_quota(
        request.cookies.get(service.cookie_name),
        _client_address(request),
        payload,
        request.app.state.settings,
    )


async def _issue_session(
    request: Request,
    response: Response,
    credentials: Credentials,
    *,
    register: bool,
) -> AuthSession:
    service = _service(request)
    user, token = await service.authenticate(
        credentials,
        register=register,
        peer=_client_address(request),
        old_token=request.cookies.get(service.cookie_name),
        settings=request.app.state.settings,
    )
    response.set_cookie(
        service.cookie_name,
        token,
        max_age=service.session_ttl_seconds,
        httponly=True,
        secure=service.cookie_secure,
        samesite="strict",
        path="/",
    )
    return AuthSession(user=user)


@router.post("/register", status_code=201)
async def register(
    request: Request, response: Response, credentials: RegisterRequest
) -> AuthSession:
    return await _issue_session(request, response, credentials, register=True)


@router.post("/login")
async def login(
    request: Request, response: Response, credentials: Credentials
) -> AuthSession:
    return await _issue_session(request, response, credentials, register=False)


@router.post("/password", status_code=204)
async def change_password(request: Request, payload: ChangePasswordRequest) -> Response:
    service = _service(request)
    if not request.headers.getlist("origin"):
        raise AppError(403, "invalid_state", "Trusted request origin required")
    await service.change_password(
        request.cookies.get(service.cookie_name), _client_address(request), payload
    )
    return Response(status_code=204)


@router.post("/logout", status_code=204)
async def logout(request: Request) -> Response:
    service = _service(request)
    await service.revoke(request.cookies.get(service.cookie_name))
    response = Response(status_code=204)
    response.delete_cookie(
        service.cookie_name,
        path="/",
        secure=service.cookie_secure,
        httponly=True,
        samesite="strict",
    )
    return response
