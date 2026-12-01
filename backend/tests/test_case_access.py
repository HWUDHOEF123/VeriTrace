"""Account-scoped live API and stream access [M2][M3][08]."""

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock, patch
from uuid import uuid4

import httpx
import pytest

from app import __version__, auth
from app.api import access
from app.api.case_directory import CaseDirectoryService
from app.config import Settings, get_settings
from app.errors import AppError
from app.main import create_app
from app.neo4j_store import Neo4jStore
from app.providers import AgentCompletion, AgentDelta
from scripts.api_auth import authenticate_if_required
from tests.fakes.agent import TURN_BODY, MemoryAgentStore
from tests.fakes.metadata_store import (
    delete_group_data,
    update_source_tier,
    upsert_source,
)
from tests.test_agent_golden import golden_snapshot

API = "/api/v1"
PASSWORD = "local-test-password"
NOT_FOUND = {"code": "not_found", "message": "Resource not found"}
PRIVATE = "private, no-store"


class WaitingAgent:
    def __init__(self):
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.closed = asyncio.Event()

    async def stream_agent(self, messages, **kwargs):
        try:
            self.started.set()
            await self.release.wait()
            yield AgentDelta("content", "private answer")
            yield AgentCompletion(
                {"role": "assistant", "content": "private answer"}, "stop"
            )
        finally:
            self.closed.set()


class OfflineDirectory:
    def __init__(self):
        self.cases = {}

    async def create_case_with_brief(self, **row):
        self.cases[row["group_id"], row["case_id"]] = row | {"id": row["case_id"]}
        return self.cases[row["group_id"], row["case_id"]]

    async def get_case(self, *, group_id, case_id):
        return self.cases.get((group_id, case_id))


@pytest.fixture
def secure_app(tmp_path, monkeypatch):
    monkeypatch.delenv("AUTH_REQUIRED", raising=False)
    monkeypatch.setattr(
        auth.Settings,
        "auth_db_path",
        property(lambda settings: tmp_path / "identity.sqlite3"),
    )

    def make(*, namespace="case-access", **settings):
        provider = WaitingAgent()
        samples = settings.pop("live_sample_case_ids", ())
        cfg = Settings(
            _env_file=None,
            app_mode="live",
            case_namespace=namespace,
            live_sample_case_ids=samples,
            **settings,
        )
        app = create_app(
            cfg,
            store=MemoryAgentStore(),
            directory_store=OfflineDirectory(),
            llm_client=provider,
            case_data_dir=tmp_path / "data",
        )
        lifespan = app.router.lifespan_context

        from contextlib import asynccontextmanager

        @asynccontextmanager
        async def configure(instance):
            async with lifespan(instance):
                app.state.read_port = SimpleNamespace(
                    get_case_versions=AsyncMock(return_value=(0, 0, 0))
                )
                app.state.directory.get_brief = AsyncMock(
                    return_value=SimpleNamespace(text="")
                )
                yield

        app.router.lifespan_context = configure
        return app, provider

    return make


def client_for(app, *, transport=None):
    return httpx.AsyncClient(
        transport=transport or httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
    )


async def register(client, username):
    result = await client.post(
        f"{API}/auth/register", json={"username": username, "password": PASSWORD}
    )
    assert result.status_code == 201
    assert "HttpOnly" in result.headers["set-cookie"]
    return result.json()["user"]


async def create_case(client, **extras):
    response = await client.post(
        f"{API}/cases",
        json={
            "name": "Private case",
            **extras,
        },
    )
    assert response.status_code == 201
    assert response.headers["cache-control"] == PRIVATE
    assert "owner_id" not in response.json()
    return response.json()["id"]


async def unread_body():
    pytest.fail("Unauthorized request body was read")
    yield b""  # pragma: no cover


@pytest.mark.asyncio
async def test_secure_defaults_require_session_before_request_body_and_metadata(
    secure_app,
):
    app, _ = secure_app()
    async with app.router.lifespan_context(app), client_for(app) as client:
        health = (await client.get(f"{API}/health")).json()
        assert isinstance(health.pop("build"), str)
        assert health == {
            "app_mode": "live",
            "status": "ok",
            "auth_required": True,
            "version": __version__,
        }
        session = await client.get(f"{API}/auth/session")
        assert session.json() == {"user": None}
        assert session.headers["cache-control"] == "no-store"
        for path in (
            f"{API}/providers/llm",
            f"{API}/cases",
            f"{API}/templates",
            "/docs",
            "/openapi.json",
        ):
            response = await client.get(path)
            assert response.status_code == 401
            assert response.json() == {
                "code": "unauthorized",
                "message": "Authentication required",
            }
            assert response.headers["cache-control"] == PRIVATE
        for path in (
            "cases",
            "cases/nonexistent/sources",
            "cases/nonexistent/image-drafts",
        ):
            response = await client.post(
                f"{API}/{path}",
                content=unread_body(),
                headers={"Content-Type": "multipart/form-data; boundary=unused"},
            )
            assert response.status_code == 401

        await register(client, "metadata-user")
        assert (await client.get("/docs")).status_code == 200
        spec = (await client.get("/openapi.json")).json()
        assert "patch" in spec["paths"][f"{API}/cases/{{case_id}}"]
        assert (await client.get(f"{API}/templates")).status_code == 200


@pytest.mark.asyncio
async def test_create_case_brief_limit_counts_unicode_code_points(secure_app):
    app, _ = secure_app()
    async with app.router.lifespan_context(app), client_for(app) as client:
        await register(client, "brief-limit")
        body = {"name": "界限", "brief": "🔎" * 4000}
        rejected = await client.post(
            f"{API}/cases", json=body | {"brief": body["brief"] + "🔎"}
        )
        assert rejected.status_code == 422
        assert rejected.json()["details"]["errors"][0]["loc"] == ["body", "brief"]
        accepted = await client.post(f"{API}/cases", json=body)
        assert accepted.status_code == 201


@pytest.mark.neo4j
@pytest.mark.asyncio
async def test_keyed_case_create_replays_atomically_across_requests_and_restart(
    tmp_path,
):
    cfg = get_settings().model_copy(
        update={
            "app_mode": "live",
            "auth_required": True,
            "auth_cookie_secure": False,
            "auth_registration": "open",
            "case_namespace": f"case-create-{uuid4().hex}",
            "live_sample_case_ids": (),
        }
    )

    def make_app(store):
        return create_app(
            cfg,
            directory_store=store,
            auth_service=auth.AuthService(
                tmp_path / "identity.sqlite3", cookie_name=cfg.auth_cookie_name
            ),
            case_data_dir=tmp_path / "cases",
            llm_client=WaitingAgent(),
            intake_provider=AsyncMock(),
            pipeline=AsyncMock(),
        )

    headers = {"Idempotency-Key": "same-creation-intent"}
    body = {"name": "码头调查", "timezone": "UTC", "brief": "核对调度"}
    endpoint = f"{API}/cases"
    groups = set()

    async def post(client, *, sent=body, key_headers=headers):
        response = await client.post(endpoint, json=sent, headers=key_headers)
        assert response.status_code == 201, response.text
        assert response.headers["cache-control"] == PRIVATE
        value = response.json()
        assert "owner_id" not in value and "creation_key" not in value
        groups.add(cfg.group_id(value["id"]))
        return value

    store = Neo4jStore.from_settings(cfg)
    restarted = Neo4jStore.from_settings(cfg)
    app = make_app(store)
    try:
        await store.ensure_ig_indexes()
        async with (
            app.router.lifespan_context(app),
            client_for(app) as alice,
            client_for(app) as bob,
        ):
            owner = (await register(alice, "first-analyst"))["id"]
            await register(bob, "second-analyst")
            with patch.object(
                store,
                "upsert_brief_version",
                side_effect=AppError(
                    500, "invalid_state", "Simulated brief write failure"
                ),
            ):
                failed = await alice.post(endpoint, json=body, headers=headers)
            rows = (await alice.get(endpoint)).json()
            groups.update(cfg.group_id(row["id"]) for row in rows)
            assert failed.status_code == 500
            assert rows == []

            created, replay = await asyncio.gather(post(alice), post(alice))
            assert created == replay
            case_id = created["id"]
            path = f"{endpoint}/{case_id}"
            assert [item["id"] for item in (await alice.get(endpoint)).json()] == [
                case_id
            ]
            assert (await alice.get(f"{path}/brief")).json()["version"] == 1
            assert (await alice.get(f"{path}/brief")).json()["text"] == body["brief"]
            versions = await store.execute_query_scoped(
                "MATCH (b:IG_BriefVersion {group_id:$group_id}) RETURN count(b) AS total",
                group_id=cfg.group_id(case_id),
            )
            assert versions == [{"total": 1}]
            conflict = await alice.post(
                endpoint, json=body | {"brief": "不同指引"}, headers=headers
            )
            assert conflict.status_code == 409
            assert conflict.json()["details"]["reason"] == "idempotency_conflict"
            assert (await bob.get(path)).status_code == 404
            assert (await post(bob, sent=body | {"brief": "乙的指引"}))["id"] != case_id
            assert (await post(alice, key_headers={}))["id"] != case_id
            assert (await post(alice, key_headers={"Idempotency-Key": "new-intent"}))[
                "id"
            ] != case_id

            edited = await alice.patch(
                path,
                json={
                    "version": 0,
                    "name": "更新后的调查",
                    "brief": {"text": "更新后的指引", "expected_version": 1},
                },
            )
            assert edited.status_code == 200, edited.text
            assert edited.json()["brief"]["version"] == 2
            cookies = httpx.Cookies(alice.cookies)

        app = make_app(restarted)
        async with app.router.lifespan_context(app), client_for(app) as client:
            client.cookies.update(cookies)
            replay = await post(client)
            assert replay["id"] == case_id and replay["name"] == "更新后的调查"
            assert (await client.get(f"{path}/brief")).json() == edited.json()["brief"]
            cas = await client.patch(
                path,
                json={
                    "version": 1,
                    "brief": {"text": "过时编辑", "expected_version": 1},
                },
            )
            assert cas.status_code == 409 and cas.json()["code"] == "stale_version"
            assert (await client.get(f"{path}/brief")).json() == edited.json()["brief"]

            foreign = cfg.model_copy(
                update={"case_namespace": f"case-create-{uuid4().hex}"}
            )
            other = await CaseDirectoryService(
                restarted, foreign, tmp_path
            ).create_case(
                owner_id=owner,
                **body,
                known_aliases=[],
                idempotency_key=headers["Idempotency-Key"],
            )
            groups.add(foreign.group_id(other.id))
            assert other.id != case_id

            await restarted.execute_query_scoped(
                "MATCH (c:IG_Case {group_id:$group_id}) SET c.deletion_pending = true",
                group_id=cfg.group_id(case_id),
            )
            pending = await client.post(endpoint, json=body, headers=headers)
            assert pending.status_code == 409
            assert pending.json()["details"]["reason"] == "case_deletion_pending"
            assert (await client.delete(path)).status_code == 204
            assert (await post(client))["id"] != case_id
            assert (await client.get(path)).status_code == 404
    finally:
        for group in groups:
            await delete_group_data(store, group)
        await store.close()
        await restarted.close()


@pytest.mark.neo4j
@pytest.mark.asyncio
@pytest.mark.parametrize("failure_stage", ["cancel", "purge"])
async def test_failed_case_erasure_terminates_open_events_as_pending(
    tmp_path, failure_stage
):
    cfg = get_settings().model_copy(
        update={
            "app_mode": "live",
            "auth_required": True,
            "auth_cookie_secure": False,
            "auth_registration": "open",
            "case_namespace": f"deletion-test-{uuid4().hex}",
            "live_sample_case_ids": (),
        }
    )
    store = Neo4jStore.from_settings(cfg)
    app = create_app(
        cfg,
        directory_store=store,
        auth_service=auth.AuthService(
            tmp_path / "identity.sqlite3", cookie_name=cfg.auth_cookie_name
        ),
        case_data_dir=tmp_path / "cases",
        llm_client=WaitingAgent(),
        intake_provider=AsyncMock(),
        pipeline=AsyncMock(),
    )
    group_id = None
    try:
        await store.ensure_ig_indexes()
        async with (
            app.router.lifespan_context(app),
            client_for(app) as owner,
            client_for(app) as observer,
            client_for(app) as other_account,
        ):
            await register(owner, "case-owner")
            await register(other_account, "other-owner")
            observer.cookies.update(owner.cookies)
            case_id = await create_case(owner)
            group_id = cfg.group_id(case_id)
            path = f"{API}/cases/{case_id}"
            assert (await observer.get(f"{path}/snapshot")).status_code == 200
            stream = asyncio.create_task(observer.get(f"{path}/events"))
            try:
                async with asyncio.timeout(2):
                    while not app.state.event_bus._subscribers.get(case_id):
                        await asyncio.sleep(0.001)
                assert (await other_account.delete(path)).status_code == 404
                busy = AppError(409, "invalid_state", "Busy", {"reason": "case_busy"})
                for failure, status in ((busy, 409), (OSError("mark failed"), 500)):
                    with patch.object(store, "mark_case_deleting", side_effect=failure):
                        response = await owner.delete(path)
                    assert response.status_code == status
                    assert response.json()["code"] == "invalid_state"
                    assert response.json().get("details", {}).get("reason") == (
                        "case_busy" if status == 409 else None
                    )
                    assert (await observer.get(f"{path}/snapshot")).status_code == 200
                    assert not stream.done()

                failure = (
                    patch.object(
                        app.state.agent_service,
                        "cancel_case",
                        side_effect=TimeoutError(),
                    )
                    if failure_stage == "cancel"
                    else patch.object(
                        app.state.directory.file_store,
                        "remove_case_files",
                        side_effect=OSError("purge failed"),
                    )
                )
                with failure:
                    failed = await owner.delete(path)
                response = await asyncio.wait_for(stream, 1)
                assert response.status_code == 200
                assert "event: hello" in response.text
                assert "event: case.deletion_pending\ndata: {}\n\n" in response.text
                assert "case.deleted" not in response.text
                assert failed.status_code == 500
                assert failed.json()["details"]["reason"] == "case_deletion_pending"

                listed = (await owner.get(f"{API}/cases")).json()
                assert [
                    entry["id"] for entry in listed if entry["deletion_pending"]
                ] == [case_id]
                assert (await other_account.get(f"{API}/cases")).json() == []
                assert (await observer.get(f"{path}/events")).status_code == 404
                assert (await observer.get(f"{path}/snapshot")).status_code == 404
                assert (await owner.delete(path)).status_code == 204
                assert (await owner.get(f"{API}/cases")).json() == []
                assert (await observer.get(path)).status_code == 404
            finally:
                if not stream.done():
                    stream.cancel()
                await asyncio.gather(stream, return_exceptions=True)
    finally:
        if group_id:
            await delete_group_data(store, group_id)
        await store.close()


@pytest.mark.neo4j
@pytest.mark.asyncio
async def test_owner_isolation_covers_case_and_resource_routes(tmp_path):
    cfg = get_settings().model_copy(
        update={
            "app_mode": "live",
            "auth_required": True,
            "auth_trusted_origin": "https://workbench.test",
            "case_namespace": f"case_access_{uuid4().hex}",
            "live_sample_case_ids": (),
        }
    )
    store = Neo4jStore.from_settings(cfg)
    app = create_app(
        cfg,
        directory_store=store,
        auth_service=auth.AuthService(
            tmp_path / "identity.sqlite3", cookie_name=cfg.auth_cookie_name
        ),
        case_data_dir=tmp_path,
        pipeline=AsyncMock(),
        intake_provider=AsyncMock(),
    )
    await store.ensure_ig_indexes()
    groups = []
    try:
        async with (
            app.router.lifespan_context(app),
            client_for(app) as alice,
            client_for(app) as bob,
        ):
            alice_user = await register(alice, "alice-user")
            bob_user = await register(bob, "bob-user")
            rejected = await alice.post(
                f"{API}/cases", json={"name": "Private", "owner_id": bob_user["id"]}
            )
            assert rejected.status_code == 422
            case_id = await create_case(alice)
            bob_case = await create_case(bob)
            group, bob_group = cfg.group_id(case_id), cfg.group_id(bob_case)
            groups.extend([group, bob_group])
            assert cfg.auth_cookie_name in alice.cookies
            assert (await store.get_case(group_id=group, case_id=case_id))[
                "owner_id"
            ] == alice_user["id"]

            foreign = cfg.model_copy(
                update={"case_namespace": f"foreign_{uuid4().hex}"}
            )
            for legacy, namespace, owner, work_group in (
                ("legacy", cfg.namespace, None, cfg.group_id("legacy")),
                (
                    "foreign",
                    foreign.namespace,
                    alice_user["id"],
                    foreign.group_id("foreign"),
                ),
                (
                    "wrong-namespace",
                    foreign.namespace,
                    alice_user["id"],
                    cfg.group_id("wrong-namespace"),
                ),
            ):
                groups.append(work_group)
                await store.execute_query_scoped(
                    """CREATE (:IG_Case {group_id:$group_id,id:$id,namespace:$namespace,
                               owner_id:$owner,name:'Foreign case',template:'general',
                               template_version:'2.0.0',timezone:'UTC',version:0,created_at_ts:0})""",
                    group_id=work_group,
                    params={"id": legacy, "namespace": namespace, "owner": owner},
                )

            for client, visible in ((alice, case_id), (bob, bob_case)):
                response = await client.get(f"{API}/cases")
                assert [case["id"] for case in response.json()] == [visible]
                assert all("owner_id" not in case for case in response.json())

            path = f"{API}/cases/{case_id}"
            denied = await alice.patch(
                path, json={"name": "Blocked"}, headers={"Origin": "https://evil.test"}
            )
            assert denied.status_code == 403
            assert (await alice.get(path)).json()["name"] == "Private case"
            allowed = await alice.patch(
                path,
                json={"name": " Updated "},
                headers={"Origin": "https://workbench.test"},
            )
            assert allowed.json() == {"version": 1}
            assert (
                allowed.headers["access-control-allow-origin"]
                == "https://workbench.test"
            )
            assert (await alice.get(path)).json()["name"] == "Updated"

            source_id, draft_id, image_id = (
                f"{case_id}-private-source",
                f"{case_id}-private-draft",
                f"{case_id}-private-image",
            )
            await upsert_source(
                store,
                group_id=group,
                source_id=source_id,
                case_id=case_id,
                kind="note",
                title="Alice's source",
                source_type="note",
                tier=1,
                reference_time_ts=0,
                speaker=None,
                speculative=False,
                synthetic=False,
                url=None,
                status="committed",
                current_chunk=0,
                chunk_count=0,
                updated_at_ts=0,
                created_at_ts=0,
            )
            await store.upsert_image_draft(
                group_id=group,
                draft_id=draft_id,
                case_id=case_id,
                status="awaiting_review",
                expires_at_ts=9_999_999_999_999,
                images=[
                    {
                        "image_id": image_id,
                        "original_text": "Private",
                        "description_zh": "记录",
                        "detected_dates": [],
                    }
                ],
            )
            snapshot = await alice.get(f"{path}/snapshot")
            assert snapshot.status_code == 200
            etag = {"If-None-Match": snapshot.headers["etag"]}
            cached = await alice.get(f"{path}/snapshot", headers=etag)
            assert (
                cached.status_code == 304 and cached.headers["cache-control"] == PRIVATE
            )
            assert (await alice.get(f"{API}/sources/{source_id}")).status_code == 200
            assert (
                await alice.get(f"{API}/image-drafts/{draft_id}")
            ).status_code == 200
            foreign_draft = await bob.post(
                f"{API}/cases/{bob_case}/image-drafts/{draft_id}/retry"
            )
            assert foreign_draft.status_code == 404
            assert foreign_draft.json()["code"] == "not_found"

            for client, target in (
                (bob, case_id),
                (alice, bob_case),
                (alice, "legacy"),
                (alice, "foreign"),
                (alice, "wrong-namespace"),
                (alice, "missing"),
            ):
                for method, suffix in (
                    ("GET", ""),
                    ("PATCH", ""),
                    ("GET", "/snapshot"),
                    ("GET", "/events"),
                    ("GET", f"/images/{image_id}"),
                    ("GET", "/relations/private/evidence"),
                    ("GET", "/agent/sessions"),
                    ("POST", "/agent/sessions"),
                    ("GET", "/agent/sessions/private"),
                    ("PATCH", "/agent/sessions/private"),
                    ("DELETE", "/agent/sessions/private"),
                    ("POST", "/agent/sessions/private/turns"),
                    ("GET", "/agent/nodes/private/quote/S1"),
                    ("POST", "/sources"),
                    ("POST", "/image-drafts"),
                    ("POST", f"/image-drafts/{draft_id}/retry"),
                    ("POST", "/reviews/private/resolve"),
                    ("POST", "/decisions/private/undo"),
                ):
                    response = await client.request(
                        method, f"{API}/cases/{target}{suffix}", headers=etag
                    )
                    assert response.status_code == 404, (method, suffix, response.text)
                    assert response.json() == NOT_FOUND
                    assert response.headers["cache-control"] == PRIVATE

            assert (
                await bob.post(f"{path}/sources", content=unread_body())
            ).json() == NOT_FOUND
            for method, resource in (
                ("GET", f"sources/{source_id}"),
                ("POST", f"sources/{source_id}/resume"),
                ("GET", f"image-drafts/{draft_id}"),
                ("PUT", f"image-drafts/{draft_id}"),
                ("POST", f"image-drafts/{draft_id}/confirm"),
                ("GET", "sources/unknown"),
            ):
                response = await bob.request(method, f"{API}/{resource}")
                assert response.status_code == 404 and response.json() == NOT_FOUND

            assert (await alice.get(path)).json()["name"] == "Updated"
            assert (await alice.get(f"{API}/sources/{source_id}")).json()[
                "title"
            ] == "Alice's source"
            assert not app.state.event_bus._subscribers.get(case_id)
            await upsert_source(
                store,
                group_id=bob_group,
                source_id=source_id,
                case_id=bob_case,
                kind="note",
                title="Bob's source with the same ID",
                source_type="note",
                tier=3,
                reference_time_ts=0,
                speaker=None,
                speculative=False,
                synthetic=False,
                url=None,
                status="committed",
                current_chunk=0,
                chunk_count=0,
                updated_at_ts=0,
                created_at_ts=0,
            )
            assert (await bob.get(f"{API}/sources/{source_id}")).json()[
                "title"
            ] == "Bob's source with the same ID"
    finally:
        for group in groups:
            await delete_group_data(store, group)
        await store.close()


@pytest.mark.asyncio
async def test_official_sample_agent_sessions_are_private_to_each_account(secure_app):
    samples = Settings.model_fields["live_sample_case_ids"].default
    app, _ = secure_app(live_sample_case_ids=samples)
    async with (
        app.router.lifespan_context(app),
        client_for(app) as alice,
        client_for(app) as bob,
    ):
        await register(alice, "sample-alice")
        await register(bob, "sample-bob")
        sessions = f"{API}/cases/{samples[0]}/agent/sessions"
        created = await alice.post(sessions, json={"title": "私人调查"})
        assert created.status_code == 201, created.text
        sid = created.json()["id"]
        assert [item["id"] for item in (await alice.get(sessions)).json()] == [sid]
        assert (await bob.get(sessions)).json() == []
        for method, suffix in (
            ("GET", ""),
            ("PATCH", ""),
            ("DELETE", ""),
            ("POST", "/turns"),
        ):
            response = await bob.request(
                method, f"{sessions}/{sid}{suffix}", json=TURN_BODY if suffix else {}
            )
            assert response.status_code == 404, response.text
            assert response.json()["code"] == "not_found"
            assert response.headers["cache-control"] == PRIVATE


@pytest.mark.asyncio
@pytest.mark.parametrize("stream_path", ["events", "agent"])
@pytest.mark.parametrize("end_session", ["logout", "expiry"])
async def test_open_stream_stops_on_logout_or_expiry(
    secure_app, monkeypatch, stream_path, end_session
):
    clock = [1000]
    monkeypatch.setattr(
        auth, "time", SimpleNamespace(time=lambda: clock[0], monotonic=time.monotonic)
    )
    monkeypatch.setattr(access, "_SESSION_POLL_SECONDS", 0.01)
    app, provider = secure_app(auth_session_ttl_seconds=60)
    first_frame = asyncio.Event()
    streaming_path = ""

    async def observed_app(scope, receive, send):
        async def observed_send(message):
            await send(message)
            if scope.get("path") == streaming_path and message.get("body", b""):
                first_frame.set()

        await app(scope, receive, observed_send)

    async with (
        app.router.lifespan_context(app),
        client_for(app, transport=httpx.ASGITransport(app=observed_app)) as client,
    ):
        bus = app.state.event_bus
        await register(client, "stream-user")
        case_id = await create_case(client)
        streaming_path = f"{API}/cases/{case_id}/{stream_path}"
        if stream_path == "events":
            request = client.get(streaming_path)
        else:
            app.state.agent_service.loop.reads = Mock(
                get_snapshot=AsyncMock(return_value=golden_snapshot()),
                read_source_chunks=AsyncMock(return_value=[]),
            )
            sessions = f"{API}/cases/{case_id}/agent/sessions"
            session = await client.post(sessions, json={})
            assert session.status_code == 201, session.text
            streaming_path = f"{sessions}/{session.json()['id']}/turns"
            request = client.post(streaming_path, json=TURN_BODY)

        task = asyncio.create_task(request)
        try:
            await asyncio.wait_for(first_frame.wait(), timeout=2)
            if stream_path == "agent":
                await asyncio.wait_for(provider.started.wait(), timeout=2)
            assert not task.done()
            if end_session == "logout":
                assert (await client.post(f"{API}/auth/logout")).status_code == 204
                if stream_path == "agent":
                    provider.release.set()
                else:
                    bus.publish(case_id, "graph.changed", {"version": 1})
            else:
                clock[0] += 60  # Valid through t+59. Leave the producer idle at expiry.
            response = await asyncio.wait_for(task, timeout=2)
            assert response.status_code == 200
            assert response.headers["cache-control"] == PRIVATE
            if stream_path == "events":
                assert "event: hello" in response.text
                assert "event: graph.changed" not in response.text
                assert not bus._subscribers.get(case_id)
            else:
                assert "event: turn" in response.text
                assert "event: token" not in response.text
                assert provider.closed.is_set()
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_store_scopes_by_owner_and_namespace_and_never_reassigns_existing_owner():
    store = Neo4jStore.__new__(Neo4jStore)
    store._owned_cases_only = False
    store._driver = MagicMock()
    session = store._driver.session.return_value.__aenter__.return_value
    session.run = AsyncMock(
        return_value=SimpleNamespace(data=AsyncMock(return_value=[]))
    )

    await store.list_cases_by_namespace(namespace_prefix="work__", owner_id="owner")
    statement, params = session.run.await_args.args
    assert (
        "n.namespace = $ns AND n.group_id = $prefix + n.id AND n.owner_id = $owner_id"
        in statement
    )
    assert params == {"ns": "work", "prefix": "work__", "owner_id": "owner"}
    store.restrict_case_listing_to_owned()
    await store.list_cases_by_namespace(namespace_prefix="work__")
    assert "n.owner_id IS NOT NULL" in session.run.await_args.args[0]
    assert "STARTS WITH" not in session.run.await_args.args[0]

    for kind in ("source", "draft", "decision"):
        await store.find_resource_owner(
            namespace="work", resource_kind=kind, resource_id="r", owner_id="owner"
        )
        statement, params = session.run.await_args.args
        assert "c.namespace = $namespace AND c.owner_id = $owner_id" in statement
        assert "c.group_id = $ns_prefix + c.id" in statement
        assert "group_id: c.group_id" in statement
        assert params == {
            "namespace": "work",
            "ns_prefix": "work__",
            "resource_id": "r",
            "owner_id": "owner",
        }

    for kind in ("conflict", "fact"):
        with pytest.raises(ValueError, match="Unsupported resource_kind"):
            await store.find_resource_owner(
                namespace="work", resource_kind=kind, resource_id="r", owner_id="owner"
            )

    case = {
        "group_id": "work__case",
        "case_id": "case",
        "name": "Title",
        "template": "corporate_intel",
        "template_version": "1",
        "timezone": "UTC",
        "settings": {},
        "version": 0,
        "created_at_ts": 0,
    }
    store._upsert_node = AsyncMock(
        return_value={"name": "Title", "owner_id": "original"}
    )
    assert (await store.upsert_case(**case))["owner_id"] == "original"
    assert "owner_id" not in store._upsert_node.await_args.kwargs["props"]
    with pytest.raises(AppError) as error:
        await store.upsert_case(**case, owner_id="another-user")
    statement, params = session.run.await_args.args
    assert (
        "ON CREATE SET n.owner_id = $owner_id WITH n WHERE n.owner_id = $owner_id"
        in statement
    )
    assert "owner_id" not in params["props"]
    assert error.value.status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("required", [True, False])
async def test_external_cli_uses_login_only_when_server_requires_it(
    monkeypatch, required
):
    monkeypatch.setenv("VERITRACE_USERNAME", "cli-user")
    monkeypatch.setenv("VERITRACE_PASSWORD", PASSWORD)
    paths = []

    def handle(request):
        paths.append(request.url.path)
        if request.url.path == f"{API}/health":
            return httpx.Response(200, json={"auth_required": required})
        assert json.loads(request.content) == {
            "username": "cli-user",
            "password": PASSWORD,
        }
        return httpx.Response(
            200, headers={"Set-Cookie": "test-session=secret; Path=/"}
        )

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="https://test.local"
    ) as client:
        await authenticate_if_required(client)
        assert ("test-session" in client.cookies) == required
    assert paths == (
        [f"{API}/health", f"{API}/auth/login"] if required else [f"{API}/health"]
    )


@pytest.mark.asyncio
async def test_f1_tier_write_keeps_scope_and_distinguishes_omitted_from_cleared():
    store = Neo4jStore.__new__(Neo4jStore)
    store.execute_query_scoped = AsyncMock(return_value=[])
    for metadata in (
        {},
        {"tier_reason": None},
        {"tier_origin": "automatic", "tier_reason": "具名记录"},
    ):
        await update_source_tier(
            store, group_id="test__case", source_id="s", tier=2, **metadata
        )
        call = store.execute_query_scoped.await_args
        assert call.kwargs == {
            "group_id": "test__case",
            "params": {"source_id": "s", "tier": 2, "metadata": metadata},
        }
        statement = call.args[0]
        assert "IG_Source {group_id: $group_id, id: $source_id}" in statement
        assert (
            "IG_FactSupport {group_id: $group_id, source_id: $source_id}" in statement
        )
        assert "s += $metadata" in statement and "SET sup.tier = $tier" in statement
    assert store.execute_query_scoped.await_count == 3


@pytest.mark.asyncio
async def test_stream_limit_releases_and_is_scoped_to_case(secure_app):
    app, _ = secure_app()
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://127.0.0.1"
        ) as client,
    ):
        await register(client, "analyst")
        case = await create_case(client)
        events = f"{API}/cases/{case}/events"
        tasks = [asyncio.create_task(client.get(events)) for _ in range(8)]
        try:
            async with asyncio.timeout(5):
                while len(app.state.event_bus._subscribers.get(case, [])) < 8:
                    await asyncio.sleep(0.01)
            assert (await client.get(events)).status_code == 429
            assert (await client.get(f"{API}/cases/absent/events")).status_code == 404
            tasks.pop().cancel()
            async with asyncio.timeout(5):
                while len(app.state.event_bus._subscribers.get(case, [])) != 7:
                    await asyncio.sleep(0.01)
            tasks.append(asyncio.create_task(client.get(events)))
            async with asyncio.timeout(5):
                while len(app.state.event_bus._subscribers.get(case, [])) < 8:
                    await asyncio.sleep(0.01)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
