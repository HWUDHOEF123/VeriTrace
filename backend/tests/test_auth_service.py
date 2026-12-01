"""[M2][08][M3] Private identity foundation, exercised without live app startup."""

import asyncio
import sqlite3
from contextlib import AsyncExitStack, asynccontextmanager, closing
from pathlib import Path
from threading import Event

import httpx
import pytest
from fastapi import FastAPI, Request
from pydantic import ValidationError

from app import auth
from app.auth import (
    SESSION_COOKIE_NAME,
    AuthService,
    Credentials,
    get_request_user,
    router,
)
from app.config import BACKEND_DIR, Settings
from app.errors import AppError
from app.v2_schemas import ChangePasswordRequest

URL = "/api/v1/auth"
ACCOUNT = {"username": "Ａlice", "password": "correct horse battery staple"}


def auth_app(service=None, **settings):
    app = FastAPI()
    app.state.settings = Settings(_env_file=None, **settings)
    app.state.auth_service = service
    app.include_router(router, prefix="/api/v1")

    @app.get("/who")
    async def who(request: Request):
        return await get_request_user(request)

    return app


@asynccontextmanager
async def client_for(service=None, **settings):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=auth_app(service, **settings)),
        base_url="https://veritrace.test",
    ) as client:
        yield client


@pytest.fixture
def db_path(tmp_path):
    return tmp_path / "namespace" / "auth" / "identity.sqlite3"


async def service_at(path, **options):
    service = AuthService(path, **options)
    await service.ready()
    return service


def check_error(response, status, code="invalid_state"):
    assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"
    assert response.json().keys() == {"code", "message"}
    assert response.json()["code"] == code


def check_invalid_upgrade(response):
    assert response.status_code == 403
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["code"] == "invalid_state"
    assert response.json()["details"] == {"reason": "invalid_upgrade_code"}
    assert "set-cookie" not in response.headers


@pytest.mark.asyncio
async def test_session_lifecycle_rotation_storage_and_restart(db_path):
    service = await service_at(db_path, cookie_secure=True, session_ttl_seconds=300)
    async with client_for(service) as client:
        initial = await client.get(f"{URL}/session")
        assert initial.json() == {"user": None}
        assert initial.headers["cache-control"] == "no-store"
        created = await client.post(f"{URL}/register", json=ACCOUNT)
        assert created.status_code == 201
        assert created.headers["cache-control"] == "no-store"
        cookie = created.headers["set-cookie"].lower()
        assert all(
            flag in cookie
            for flag in ("httponly", "secure", "samesite=strict", "max-age=300")
        )
        first = client.cookies[SESSION_COOKIE_NAME]
        user = created.json()["user"]
        assert user.keys() == {"id", "username"} and user["username"] == "Alice"
        assert (await client.get("/who")).json() == user

        login = await client.post(f"{URL}/login", json=dict(ACCOUNT, username="alice"))
        second = client.cookies[SESSION_COOKIE_NAME]
        assert login.status_code == 200 and login.json() == created.json()
        assert first != second and await service.get_user(first) is None

        other = await client.post(
            f"{URL}/register", json=dict(ACCOUNT, username="分析员")
        )
        third = client.cookies[SESSION_COOKIE_NAME]
        assert other.status_code == 201 and other.json()["user"]["id"] != user["id"]
        assert await service.get_user(second) is None
        assert third != second
        session = await client.get(f"{URL}/session")
        assert session.json() == other.json()

    assert db_path.stat().st_mode & 0o777 == 0o600
    assert db_path.parent.stat().st_mode & 0o777 == 0o700
    with closing(sqlite3.connect(db_path)) as conn:
        rows = conn.execute("SELECT salt,password_key FROM users").fetchall()
        assert len({salt for salt, _ in rows}) == len({key for _, key in rows}) == 2
        hashes = conn.execute("SELECT token_hash FROM sessions").fetchall()
        assert len(hashes) == 1 and len(hashes[0][0]) == 32
    raw = db_path.read_bytes()
    assert all(
        value.encode() not in raw
        for value in (ACCOUNT["password"], first, second, third)
    )

    restarted = await service_at(db_path, cookie_secure=True)
    async with client_for(restarted) as client:
        client.cookies.set(
            SESSION_COOKIE_NAME, third, domain="veritrace.test", path="/"
        )
        assert (await client.get(f"{URL}/session")).json() == other.json()
        out = await client.post(f"{URL}/logout")
        assert out.status_code == 204 and out.content == b""
        assert out.headers["cache-control"] == "no-store"
        assert "Max-Age=0" in out.headers["set-cookie"]
        assert SESSION_COOKIE_NAME not in client.cookies
        assert await restarted.get_user(third) is None
        assert (await client.post(f"{URL}/logout")).status_code == 204
        assert (
            await client.post(f"{URL}/login", json=ACCOUNT)
        ).json() == created.json()


@pytest.mark.asyncio
async def test_generic_failure_duplicate_and_expiry(db_path, monkeypatch):
    # The service and the HTTP cookie jar both use wall time for the one-second TTL.
    now = 1_800_000_000
    monkeypatch.setattr(auth.time, "time", lambda: now)
    service = await service_at(db_path, session_ttl_seconds=1)
    async with client_for(service) as client:
        await client.post(f"{URL}/register", json=ACCOUNT)
        token = client.cookies[SESSION_COOKIE_NAME]
        duplicate = await client.post(
            f"{URL}/register", json=dict(ACCOUNT, username="aLICE")
        )
        check_error(duplicate, 409)
        assert await service.get_user(token)
        wrong = await client.post(
            f"{URL}/login", json=dict(ACCOUNT, password="incorrect password")
        )
        unknown = await client.post(
            f"{URL}/login", json=dict(ACCOUNT, username="missing")
        )
        check_error(wrong, 401)
        check_error(unknown, 401)
        assert unknown.json() == wrong.json()
        assert client.cookies[SESSION_COOKIE_NAME] == token
        with closing(sqlite3.connect(db_path)) as conn:
            (expiry,) = conn.execute("SELECT expires_at FROM sessions").fetchone()
        assert expiry == now + 1
        assert await service.get_user(token) is not None
        now += 1
        assert await service.get_user(token) is None
        assert await service.get_user("invalid") is None
        assert await service.get_user(None) is None


@pytest.mark.asyncio
async def test_password_minimum_on_registration_and_login(db_path):
    service = await service_at(db_path)
    short = dict(ACCOUNT, password="🔑" * 5)
    minimum = dict(ACCOUNT, password="🔑" * 6)
    async with client_for(service) as client:
        check_error(await client.post(f"{URL}/register", json=short), 422)
        registered = await client.post(f"{URL}/register", json=minimum)
        assert registered.status_code == 201
        assert (await client.post(f"{URL}/logout")).status_code == 204

        check_error(await client.post(f"{URL}/login", json=short), 422)
        logged_in = await client.post(f"{URL}/login", json=minimum)
        assert logged_in.status_code == 200
        assert logged_in.json() == registered.json()


@pytest.mark.asyncio
async def test_input_validation_and_body_limits(db_path):
    service = await service_at(db_path)
    async with client_for(service) as client:
        for patch in [
            {"username": "x"},
            {"username": "a/b"},
            {"username": "a" * 33},
            {"password": 42},
            {"password": "short"},
            {"password": "x" * 129},
            {"extra": "private value"},
            {"username": None},
        ]:
            bad = await client.post(f"{URL}/register", json=ACCOUNT | patch)
            check_error(bad, 422)
            assert ACCOUNT["password"] not in bad.text
        headers = {"Content-Type": "application/json"}
        malformed = await client.post(
            f"{URL}/login", headers=headers, content=b'{"password":'
        )
        check_error(malformed, 422)
        invalid_utf8 = await client.post(
            f"{URL}/register",
            headers=headers,
            content=b'{"username":"alice","password":"long-password-\\ud800"}',
        )
        check_error(invalid_utf8, 422)

        async def chunks():
            yield b" " * 2048
            yield b" " * 2048
            yield b"{}"

        large = await client.post(f"{URL}/login", headers=headers, content=chunks())
        check_error(large, 413)
        with closing(sqlite3.connect(db_path)) as conn:
            assert conn.execute("SELECT COUNT(*) FROM users").fetchone() == (0,)


@pytest.mark.asyncio
async def test_exact_origins_and_fixture_behavior(db_path):
    service = await service_at(db_path)
    trusted = "https://workbench.example"
    async with client_for(
        service, frontend_port=5123, auth_trusted_origin=trusted
    ) as client:
        for origin in [
            "null",
            "http://localhost:5124",
            trusted + ".evil",
            "https://veritrace.test",
        ]:
            r = await client.post(
                f"{URL}/register", json=ACCOUNT, headers={"Origin": origin}
            )
            check_error(r, 403)
        headers = [("Origin", trusted), ("Origin", "https://untrusted.test")]
        check_error(
            await client.post(f"{URL}/register", json=ACCOUNT, headers=headers), 403
        )
        r = await client.post(
            f"{URL}/register", json=ACCOUNT, headers={"Origin": trusted}
        )
        assert r.status_code == 201
        for action in ("login", "logout"):
            denied = await client.post(
                f"{URL}/{action}", json=ACCOUNT, headers={"Origin": "null"}
            )
            check_error(denied, 403)
        assert (await client.get(f"{URL}/session")).json() == r.json()
        ok = await client.post(
            f"{URL}/logout", headers={"Origin": "http://localhost:5123"}
        )
        assert ok.status_code == 204

    async with client_for(app_mode="fixture") as fixture_client:
        assert (await fixture_client.get(f"{URL}/session")).json() == {"user": None}
        for action in ("login", "register", "logout"):
            check_error(
                await fixture_client.post(f"{URL}/{action}", json=ACCOUNT),
                501,
                "fixture_read_only",
            )


@pytest.mark.asyncio
async def test_throttle_and_window_recovery(db_path, monkeypatch):
    service = await service_at(db_path)
    monkeypatch.setattr(auth, "_ATTEMPTS", 2)
    async with client_for(service) as client:
        for _ in range(2):
            check_error(await client.post(f"{URL}/login", json=ACCOUNT), 401)
        check_error(
            await client.post(
                f"{URL}/register",
                json=ACCOUNT,
                headers={"X-Forwarded-For": "192.0.2.1"},
            ),
            429,
        )

        # Advance only the service clock, leaving the asyncio event loop clock intact.
        class Later:
            monotonic = staticmethod(lambda: end)
            time = staticmethod(auth.time.time)

        end = auth.time.monotonic() + 61
        monkeypatch.setattr(auth, "time", Later)
        assert (await client.post(f"{URL}/register", json=ACCOUNT)).status_code == 201


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [5, 10])
async def test_valid_invite_registration_burst_uses_real_password_hashes(
    db_path, count
):
    service = await service_at(db_path, cookie_secure=True)
    async with AsyncExitStack() as stack:
        clients = [
            await stack.enter_async_context(
                client_for(
                    service, auth_registration="invite", auth_invite_code="test-invite"
                )
            )
            for _ in range(count)
        ]
        credentials = [
            dict(ACCOUNT, username=f"analyst-{index}", invite_code="test-invite")
            for index in range(count)
        ]
        results = await asyncio.gather(
            *(
                client.post(f"{URL}/register", json=body)
                for client, body in zip(clients, credentials, strict=True)
            )
        )
        assert [result.status_code for result in results] == [201] * count
        assert len({result.json()["user"]["id"] for result in results}) == count
        sessions = await asyncio.gather(
            *(client.get(f"{URL}/session") for client in clients)
        )
        assert [session.json() for session in sessions] == [
            result.json() for result in results
        ]


@pytest.mark.asyncio
async def test_concurrent_hash_budget_survives_cancellation(db_path, monkeypatch):
    service = await service_at(db_path)
    monkeypatch.setattr(auth, "_PASSWORD_ADMISSION_LIMIT", 3)
    entered = [Event() for _ in range(5)]
    release = Event()
    settings = Settings(_env_file=None)

    def blocking(credentials, register, old_hash):
        index = int(credentials.username.rsplit("-", 1)[1])
        entered[index].set()
        assert release.wait(5)
        return index

    monkeypatch.setattr(service, "_authenticate", blocking)

    def work(index):
        return service.authenticate(
            Credentials(**dict(ACCOUNT, username=f"analyst-{index}")),
            register=True,
            peer="local",
            old_token=None,
            settings=settings,
        )

    tasks = [asyncio.create_task(work(index)) for index in (0, 1)]
    try:
        for flag in entered[:2]:
            assert await asyncio.to_thread(flag.wait, 3)
        tasks[0].cancel()
        with pytest.raises(asyncio.CancelledError):
            await tasks[0]

        waiter = asyncio.create_task(work(2))
        tasks.append(waiter)
        await asyncio.sleep(0)
        assert not waiter.done() and not entered[2].is_set()
        with pytest.raises(AppError) as busy:
            await asyncio.wait_for(work(3), 0.5)
        assert busy.value.status_code == 429
        assert not entered[3].is_set()

        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter

        monkeypatch.setattr(auth, "_PASSWORD_WAIT_SECONDS", 0.03)
        with pytest.raises(AppError) as expired:
            await asyncio.wait_for(work(3), 0.5)
        assert expired.value.status_code == 429 and not entered[3].is_set()

        monkeypatch.setattr(auth, "_PASSWORD_WAIT_SECONDS", 3)
        replacement = asyncio.create_task(work(4))
        tasks.append(replacement)
        await asyncio.sleep(0)
        assert not replacement.done() and not entered[4].is_set()
        release.set()
        assert await replacement == 4
        assert not entered[2].is_set() and not entered[3].is_set()
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_uniqueness_is_atomic_across_service_instances(db_path):
    a = await service_at(db_path)
    b = await service_at(db_path)
    async with client_for(a) as first, client_for(b) as second:
        results = await asyncio.gather(
            first.post(f"{URL}/register", json=dict(ACCOUNT, username="Straße")),
            second.post(f"{URL}/register", json=dict(ACCOUNT, username="STRASSE")),
        )
        assert sorted(r.status_code for r in results) == [201, 409]


@pytest.mark.asyncio
async def test_password_hashing_leaves_identity_writer_available(db_path, monkeypatch):
    service = await service_at(db_path)
    settings = Settings(_env_file=None)
    creds = Credentials(**ACCOUNT)
    keys = []

    def password_key(password, salt):
        with service._db() as conn:
            conn.execute("PRAGMA busy_timeout=0")
            conn.execute("BEGIN IMMEDIATE")
        keys.append(salt)
        return password.get_secret_value().encode() + salt

    monkeypatch.setattr(auth, "_password_key", password_key)
    _, token = await service.authenticate(
        creds, register=True, peer="local", old_token=None, settings=settings
    )
    _, token = await service.authenticate(
        creds, register=False, peer="local", old_token=token, settings=settings
    )
    await service.change_password(
        token,
        "local",
        ChangePasswordRequest(
            current_password=ACCOUNT["password"], new_password="changed password"
        ),
    )
    assert len(keys) == 4
    assert keys[0] == keys[1] == keys[2] != keys[3]


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["login", "change"])
async def test_stale_password_hash_cannot_commit(db_path, monkeypatch, operation):
    service = await service_at(db_path)
    settings = Settings(_env_file=None)
    creds = Credentials(**ACCOUNT)
    key = auth._password_key
    user, token = await service.authenticate(
        creds, register=True, peer="local", old_token=None, settings=settings
    )
    with service._db() as conn:
        expected = conn.execute(
            "SELECT password_key FROM users WHERE id=?", (user.id,)
        ).fetchone()[0]

    def password_key(password, salt):
        result = key(password, salt)
        if result == expected:
            with service._db() as conn:
                conn.execute("PRAGMA busy_timeout=0")
                conn.execute(
                    "UPDATE users SET password_key=? WHERE id=?", (b"new-key", user.id)
                )
        return result

    monkeypatch.setattr(auth, "_password_key", password_key)
    with pytest.raises(AppError) as exc:
        if operation == "login":
            await service.authenticate(
                creds, register=False, peer="local", old_token=None, settings=settings
            )
        else:
            await service.change_password(
                token,
                "local",
                ChangePasswordRequest(
                    current_password=ACCOUNT["password"],
                    new_password="changed password",
                ),
            )
    assert exc.value.status_code == 401
    with service._db() as conn:
        assert conn.execute("SELECT password_key FROM users").fetchone() == (
            b"new-key",
        )
        assert conn.execute("SELECT count(*) FROM sessions").fetchone() == (1,)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["open", "limited", "invite", "closed"])
async def test_quotas_across_registration_modes_and_code_rotation(db_path, mode):
    service = await service_at(db_path)
    admission, upgrade = "admission-only-test-code", "unlimited-test-code"
    options = {
        "auth_registration": mode,
        "auth_invite_code": admission,
        "auth_unlimited_code": upgrade,
        "deepseek_quota_points": 42,
        "embedding_quota_tokens": 50,
    }
    unlimited = {
        "unlimited": True,
        "deepseek_remaining": None,
        "embedding_remaining": None,
    }
    async with client_for(service, **options) as client:
        check_error(await client.get(URL + "/quota"), 401, "unauthorized")
        check_error(
            await client.post(URL + "/quota/redeem", json={"invite_code": upgrade}),
            401,
            "unauthorized",
        )
        if mode == "closed":
            await service.create_user(Credentials(**ACCOUNT))
            assert (await client.post(URL + "/login", json=ACCOUNT)).status_code == 200
        else:
            if mode == "invite":
                denied = await client.post(
                    URL + "/register", json=ACCOUNT | {"invite_code": upgrade}
                )
                assert denied.status_code == 403
                assert denied.json()["details"] == {"reason": "invite_required"}
                signup = ACCOUNT | {"invite_code": admission}
            else:
                denied = await client.post(
                    URL + "/register", json=ACCOUNT | {"invite_code": admission}
                )
                check_invalid_upgrade(denied)
                assert (await client.get(URL + "/session")).json() == {"user": None}
                signup = ACCOUNT
            result = await client.post(URL + "/register", json=signup)
            assert result.status_code == 201

        quota = await client.get(URL + "/quota")
        assert quota.headers["cache-control"] == "no-store"
        assert quota.json() == {
            "unlimited": False,
            "deepseek_remaining": 42,
            "embedding_remaining": 50,
        }

        denied = await client.post(
            URL + "/quota/redeem", json={"invite_code": admission}
        )
        check_invalid_upgrade(denied)
        assert admission not in denied.text and upgrade not in denied.text

        check_error(
            await client.post(
                URL + "/quota/redeem",
                json={"invite_code": upgrade},
                headers={"Origin": "https://other.test"},
            ),
            403,
        )
        redeem = await client.post(URL + "/quota/redeem", json={"invite_code": upgrade})
        assert redeem.status_code == 200
        assert (
            redeem.headers["cache-control"] == "no-store" and redeem.json() == unlimited
        )
        assert (
            await client.post(URL + "/quota/redeem", json={"invite_code": upgrade})
        ).json() == unlimited

        if mode in {"open", "limited"}:
            direct = await client.post(
                URL + "/register",
                json=ACCOUNT | {"username": "Direct", "invite_code": upgrade},
            )
            assert direct.status_code == 201
            assert (await client.get(URL + "/quota")).json() == unlimited

    restarted = await service_at(db_path)
    async with client_for(
        restarted, **(options | {"auth_unlimited_code": "rotated-test-code"})
    ) as client:
        assert (await client.post(URL + "/login", json=ACCOUNT)).status_code == 200
        assert (await client.get(URL + "/quota")).json() == unlimited
        denied = await client.post(URL + "/quota/redeem", json={"invite_code": upgrade})
        assert denied.status_code == 403
        assert denied.json()["details"] == {"reason": "invalid_upgrade_code"}


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["open", "limited"])
@pytest.mark.parametrize("configured_code", ["", "rotated-upgrade"])
async def test_signup_rejects_old_code_when_upgrade_secret_is_unset_or_rotated(
    db_path, mode, configured_code
):
    service = await service_at(db_path)
    async with client_for(
        service, auth_registration=mode, auth_unlimited_code=configured_code
    ) as client:
        denied = await client.post(
            URL + "/register", json=ACCOUNT | {"invite_code": "old-upgrade"}
        )
        check_invalid_upgrade(denied)
        with closing(sqlite3.connect(db_path)) as conn:
            for table in ("users", "sessions", "limited_registrations"):
                assert conn.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)

        result = await client.post(
            URL + "/register", json=ACCOUNT | {"invite_code": configured_code}
        )
        assert result.status_code == 201
        assert (await client.get(URL + "/quota")).json()["unlimited"] is bool(
            configured_code
        )


@pytest.mark.asyncio
async def test_limited_registration_counts_only_successes_across_instances(
    db_path, monkeypatch
):
    first, second = await service_at(db_path), await service_at(db_path)
    options = {"auth_registration": "limited", "auth_trust_proxy_headers": True}
    peer = "192.0.2.10"
    clock = auth.time.time()

    async with AsyncExitStack() as stack:
        clients = [
            await stack.enter_async_context(client_for(service, **options))
            for service in (first, second)
        ]

        async def signup(index, address=peer):
            return await clients[index % 2].post(
                URL + "/register",
                json=ACCOUNT | {"username": f"analyst-{index}"},
                headers={"X-Forwarded-For": f"192.0.2.{30 + index}, {address}"},
            )

        denied = await clients[0].post(
            URL + "/register",
            json=ACCOUNT | {"username": "analyst-0", "invite_code": "wrong"},
            headers={"X-Forwarded-For": peer},
        )
        check_invalid_upgrade(denied)
        assert (await signup(0)).status_code == 201
        assert (await signup(0)).status_code == 409
        results = await asyncio.gather(*(signup(index) for index in range(1, 7)))
        assert sorted(result.status_code for result in results) == [201] * 4 + [429] * 2
        assert (await signup(7, "192.0.2.11")).status_code == 201

        class Later:
            monotonic = staticmethod(auth.time.monotonic)
            time = staticmethod(lambda: clock + 3601)

        monkeypatch.setattr(auth, "time", Later)
        assert (await signup(8)).status_code == 201


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["open", "limited"])
async def test_upgrade_failure_budget_is_shared_by_peer_across_accounts_and_endpoints(
    db_path, monkeypatch, mode
):
    service = await service_at(db_path)
    monkeypatch.setattr(auth, "_ATTEMPTS", 2)
    async with client_for(
        service, auth_registration=mode, auth_unlimited_code="upgrade"
    ) as client:
        first = await client.post(URL + "/register", json=ACCOUNT)
        assert first.status_code == 201
        check_invalid_upgrade(
            await client.post(URL + "/quota/redeem", json={"invite_code": "wrong"})
        )

        def unexpected_hash(*args):
            pytest.fail("Invalid upgrade code reached password hashing")

        second = ACCOUNT | {"username": "Second"}
        with monkeypatch.context() as no_hash:
            no_hash.setattr(auth, "_password_key", unexpected_hash)
            check_invalid_upgrade(
                await client.post(
                    URL + "/register", json=second | {"invite_code": "wrong"}
                )
            )
            check_error(
                await client.post(
                    URL + "/register",
                    json=ACCOUNT | {"username": "Third", "invite_code": "upgrade"},
                ),
                429,
            )

        assert (await client.get(URL + "/session")).json() == first.json()
        assert (await client.post(URL + "/register", json=second)).status_code == 201
        check_error(
            await client.post(URL + "/quota/redeem", json={"invite_code": "upgrade"}),
            429,
        )
        assert (await client.get(URL + "/quota")).json()["unlimited"] is False


def test_auth_settings():
    settings = Settings(_env_file=None, case_namespace="test-a")
    assert settings.auth_required and not settings.auth_cookie_secure
    assert settings.auth_session_ttl_seconds == 7 * 86400
    assert settings.auth_db_path == BACKEND_DIR / Path(
        "data/test-a/auth/identity.sqlite3"
    )
    assert (
        Settings(
            _env_file=None, auth_trusted_origin="https://EXAMPLE.com:443"
        ).auth_trusted_origin
        == "https://example.com"
    )
    for value in (
        "*",
        "http://public.test",
        "https://user@public.test",
        "https://public.test/",
        "https://public.test?query",
        "https://public.test:99999",
        "https://*.test",
    ):
        with pytest.raises(ValidationError):
            Settings(_env_file=None, auth_trusted_origin=value)
    with pytest.raises(ValidationError):
        Settings(_env_file=None, auth_session_ttl_seconds=0)
    with pytest.raises(ValidationError):
        Settings(_env_file=None, app_mode="lve")
    assert (settings.deepseek_quota_points, settings.embedding_quota_tokens) == (
        1_000_000,
        2_000_000,
    )
    secret = "test-secret-must-stay-private"
    with pytest.raises(ValidationError, match="must differ") as exc:
        Settings(_env_file=None, auth_invite_code=secret, auth_unlimited_code=secret)
    assert secret not in str(exc.value)
    with pytest.raises(ValidationError):
        Settings(_env_file=None, deepseek_quota_points=-1)


@pytest.mark.asyncio
async def test_existing_shared_directory_keeps_permissions(tmp_path):
    directory = tmp_path / "shared"
    directory.mkdir()
    directory.chmod(0o755)
    with pytest.raises(PermissionError):
        await service_at(directory / "identity.sqlite3")
    assert directory.stat().st_mode & 0o777 == 0o755
    assert list(directory.iterdir()) == []


@pytest.mark.asyncio
async def test_worktree_cookies_coexist_on_same_host_across_ports(tmp_path):
    mounts = {}
    configs = []
    origins = ["https://127.0.0.1:8041", "https://127.0.0.1:8042"]
    for i, origin in enumerate(origins):
        cfg = Settings(_env_file=None, case_namespace=f"private-{i}")
        configs.append(cfg)
        service = await service_at(
            tmp_path / cfg.namespace / "auth" / "identity.sqlite3",
            cookie_name=cfg.auth_cookie_name,
            cookie_secure=True,
        )
        mounts[origin] = httpx.ASGITransport(app=auth_app(service))

    assert configs[0].auth_cookie_name != configs[1].auth_cookie_name
    assert (
        configs[0].auth_cookie_name
        == Settings(_env_file=None, case_namespace="private-0").auth_cookie_name
    )
    async with httpx.AsyncClient(mounts=mounts, trust_env=False) as client:
        users = []
        for origin, cfg in zip(origins, configs, strict=True):
            r = await client.post(origin + URL + "/register", json=ACCOUNT)
            assert r.status_code == 201
            cookie = r.headers["set-cookie"]
            assert cookie.startswith(cfg.auth_cookie_name + "=")
            assert all(
                flag in cookie.lower()
                for flag in ("httponly", "secure", "samesite=strict")
            )
            users.append(r.json())
        assert users[0] != users[1]
        assert set(client.cookies) == {cfg.auth_cookie_name for cfg in configs}
        for origin, user in zip(origins, users, strict=True):
            assert (await client.get(origin + URL + "/session")).json() == user

        second_token = client.cookies[configs[1].auth_cookie_name]
        rotated = await client.post(origins[0] + URL + "/login", json=ACCOUNT)
        assert rotated.json() == users[0]
        assert client.cookies[configs[1].auth_cookie_name] == second_token
        out = await client.post(origins[0] + URL + "/logout")
        assert out.status_code == 204
        assert out.headers["set-cookie"].startswith(configs[0].auth_cookie_name + "=")
        assert set(client.cookies) == {configs[1].auth_cookie_name}
        assert (await client.get(origins[0] + URL + "/session")).json() == {
            "user": None
        }
        assert (await client.get(origins[1] + URL + "/session")).json() == users[1]
