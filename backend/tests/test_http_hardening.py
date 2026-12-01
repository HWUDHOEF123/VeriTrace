"""HTTP privacy and shared account admission [08][10]."""

import asyncio
import socket
import sqlite3
import subprocess
import sys
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
import uvicorn
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app import auth
from app.api import access
from app.auth import SESSION_COOKIE_NAME, _client_address
from app.config import BACKEND_DIR, Settings
from app.errors import AppError
from app.intake.files import LocalFileStore
from app.v2_main import create_v2_app
from app.v2_schemas import CreateSourceResponse
from scripts import create_user
from tests import test_case_access
from tests.test_agent_loop import service, start
from tests.test_auth_service import ACCOUNT, URL, client_for, service_at
from tests.test_case_access import WaitingAgent

secure_app = test_case_access.secure_app


def test_host_allowlist():
    app = create_v2_app(
        Settings(app_mode="fixture", auth_trusted_origin="https://team.example:8443")
    )
    with TestClient(app, base_url="http://127.0.0.1") as client:
        for host in ("foreign.example", "team.example.other", "www.localhost"):
            assert (
                client.get("/api/v1/health", headers={"Host": host}).status_code == 400
            )
        for host in ("127.0.0.1:8000", "LOCALHOST", "[::1]:8000", "team.example:8443"):
            assert (
                client.get("/api/v1/health", headers={"Host": host}).status_code == 200
            )


@pytest.mark.asyncio
@pytest.mark.parametrize("auth_required", [False, True])
@pytest.mark.parametrize(
    "headers",
    [
        {"Content-Type": "application/json"},
        {"Content-Type": "application/json", "Content-Length": "1"},
        {"Content-Type": "multipart/form-data; boundary=test"},
        {},
    ],
)
async def test_typed_api_body_budget(secure_app, monkeypatch, auth_required, headers):
    limit = 32
    monkeypatch.setattr(access, "_API_BODY_LIMIT", limit, raising=False)
    app, _ = secure_app(auth_required=auth_required, auth_registration="open")
    path = "/api/v1/cases"
    valid_body = b'{"name":"Test"}'.ljust(limit)
    chunks_read = 0

    async def body():
        nonlocal chunks_read
        for chunk in (valid_body[:16], valid_body[16:], b" ", b" "):
            chunks_read += 1
            yield chunk

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        if auth_required:
            denied = await client.post(path, headers=headers, content=body())
            assert denied.status_code == 401
            assert chunks_read == 0
            assert (
                await client.post(URL + "/register", json=ACCOUNT)
            ).status_code == 201
        accepted = await client.post(
            path, headers={"Content-Type": "application/json"}, content=valid_body
        )
        assert accepted.status_code == 201
        rejected = await client.post(path, headers=headers, content=body())

    assert rejected.status_code == 413
    assert rejected.json()["code"] == "invalid_state"
    assert rejected.json()["details"] == {
        "reason": "request_too_large",
        "max_bytes": limit,
    }
    assert chunks_read == 3
    assert rejected.headers.get("cache-control") == (
        "private, no-store" if auth_required else None
    )


@pytest.mark.asyncio
async def test_document_multipart_keeps_route_budget(secure_app, monkeypatch):
    monkeypatch.setattr(access, "_API_BODY_LIMIT", 32, raising=False)
    app, _ = secure_app(auth_required=False)
    upload = AsyncMock(return_value=CreateSourceResponse(source_id="source"))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        app.state.intake_service = SimpleNamespace(create_source_from_upload=upload)
        case = await client.post("/api/v1/cases", json={"name": "Test"})
        assert case.status_code == 201
        content = b"A short document\n" * 3
        response = await client.post(
            f"/api/v1/cases/{case.json()['id']}/sources",
            files={"file": ("document.txt", content, "text/plain")},
        )

    assert response.status_code == 202
    assert upload.await_args.kwargs["content"] == content


@pytest.mark.asyncio
async def test_proxy_address_uses_tcp_peer():
    app = FastAPI()
    app.state.settings = Settings()

    @app.get("/")
    async def address(request: Request):
        return _client_address(request)

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(
            uvicorn.Config(app, proxy_headers=False, log_level="error")
        )
        running = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(5):
                while not server.started:
                    await asyncio.sleep(0.01)
            headers = {"X-Forwarded-For": "192.0.2.1, 192.0.2.2"}
            async with httpx.AsyncClient(
                base_url=f"http://127.0.0.1:{port}", trust_env=False
            ) as client:
                assert (await client.get("/", headers=headers)).json() == "127.0.0.1"
                app.state.settings.auth_trust_proxy_headers = True
                assert (await client.get("/", headers=headers)).json() == "192.0.2.2"
            transport = httpx.ASGITransport(app, client=("192.0.2.8", 8001))
            async with httpx.AsyncClient(
                transport=transport, base_url="http://127.0.0.1"
            ) as client:
                assert (await client.get("/", headers=headers)).json() == "192.0.2.8"
        finally:
            server.should_exit = True
            await running


@pytest.mark.asyncio
async def test_throttle_per_address_and_username_and_global(tmp_path, monkeypatch):
    identity = await service_at(tmp_path / "identity.sqlite3")
    monkeypatch.setattr(auth, "_ATTEMPTS", 1)
    monkeypatch.setattr(auth, "_GLOBAL_FAILURE_LIMIT", 3)
    async with client_for(identity, auth_trust_proxy_headers=True) as client:

        async def login(user, peer):
            return (
                await client.post(
                    URL + "/login",
                    json=ACCOUNT | {"username": user},
                    headers={"X-Forwarded-For": peer},
                )
            ).status_code

        assert await login("alice", "192.0.2.1") == 401
        assert await login("ALICE", "192.0.2.1") == 429
        assert await login("alice", "192.0.2.2") == 401
        assert await login("other", "192.0.2.1") == 401
        assert await login("another", "192.0.2.3") == 429


def test_peer_failure_budget_expires_without_throttling_other_peers(
    tmp_path, monkeypatch
):
    service = auth.AuthService(tmp_path / "identity.sqlite3")
    clock = 100.0
    monkeypatch.setattr(auth, "time", SimpleNamespace(monotonic=lambda: clock))
    peer = "192.0.2.1"
    for index in range(auth._PEER_FAILURE_LIMIT):
        key = (peer, str(index))
        service._check_attempt(key)
        service._failed(key)

    with pytest.raises(AppError) as exc:
        service._check_attempt((peer, "new"))
    assert exc.value.status_code == 429
    service._check_attempt(("192.0.2.2", "new"))
    clock += auth._WINDOW_SECONDS
    service._check_attempt((peer, "new"))


def test_asgi_import_enforces_shared_auth():
    result = subprocess.run(
        [sys.executable, "-c", "from app.main import app"],
        cwd=BACKEND_DIR,
        env={
            "APP_MODE": "live",
            "AUTH_REQUIRED": "false",
            "AUTH_TRUSTED_ORIGIN": "https://workbench.example.com",
        },
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert result.returncode != 0
    assert "共享部署需要" in result.stderr


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["open", "invite", "closed"])
async def test_registration_policy(tmp_path, monkeypatch, mode):
    identity = await service_at(tmp_path / "identity.sqlite3")
    monkeypatch.setattr(auth, "_ATTEMPTS", 2)
    invite = "团队邀请码"
    async with client_for(
        identity, auth_registration=mode, auth_invite_code=invite
    ) as client:

        async def register_account(credentials):
            return await client.post(URL + "/register", json=credentials)

        if mode == "open":
            assert (await register_account(ACCOUNT)).status_code == 201
        elif mode == "closed":
            denied = await register_account(ACCOUNT | {"invite_code": invite})
            assert denied.status_code == 403
            assert denied.json()["code"] == "invalid_state"
            assert denied.json()["details"]["reason"] == "registration_closed"
        else:
            for credentials in (ACCOUNT, ACCOUNT | {"invite_code": "wrong"}):
                denied = await register_account(credentials)
                assert denied.status_code == 403
                assert denied.json()["code"] == "invalid_state"
                assert denied.json()["details"]["reason"] == "invite_required"
                assert invite not in denied.text
            assert (await client.post(URL + "/login", json=ACCOUNT)).status_code == 429
            allowed = await register_account(
                ACCOUNT | {"username": "bob", "invite_code": invite}
            )
            assert allowed.status_code == 201


@pytest.mark.asyncio
async def test_password_change_revokes_other_sessions_and_their_cache(
    tmp_path, monkeypatch
):
    identity = await service_at(tmp_path / "identity.sqlite3")
    monkeypatch.setattr(auth, "_ATTEMPTS", 1)
    body = {
        "current_password": ACCOUNT["password"],
        "new_password": "new long password",
    }
    headers = {"Origin": "http://127.0.0.1:5173"}
    async with (
        client_for(identity, frontend_port=5173) as first,
        client_for(identity) as second,
    ):
        assert (
            await first.post(URL + "/password", json=body, headers=headers)
        ).status_code == 401
        assert (await first.post(URL + "/register", json=ACCOUNT)).status_code == 201
        assert (await second.post(URL + "/login", json=ACCOUNT)).status_code == 200
        other_token = second.cookies[SESSION_COOKIE_NAME]
        assert await identity.get_user(other_token, cache_seconds=5)
        assert (await first.post(URL + "/password", json=body)).status_code == 403
        untrusted = {"Origin": "https://other.example"}
        assert (
            await first.post(URL + "/password", json=body, headers=untrusted)
        ).status_code == 403
        current_token = first.cookies[SESSION_COOKIE_NAME]
        changed = await first.post(URL + "/password", json=body, headers=headers)
        assert changed.status_code == 204 and not changed.content
        assert changed.headers["cache-control"] == "no-store"
        assert first.cookies[SESSION_COOKIE_NAME] == current_token
        assert (await first.get("/who")).json()["username"] == "Alice"
        assert await identity.get_user(other_token, cache_seconds=5) is None
        assert (await second.get("/who")).json() is None
        assert (
            await second.post(
                URL + "/login", json=ACCOUNT | {"password": body["new_password"]}
            )
        ).status_code == 200
        wrong = await first.post(URL + "/password", json=body, headers=headers)
        assert wrong.status_code == 401 and wrong.json()["code"] == "invalid_state"
        assert (await second.post(URL + "/login", json=ACCOUNT)).status_code == 429
        assert await identity.get_user(current_token, cache_seconds=5)
        assert (await first.post(URL + "/logout")).status_code == 204
        assert await identity.get_user(current_token, cache_seconds=5) is None


def test_create_user_cli_without_issuing_a_session(tmp_path, monkeypatch):
    path = tmp_path / "auth" / "identity.sqlite3"
    monkeypatch.setattr(
        create_user, "get_settings", lambda: SimpleNamespace(auth_db_path=path)
    )
    monkeypatch.setattr(create_user, "getpass", lambda _: ACCOUNT["password"])
    monkeypatch.setattr(
        create_user.sys, "argv", ["create_user.py", ACCOUNT["username"]]
    )
    create_user.main()
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute("SELECT username FROM users").fetchall() == [("Alice",)]
        assert conn.execute("SELECT COUNT(*) FROM sessions").fetchone() == (0,)


@pytest.mark.asyncio
async def test_owner_turn_limit_during_overlapping_admissions():
    agent = service(WaitingAgent())
    original = agent.store.agent_begin_turn
    release = asyncio.Event()
    both = asyncio.Event()

    async def begin(*args):
        if agent.store.agent_begin_turn.await_count == 2:
            both.set()
        await release.wait()
        return await original(*args)

    agent.store.agent_begin_turn = AsyncMock(side_effect=begin)
    pending = [asyncio.create_task(start(agent)) for _ in range(2)]
    try:
        await asyncio.wait_for(both.wait(), 2)
        with pytest.raises(AppError) as err:
            await start(agent)
        assert err.value.status_code == 409
        assert err.value.to_payload()["details"]["reason"] == "agent_busy"
        release.set()
        await asyncio.gather(*pending)
        with pytest.raises(AppError, match="Account turn limit"):
            await start(agent)
    finally:
        release.set()
        await asyncio.gather(*pending, return_exceptions=True)
        await agent.close()


def test_managed_source_permissions(tmp_path):
    files = LocalFileStore(tmp_path / "namespace")
    path = files.save_normalized_text("case", "source", "原文")
    assert path.stat().st_mode & 0o777 == 0o600
    for directory in (files.root_dir, *path.parents):
        if directory == tmp_path:
            break
        assert directory.stat().st_mode & 0o777 == 0o700
