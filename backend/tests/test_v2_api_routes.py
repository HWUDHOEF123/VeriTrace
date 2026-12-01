"""HTTP and streaming contracts for the v2 analyst workbench [F1–F6]."""

import asyncio
import json
import subprocess
import sys
from contextlib import asynccontextmanager
from functools import partial
from io import BytesIO
from pathlib import Path
from unittest.mock import AsyncMock, Mock, call, patch
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from neo4j import GraphDatabase
from PIL import Image
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas

from app import __version__
from app.agent.tools.specs import CASE_OVERVIEW
from app.api.case_directory import CaseDirectoryService
from app.api.sse import CaseEventBus
from app.api.v2_fixture import V2FixtureRepository
from app.auth import AuthService
from app.config import Settings, get_settings
from app.errors import AppError, not_found, stale_version
from app.intake.drafts.vision import format_draft_text as _format_draft_text
from app.intake.files import LocalFileStore
from app.intake.service import IntakeService
from app.intake.text import chunk_text
from app.intake.web_fetch import FetchedWebDocument, fetch_web_source
from app.main import create_app
from app.neo4j_store import Neo4jStore, current_case_transaction
from app.providers import AgentCompletion, AgentDelta
from app.review.matcher import ModelPairwiseClassifier, RelationMatcher
from app.v2_main import create_v2_app
from app.v2_schemas import ConfirmImageDraftRequest, DecisionRecordV2
from app.v2_store import V2Neo4jStore
from tests.fakes.agent import TURN_BODY, MemoryAgentStore
from tests.fakes.intake_store import drain_case, source_registration_mock
from tests.fakes.metadata_store import upsert_source
from tests.fixtures_v2 import build_minimal_v2_fixture
from tests.test_intake_unit import _make_png_bytes
from tests.test_v2_pipeline_neo4j import Claim, Script
from tests.test_v2_service_neo4j import supported_evidence, supported_relation
from tests.test_v2_store_neo4j import Case

_API = "/api/v1"
_SAMPLE = f"{_API}/cases/minimal-v2"


def _json(response, status=200):
    assert response.status_code == status, response.text
    return response.json()


async def _read_event_frames(app, path, stop_when, *, headers=(), query_string=b""):
    disconnected = asyncio.Event()
    response_status = None
    frames = []

    async def receive():
        await disconnected.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        nonlocal response_status
        if message["type"] == "http.response.start":
            response_status = message["status"]
        elif body := message.get("body"):
            frame = body.decode()
            frames.append(frame)
            if stop_when(frame):
                disconnected.set()

    await asyncio.wait_for(
        app(
            {
                "type": "http",
                "asgi": {"version": "3.0", "spec_version": "2.3"},
                "http_version": "1.1",
                "method": "GET",
                "scheme": "http",
                "path": path,
                "root_path": "",
                "query_string": query_string,
                "headers": [(b"host", b"127.0.0.1"), *headers],
                "client": ("127.0.0.1", 10000),
                "server": ("127.0.0.1", 80),
            },
            receive,
            send,
        ),
        timeout=3,
    )
    assert response_status == 200, frames
    return frames


def _event(frame):
    return dict(line.split(": ", 1) for line in frame.strip().splitlines())


@pytest.mark.parametrize(
    ("embedding_model", "expected"),
    [("configured-vector-id", "configured-vector-id"), ("", None)],
)
def test_provider_metadata_reports_configured_models(
    tmp_path, embedding_model, expected
):
    settings = Settings(
        app_mode="fixture",
        llm_model="configured-text-id",
        embedding_model=embedding_model,
        llm_provider_profile="deepseek",
        llm_base_url="https://text.example.test/v1",
        embedding_base_url="https://vectors.example.test/v1",
    )
    app = create_v2_app(settings, fixtures_dir=tmp_path)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        assert _json(client.get(f"{_API}/providers/llm")) == {
            "model": "configured-text-id",
            "embedding_model": expected,
            "thinking_levels": ["off", "low", "medium", "high"],
            "recipient_hosts": ["text.example.test", "vectors.example.test"],
        }


def test_fixture_reads_and_sse(tmp_path, monkeypatch):
    def unexpected_connection(*args, **kwargs):
        pytest.fail("Fixture mode must not initialize external services")

    for name in ("V2Neo4jStore", "Neo4jStore", "OpenAICompatProviders", "AuthService"):
        monkeypatch.setattr(f"app.v2_main.{name}", unexpected_connection)

    app = create_v2_app(
        Settings(app_mode="fixture", auth_required=True),
        fixtures_dir=tmp_path,
        event_bus=CaseEventBus(heartbeat_interval_s=0.001),
    )
    with TestClient(app, base_url="http://127.0.0.1") as client:
        health = _json(client.get(f"{_API}/health"))
        assert isinstance(health.pop("build"), str)
        assert health == {
            "status": "ok",
            "app_mode": "fixture",
            "auth_required": False,
            "version": __version__,
        }
        assert "thinking_levels" in _json(client.get(f"{_API}/providers/llm"))
        paths = _json(client.get("/openapi.json"))["paths"]
        assert f"{_API}/cases/{{case_id}}/qa" not in paths
        turn = paths[f"{_API}/cases/{{case_id}}/agent/sessions/{{session_id}}/turns"][
            "post"
        ]["responses"]
        assert "text/event-stream" in turn["200"]["content"]
        assert turn["422"]["content"]["application/json"]["schema"]["$ref"].endswith(
            "/ErrorResponse"
        )
        conflict_check = paths[
            f"{_API}/cases/{{case_id}}/relations/{{relation_id}}/check-conflicts"
        ]["post"]
        assert conflict_check["responses"]["200"]["content"]["application/json"][
            "schema"
        ]["$ref"].endswith("/CheckRelationConflictsResponse")
        [case] = _json(client.get(f"{_API}/cases"))
        detail = _json(client.get(_SAMPLE))
        assert case == detail | {
            "source_count": 2,
            "open_review_count": 2,
            "updated_at_ts": 1735776000000,
        }
        assert case["read_only"] and case["is_sample"]
        response = client.get(f"{_SAMPLE}/snapshot")
        snapshot = _json(response)
        assert snapshot["case"] == detail
        assert snapshot["schema_version"] == "2.1"
        etag = response.headers["etag"]
        cached = client.get(
            f"{_SAMPLE}/snapshot", headers={"If-None-Match": f'"unrelated", {etag[2:]}'}
        )
        assert cached.status_code == 304 and cached.headers["etag"] == etag
        assert (
            _json(client.get(f"{_SAMPLE}/snapshot?version=0"), 409)["code"]
            == "stale_version"
        )
        assert _json(client.get(f"{_SAMPLE}/sources")) == snapshot["sources"]
        assert _json(client.get(f"{_SAMPLE}/decisions")) == []
        evidence = _json(client.get(f"{_SAMPLE}/relations/duty/evidence"))
        assert evidence["relation_id"] == "duty"
        assert {item["id"] for item in evidence["evidences"]} >= {"duty-end"}
        assert (
            _json(client.get(f"{_SAMPLE}/relations/missing/evidence"), 404)["code"]
            == "not_found"
        )
        assert (
            _json(client.get(f"{_API}/cases/missing/snapshot"), 404)["code"]
            == "not_found"
        )
        hello, ping = client.portal.call(
            _read_event_frames,
            app,
            f"{_SAMPLE}/events",
            lambda frame: frame.startswith(": ping"),
        )
        event = _event(hello)
        assert event["id"] == "sample:0" and event["event"] == "hello"
        assert json.loads(event["data"]) == {
            "version": snapshot["version"],
            "cursor": "sample:0",
        }
        assert ping == ": ping\n\n"
        assert not app.state.event_bus._subscribers


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/cases"),
        ("PATCH", "/cases/{case_id}"),
        ("DELETE", "/cases/{case_id}"),
        ("PUT", "/cases/{case_id}/layout"),
        ("PATCH", "/cases/{case_id}/layout"),
        ("POST", "/cases/{case_id}/layout/undo"),
        ("PUT", "/cases/{case_id}/settings"),
        ("PATCH", "/cases/{case_id}/settings"),
        ("PUT", "/cases/{case_id}/brief"),
        ("PATCH", "/cases/{case_id}/visibility"),
        ("POST", "/cases/{case_id}/sources"),
        ("POST", "/cases/{case_id}/sources/url"),
        ("POST", "/sources/source/resume"),
        ("POST", "/cases/{case_id}/source-imports"),
        ("PUT", "/cases/{case_id}/source-imports/manifest/items/item/files"),
        ("POST", "/cases/{case_id}/source-imports/manifest/items/item/retry"),
        ("POST", "/cases/{case_id}/image-drafts"),
        ("POST", "/cases/{case_id}/image-drafts/draft/retry"),
        ("PUT", "/image-drafts/draft"),
        ("POST", "/image-drafts/draft/confirm"),
        ("POST", "/cases/{case_id}/relations"),
        ("PATCH", "/cases/{case_id}/relations/duty"),
        ("PATCH", "/cases/{case_id}/relations/duty/times"),
        ("POST", "/cases/{case_id}/relations/duty/check-conflicts"),
        ("PUT", "/cases/{case_id}/manual-entities/example"),
        ("PATCH", "/cases/{case_id}/manual-entities/example"),
        ("PATCH", "/cases/{case_id}/entities/example/overlay"),
        ("POST", "/cases/{case_id}/merges"),
        ("POST", "/cases/{case_id}/merges/example/split"),
        ("POST", "/cases/{case_id}/reviews/conflicts"),
        ("POST", "/cases/{case_id}/reviews/example/resolve"),
        ("POST", "/cases/{case_id}/decisions/example/undo"),
        ("PATCH", "/cases/{case_id}/sources/example/title"),
        ("POST", "/cases/{case_id}/sources/example/delete-preview"),
        ("DELETE", "/cases/{case_id}/sources/example"),
        ("POST", "/cases/{case_id}/objects/delete-preview"),
        ("POST", "/cases/{case_id}/objects/delete"),
        ("GET", "/cases/{case_id}/agent/sessions"),
        ("POST", "/cases/{case_id}/agent/sessions"),
        ("GET", "/cases/{case_id}/agent/sessions/session"),
        ("PATCH", "/cases/{case_id}/agent/sessions/session"),
        ("DELETE", "/cases/{case_id}/agent/sessions/session"),
        ("POST", "/cases/{case_id}/agent/sessions/session/turns"),
        ("GET", "/cases/{case_id}/agent/nodes/step/quote/S1"),
        ("POST", "/cases/{case_id}/agent/proposals/node/confirm"),
        ("POST", "/cases/{case_id}/agent/proposals/node/dismiss"),
        ("POST", "/cases/{case_id}/agent/actions/node/undo"),
    ],
)
def test_fixture_rejects_mutations_before_validation(tmp_path, method, path):
    app = create_v2_app(Settings(app_mode="fixture"), fixtures_dir=tmp_path)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        response = client.request(method, _API + path.format(case_id="minimal-v2"))
        assert _json(response, 501)["code"] == "fixture_read_only"


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("PATCH", "/sources/s/tier"),
        ("POST", "/hypotheses"),
        ("POST", "/manual-facts"),
        ("GET", "/conflicts"),
        ("GET", "/closures"),
    ],
)
def test_retired_v1_routes_return_404(tmp_path, method, path):
    app = create_v2_app(Settings(app_mode="fixture"), fixtures_dir=tmp_path)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        assert client.request(method, _SAMPLE + path).status_code == 404


def test_fixture_evidence_batch_validates_ids_and_preserves_single_read_shape(tmp_path):
    app = create_v2_app(Settings(app_mode="fixture"), fixtures_dir=tmp_path)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        path = f"{_SAMPLE}/relations/evidence-batch"
        snapshot = _json(client.get(f"{_SAMPLE}/snapshot"))
        ids = [r["id"] for r in snapshot["relations"][:2]][::-1]
        expected = [
            _json(client.get(f"{_SAMPLE}/relations/{key}/evidence")) for key in ids
        ]
        assert _json(client.post(path, json={"relation_ids": ids * 100})) == {
            "version": snapshot["version"],
            "relations": expected,
        }
        for invalid in ([], ["duty"] * 201):
            assert (
                _json(client.post(path, json={"relation_ids": invalid}), 422)["code"]
                == "invalid_state"
            )
        assert (
            _json(client.post(path, json={"relation_ids": [*ids, "missing"]}), 404)[
                "code"
            ]
            == "not_found"
        )
        assert (
            _json(client.post(f"{_SAMPLE}/relations"), 501)["code"]
            == "fixture_read_only"
        )


def _write_bundle(directory, case_id):
    directory.mkdir()
    snapshot, evidence = build_minimal_v2_fixture()
    data = snapshot.model_dump(mode="json")
    data["case"].update(id=case_id, read_only=False, is_sample=False)
    (directory / "snapshot.json").write_text(json.dumps(data), encoding="utf-8")
    (directory / "evidence.json").write_text(
        json.dumps(
            {key: value.model_dump(mode="json") for key, value in evidence.items()}
        ),
        encoding="utf-8",
    )


def test_disk_bundles_validate_evidence_completeness(tmp_path):
    directory = tmp_path / "sample"
    _write_bundle(directory, "sample")
    repo = V2FixtureRepository(tmp_path)
    assert [case.id for case in repo.list_cases()] == ["sample"]
    (directory / "evidence.json").write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="one entry per snapshot relation"):
        V2FixtureRepository(tmp_path)


@pytest.mark.parametrize("excluded_folder", ["archive", "corpus"])
def test_fixture_loader_excludes_evaluation_bundles(tmp_path, excluded_folder):
    excluded = tmp_path / excluded_folder
    excluded.mkdir()
    _write_bundle(excluded / "evaluation", "evaluation")
    _write_bundle(tmp_path / "sample", "sample")

    assert [case.id for case in V2FixtureRepository(tmp_path).list_cases()] == [
        "sample"
    ]


def test_fixture_api_serves_both_default_official_samples():
    settings = Settings(_env_file=None, app_mode="fixture")
    app = create_v2_app(settings)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        cases = _json(client.get(f"{_API}/cases"))
        case_ids = tuple(case["id"] for case in cases)
        assert case_ids == Settings.model_fields["live_sample_case_ids"].default
        assert case_ids == ("scenario-a-nvidia", "scenario-b-lk99")
        for case_id in case_ids:
            path = f"{_API}/cases/{case_id}"
            case = _json(client.get(f"{path}/snapshot"))["case"]
            assert case["read_only"] and case["is_sample"]
            assert _json(client.delete(path), 501)["code"] == "fixture_read_only"


@pytest.mark.parametrize(
    ("fields", "error"),
    [
        ({"evidences": []}, "Evidence count"),
        ({"is_unsourced_hypothesis": True}, "Hypothesis flag"),
    ],
)
def test_disk_bundles_reject_inconsistent_relation_provenance(tmp_path, fields, error):
    directory = tmp_path / "sample"
    _write_bundle(directory, "sample")
    path = directory / "snapshot.json"
    snapshot = json.loads(path.read_text())
    relation = next(item for item in snapshot["relations"] if item["evidence_count"])
    relation.update(fields)
    if "evidences" in fields:
        evidence_path = directory / "evidence.json"
        evidence = json.loads(evidence_path.read_text())
        evidence[relation["id"]]["evidences"] = []
        evidence_path.write_text(json.dumps(evidence))
    path.write_text(json.dumps(snapshot))
    with pytest.raises(ValueError, match=error):
        V2FixtureRepository(tmp_path)


class _FakeLLM:
    def __init__(self):
        self.calls = []

    async def stream_agent(self, messages, **kwargs):
        self.calls.append((messages, kwargs))
        text = "值守记录有依据[R1]。"
        yield AgentDelta("content", text)
        yield AgentCompletion({"role": "assistant", "content": text}, "stop")


class _EmptyDirectory:
    async def list_case_summaries(self, *, namespace, owner_id):
        assert namespace == "routes-test"
        assert owner_id
        return []

    async def list_cases_by_namespace(
        self, *, namespace_prefix, owner_id, include_deletion_pending
    ):
        assert namespace_prefix == "routes-test__"
        assert owner_id and include_deletion_pending
        return []

    async def get_case(self, *, group_id, case_id):
        return None


@pytest.fixture
def offline_live_case(tmp_path):
    cfg = Settings(app_mode="live", auth_required=False, case_namespace="offline-test")
    case_id = "case"
    case = {
        "id": case_id,
        "namespace": cfg.namespace,
        "name": "案件",
        "template": "general",
        "template_version": "2.0.0",
        "timezone": "UTC",
        "created_at_ts": 1,
        "version": 2,
    }
    raw = {
        "derived_from": [],
        "relations": [],
        "evidences": [],
        "reviews": [],
        "merges": [],
        "entity_overlays": [],
        "case": case,
        "layout": {"version": 0, "positions": {}},
        "entities": [
            {"uuid": "one", "name": "甲", "first_mention_ts": 10, "created_at_ts": 30}
        ],
    }
    store = Mock(
        get_case_versions=AsyncMock(return_value=(2, 0, 0)),
        read_case_graph_raw=AsyncMock(return_value=raw),
    )

    @asynccontextmanager
    async def transaction(**_scope):
        yield

    brief = AsyncMock(return_value=None)

    async def save_brief(**fields):
        brief.return_value = fields

    directory = Mock(
        get_case=AsyncMock(return_value=case),
        get_latest_brief=brief,
        case_transaction=transaction,
        upsert_brief_version=AsyncMock(side_effect=save_brief),
        upsert_decision=AsyncMock(),
        execute_query_scoped=AsyncMock(return_value=[]),
        get_layout=AsyncMock(return_value=raw["layout"]),
    )
    bus = CaseEventBus(buffer_size=2, generation_id="offline")
    app = create_v2_app(
        cfg,
        store=store,
        directory_store=directory,
        event_bus=bus,
        llm_client=_FakeLLM(),
        case_data_dir=tmp_path,
    )
    with TestClient(app, base_url="http://127.0.0.1") as client:
        yield client, app, f"{_API}/cases/{case_id}", store, directory


def test_merge_api_accepts_exactly_one_alias_shape(offline_live_case, monkeypatch):
    client, app, path, store, _ = offline_live_case
    store.merge_entities = AsyncMock(return_value={"version": 3})
    base = {"canonical_id": "one", "version": 2}
    bus = app.state.event_bus
    publish = Mock(wraps=bus.publish)
    monkeypatch.setattr(bus, "publish", publish)
    for fields in (
        {},
        {"alias_id": "two", "alias_ids": ["three"]},
        {"alias_id": None, "alias_ids": ["three"]},
        {"alias_id": "two", "alias_ids": None},
        {"alias_ids": None},
        {"alias_ids": []},
        {"alias_ids": "two"},
        {"alias_ids": ["two", 3]},
        {"alias_ids": ["two", "two"]},
        {"alias_ids": ["two", "one"]},
    ):
        _json(client.post(f"{path}/merges", json=base | fields), 422)
    for blank in ("", " \t", "\u3000", "\x1c"):
        for fields in (
            {"canonical_id": blank, "alias_id": "two"},
            {"canonical_id": blank, "alias_ids": ["two"]},
            {"alias_id": blank},
            {"alias_ids": ["two", blank]},
        ):
            _json(client.post(f"{path}/merges", json=base | fields), 422)
    store.merge_entities.assert_not_awaited()
    store.get_case_versions.assert_not_awaited()
    publish.assert_not_called()
    assert bus.latest_seq("case") == 0
    batch = client.post(f"{path}/merges", json=base | {"alias_ids": ["three", "two"]})
    assert _json(batch) == {"version": 3}
    assert store.merge_entities.await_args.kwargs["member_ids"] == ["three", "two"]
    assert bus.latest_seq("case") == 1
    publish.assert_called_once_with("case", "graph.changed", {"version": 3})
    store.get_case_versions.return_value = (3, 0, 0)
    store.merge_entities.return_value = {"version": 4}
    legacy = client.post(
        f"{path}/merges",
        json={"canonical_id": " one ", "alias_id": " two ", "version": 3},
    )
    assert _json(legacy) == {"version": 4}
    assert store.merge_entities.await_args.kwargs["member_id"] == " two "
    assert store.merge_entities.await_args.kwargs["target_id"] == " one "
    assert bus.latest_seq("case") == 2


@pytest.mark.parametrize("date_origin", ["automatic", "manual", "pending"])
def test_f1_url_route_reuses_document_intake(offline_live_case, date_origin):
    client, app, path, _, directory = offline_live_case
    directory.get_case.return_value["timezone"] = "Asia/Taipei"
    final_url = "https://publisher.example/news/archive"
    article = FetchedWebDocument(
        final_url,
        "  This text will be normalized and chunked.  ",
        None if date_origin == "pending" else "Article title",
        "Byline",
        "invalid" if date_origin == "pending" else "2024-06-01",
    )
    fetcher = AsyncMock(return_value=article)
    rows = []

    async def persist(*, group_id, source_props, chunks):
        assert group_id == app.state.settings.group_id("case")
        assert [chunk["text"] for chunk in chunks] == [article.text.strip()]
        assert "stage" not in source_props
        rows.append(source_props)
        return source_props

    async def find_by_key(*, group_id, idempotency_key):
        return next(
            (row for row in rows if row["idempotency_key"] == idempotency_key), None
        )

    async def find_by_hash(*, group_id, content_hash):
        return next((row for row in rows if row["content_hash"] == content_hash), None)

    directory.create_source_with_chunks = source_registration_mock(persist)
    directory.find_source_by_idempotency_key = AsyncMock(side_effect=find_by_key)
    directory.find_source_by_content_hash = AsyncMock(side_effect=find_by_hash)
    directory.list_sources = AsyncMock(side_effect=lambda **_: rows)
    intake = app.state.intake_service = IntakeService(
        settings=app.state.settings,
        store=directory,
        pipeline=None,
        file_store=app.state.directory.file_store,
        web_fetcher=fetcher,
        now_ms_fn=lambda: 500,
    )
    intake._enqueue_source = AsyncMock()

    url = "https://redirect.example/article"
    endpoint = f"{path}/sources/url"
    headers = {"Idempotency-Key": "url-source"}
    body = {"url": url, "notes": " analyst note ", "reliability_tier": 2}
    if date_origin == "manual":
        body.update(title=" Manual title ", speaker=" Analyst ", reference_time_ts=0)
    source_id = _json(client.post(endpoint, json=body, headers=headers), 202)[
        "source_id"
    ]
    [source] = _json(client.get(f"{path}/sources"))
    assert (source["id"], source["stage"]) == (source_id, "queued")
    assert (source["kind"], source["source_type"], source["url"]) == (
        "document",
        "web",
        final_url,
    )
    assert (source["title"], source["speaker"], source["reference_time_ts"]) == {
        "automatic": ("Article title", "Byline", 1717171200000),
        "manual": ("Manual title", "Analyst", 0),
        "pending": ("publisher.example/news/archive", "Byline", 500),
    }[date_origin]
    assert source["reference_time_origin"] == date_origin
    if date_origin == "automatic":
        assert (
            source["reference_time_reason"]
            == "根据网页元数据发布日期「2024-06-01」提取。"
        )
    else:
        assert "reference_time_reason" not in source
    assert (source["notes"], source["reliability_tier"], source["tier_origin"]) == (
        "analyst note",
        2,
        "manual",
    )
    intake._enqueue_source.assert_awaited_once_with("case", source_id)

    assert _json(client.post(endpoint, json=body, headers=headers), 202) == {
        "source_id": source_id
    }
    fetcher.assert_awaited_once_with(url)
    duplicate = _json(client.post(endpoint, json=body), 409)
    assert duplicate["code"] == "duplicate_source"
    assert duplicate["details"] == {"existing_source_id": source_id}

    fetcher.side_effect = AppError(
        422, "invalid_state", "无法读取该网页。", {"reason": "url_fetch_failed"}
    )
    failed = _json(client.post(endpoint, json=body), 422)
    assert (failed["code"], failed["details"]) == (
        "invalid_state",
        {"reason": "url_fetch_failed"},
    )
    directory.get_case.return_value = None
    assert _json(client.post(endpoint, json=body), 404)["code"] == "not_found"
    assert fetcher.await_count == 3
    assert len(rows) == 1


def test_f1_url_route_reports_upstream_403_before_source_creation(
    offline_live_case, monkeypatch
):
    client, app, path, _, directory = offline_live_case
    response = AsyncMock(return_value=httpx.Response(403))
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", response)
    app.state.intake_service = IntakeService(
        settings=app.state.settings,
        store=directory,
        pipeline=None,
        file_store=app.state.directory.file_store,
        web_fetcher=partial(
            fetch_web_source, resolver=AsyncMock(return_value=["1.1.1.1"])
        ),
    )
    directory.find_source_by_idempotency_key = AsyncMock(return_value=None)
    error = _json(
        client.post(
            f"{path}/sources/url", json={"url": "https://publisher.news/story"}
        ),
        422,
    )
    assert error["code"] == "invalid_state"
    assert error["details"] == {"reason": "url_fetch_failed", "upstream_status": 403}
    response.assert_awaited_once()
    directory.create_source_with_chunks.assert_not_called()


@pytest.mark.parametrize("checked", ["new", "old"])
def test_conflict_check_classifies_before_taking_the_case_lock(
    offline_live_case, checked
):
    client, app, path, store, _ = offline_live_case
    properties = {
        "version": 1,
        "raw_from_entity": "one",
        "raw_to_entity": "two",
        "predicate": "认识",
        "modality": "stated",
        "display_valid_at_ts": 10,
    }
    rows = {
        "new": properties
        | {
            "id": "new",
            "statement": "两人认识",
            "confidence": "low",
            "best_source_tier": 1,
        },
        "old": properties
        | {
            "id": "old",
            "statement": "两人不认识",
            "confidence": "medium",
            "best_source_tier": 2,
        },
    }
    counterpart = "old" if checked == "new" else "new"
    store.read_conflict_check_relation = AsyncMock(return_value=rows[checked])
    store.recall_candidate_relations = AsyncMock(
        return_value=[
            {
                "relation": rows[counterpart],
                "from_entity": "one",
                "to_entity": "two",
            }
        ]
    )
    lock = app.state.case_locks["case"]

    class Classifier:
        async def classify_pairs(self, claim, candidates):
            assert not lock.locked()
            assert claim.source_tier == rows[checked]["best_source_tier"]
            return {"pairs": [{"candidate_id": candidates[0].id, "label": "CONFLICT"}]}

    async def publish(**kwargs):
        assert lock.locked()
        assert kwargs["expected_version"] == 2
        assert kwargs["assessed_versions"] == {"new": 1, "old": 1}
        assert kwargs["conflicts"][0].member_relation_ids == ("new", "old")
        assert kwargs["conflicts"][0].suggested_winner_id == "old"
        return {
            "relation_id": checked,
            "version": 3,
            "created_review_ids": ["c"],
            "existing_review_ids": [],
        }

    app.state.case_service._matcher = RelationMatcher(
        Classifier(), model_version="script", prompt_version="1"
    )
    store.publish_relation_conflicts = AsyncMock(side_effect=publish)
    response = client.post(
        f"{path}/relations/{checked}/check-conflicts", json={"version": 2}
    )
    assert _json(response) == {
        "relation_id": checked,
        "version": 3,
        "created_review_ids": ["c"],
        "existing_review_ids": [],
    }
    assert app.state.event_bus.latest_event_id("case") == "offline:1"


def test_f4_conflict_check_uses_server_case_timezone(offline_live_case):
    client, app, path, store, directory = offline_live_case
    directory.get_case.return_value["timezone"] = "Asia/Shanghai"
    start_ts = 1546272000000  # 2018-12-31 16:00 UTC, 2019-01-01 00:00 in Shanghai
    checked = {
        "id": "checked",
        "version": 1,
        "raw_from_entity": "one",
        "raw_to_entity": "two",
        "predicate": "开放状态",
        "statement": "场馆开放",
        "modality": "stated",
        "valid_at_ts": start_ts,
        "display_valid_at_ts": start_ts,
    }
    store.read_conflict_check_relation = AsyncMock(return_value=checked)
    store.recall_candidate_relations = AsyncMock(
        return_value=[
            {
                "relation": checked | {"id": "other", "statement": "场馆关闭"},
                "from_entity": "one",
                "to_entity": "two",
            }
        ]
    )
    store.publish_relation_conflicts = AsyncMock(
        return_value={
            "relation_id": "checked",
            "version": 2,
            "created_review_ids": [],
            "existing_review_ids": [],
        }
    )
    provider = Mock(
        classify_json=AsyncMock(
            return_value={"pairs": [{"candidate_id": "other", "label": "DISTINCT"}]}
        )
    )
    matcher = RelationMatcher(
        ModelPairwiseClassifier(provider, "script"),
        model_version="script",
        prompt_version="1",
    )
    app.state.case_service._matcher = matcher
    with patch.object(matcher, "match", wraps=matcher.match) as match:
        _json(
            client.post(
                f"{path}/relations/checked/check-conflicts", json={"version": 1}
            )
        )
    claim, [candidate] = match.call_args.args
    assert claim.valid_at_ts == candidate.valid_at_ts == start_ts
    directory.get_case.assert_awaited_once()
    provider.classify_json.assert_awaited_once()
    payload = json.loads(provider.classify_json.call_args.args[0][1]["content"])
    assert payload["case_timezone"] == "Asia/Shanghai"
    for row in (payload["claim"], *payload["candidates"]):
        assert row["valid_at"] == row["display_valid_at"] == "2019-01-01"


def test_snapshot_etag_tracks_sources_without_changing_graph_pin(offline_live_case):
    client, _, path, _, directory = offline_live_case
    snapshot_url = f"{path}/snapshot?version=2"
    initial = client.get(snapshot_url)
    assert _json(initial)["entities"][0]["first_seen_ts"] == 10
    source, *_ = build_minimal_v2_fixture()[0].sources
    row = source.model_dump() | {"status": "failed", "error": "解析失败"}
    directory.execute_query_scoped.return_value = [{"props": row}]
    fresh = client.get(snapshot_url, headers={"If-None-Match": initial.headers["etag"]})
    assert _json(fresh)["sources"] == [row]
    assert _json(fresh)["version"] == 2
    assert fresh.headers["etag"] != initial.headers["etag"]
    assert (
        client.get(
            snapshot_url, headers={"If-None-Match": fresh.headers["etag"]}
        ).status_code
        == 304
    )


@pytest.mark.parametrize("dragging", [False, True])
def test_cold_live_snapshot_reads_graph_once_even_during_drag(
    offline_live_case, dragging
):
    client, app, path, _, directory = offline_live_case
    case = directory.get_case.return_value
    pos = {"one": {"x": 3, "y": 4}}
    source, *_ = build_minimal_v2_fixture()[0].sources
    row = source.model_dump(exclude={"reliability_tier", "image_ids"}) | {
        "tier": 1,
        "image_ids_json": '["image-legacy"]',
    }
    queries = []
    layout_version = 4

    async def run(cypher, parameters=None, **scope):
        nonlocal layout_version
        assert (parameters or scope)["group_id"] == app.state.settings.group_id("case")
        queries.append(cypher)
        rows = []
        if "OPTIONAL MATCH (l:IG_Layout" in cypher:
            rows = [
                {
                    "version": 2,
                    "source_deletion_version": 1,
                    "layout_version": layout_version,
                }
            ]
            if dragging:
                layout_version += 1
        elif "MATCH (l:IG_Layout" in cypher:
            rows = [{"version": layout_version, "positions": json.dumps(pos)}]
        elif "MATCH (n:IG_Layout" in cypher:
            rows = [
                {
                    "props": {
                        "version": layout_version,
                        "positions_json": json.dumps(pos),
                    }
                }
            ]
        elif "RETURN s{" in cypher and ".display_title" in cypher:
            assert "NOT coalesce(s.deletion_pending,false)" in cypher
            assert "NOT coalesce(s.deleted,false)" in cypher
            assert "s.deleted_at_ts IS NULL" in cypher
            rows = [{"props": row}]
        elif "RETURN properties(c)" in cypher:
            rows = [{"props": case}]
        return Mock(data=AsyncMock(return_value=rows))

    session = AsyncMock()
    session.__aenter__.return_value = session
    session.run.side_effect = run
    driver = Mock(session=Mock(return_value=session))
    metadata = Neo4jStore.__new__(Neo4jStore)
    metadata._driver = driver
    app.state.read_port.store = V2Neo4jStore(driver)
    app.state.read_port.directory_store = metadata

    snapshot = _json(client.get(f"{path}/snapshot?version=2"))
    assert snapshot["layout"] == {
        "version": layout_version - int(dragging),
        "positions": pos,
    }
    assert [
        (item["id"], item["reliability_tier"], item["image_ids"])
        for item in snapshot["sources"]
    ] == [(source.id, 1, ["image-legacy"])]
    assert (
        sum("RETURN s{" in query for query in queries),
        sum(
            "positions_json" in query or "MATCH (n:IG_Layout" in query
            for query in queries
        ),
        sum("OPTIONAL MATCH (l:IG_Layout" in query for query in queries),
        len(queries),
    ) == ((1, 2, 6, 17) if dragging else (1, 1, 5, 15))

    if dragging:
        with pytest.raises(AppError, match="Case graph changed during the read"):
            client.portal.call(
                app.state.read_port.store.read_case_graph_raw,
                app.state.settings.group_id("case"),
                "case",
            )


@pytest.mark.parametrize("warm", [False, True], ids=["cold-build", "cache-hit"])
def test_case_deletion_evicts_snapshot_after_success_and_rejects_overlapping_read(
    offline_live_case, monkeypatch, warm
):
    client, app, path, store, directory = offline_live_case
    service = app.state.snapshot_service
    group_id = app.state.settings.group_id("case")
    peer = ("peer__case", "case")
    case = directory.get_case.return_value
    deleted = False

    async def mark_deleting(*scope):
        assert scope == (group_id, case["id"])
        case["deletion_pending"] = True

    async def erase_case(_tx, group):
        nonlocal deleted
        assert group == group_id
        deleted = True
        directory.get_case.return_value = None

    directory.mark_case_deleting = mark_deleting
    directory.require_case_deletion_scope = AsyncMock()
    directory.delete_case_overlays = AsyncMock()
    cancel = AsyncMock(side_effect=[RuntimeError("teardown failed"), None])
    monkeypatch.setattr(app.state.agent_service, "cancel_case", cancel)
    monkeypatch.setattr("app.api.case_directory.delete_case_graph", erase_case)

    async def interleave():
        blocked, release = asyncio.Event(), asyncio.Event()
        checks = 0
        pause_at = 0

        async def versions(group, _case_id):
            nonlocal checks
            if group == group_id and (deleted or case.get("deletion_pending")):
                raise not_found()
            revision = (case["version"] if group == group_id else 2, 1, 0)
            if group == group_id:
                checks += 1
                if checks == pause_at:
                    blocked.set()
                    await release.wait()
            return revision

        store.get_case_versions.side_effect = versions
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as http:
            snapshot_url = f"{path}/snapshot"
            _json(await http.get(snapshot_url))
            neighbor = await service.get_snapshot(*peer)
            current = (group_id, "case", 2, 1)
            if not warm:
                case["version"] = 3
            # Delay the last revision result, after Neo4j would have read it.
            pause_at = checks + (2 if warm else 3)
            async with asyncio.timeout(5), asyncio.TaskGroup() as tasks:
                reader = tasks.create_task(http.get(snapshot_url))
                await blocked.wait()
                try:
                    pending = _json(await http.delete(path), 500)
                    assert pending["details"] == {"reason": "case_deletion_pending"}
                    assert "case" in app.state.case_locks
                    assert current in service._cache
                    assert service._deletion_floors[(group_id, "case")] == 1
                    assert (
                        _json(await http.get(snapshot_url), 404)["code"] == "not_found"
                    )
                    assert (await http.delete(path)).status_code == 204
                    assert "case" not in app.state.case_locks
                    assert list(service._cache) == [(*peer, 2, 1)]
                    assert service._deletion_floors == {peer: 1}
                    assert (
                        _json(await http.get(snapshot_url), 404)["code"] == "not_found"
                    )
                finally:
                    release.set()

            assert _json(reader.result(), 404)["code"] == "not_found"
            assert list(service._cache) == [(*peer, 2, 1)]
            assert service._deletion_floors == {peer: 1}
            assert not service._in_flight
            assert await service.get_snapshot(*peer) is neighbor

    client.portal.call(interleave)


def test_review_and_brief_revision_guards(offline_live_case):
    client, _, path, store, directory = offline_live_case

    async def resolve(
        *, expected_review_version, expected_target_versions, note, **_scope
    ):
        assert expected_review_version == 1
        assert note is None
        if expected_target_versions == {"relation": 1}:
            raise stale_version(reason="review_participants_changed")
        assert expected_target_versions == {"relation": 2}
        return {"version": 3, "decision_id": "decision"}

    store.resolve_review = AsyncMock(side_effect=resolve)
    review_path = f"{path}/reviews/review/resolve"
    body = {"version": 1, "action": "dismiss"}
    stale_review = client.post(
        review_path, json=body | {"expected_target_versions": {"relation": 1}}
    )
    assert _json(stale_review, 409)["code"] == "stale_version"
    resolved = client.post(
        review_path, json=body | {"expected_target_versions": {"relation": 2}}
    )
    assert _json(resolved) == {"version": 3, "decision_id": "decision"}
    brief = f"{path}/brief"
    first = _json(client.put(brief, json={"text": "第一版", "expected_version": 0}))
    stale = _json(
        client.put(brief, json={"text": "旧草稿", "expected_version": 0}), 409
    )
    assert stale["code"] == "stale_version"
    assert stale["details"] == {"reason": "brief_version_changed", "brief_version": 1}
    assert _json(client.get(brief)) == first
    directory.upsert_brief_version.assert_awaited_once()
    directory.upsert_decision.assert_awaited_once()


def test_f4_adjudication_passes_end_overrides_to_the_store(offline_live_case):
    client, _, path, store, _ = offline_live_case
    store.resolve_review = AsyncMock(
        return_value={"version": 3, "decision_id": "decision"}
    )
    states = {"earlier": "verified", "later": "verified"}
    ends = {"earlier": 2_000}
    response = client.post(
        f"{path}/reviews/review/resolve",
        json={
            "version": 1,
            "action": "adjudicate",
            "verification_states": states,
            "invalid_at_ts_by_relation": ends,
        },
    )
    assert _json(response) == {"version": 3, "decision_id": "decision"}
    store.resolve_review.assert_awaited_once()
    fields = store.resolve_review.await_args.kwargs
    assert fields["verification_states"] == states
    assert fields["invalid_at_ts_by_relation"] == ends


def test_put_brief_emits_only_for_text_changes(offline_live_case):
    client, app, path, _, _ = offline_live_case
    brief_path = f"{path}/brief"
    with patch.object(app.state.event_bus, "publish") as publish:
        first = _json(client.put(brief_path, json={"text": "指引"}))
        publish.assert_called_once_with("case", "case.brief_updated", first)
        publish.reset_mock()
        repeated = _json(
            client.put(brief_path, json={"text": "指引", "expected_version": 1})
        )
        assert repeated["version"] == 2
        publish.assert_not_called()


def test_request_validation_error_envelope(offline_live_case):
    client, _, path, _, _ = offline_live_case
    assert _json(
        client.put(f"{path}/brief", json={"text": "指引", "expected_version": []}),
        422,
    ) == {
        "code": "invalid_state",
        "message": "Request validation failed",
        "details": {
            "errors": [{"loc": ["body", "expected_version"], "type": "int_type"}]
        },
    }


def test_case_metadata_patch_rejects_malformed_requests(offline_live_case):
    client, app, path, _, store = offline_live_case
    store.rename_case = AsyncMock(return_value=(3, True))
    spec = _json(client.get("/openapi.json"))
    route = spec["paths"][f"{_API}/cases/{{case_id}}"]["patch"]
    request = route["requestBody"]["content"]["application/json"]["schema"]
    models = spec["components"]["schemas"]
    assert request["anyOf"] == [
        {"$ref": "#/components/schemas/RenameCaseRequest"},
        {"$ref": "#/components/schemas/PatchCaseRequest"},
    ]
    assert models["PatchCaseRequest"]["minProperties"] == 2
    assert models["PatchCaseResponse"]["required"] == ["version"]

    for invalid in (
        {"version": 2},
        {"name": "更名", "version": None},
        {"name": "更名", "version": "2"},
        {"name": "更名", "version": 2.0},
        {"name": "更名", "version": True},
        {"name": "更名", "version": -1},
        {"name": "更名", "unknown": 2},
        {"name": "更名", "known_aliases": []},
        {"name": "更名", "version": 2, "known_aliases": [[3]]},
        {"name": "更名", "version": 2, "known_aliases": None},
        {"name": "更名", "version": 2, "brief": None},
        {"name": "更名", "version": 2, "brief": {"text": "草稿"}},
        {"version": 2, "brief": {"text": None, "expected_version": 0}},
        {"version": 2, "brief": {"text": "", "expected_version": -1}},
        {"version": 2, "brief": {"text": "", "expected_version": "0"}},
        {"version": 2, "brief": {"text": "", "expected_version": 0, "extra": 0}},
        {"version": 2, "name": None},
        {"version": 2, "name": "　 "},
        {"version": 2, "name": "新" * 121},
    ):
        assert _json(client.patch(path, json=invalid), 422)["code"] == "invalid_state"
    store.rename_case.assert_not_awaited()
    store.upsert_brief_version.assert_not_awaited()
    store.upsert_decision.assert_not_awaited()
    assert app.state.event_bus.latest_seq("case") == 0


def test_event_header_replays_from_one_before_oldest_buffered(offline_live_case):
    client, app, path, _, _ = offline_live_case
    for version in range(3):
        app.state.event_bus.publish("case", "graph.changed", {"version": version})
    frames = client.portal.call(
        partial(
            _read_event_frames,
            app,
            f"{path}/events",
            lambda frame: "id: offline:3" in frame and "event: hello" not in frame,
            headers=((b"last-event-id", b"offline:1"),),
            query_string=b"last_event_id=offline:0",
        )
    )
    hello, first, second = map(_event, frames)
    assert hello["event"] == "hello"
    assert [(item["event"], item["id"]) for item in (first, second)] == [
        ("graph.changed", "offline:2"),
        ("graph.changed", "offline:3"),
    ]


def test_evidence_pin_and_linked_source_history(offline_live_case):
    client, _, path, store, directory = offline_live_case

    async def read(_group, _case, _relation, *, snapshot_version):
        if snapshot_version == 1:
            raise stale_version(reason="graph_version_changed", version=2)

    store.read_relation_evidence_raw = read
    evidence = f"{path}/relations/missing/evidence"
    assert _json(client.get(f"{evidence}?snapshot_version=1"), 409)["details"] == {
        "reason": "graph_version_changed",
        "version": 2,
    }
    assert (
        _json(client.get(f"{evidence}?snapshot_version=2"), 404)["code"] == "not_found"
    )

    directory.read_case_decisions = AsyncMock(return_value=[])
    store.read_filtered_graph_decisions = AsyncMock(
        return_value=[
            {
                "id": "delete",
                "object_type": "source",
                "action": "source_delete",
                "target_revisions_json": "[]",
                "before_json": '{"source_id":"source"}',
                "after_json": "{}",
                "created_at_ts": 1,
                "undone_at_ts": 2,
                "undone_by_decision_id": "undo",
                "undo": {"eligible": False, "reason": "already_undone"},
            },
            {
                "id": "undo",
                "object_type": "source",
                "object_id": "source",
                "action": "undo",
                "target_revisions_json": "[]",
                "before_json": "{}",
                "after_json": "{}",
                "created_at_ts": 2,
                "caused_by_decision_id": "delete",
                "undo": {"eligible": False, "reason": "irreversible"},
            },
        ]
    )
    undo, deleted = _json(
        client.get(f"{path}/decisions?object_type=source&object_id=source")
    )
    assert undo["caused_by_decision_id"] == deleted["id"]
    assert deleted["undone"] and deleted["undone_by_decision_id"] == undo["id"]


def test_decisions_pass_filters_and_legacy_limit_to_stores(offline_live_case):
    client, app, path, graph, metadata = offline_live_case
    graph.read_filtered_graph_decisions = AsyncMock(return_value=[])
    metadata.read_case_decisions = AsyncMock(return_value=[])
    scope = (app.state.settings.group_id("case"), "case")
    filters = {"object_type": "review", "object_id": "r", "action": "dismiss"}

    assert _json(client.get(f"{path}/decisions")) == []
    assert _json(client.get(f"{path}/decisions", params=filters)) == []
    assert _json(client.get(f"{path}/decisions?include_layout=false")) == []
    assert (
        _json(
            client.get(
                f"{path}/decisions", params=filters | {"include_layout": "false"}
            )
        )
        == []
    )
    assert metadata.read_case_decisions.await_args_list == [
        call(*scope, filters={}, include_layout=True),
        call(*scope, filters=filters, include_layout=True),
        call(*scope, filters={}, include_layout=False),
        call(*scope, filters=filters, include_layout=False),
    ]
    assert graph.read_filtered_graph_decisions.await_args_list == [
        call(*scope, filters={}, limit=30),
        call(*scope, filters=filters, limit=None),
        call(*scope, filters={}, limit=30),
        call(*scope, filters=filters, limit=None),
    ]


def test_fixture_decisions_can_exclude_layout(tmp_path):
    cfg = Settings(app_mode="fixture")
    app = create_v2_app(cfg, fixtures_dir=tmp_path)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        repo = app.state.fixture_repo
        case_id = repo.list_cases()[0].id
        record = DecisionRecordV2(
            id="layout-d1",
            case_id=case_id,
            object_type="layout",
            object_id=case_id,
            action="relayout",
            actor="analyst",
            inputs={},
            before=None,
            after=None,
            note=None,
            caused_by_decision_id=None,
            undone=False,
            undone_by_decision_id=None,
            created_at_ts=1,
            undo={"eligible": False, "reason": "irreversible"},
        )
        non_layout = record.model_copy(
            update={"id": "case-d1", "object_type": "case", "action": "rename_case"}
        )
        path = f"{_API}/cases/{case_id}/decisions"
        with patch.object(repo, "list_decisions", return_value=[record, non_layout]):
            assert [row["id"] for row in _json(client.get(path))] == [
                record.id,
                non_layout.id,
            ]
            assert [
                row["id"] for row in _json(client.get(path + "?include_layout=false"))
            ] == [non_layout.id]
            filtered = f"?object_type=layout&object_id={case_id}&action=relayout"
            assert [row["id"] for row in _json(client.get(path + filtered))] == [
                record.id
            ]
            assert _json(client.get(path + filtered + "&include_layout=false")) == []


def test_split_member_delegates_version_check_and_merge_resolution_together(
    offline_live_case,
):
    client, app, path, store, _ = offline_live_case
    group_id = app.state.settings.group_id("case")
    store.split_merge_member = AsyncMock(
        side_effect=[
            stale_version(reason="graph_version_changed", version=2),
            not_found(),
            {"version": 3},
        ]
    )

    missing_path = f"{path}/merges/missing/split"
    stale = client.post(missing_path, json={"version": 1})
    assert _json(stale, 409)["code"] == "stale_version"
    missing = client.post(missing_path, json={"version": 2})
    assert _json(missing, 404)["code"] == "not_found"
    response = client.post(f"{path}/merges/merge-1/split", json={"version": 2})
    assert _json(response) == {"version": 3}
    assert store.split_merge_member.await_args_list == [
        call(group_id, "case", "missing", expected_version=1),
        call(group_id, "case", "missing", expected_version=2),
        call(group_id, "case", "merge-1", expected_version=2),
    ]
    store.read_case_graph_raw.assert_not_awaited()


def test_relation_autocomplete_checks_version_when_endpoint_is_missing(
    offline_live_case,
):
    client, _, path, store, _ = offline_live_case
    store.read_relation_autocomplete_context = AsyncMock(return_value=None)
    body = {
        "version": 1,
        "from_entity": "gone",
        "to_entity": "one",
        "statement": "访问纪要",
        "auto_complete": True,
    }
    stale = _json(client.post(f"{path}/relations", json=body), 409)
    assert stale["code"] == "stale_version"
    assert stale["details"] == {"reason": "graph_version_changed", "version": 2}
    missing = _json(client.post(f"{path}/relations", json=body | {"version": 2}), 404)
    assert missing["code"] == "not_found"


def test_put_layout_checks_version_before_missing_entities(offline_live_case):
    client, _, path, graph, directory = offline_live_case
    directory.get_layout.return_value = {"version": 1, "positions": {}}
    graph.load_nodes = graph._nodes = AsyncMock(return_value={})
    body = {"layout_version": 0, "positions": {"gone": {"x": 1, "y": 2}}}
    stale = _json(client.put(f"{path}/layout", json=body), 409)
    assert stale["code"] == "stale_version"
    assert stale["details"] == {"reason": "stale_layout_version", "layout_version": 1}
    graph.load_nodes.assert_not_awaited()
    missing = _json(
        client.put(f"{path}/layout", json=body | {"layout_version": 1}), 404
    )
    assert missing["code"] == "not_found"
    graph.load_nodes.assert_awaited_once()


def test_layout_emit_uses_graph_version_from_commit(offline_live_case):
    client, app, path, graph, directory = offline_live_case
    graph.load_nodes = graph._nodes = AsyncMock(return_value={"one": {}})
    graph.get_case_versions.side_effect = RuntimeError("unavailable after commit")
    directory.upsert_layout = AsyncMock(
        return_value={
            "version": 1,
            "positions": {"one": {"x": 1, "y": 2}},
        }
    )
    response = client.put(
        f"{path}/layout",
        json={
            "layout_version": 0,
            "positions": {"one": {"x": 1, "y": 2}},
        },
    )
    assert _json(response) == {"version": 1}
    graph.get_case_versions.assert_not_awaited()
    [event] = app.state.event_bus._buffers["case"]
    assert event.event == "layout.changed"
    assert json.loads(event.data) == {"layout_version": 1}
    assert json.loads(event.legacy_layout_data) == {
        "version": 2,
        "reason": "layout_changed",
    }


def test_source_upload_accepts_whitespace_before_multipart_boundary(offline_live_case):
    client, app, path, _, _ = offline_live_case
    upload = AsyncMock(return_value={"source_id": "new-source"})
    app.state.intake_service = Mock(create_source_from_upload=upload)
    request = client.build_request(
        "POST",
        f"{path}/sources",
        files={"file": ("notes.txt", b"some notes", "text/plain")},
    )
    request.headers["content-type"] = request.headers["content-type"].replace(
        ";", " ;", 1
    )
    assert _json(client.send(request), 202) == {"source_id": "new-source"}
    assert upload.await_args.kwargs["content"] == b"some notes"


@pytest.mark.parametrize(
    "route", ["proposals/node/confirm", "proposals/node/dismiss", "actions/node/undo"]
)
def test_agent_write_routes_reject_live_samples_and_missing_writer(
    offline_live_case, route
):
    client, app, path, _, _ = offline_live_case
    sample = app.state.fixture_repo.list_cases()[0]
    for case_path in (f"{_API}/cases/{sample.id}", path):
        if case_path == path:
            app.state.agent_service.writes = None
        response = client.post(f"{case_path}/agent/{route}")
        assert _json(response, 501)["code"] == "fixture_read_only"


def test_source_title_patch_validates_and_publishes_only_new_revisions(
    offline_live_case,
):
    client, app, path, store, _ = offline_live_case
    source = f"{path}/sources/source"
    assert client.patch(source).status_code == 405
    assert client.patch(f"{_API}/sources/source").status_code == 405
    assert client.patch(f"{_API}/sources/source/tier").status_code == 404

    path = f"{source}/title"
    title = "界" * 255
    body = {"version": 2, "title": f"　{title} "}
    store.patch_source_title = AsyncMock(side_effect=[2, 3])
    for invalid in (
        {},
        {"version": 2},
        {"title": title},
        body | {"version": -1},
        body | {"version": "2"},
        body | {"version": 2.0},
        body | {"version": True},
        body | {"title": 3},
        body | {"title": None},
        body | {"title": "　 "},
        body | {"title": title + "界"},
        body | {"reliability_tier": 1},
    ):
        assert _json(client.patch(path, json=invalid), 422)["code"] == "invalid_state"
    store.patch_source_title.assert_not_awaited()

    with patch.object(app.state.event_bus, "publish") as publish:
        assert _json(client.patch(path, json=body)) == {"version": 2}
        publish.assert_not_called()
        assert _json(client.patch(path, json=body | {"title": "新标题"})) == {
            "version": 3
        }
        publish.assert_called_once_with("case", "graph.changed", {"version": 3})
    assert [call.kwargs for call in store.patch_source_title.await_args_list] == [
        {
            "group_id": "offline-test__case",
            "case_id": "case",
            "source_id": "source",
            "expected_version": 2,
            "title": text,
        }
        for text in (title, "新标题")
    ]


def test_live_samples_auth_csrf_and_agent(tmp_path):
    _write_bundle(tmp_path / "sample", "official-sample")
    _write_bundle(tmp_path / "excluded", "excluded-sample")
    cfg = Settings(
        app_mode="live",
        auth_required=True,
        auth_trusted_origin="https://workbench.example",
        case_namespace="routes-test",
        live_sample_case_ids=("official-sample",),
    )
    llm = _FakeLLM()
    auth = AuthService(tmp_path / "identity.sqlite3")
    app = create_v2_app(
        cfg,
        fixtures_dir=tmp_path,
        store=MemoryAgentStore(),
        directory_store=_EmptyDirectory(),
        llm_client=llm,
        auth_service=auth,
        case_data_dir=tmp_path / "data",
    )
    case_path = f"{_API}/cases/official-sample"
    credentials = {"username": "analyst", "password": "a-long-test-password"}
    with TestClient(
        app, base_url="http://127.0.0.1", raise_server_exceptions=False
    ) as client:
        assert _json(client.get(f"{_API}/health"))["auth_required"]
        for path in (
            f"{case_path}/snapshot",
            f"{_API}/cases",
            f"{_API}/providers/llm",
            "/openapi.json",
        ):
            denied = client.get(path)
            assert _json(denied, 401)["code"] == "unauthorized"
            assert denied.headers["cache-control"] == "private, no-store"
        edit = {"version": 0, "name": "更名"}
        trusted = {"Origin": "https://workbench.example"}
        assert (
            _json(client.patch(case_path, headers=trusted, json=edit), 401)["code"]
            == "unauthorized"
        )
        assert _json(client.get(f"{_API}/auth/session")) == {"user": None}
        registered = client.post(f"{_API}/auth/register", json=credentials)
        assert "HttpOnly" in registered.headers["set-cookie"]
        assert "SameSite=strict" in registered.headers["set-cookie"]
        assert registered.headers["cache-control"] == "no-store"
        assert _json(registered, 201) == _json(client.get(f"{_API}/auth/session"))
        assert "thinking_levels" in _json(client.get(f"{_API}/providers/llm"))
        spec = _json(client.get("/openapi.json"))
        validation = spec["paths"][f"{_API}/auth/login"]["post"]["responses"]["422"]
        assert validation["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/ErrorResponse"
        }
        assert [case["id"] for case in _json(client.get(f"{_API}/cases"))] == [
            "official-sample"
        ]
        assert (
            _json(client.get(f"{_API}/cases/excluded-sample"), 404)["code"]
            == "not_found"
        )
        response = client.get(f"{case_path}/snapshot")
        assert response.headers["cache-control"] == "private, no-store"
        _json(response)
        cached = client.get(f"{case_path}/snapshot", headers={"If-None-Match": "*"})
        assert (
            cached.status_code == 304
            and cached.headers["cache-control"] == "private, no-store"
        )
        single = _json(client.get(f"{case_path}/relations/duty/evidence"))
        assert single["evidences"]
        assert _json(
            client.post(
                f"{case_path}/relations/evidence-batch", json={"relation_ids": ["duty"]}
            )
        ) == {
            "version": response.json()["version"],
            "relations": [single],
        }
        assert (
            _json(
                client.patch(
                    case_path, headers={"Origin": "https://untrusted.example"}
                ),
                403,
            )["code"]
            == "invalid_state"
        )
        assert (
            _json(client.patch(case_path, headers=trusted), 501)["code"]
            == "fixture_read_only"
        )
        assert (
            _json(client.patch(case_path, headers=trusted, json=edit), 501)["code"]
            == "fixture_read_only"
        )
        assert (
            _json(
                client.patch(f"{case_path}/sources/example/title", headers=trusted), 501
            )["code"]
            == "fixture_read_only"
        )
        response = client.post(f"{case_path}/sources/url", headers=trusted)
        assert _json(response, 501)["code"] == "fixture_read_only"
        response = client.post(
            f"{case_path}/relations/duty/check-conflicts", headers=trusted
        )
        assert _json(response, 501)["code"] == "fixture_read_only"
        sample_snapshot = app.state.fixture_repo.get_snapshot
        app.state.agent_service.loop.reads = Mock(
            get_snapshot=AsyncMock(
                side_effect=lambda case_id, **_: sample_snapshot(case_id)
            ),
            read_source_chunks=AsyncMock(return_value=[]),
        )
        read_tool = Mock()
        read_tool.spec = CASE_OVERVIEW
        app.state.agent_service.loop.tool_factory = Mock(return_value=[read_tool])
        app.state.agent_service.loop.write = AsyncMock()
        sessions = f"{case_path}/agent/sessions"
        created = _json(client.post(sessions, headers=trusted, json={}), 201)
        turns = f"{sessions}/{created['id']}/turns"
        answer = client.post(turns, headers=trusted, json=TURN_BODY)
        assert answer.status_code == 200, answer.text
        assert answer.headers["content-type"].startswith("text/event-stream")
        assert answer.headers["cache-control"] == "private, no-store"
        frames = [_event(frame) for frame in answer.text.strip().split("\n\n")]
        assert [item["event"] for item in frames] == [
            "turn",
            "token",
            "citations",
            "done",
        ]
        assert (
            "[R1]" in frames[1]["data"] and '"flags":["invalid"]' in frames[2]["data"]
        )
        assert len(llm.calls) == 1
        assert llm.calls[0][1]["tools"] == []
        app.state.agent_service.loop.tool_factory.assert_called_once_with(
            writable=False, small=True
        )
        with patch.object(
            app.state.agent_service.loop.reads,
            "get_snapshot",
            side_effect=RuntimeError("private"),
        ):
            error = client.post(turns, headers=trusted, json=TURN_BODY)
        assert error.status_code == 200
        assert '"code":"provider_error"' in error.text and "private" not in error.text
        assert "no-store" in error.headers["cache-control"]
        assert client.post(f"{_API}/auth/logout", headers=trusted).status_code == 204
        assert _json(client.get(f"{case_path}/sources"), 401)["code"] == "unauthorized"


async def _publish_source(store, case_id, group_id):
    case = Case(store, group_id, case_id)
    await case.source()
    await case.query(
        """
        MATCH (s:IG_Source {group_id:$group_id,id:$source}),
              (ch:IG_Chunk {group_id:$group_id,id:$chunk})
        SET s.title='来源', s.synthetic=false, s.kind='note', s.source_type='analyst_note',
            s.tier=1, s.chunk_count=1, ch.start=0, ch.end=4
        """,
        source=case.source_id,
        chunk=case.key("s:0"),
    )
    await case.publish(
        case.plan(
            relations=[supported_relation("source-relation", manual=True, start=10)],
            evidences=[
                supported_evidence("source-observation", "source-relation", start=10)
            ],
            reviews=[
                {
                    "id": "timeline",
                    "kind": "timeline_proposal",
                    "reason": "记录结束时间",
                    "target_relation_id": "source-relation",
                    "trigger_evidence_id": "source-observation",
                    "proposed_invalid_at_ts": 20,
                }
            ],
        )
    )


@pytest.mark.neo4j
def test_live_api_round_trip(tmp_path):
    cfg = get_settings().model_copy(
        update={
            "app_mode": "live",
            "auth_required": True,
            "auth_trusted_origin": None,
            "live_sample_case_ids": (),
            "case_namespace": f"v2api_{uuid4().hex}",
        }
    )
    app = create_v2_app(
        cfg,
        llm_client=_FakeLLM(),
        auth_service=AuthService(tmp_path / "identity.sqlite3"),
        case_data_dir=tmp_path / "data",
    )
    groups = []
    try:
        with TestClient(app, base_url="http://127.0.0.1") as client:
            credentials = {"username": "owner", "password": "a-long-test-password"}
            _json(client.post(f"{_API}/auth/register", json=credentials), 201)
            case_id = _json(
                client.post(f"{_API}/cases", json={"name": "事件", "brief": "值守"}),
                201,
            )["id"]
            group_id = cfg.group_id(case_id)
            groups.append(group_id)
            path = f"{_API}/cases/{case_id}"
            graph = client.portal.call(
                app.state.read_port.store.read_case_graph_raw, group_id, case_id
            )
            assert graph["case"]["schema_version"] == "2.1"
            assert _json(client.patch(path, json={"name": "新标题"})) == {"version": 1}
            seq = app.state.event_bus.latest_seq(case_id)
            assert _json(client.patch(path, json={"name": " 新标题 "})) == {
                "version": 1
            }
            assert app.state.event_bus.latest_seq(case_id) == seq
            assert _json(client.get(path))["name"] == "新标题"
            assert _json(client.get(f"{path}/decisions?action=rename_case"))[0][
                "after"
            ] == {"name": "新标题"}
            case = Case(app.state.read_port.store, group_id, case_id)
            x, y, z = map(case.key, "XYZ")
            for entity_id, name in zip((x, y, z), "XYZ", strict=True):
                result = _json(
                    client.put(
                        f"{path}/manual-entities/{entity_id}",
                        json={"name": name, "type": "Person"},
                    )
                )
            version = result["version"]

            def snapshot():
                return _json(client.get(f"{path}/snapshot"))

            def relations():
                return {row["id"]: row for row in snapshot()["relations"]}

            assert {row["id"] for row in snapshot()["entities"]} == {x, y, z}
            assert _json(
                client.patch(
                    f"{path}/entities/{x}/overlay",
                    json={
                        "version": version,
                        "display_name": "甲",
                        "first_seen_override_ts": 5,
                    },
                )
            ) == {"version": version + 1}
            assert {row["id"]: row for row in snapshot()["entities"]}[x][
                "display_name"
            ] == "甲"
            merged = _json(
                client.post(
                    f"{path}/merges",
                    json={"version": version + 1, "alias_id": y, "canonical_id": x},
                )
            )
            [member] = next(row for row in snapshot()["entities"] if row["id"] == x)[
                "merged_members"
            ]
            assert member["id"] == y
            version = _json(
                client.post(f"{path}/merges/{member['merge_id']}/split", json=merged)
            )["version"]
            seq = app.state.event_bus.latest_seq(case_id)
            plural = {"version": version, "alias_ids": [z, y], "canonical_id": x}
            assert _json(client.post(f"{path}/merges", json=plural)) == {
                "version": version + 1
            }
            assert app.state.event_bus.latest_seq(case_id) == seq + 1
            assert (
                _json(client.post(f"{path}/merges", json=plural), 409)["code"]
                == "stale_version"
            )
            assert app.state.event_bus.latest_seq(case_id) == seq + 1
            canonical = next(row for row in snapshot()["entities"] if row["id"] == x)
            members = {
                member["id"]: member["merge_id"]
                for member in canonical["merged_members"]
            }
            assert set(members) == {y, z} and len(set(members.values())) == 2
            assert canonical["display_name"] == "甲"
            [decision] = _json(
                client.get(
                    f"{path}/decisions?object_type=entity&object_id={x}&action=merge_entities"
                )
            )
            assert decision["inputs"]["alias_ids"] == [z, y]
            assert decision["inputs"]["merge_ids"] == [members[z], members[y]]
            version += 1
            for alias in (z, y):
                response = client.post(
                    f"{path}/merges/{members[alias]}/split", json={"version": version}
                )
                version += 1
                assert _json(response) == {"version": version}
                canonical = next(
                    row for row in snapshot()["entities"] if row["id"] == x
                )
                assert canonical["merged_ids"] == ([y] if alias == z else [])
                error = _json(
                    client.post(
                        f"{path}/decisions/{decision['id']}/undo",
                        json={"version": version},
                    ),
                    409,
                )
                assert error["code"] == "stale_version"
            assert app.state.event_bus.latest_seq(case_id) == seq + 3
            previous_etag = client.get(f"{path}/snapshot").headers["etag"]
            for layout_version, entity_id in enumerate((x, y)):
                assert _json(
                    client.put(
                        f"{path}/layout",
                        json={
                            "layout_version": layout_version,
                            "positions": {entity_id: {"x": 10, "y": 12}},
                        },
                    )
                ) == {"version": layout_version + 1}
            assert set(snapshot()["layout"]["positions"]) == {x, y}
            assert (
                client.get(
                    f"{path}/snapshot", headers={"If-None-Match": previous_etag}
                ).status_code
                == 200
            )

            relation_body = {
                "version": version,
                "from_entity": x,
                "to_entity": z,
                "relation_type": "RELATED_TO",
                "predicate": "认识",
                "statement": "可能认识",
                "modality": "stated",
                "valid_at_ts": 10,
                "note": "原始记录",
            }
            first = _json(client.post(f"{path}/relations", json=relation_body), 201)
            first_id = first["id"]
            _json(
                client.patch(
                    f"{path}/visibility",
                    json={
                        "version": first["version"],
                        "relations": [{"id": first_id, "hidden": True}],
                    },
                )
            )
            cursor = app.state.event_bus.latest_event_id(case_id)
            relation_path = f"{path}/relations/{first_id}"
            patched = _json(
                client.patch(
                    relation_path,
                    json={
                        "version": relations()[first_id]["version"],
                        "statement": "调查推测",
                        "tags": [" 关系 "],
                    },
                )
            )
            updated = relations()[first_id]
            assert updated["tags"] == ["关系"]
            assert updated["hidden"] and updated["statement"] == "调查推测"
            assert updated["verification_origin"] == "auto"
            assert updated["is_unsourced_hypothesis"]
            assert updated["analyst_record"]["statement"] == "可能认识"
            assert updated["analyst_record"]["note"] == "原始记录"
            cookie_name = app.state.auth_service.cookie_name
            cookie = f"{cookie_name}={client.cookies[cookie_name]}"
            frames = client.portal.call(
                partial(
                    _read_event_frames,
                    app,
                    f"{path}/events",
                    lambda frame: "event: graph.changed" in frame,
                    headers=(
                        (b"last-event-id", cursor.encode()),
                        (b"cookie", cookie.encode()),
                    ),
                )
            )
            hello, changed = map(_event, frames)
            assert json.loads(hello["data"])["cursor"] == hello["id"]
            assert patched["decision_id"]
            assert json.loads(changed["data"]) == {"version": patched["version"]}

            times = _json(
                client.patch(
                    f"{relation_path}/times",
                    json={
                        "version": updated["version"],
                        "valid_at_ts": 12,
                        "invalid_at_ts": 20,
                    },
                )
            )
            assert times["decision_id"]
            assert relations()[first_id]["display_valid_at_ts"] == 12
            assert relations()[first_id]["invalid_at_ts"] == 20
            second = _json(
                client.post(
                    f"{path}/relations",
                    json=relation_body
                    | {
                        "version": times["version"],
                        "statement": "可能不认识",
                        "modality": "denied",
                    },
                ),
                201,
            )
            conflict = _json(
                client.post(
                    f"{path}/reviews/conflicts",
                    json={
                        "version": second["version"],
                        "conflict_relation_ids": [first_id, second["id"]],
                        "reason": "相互矛盾",
                    },
                ),
                201,
            )
            [review] = snapshot()["reviews"]
            members = relations()
            target_versions = {
                relation_id: members[relation_id]["version"]
                for relation_id in (first_id, second["id"])
            }
            resolve_body = {
                "version": review["version"],
                "action": "adjudicate",
                "note": "复核",
                "verification_states": {
                    first_id: "verified",
                    second["id"]: "refuted",
                },
                "expected_target_versions": target_versions,
            }
            _json(
                client.patch(
                    relation_path,
                    json={"version": target_versions[first_id], "tags": ["补录"]},
                )
            )
            assert snapshot()["reviews"][0]["version"] == review["version"]
            resolve_path = f"{path}/reviews/{conflict['id']}/resolve"
            assert (
                _json(client.post(resolve_path, json=resolve_body), 409)["code"]
                == "stale_version"
            )
            target_versions[first_id] = relations()[first_id]["version"]
            resolved = _json(
                client.post(
                    resolve_path,
                    json=resolve_body,
                )
            )
            assert relations()[first_id]["verification_state"] == "verified"
            _json(
                client.post(
                    f"{path}/decisions/{resolved['decision_id']}/undo",
                )
            )
            assert snapshot()["reviews"][0]["status"] == "open"
            assert relations()[first_id]["verification_state"] == "unverified"
            assert relations()[first_id]["is_unsourced_hypothesis"]

            read_port = app.state.read_port
            client.portal.call(_publish_source, read_port.store, case_id, group_id)
            evidence_path = f"{path}/relations/source-relation/evidence"
            evidence = _json(client.get(evidence_path))
            assert evidence["evidences"][0]["id"] == "source-observation"
            case_service = app.state.case_service
            adapted = client.portal.call(
                partial(
                    case_service.read_relation_evidence,
                    group_id=group_id,
                    case_id=case_id,
                    relation_id="source-relation",
                    snapshot_version=None,
                )
            )
            assert adapted.model_dump() == evidence
            version = snapshot()["version"]
            batch_path = f"{path}/relations/evidence-batch"
            batch = _json(
                client.post(
                    batch_path,
                    json={
                        "relation_ids": ["source-relation", first_id, "source-relation"]
                    },
                )
            )
            assert batch == {
                "version": version,
                "relations": [evidence, _json(client.get(f"{relation_path}/evidence"))],
            }
            [published] = _json(client.get(f"{path}/sources"))
            assert (
                published["status"] == "committed"
                and published["reliability_tier"] == 1
            )
            source_id = published["id"]
            title_path = f"{path}/sources/{source_id}/title"
            assert _json(
                client.patch(title_path, json={"version": version, "title": " 更名 "})
            ) == {"version": version + 1}
            assert _json(
                client.patch(title_path, json={"version": version, "title": "更名"}),
                409,
            )["details"] == {"reason": "graph_version_changed", "version": version + 1}
            [renamed] = _json(client.get(f"{path}/sources"))
            assert renamed == published | {"title": "更名"}
            assert _json(client.get(f"{_API}/sources/{source_id}")) == renamed
            assert snapshot()["sources"] == [renamed]
            assert relations()["source-relation"]["evidences"][0]["title"] == "更名"
            assert _json(client.get(evidence_path))["evidences"] == [
                evidence["evidences"][0] | {"title": "更名"}
            ]
            [decision] = _json(
                client.get(f"{path}/decisions?object_type=source&action=rename_source")
            )
            assert (decision["object_id"], decision["before"], decision["after"]) == (
                source_id,
                {"title": "来源"},
                {"title": "更名"},
            )
            timeline = next(
                row for row in snapshot()["reviews"] if row["id"] == "timeline"
            )
            timeline_path = f"{path}/reviews/timeline/resolve"
            converted = _json(
                client.post(
                    timeline_path,
                    json={
                        "version": timeline["version"],
                        "action": "convert_to_conflict",
                        "counterpart_relation_id": first_id,
                    },
                )
            )
            [generated] = [
                review
                for review in snapshot()["reviews"]
                if review["kind"] == "conflict" and review["id"] != conflict["id"]
            ]
            assert generated["reason"] == ""
            _json(
                client.post(
                    f"{path}/decisions/{converted['decision_id']}/undo",
                    json={"version": converted["version"]},
                )
            )
            timeline = next(
                row for row in snapshot()["reviews"] if row["id"] == "timeline"
            )
            _json(
                client.post(
                    timeline_path,
                    json={
                        "version": timeline["version"],
                        "action": "approve",
                        "note": "以修正时间为准",
                        "approved_invalid_at_ts": 25,
                    },
                )
            )
            assert relations()["source-relation"]["invalid_at_ts"] == 25
            source = f"{path}/sources/{source_id}"
            preview = _json(client.post(f"{source}/delete-preview"))
            assert preview["can_delete"] and preview["retainable_relation_ids"] == [
                "source-relation"
            ]
            deleted = _json(
                client.request(
                    "DELETE",
                    source,
                    params={"expected_version": preview["version"]},
                    json={"retain_relation_ids": ["source-relation"]},
                )
            )
            assert _json(client.get(f"{path}/sources")) == []
            assert _json(client.get(evidence_path))["evidences"] == []
            assert (
                _json(
                    client.get(
                        evidence_path, params={"snapshot_version": preview["version"]}
                    ),
                    409,
                )["code"]
                == "stale_version"
            )
            retained = relations()["source-relation"]
            assert retained["origin"] == "manual" and retained["evidence_deleted"]
            assert retained["verification_state"] == "verified"

            targets = {"entity_ids": [z]}
            preview = _json(client.post(f"{path}/objects/delete-preview", json=targets))
            assert preview["version"] == deleted["version"]
            assert set(preview["deleted_relation_ids"]) == {
                first_id,
                second["id"],
                "source-relation",
            }
            _json(
                client.post(
                    f"{path}/objects/delete",
                    json=targets
                    | {"expected_target_versions": preview["target_versions"]},
                )
            )
            assert snapshot()["relations"] == []
            assert {row["id"] for row in snapshot()["entities"]} == {x, y}

            second_case_id = _json(
                client.post(f"{_API}/cases", json={"name": "另一案件"}), 201
            )["id"]
            groups.append(cfg.group_id(second_case_id))
            other_path = f"{_API}/cases/{second_case_id}"
            foreign_id, other_id = (
                f"{second_case_id}-{name}" for name in ("foreign", "other")
            )
            foreign = _json(
                client.put(
                    f"{other_path}/manual-entities/{foreign_id}",
                    json={"name": "乙", "type": "Person"},
                )
            )
            _json(
                client.put(
                    f"{other_path}/manual-entities/{other_id}",
                    json={"name": "丙", "type": "Person"},
                )
            )
            foreign_relation = _json(
                client.post(
                    f"{other_path}/relations",
                    json=relation_body
                    | {
                        "version": foreign["version"] + 1,
                        "from_entity": foreign_id,
                        "to_entity": other_id,
                    },
                ),
                201,
            )["id"]
            assert (
                _json(client.get(f"{path}/relations/{foreign_relation}/evidence"), 404)[
                    "code"
                ]
                == "not_found"
            )
            assert (
                _json(
                    client.post(batch_path, json={"relation_ids": [foreign_relation]}),
                    404,
                )["code"]
                == "not_found"
            )
            assert client.post(f"{_API}/auth/logout").status_code == 204
            assert (
                _json(
                    client.post(batch_path, json={"relation_ids": [foreign_relation]}),
                    401,
                )["code"]
                == "unauthorized"
            )
            _json(
                client.post(
                    f"{_API}/auth/register", json=credentials | {"username": "stranger"}
                ),
                201,
            )
            assert _json(client.get(f"{_API}/cases")) == []
            assert _json(client.get(f"{path}/snapshot"), 404)["code"] == "not_found"
            assert (
                _json(
                    client.post(
                        f"{other_path}/relations/evidence-batch",
                        json={"relation_ids": [foreign_relation]},
                    ),
                    404,
                )["code"]
                == "not_found"
            )
            assert (
                _json(client.patch(path, json={"version": 1, "name": "更名"}), 404)[
                    "code"
                ]
                == "not_found"
            )
            assert _json(client.delete(path), 404)["code"] == "not_found"
            _json(client.post(f"{_API}/auth/login", json=credentials))
            case_dir = tmp_path / "data" / case_id
            case_dir.mkdir(parents=True)
            (case_dir / "source.txt").write_text("资料", encoding="utf-8")
            assert client.delete(path).status_code == 204
            assert _json(client.get(path), 404)["code"] == "not_found"
            assert not case_dir.exists()
    finally:
        with GraphDatabase.driver(
            cfg.neo4j_uri, auth=(cfg.neo4j_user, cfg.neo4j_password)
        ) as driver:
            for group in groups:
                driver.execute_query(
                    "MATCH (n {group_id: $group}) DETACH DELETE n", group=group
                )
            rows, _, _ = driver.execute_query(
                "MATCH (n) WHERE n.group_id STARTS WITH $prefix RETURN count(n) AS remaining",
                prefix=f"{cfg.namespace}__",
            )
            assert rows[0]["remaining"] == 0


def test_main_entrypoint_serves_read_only_auxiliary_views(tmp_path):
    app = create_app(Settings(app_mode="fixture"), fixtures_dir=tmp_path)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        [template] = _json(client.get(f"{_API}/templates"))
        assert (template["id"], template["version"]) == ("general", "2.0.0")
        assert "time_mode" not in template
        assert _json(client.get(f"{_SAMPLE}/brief")) == {
            "version": 0,
            "text": "",
            "updated_at_ts": 0,
        }
        snapshot = _json(client.get(f"{_SAMPLE}/snapshot"))
        assert _json(client.get(f"{_SAMPLE}/layout")) == snapshot["layout"] | {
            "undo_decision_id": None
        }
        assert _json(client.get(f"{_SAMPLE}/source-imports")) == []
        assert _json(client.get(f"{_SAMPLE}/image-drafts")) == []
        source = snapshot["sources"][0]
        assert _json(client.get(f"{_API}/sources/{source['id']}")) == source


def test_main_entrypoint_uses_injected_file_store_for_live_intake(tmp_path):
    file_store = LocalFileStore(tmp_path)
    directory_store = Mock(spec=Neo4jStore)
    directory_store.list_cases_by_namespace.return_value = []
    app = create_app(
        Settings(app_mode="live", auth_required=False),
        fixtures_dir=tmp_path,
        store=object(),
        directory_store=directory_store,
        llm_client=_FakeLLM(),
        intake_provider=object(),
        pipeline=object(),
        case_data_dir=tmp_path / "default-data",
        file_store=file_store,
    )
    with TestClient(app, base_url="http://127.0.0.1"):
        assert app.state.directory.file_store is file_store
        assert app.state.intake_service._file_store is file_store


@pytest.fixture
def auxiliary_case(tmp_path):
    cfg = get_settings().model_copy(
        update={
            "app_mode": "live",
            "auth_required": False,
            "live_sample_case_ids": (),
            "llm_provider_profile": "deepseek",
            "case_namespace": f"v2aux_{uuid4().hex}",
        }
    )
    store = V2Neo4jStore.from_settings(cfg)
    intake_provider = AsyncMock()
    intake_provider.classify_json.return_value = {"tier": 3}
    office = "甲保管办公钥匙。"
    shipment = "乙送达包裹。"
    note = "丙登记工单。"
    image = "丁记录到访。"
    imported = "戊提交账册。"
    claims = {
        text: [Claim(text, who, "站点")]
        for text, who in zip(
            (office, shipment, note, image, imported), "甲乙丙丁戊", strict=True
        )
    }
    data = {"draft": note, "failed": False}

    async def transcribe(inputs, prompt, *, thinking_level="off"):
        assert thinking_level == "off"
        images = [
            {
                "image_id": image_id,
                "original_text": data["draft"],
                "description_zh": "",
                "detected_dates": [],
            }
            for image_id, _, _ in inputs
        ]
        claims[_format_draft_text(images)] = claims[note]
        return {"images": images}

    intake_provider.transcribe_images.side_effect = transcribe

    async def fail_first_publication(attempt):
        if not data["failed"]:
            data["failed"] = True
            raise AppError(
                500, "invalid_state", "Simulated interruption before publication"
            )

    scripted = Script(Case(store, "", ""), claims)
    pipeline = scripted.pipeline(fail_first_publication)
    app = create_app(
        cfg,
        store=store,
        llm_client=_FakeLLM(),
        intake_provider=intake_provider,
        pipeline=pipeline,
        case_data_dir=tmp_path / "data",
    )
    groups = []
    try:
        with TestClient(app, base_url="http://127.0.0.1") as client:
            client.portal.call(store.ensure_v2_schema)
            case = _json(
                client.post(
                    f"{_API}/cases", json={"name": "辅助接口", "brief": "核对现场记录"}
                ),
                201,
            )
            case_id = case["id"]
            groups.append(cfg.group_id(case_id))
            yield (
                client,
                app,
                case_id,
                scripted,
                intake_provider,
                (office, shipment, image, imported),
            )
            client.portal.call(store.close)
    finally:
        with GraphDatabase.driver(
            cfg.neo4j_uri, auth=(cfg.neo4j_user, cfg.neo4j_password)
        ) as driver:
            for group_id in groups:
                driver.execute_query(
                    "MATCH (n {group_id:$group_id}) DETACH DELETE n", group_id=group_id
                )


@pytest.mark.neo4j
def test_snapshot_uses_intake_stage_without_advancing_graph(auxiliary_case):
    client, app, case_id, *_ = auxiliary_case
    path = f"{_API}/cases/{case_id}"
    group_id = app.state.settings.group_id(case_id)
    row = client.portal.call(
        partial(
            upsert_source,
            app.state.directory.store,
            group_id=group_id,
            source_id=f"{case_id}-in-progress",
            case_id=case_id,
            kind="note",
            source_type="note",
            title="新信源",
            tier=1,
            speaker=None,
            speculative=False,
            synthetic=False,
            reference_time_ts=1000,
            url=None,
            status="queued",
            current_chunk=0,
            chunk_count=1,
        )
    )
    initial = client.get(f"{path}/snapshot")
    [queued] = _json(initial)["sources"]
    assert queued["stage"] == "queued"

    client.portal.call(
        app.state.intake_service._set_stage, case_id, row, "extracting_graph"
    )
    current = client.get(
        f"{path}/snapshot", headers={"If-None-Match": initial.headers["etag"]}
    )
    snapshot = _json(current)
    assert snapshot["version"] == initial.json()["version"]
    assert snapshot["sources"] == _json(client.get(f"{path}/sources"))
    assert snapshot["sources"][0]["stage"] == "extracting_graph"
    assert current.headers["etag"] != initial.headers["etag"]


@pytest.mark.neo4j
def test_case_metadata_save_is_atomic(auxiliary_case):
    client, app, case_id, *_ = auxiliary_case
    path = f"{_API}/cases/{case_id}"
    group_id = app.state.settings.group_id(case_id)
    store = app.state.directory.store
    bus = app.state.event_bus
    settings = {"thinking": {"extraction": "medium"}}
    assert _json(client.put(f"{path}/settings", json=settings)) == {"version": 1}
    before = _json(client.get(path))
    original_brief = _json(client.get(f"{path}/brief"))
    body = {
        "version": 1,
        "name": "　新案名 ",
        "known_aliases": [[" 东站 ", "站点", "站点"], ["  "]],
        "brief": {"text": "新指引", "expected_version": 1},
    }

    publish_event = bus.publish

    def publish_after_commit(*args):
        assert current_case_transaction(group_id) is None
        return publish_event(*args)

    with patch.object(bus, "publish", side_effect=publish_after_commit) as publish:
        result = _json(client.patch(path, json=body))
        saved_brief = result["brief"]
        assert result == {"version": 2, "brief": saved_brief}
        assert saved_brief == _json(client.get(f"{path}/brief"))
        assert (saved_brief["text"], saved_brief["version"]) == ("新指引", 2)
        assert publish.call_args_list == [
            call(case_id, "graph.changed", {"version": 2}),
            call(case_id, "case.brief_updated", saved_brief),
        ]
        persisted = _json(client.get(path))
        assert persisted == before | {
            "name": "新案名",
            "settings": before["settings"] | {"known_aliases": [["东站", "站点"]]},
        }
        decisions = _json(client.get(f"{path}/decisions"))
        [name_decision] = [d for d in decisions if d["action"] == "rename_case"]
        settings_decisions = {
            d["inputs"]["version"]: d
            for d in decisions
            if d["action"] == "settings_change"
        }
        [brief_decision] = [d for d in decisions if d["action"] == "brief_update"]
        assert len(decisions) == 4
        assert settings_decisions.keys() == {0, 1}
        aliases_decision = settings_decisions[1]
        assert (name_decision["before"], name_decision["after"]) == (
            {"name": before["name"]},
            {"name": "新案名"},
        )
        assert (aliases_decision["before"], aliases_decision["after"]) == (
            before["settings"],
            persisted["settings"],
        )
        assert settings_decisions[0]["after"] == before["settings"]
        assert (brief_decision["before"], brief_decision["after"]) == (
            original_brief,
            saved_brief,
        )
        pinned = client.portal.call(
            partial(
                store.get_brief_version, group_id=group_id, case_id=case_id, version=1
            )
        )
        assert original_brief == {key: pinned[key] for key in original_brief}
        publish.reset_mock()

        for version, brief_version in ((1, 2), (2, 1)):
            response = _json(
                client.patch(
                    path,
                    json=body
                    | {
                        "version": version,
                        "name": "过时的草稿",
                        "brief": {
                            "text": "过时的指引",
                            "expected_version": brief_version,
                        },
                    },
                ),
                409,
            )
            assert response["code"] == "stale_version"
            assert response["details"] == {
                "reason": "graph_version_changed"
                if version == 1
                else "brief_version_changed",
                "version": 2,
                "brief_version": 2,
            }

        no_op = body | {
            "version": 2,
            "brief": {"text": "新指引", "expected_version": 2},
        }
        assert _json(client.patch(path, json=no_op)) == result

        write_decision = store.upsert_decision

        async def reject_brief_audit(**fields):
            if fields["action"] == "brief_update":
                doc = await store.get_case(group_id=group_id, case_id=case_id)
                assert doc["name"] == "回滚" and doc["settings"]["known_aliases"] == []
                brief = await store.get_latest_brief(group_id=group_id, case_id=case_id)
                assert brief["text"] == "" and brief["version"] == 3
                raise AppError(500, "invalid_state", "Simulated brief audit failure")
            return await write_decision(**fields)

        clears = {
            "version": 2,
            "known_aliases": [],
            "brief": {"text": "", "expected_version": 2},
        }
        with patch.object(store, "upsert_decision", side_effect=reject_brief_audit):
            assert (
                _json(client.patch(path, json=clears | {"name": "回滚"}), 500)[
                    "message"
                ]
                == "Simulated brief audit failure"
            )
        publish.assert_not_called()
        assert _json(client.get(path)) == persisted
        assert _json(client.get(f"{path}/brief")) == saved_brief
        assert _json(client.get(f"{path}/decisions")) == decisions
        assert _json(client.get(f"{path}/snapshot"))["version"] == 2

        cleared = _json(client.patch(path, json=clears))
        assert cleared == {
            "version": 3,
            "brief": _json(client.get(f"{path}/brief")),
        }
        assert (cleared["brief"]["text"], cleared["brief"]["version"]) == ("", 3)
        assert _json(client.get(path)) == persisted | {
            "settings": persisted["settings"] | {"known_aliases": []}
        }
        assert publish.call_args_list == [
            call(case_id, "graph.changed", {"version": 3}),
            call(case_id, "case.brief_updated", cleared["brief"]),
        ]
        publish.reset_mock()

        brief_only = {
            "version": 0,
            "brief": {"text": "独立指引", "expected_version": 3},
        }
        stale_brief = brief_only["brief"] | {"expected_version": 2}
        stale = _json(client.patch(path, json=brief_only | {"brief": stale_brief}), 409)
        assert stale["details"] == {
            "reason": "brief_version_changed",
            "version": 3,
            "brief_version": 3,
        }
        publish.assert_not_called()
        brief_result = _json(client.patch(path, json=brief_only))
        assert brief_result["version"] == 3 and brief_result["brief"]["version"] == 4
        publish.assert_called_once_with(
            case_id, "case.brief_updated", brief_result["brief"]
        )
        publish.reset_mock()

        assert _json(client.patch(path, json={"version": 3, "name": "仅更名"})) == {
            "version": 4
        }
        assert _json(client.get(f"{path}/brief")) == brief_result["brief"]
        publish.assert_called_once_with(case_id, "graph.changed", {"version": 4})


@pytest.mark.neo4j
def test_settings_brief_visibility_layout_and_canonical_name(auxiliary_case):
    client, app, case_id, *_ = auxiliary_case
    path = f"{_API}/cases/{case_id}"
    settings = {
        "thinking": {
            "extraction": "medium",
            "classification": "low",
            "qa_default": "off",
        }
    }
    assert _json(client.put(f"{path}/settings", json=settings)) == {"version": 1}
    assert (
        _json(
            client.patch(f"{path}/settings", json={"version": 0, "known_aliases": []}),
            409,
        )["code"]
        == "stale_version"
    )
    version = _json(
        client.patch(
            f"{path}/settings",
            json={"version": 1, "known_aliases": [[" 东站 ", "站点", "站点"]]},
        )
    )["version"]
    assert _json(client.get(path))["settings"] == settings | {
        "known_aliases": [["东站", "站点"]]
    }
    version = _json(
        client.patch(f"{path}/settings", json={"version": version, "known_aliases": []})
    )["version"]
    assert _json(client.get(path))["settings"]["known_aliases"] == []

    old = _json(client.get(f"{path}/brief"))
    assert old["text"] == "核对现场记录" and old["version"] == 1
    new = _json(client.put(f"{path}/brief", json={"text": "核对交接记录"}))
    assert new["version"] == 2 and new["text"] == "核对交接记录"
    assert _json(client.get(f"{path}/snapshot"))["version"] == version
    assert _json(client.get(f"{path}/decisions?object_type=brief"))[0]["after"] == new

    a_id, b_id, c_id = (f"{case_id}-{name}" for name in "ABC")
    for entity, name in zip((a_id, b_id, c_id), "ABC", strict=True):
        version = _json(
            client.put(
                f"{path}/manual-entities/{entity}",
                json={"name": name, "type": "Person"},
            )
        )["version"]
    relation = _json(
        client.post(
            f"{path}/relations",
            json={
                "version": version,
                "from_entity": a_id,
                "to_entity": c_id,
                "relation_type": "RELATED_TO",
                "predicate": "会面",
                "statement": "A 与 C 会面",
                "modality": "stated",
                "valid_at_ts": 1,
                "verification_state": "verified",
            },
        ),
        201,
    )
    relation_id, version = relation["id"], relation["version"]
    entity_target = {"id": a_id, "hidden": True}
    assert (
        _json(
            client.patch(
                f"{path}/visibility",
                json={
                    "version": version,
                    "entities": [entity_target, entity_target | {"hidden": False}],
                },
            ),
            422,
        )["code"]
        == "invalid_state"
    )
    assert (
        _json(
            client.patch(
                f"{path}/visibility",
                json={
                    "version": version,
                    "entities": [entity_target],
                    "relations": [{"id": "missing", "hidden": True}],
                },
            ),
            404,
        )["code"]
        == "not_found"
    )
    assert not next(
        row
        for row in _json(client.get(f"{path}/snapshot"))["entities"]
        if row["id"] == a_id
    )["hidden"]
    version = _json(
        client.patch(
            f"{path}/visibility",
            json={
                "version": version,
                "entities": [entity_target, entity_target],
                "relations": [{"id": relation_id, "hidden": True}],
            },
        )
    )["version"]
    snapshot = _json(client.get(f"{path}/snapshot"))
    assert snapshot["relations"][0]["hidden"]
    assert next(row for row in snapshot["entities"] if row["id"] == a_id)["hidden"]

    layout_path = f"{path}/layout"
    bus = app.state.event_bus
    initial_seq = bus.latest_seq(case_id)
    assert _json(client.get(layout_path)) == {
        "version": 0,
        "positions": {},
        "undo_decision_id": None,
    }
    anchor = {
        "layout_version": 0,
        "snapshot_version": version,
        "operation": "anchor",
        "positions": {a_id: {"x": 1, "y": 2}, b_id: {"x": 3, "y": 4}},
    }
    stale_anchor = anchor | {"snapshot_version": version - 1}
    assert _json(
        client.patch(layout_path, json=stale_anchor | {"operation": "relayout"}),
        409,
    )["details"] == {"reason": "stale_graph_version", "version": version}
    assert (
        _json(client.patch(layout_path, json=stale_anchor))["undo_decision_id"] is None
    )
    moved = _json(
        client.patch(
            layout_path,
            json=anchor
            | {
                "layout_version": 1,
                "operation": "move",
                "positions": {a_id: {"x": 8, "y": 9}},
            },
        )
    )
    assert moved["positions"] == {a_id: {"x": 8, "y": 9}, b_id: {"x": 3, "y": 4}}
    assert _json(client.get(layout_path)) == moved and moved["undo_decision_id"]
    put = {"layout_version": moved["version"], "positions": {c_id: {"x": 5, "y": 6}}}
    put_version = moved["version"] + 1
    assert _json(client.put(layout_path, json=put)) == {"version": put_version}
    assert _json(client.put(layout_path, json=put), 409)["details"] == {
        "reason": "stale_layout_version",
        "layout_version": put_version,
    }
    assert _json(
        client.put(layout_path, json=put | {"layout_version": put_version})
    ) == {"version": put_version}
    assert (
        _json(client.get(layout_path))["undo_decision_id"] == moved["undo_decision_id"]
    )
    [decision] = _json(client.get(f"{path}/decisions?object_type=layout"))
    assert (
        decision["id"] == moved["undo_decision_id"] and decision["action"] == "relayout"
    )
    fetch_decisions = f"{path}/decisions"
    all_decisions = _json(client.get(fetch_decisions))
    assert decision in all_decisions
    with patch.object(
        Neo4jStore, "_decode_decision", wraps=Neo4jStore._decode_decision
    ) as decode:
        assert _json(client.get(fetch_decisions + "?include_layout=false")) == [
            entry for entry in all_decisions if entry["object_type"] != "layout"
        ]
        assert decode.called
        assert all(
            args[0]["object_type"] != "layout" for args, _ in decode.call_args_list
        )
    assert _json(
        client.get(
            fetch_decisions,
            params={
                "object_type": "layout",
                "object_id": decision["object_id"],
                "action": "relayout",
            },
        )
    ) == [decision]
    assert (
        _json(client.get(fetch_decisions + "?object_type=layout&include_layout=false"))
        == []
    )
    undo = {
        "layout_version": put_version,
        "decision_id": moved["undo_decision_id"],
    }
    undone = _json(client.post(f"{layout_path}/undo", json=undo))
    assert (
        undone["positions"] == anchor["positions"] | put["positions"]
        and undone["undo_decision_id"] is None
    )
    assert bus.latest_seq(case_id) == initial_seq + 4
    assert (
        _json(client.post(f"{layout_path}/undo", json=undo), 409)["code"]
        == "stale_version"
    )
    merged = _json(
        client.post(
            f"{path}/merges",
            json={
                "version": version,
                "alias_id": b_id,
                "canonical_id": a_id,
                "canonical_name": " 规范名称 ",
            },
        )
    )
    snapshot = _json(client.get(f"{path}/snapshot"))
    assert snapshot["version"] == merged["version"]
    canonical = next(row for row in snapshot["entities"] if row["id"] == a_id)
    assert canonical["display_name"] == "规范名称"
    assert canonical["merged_ids"] == [b_id]
    assert _json(client.get(layout_path))["positions"][b_id] == {"x": 3, "y": 4}
    assert client.delete(path).status_code == 204


@pytest.mark.neo4j
def test_f1_cancel_queued_source_is_atomic_and_preserves_terminal_receipt(
    auxiliary_case, monkeypatch
):
    client, app, case_id, *_ = auxiliary_case
    intake = app.state.intake_service
    monkeypatch.setattr(intake, "_enqueue_source", AsyncMock())
    store = app.state.import_service.store
    group_id = app.state.settings.group_id(case_id)
    path = f"{_API}/cases/{case_id}"
    base = f"{path}/source-imports"
    manifest = _json(
        client.post(
            base,
            headers={"Idempotency-Key": "queued-import"},
            json={
                "name": "排队批次",
                "items": [
                    {
                        "id": "log",
                        "kind": "document",
                        "title": "材料",
                        "paths": ["log.txt"],
                    }
                ],
            },
        ),
        201,
    )
    item_path = f"{base}/{manifest['id']}/items/log"
    form = {"files": ("log.txt", "等待处理".encode(), "text/plain")}
    item = _json(client.put(f"{item_path}/files", files=form))
    source_id = item["source_id"]
    cancel = f"{path}/sources/{source_id}/cancel"
    publish = Mock(wraps=app.state.event_bus.publish)
    monkeypatch.setattr(app.state.event_bus, "publish", publish)

    result = _json(client.post(cancel))
    assert _json(client.post(cancel)) == result
    publish.assert_called_once_with(case_id, "graph.changed", result)
    assert _json(client.get(f"{path}/sources")) == []
    assert (
        client.portal.call(
            partial(store.list_chunks, group_id=group_id, source_id=source_id)
        )
        == []
    )
    [canceled] = _json(client.get(f"{base}/{manifest['id']}"))["items"]
    assert (canceled["status"], canceled["error"], canceled["source_id"]) == (
        "failed",
        "source_canceled",
        None,
    )
    for response in (
        client.post(f"{item_path}/retry"),
        client.put(f"{item_path}/files", files=form),
    ):
        assert _json(response, 409)["details"] == {"reason": "source_canceled"}

    started = _json(
        client.post(f"{path}/sources", json={"kind": "note", "text": "已领取"}), 202
    )["source_id"]
    client.portal.call(
        partial(
            store.execute_query_scoped,
            "MATCH (ch:IG_Chunk {group_id:$group_id,source_id:$source_id}) SET ch.claim_token='previous-attempt'",
            group_id=group_id,
            params={"source_id": started},
        )
    )
    denied = _json(client.post(f"{path}/sources/{started}/cancel"), 409)
    assert (denied["code"], denied["details"]) == (
        "invalid_state",
        {"reason": "source_started"},
    )
    assert _json(client.get(f"{_API}/sources/{started}"))["status"] == "queued"


@pytest.mark.neo4j
def test_f1_http_cancel_discards_saved_and_running_prefetch(
    auxiliary_case, monkeypatch
):
    client, app, case_id, scripted, _, (office, shipment, _, imported) = auxiliary_case
    intake = app.state.intake_service
    pipeline = intake._job._pipeline
    embedder = scripted.extractor._embedder
    monkeypatch.setattr(pipeline, "_embedder", embedder)
    monkeypatch.setitem(embedder.by_name, office, embedder.by_name["甲"])
    monkeypatch.setitem(embedder.by_name, shipment, embedder.by_name["乙"])
    monkeypatch.setattr(app.state.settings, "intake_prefetch_depth", 2)
    monkeypatch.setattr(
        "app.intake.sources.chunk_text",
        partial(chunk_text, target_tokens=12, overlap_tokens=0),
    )
    publishing, release, stored, extracting, interrupted = (
        asyncio.Event() for _ in range(5)
    )

    async def before_publish(_):
        publishing.set()
        await release.wait()

    extract = scripted.extractor.extract_raw

    async def extract_raw(**inputs):
        if inputs["chunk_index"] == 1:
            extracting.set()
            try:
                await asyncio.Future()
            finally:
                interrupted.set()
        return await extract(**inputs)

    save = scripted.store.save_chunk_replay_audit

    async def save_checkpoint(**inputs):
        result = await save(**inputs)
        if inputs["attempt_token"] is None:
            stored.set()
        return result

    async def wait_for(*events):
        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in events)), 10)

    ingest = AsyncMock(wraps=pipeline.ingest_chunk)
    monkeypatch.setattr(pipeline, "ingest_chunk", ingest)
    monkeypatch.setattr(pipeline, "_before_publish_hook", before_publish)
    monkeypatch.setattr(scripted.extractor, "extract_raw", extract_raw)
    monkeypatch.setattr(scripted.store, "save_chunk_replay_audit", save_checkpoint)

    path = f"{_API}/cases/{case_id}"
    first = _json(
        client.post(f"{path}/sources", json={"kind": "note", "text": office}), 202
    )
    client.portal.call(wait_for, publishing)
    base = f"{path}/source-imports"
    manifest = _json(
        client.post(
            base,
            headers={"Idempotency-Key": "prefetched-import"},
            json={
                "name": "排队批次",
                "items": [
                    {
                        "id": "log",
                        "kind": "document",
                        "title": "材料",
                        "paths": ["log.txt"],
                    }
                ],
            },
        ),
        201,
    )
    manifest_path = f"{base}/{manifest['id']}"
    item = _json(
        client.put(
            f"{manifest_path}/items/log/files",
            files={
                "files": ("log.txt", f"{shipment}\n\n{imported}".encode(), "text/plain")
            },
        )
    )
    source_id = item["source_id"]
    client.portal.call(wait_for, stored, extracting)
    assert _json(client.get(f"{_API}/sources/{source_id}"))["status"] == "queued"
    list_chunks = partial(
        app.state.import_service.store.list_chunks,
        group_id=app.state.settings.group_id(case_id),
        source_id=source_id,
    )
    saved, running = client.portal.call(list_chunks)
    assert saved["raw_extraction_json"] and "raw_extraction_json" not in running
    assert all(
        chunk["status"] == "pending" and not chunk.get("claim_token")
        for chunk in (saved, running)
    )

    cursor = client.portal.call(app.state.event_bus.latest_event_id, case_id)
    result = _json(client.post(f"{path}/sources/{source_id}/cancel"))
    assert not client.portal.call(intake._workers.contains, case_id, source_id)
    client.portal.call(wait_for, interrupted)
    assert client.portal.call(list_chunks) == []
    [canceled] = _json(client.get(manifest_path))["items"]
    assert (canceled["status"], canceled["error"], canceled["source_id"]) == (
        "failed",
        "source_canceled",
        None,
    )
    frames = client.portal.call(
        partial(
            _read_event_frames,
            app,
            f"{path}/events",
            lambda frame: "event: graph.changed" in frame,
            headers=((b"last-event-id", cursor.encode()),),
        )
    )
    assert json.loads(_event(frames[-1])["data"]) == result

    client.portal.call(release.set)
    client.portal.call(drain_case, intake, case_id)
    assert [call.kwargs["source_id"] for call in ingest.await_args_list] == [
        first["source_id"]
    ]
    [source] = _json(client.get(f"{path}/sources"))
    assert (source["id"], source["status"]) == (first["source_id"], "committed")


@pytest.mark.neo4j
@pytest.mark.parametrize("auto", [False, True])
def test_f1_reimport_metadata_idempotency_and_duplicate_scope(
    auxiliary_case, monkeypatch, auto
):
    client, app, case_id, *_ = auxiliary_case
    intake = app.state.intake_service
    monkeypatch.setattr(intake, "_enqueue_source", AsyncMock())
    store = app.state.import_service.store
    group_id = app.state.settings.group_id(case_id)
    path = f"{_API}/cases/{case_id}"
    original = _json(
        client.post(
            f"{path}/sources",
            json={
                "kind": "note",
                "text": "复用正文",
                "title": "原题",
                "reference_time_ts": 1234,
                "reliability_tier": 2,
                "speaker": "甲",
                "url": "https://example.test/",
                "notes": "保留备注",
            },
        ),
        202,
    )["source_id"]
    reimport = f"{path}/sources/{original}/reimport"
    assert _json(client.post(reimport, json={}), 409)["details"] == {
        "reason": "source_busy"
    }
    client.portal.call(
        partial(
            store.execute_query_scoped,
            """MATCH (s:IG_Source {group_id:$group_id,id:$source_id})
           SET s.status='committed', s.origin_key='pinned-origin-key' REMOVE s.lineage_id""",
            group_id=group_id,
            params={"source_id": original},
        )
    )
    edits = {"title": "修正标题", "speaker": None}
    if auto:
        edits |= {"reference_time_ts": None, "reliability_tier": None}
    headers = {"Idempotency-Key": "same-reimport"}
    result = _json(client.post(reimport, json=edits, headers=headers), 202)
    new_id = result["source_id"]
    assert (
        result == {"source_id": new_id, "replaces_source_id": original}
        and new_id != original
    )
    assert _json(client.post(reimport, json=edits, headers=headers), 202) == result
    assert _json(client.post(reimport, json=edits), 409)["details"] == {
        "existing_source_id": new_id
    }
    by_id = {
        source["id"]: source
        for source in _json(client.get(f"{path}/snapshot"))["sources"]
    }
    assert by_id[original]["title"] == "原题" and by_id[original]["speaker"] == "甲"
    replacement = by_id[new_id]
    assert (replacement["title"], replacement["replaces_source_id"]) == (
        "修正标题",
        original,
    )
    assert (replacement["url"], replacement["notes"]) == (
        "https://example.test/",
        "保留备注",
    )
    assert "speaker" not in replacement and "lineage_id" not in replacement
    if auto:
        assert (
            replacement["reference_time_origin"]
            == replacement["tier_origin"]
            == "pending"
        )
    else:
        assert (replacement["reference_time_ts"], replacement["reliability_tier"]) == (
            1234,
            2,
        )
        assert (
            replacement["reference_time_origin"]
            == replacement["tier_origin"]
            == "manual"
        )
    recorded = client.portal.call(
        partial(store.get_source, group_id=group_id, source_id=new_id)
    )
    assert (
        recorded["origin_key"] == "pinned-origin-key"
        and recorded["lineage_id"] == original
    )

    intake._file_store.remove_source_files(case_id, original)
    assert _json(client.post(reimport, json={}), 409)["details"] == {
        "reason": "source_content_unavailable"
    }
    assert _json(client.post(reimport, json=edits, headers=headers), 202) == result


@pytest.mark.neo4j
def test_f1_persists_document_warnings_and_encoding_and_reimports_raw_bytes(
    auxiliary_case, monkeypatch
):
    client, app, case_id, *_ = auxiliary_case
    intake = app.state.intake_service
    monkeypatch.setattr(intake, "_enqueue_source", AsyncMock())
    store = app.state.import_service.store
    group_id = app.state.settings.group_id(case_id)
    path = f"{_API}/cases/{case_id}"
    output = BytesIO()
    doc = Canvas(output)
    doc.drawString(72, 720, "Text page")
    doc.showPage()
    doc.drawImage(ImageReader(Image.new("RGB", (1, 1), "white")), 0, 0, 50, 50)
    doc.save()
    raw_pdf = output.getvalue()
    pdf = _json(
        client.post(
            f"{path}/sources", files={"file": ("mixed.pdf", raw_pdf, "application/pdf")}
        ),
        202,
    )["source_id"]
    raw_txt = "中文记录".encode("gb18030")
    txt = _json(
        client.post(
            f"{path}/sources", files={"file": ("record.txt", raw_txt, "text/plain")}
        ),
        202,
    )["source_id"]
    warnings = [{"reason": "pdf_image_only_pages", "pages": [2]}]
    assert _json(client.get(f"{_API}/sources/{pdf}"))["warnings"] == warnings
    sources = {
        row["id"]: row for row in _json(client.get(f"{path}/snapshot"))["sources"]
    }
    assert sources[pdf]["warnings"] == warnings
    assert "warnings" not in sources[txt] and "text_encoding" not in sources[txt]
    assert (
        client.portal.call(partial(store.get_source, group_id=group_id, source_id=txt))[
            "text_encoding"
        ]
        == "gb18030"
    )
    client.portal.call(
        partial(
            store.execute_query_scoped,
            "MATCH (s:IG_Source {group_id:$group_id,id:$id}) SET s.status='committed'",
            group_id=group_id,
            params={"id": pdf},
        )
    )
    new_id = _json(client.post(f"{path}/sources/{pdf}/reimport", json={}), 202)[
        "source_id"
    ]
    assert intake._file_store.read_raw_document(case_id, new_id) == (raw_pdf, ".pdf")
    assert _json(client.get(f"{_API}/sources/{new_id}"))["warnings"] == warnings


def test_f1_reimport_and_cancel_are_read_only_in_fixture_mode(tmp_path):
    with TestClient(
        create_v2_app(Settings(app_mode="fixture"), fixtures_dir=tmp_path),
        base_url="http://127.0.0.1",
    ) as client:
        for action in ("reimport", "cancel"):
            assert (
                _json(client.post(f"{_SAMPLE}/sources/source/{action}", json={}), 501)[
                    "code"
                ]
                == "fixture_read_only"
            )


def test_f1_preview_passes_retention_to_the_store(offline_live_case):
    client, _, path, store, _ = offline_live_case
    plan = {
        "version": 2,
        "can_delete": True,
        "blocked_reason": None,
        "deleted_relation_ids": [],
        "retained_relation_ids": ["relation"],
        "retainable_relation_ids": ["relation"],
        "deleted_entity_ids": [],
        "affected_review_ids": [],
        "affected_merge_ids": [],
    }
    store.preview_source_deletion = AsyncMock(return_value=plan)
    assert (
        _json(
            client.post(
                f"{path}/sources/source/delete-preview",
                json={
                    "retain_relation_ids": ["relation"],
                },
            )
        )
        == plan
    )
    assert store.preview_source_deletion.await_args.kwargs["retain_relation_ids"] == [
        "relation"
    ]


@pytest.mark.neo4j
@pytest.mark.parametrize("first", ["writer", "recovery"])
def test_f1_image_confirmation_and_startup_sweep_share_case_exclusion(
    auxiliary_case, monkeypatch, first
):
    client, app, case_id, *_ = auxiliary_case
    writer = app.state.intake_service
    writer_store = app.state.import_service.store
    settings = app.state.settings
    group = settings.group_id(case_id)
    writer_files = writer._file_store
    png = _make_png_bytes()
    draft_id = _json(
        client.post(
            f"{_API}/cases/{case_id}/image-drafts",
            files={"files": ("record.png", png, "image/png")},
        ),
        202,
    )["draft_id"]
    client.portal.call(writer.wait_for_draft, draft_id)
    draft = _json(client.get(f"{_API}/image-drafts/{draft_id}"))
    orphan = writer_files.save_normalized_text(
        case_id, "src-img-111111111111", "孤立准备文件"
    )
    other_case = writer_files.save_normalized_text(
        "other-case", orphan.parent.name, "另案文件"
    )
    legacy = writer_files.save_normalized_text(case_id, "src-legacy", "旧版信源")

    async def interleave():
        recovery_store = Neo4jStore.from_settings(settings)
        recovering = IntakeService(
            settings=settings,
            store=recovery_store,
            pipeline=None,
            file_store=LocalFileStore(writer_files.root_dir),
        )
        assert writer._drafts._cases.lock(
            case_id
        ) is not recovering._drafts._cases.lock(case_id)
        monkeypatch.setattr(recovering._workers, "release", Mock())
        monkeypatch.setattr(writer, "_enqueue_source", AsyncMock())
        await recovering.start()
        writer_has_file, writer_attempted, writer_done = (
            asyncio.Event() for _ in range(3)
        )
        recovery_attempted, release = asyncio.Event(), asyncio.Event()
        writer_transaction = writer_store.case_transaction
        recovery_transaction = recovery_store.case_transaction
        list_sources = recovery_store.list_sources
        audit = writer_store.upsert_decision

        @asynccontextmanager
        async def begin_write(**scope):
            writer_attempted.set()
            async with writer_transaction(**scope) as tx:
                yield tx

        @asynccontextmanager
        async def begin_recovery(**scope):
            if first == "writer":
                recovery_attempted.set()
            async with recovery_transaction(**scope) as tx:
                yield tx

        async def audited(**fields):
            if first == "writer":
                writer_has_file.set()
                await release.wait()
            return await audit(**fields)

        async def list_for_recovery(**scope):
            sources = await list_sources(**scope)
            recovery_attempted.set()
            await (writer_done if first == "writer" else release).wait()
            return sources

        async def confirm():
            try:
                return await writer.confirm_image_draft(
                    case_id,
                    draft_id,
                    ConfirmImageDraftRequest(title="现场记录", skip_review=True),
                )
            finally:
                writer_done.set()

        monkeypatch.setattr(writer_store, "case_transaction", begin_write)
        monkeypatch.setattr(writer_store, "upsert_decision", audited)
        monkeypatch.setattr(recovery_store, "case_transaction", begin_recovery)
        monkeypatch.setattr(recovery_store, "list_sources", list_for_recovery)
        pending = []
        try:
            async with asyncio.timeout(5):
                if first == "writer":
                    pending.append(write := asyncio.create_task(confirm()))
                    await writer_has_file.wait()
                    pending.append(
                        restore := asyncio.create_task(
                            recovering.startup_recovery.restore([case_id])
                        )
                    )
                    await recovery_attempted.wait()
                else:
                    pending.append(
                        restore := asyncio.create_task(
                            recovering.startup_recovery.restore([case_id])
                        )
                    )
                    await recovery_attempted.wait()
                    pending.append(write := asyncio.create_task(confirm()))
                    await writer_attempted.wait()
                release.set()
                receipt = await write
                await restore
            return await writer_store.get_source(
                group_id=group, source_id=receipt.source_id
            )
        finally:
            for task in pending:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            await recovering.stop()
            await recovery_store.close()

    source = client.portal.call(interleave)
    assert Path(source["normalized_text_path"]).is_file()
    assert (
        writer_files.read_normalized_text(case_id, source["id"])
        == draft["machine_text"]
    )
    assert not orphan.exists() and other_case.is_file() and legacy.is_file()
    image_id = draft["images"][0]["image_id"]
    assert writer_files.read_image(case_id, image_id)[0] == png


@pytest.mark.neo4j
def test_f1_image_confirmation_does_not_recreate_a_deleted_case_directory(
    auxiliary_case, monkeypatch
):
    client, app, case_id, *_ = auxiliary_case
    intake = app.state.intake_service
    files = intake._file_store
    writer_store = app.state.import_service.store
    draft_id = _json(
        client.post(
            f"{_API}/cases/{case_id}/image-drafts",
            files={"files": ("record.png", _make_png_bytes(), "image/png")},
        ),
        202,
    )["draft_id"]
    client.portal.call(intake.wait_for_draft, draft_id)

    async def delete_while_preparing():
        settings = app.state.settings
        store = Neo4jStore.from_settings(settings)
        deleter = CaseDirectoryService(store, settings, files.root_dir)
        preparing, deleted = asyncio.Event(), asyncio.Event()
        get_brief = writer_store.get_latest_brief

        async def prepare(**scope):
            brief = await get_brief(**scope)
            preparing.set()
            await deleted.wait()
            return brief

        monkeypatch.setattr(writer_store, "get_latest_brief", prepare)
        try:
            async with asyncio.TaskGroup() as tasks, asyncio.timeout(5):

                async def confirm():
                    with pytest.raises(AppError) as error:
                        await intake.confirm_image_draft(
                            case_id,
                            draft_id,
                            ConfirmImageDraftRequest(
                                title="现场记录", skip_review=True
                            ),
                        )
                    assert error.value.code == "not_found"

                tasks.create_task(confirm())
                await preparing.wait()
                await deleter.delete_case(
                    case_id,
                    None,
                    CaseEventBus(),
                    Mock(cancel_case=AsyncMock()),
                )
                deleted.set()
        finally:
            await store.close()

    client.portal.call(delete_while_preparing)
    assert not (files.root_dir / case_id).exists()


@pytest.mark.neo4j
def test_f1_image_confirmation_crash_leaves_an_orphan_that_startup_removes(
    auxiliary_case,
):
    client, app, case_id, *_ = auxiliary_case
    intake = app.state.intake_service
    files = intake._file_store
    png = _make_png_bytes()
    draft_id = _json(
        client.post(
            f"{_API}/cases/{case_id}/image-drafts",
            files={"files": ("record.png", png, "image/png")},
        ),
        202,
    )["draft_id"]
    client.portal.call(intake.wait_for_draft, draft_id)
    draft_url = f"{_API}/image-drafts/{draft_id}"
    draft = _json(client.get(draft_url))
    crash = subprocess.run(
        [
            sys.executable,
            "-c",
            """
import asyncio
import os
import sys
from pathlib import Path
from app.config import get_settings
from app.intake.files import LocalFileStore
from app.intake.service import IntakeService
from app.neo4j_store import Neo4jStore
from app.v2_schemas import ConfirmImageDraftRequest

namespace, case_id, draft_id, root = sys.argv[1:]

async def main():
    settings = get_settings().model_copy(update={"case_namespace": namespace})
    store = Neo4jStore.from_settings(settings)

    async def crash_before_audit(**fields):
        os._exit(73)

    store.upsert_decision = crash_before_audit
    intake = IntakeService(
        settings=settings, store=store, pipeline=None, file_store=LocalFileStore(Path(root))
    )
    await intake.confirm_image_draft(
        case_id, draft_id, ConfirmImageDraftRequest(title="现场记录", skip_review=True)
    )

asyncio.run(main())
""",
            app.state.settings.namespace,
            case_id,
            draft_id,
            str(files.root_dir),
        ],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert crash.returncode == 73, crash.stderr
    [orphan] = list(
        (files.root_dir / case_id / "sources").glob("src-img-*/normalized.txt")
    )
    assert orphan.read_text() == draft["machine_text"]
    assert _json(client.get(draft_url)) == draft
    assert client.portal.call(intake.startup_recovery.restore, [case_id]) == []
    assert not orphan.parent.exists()
    assert _json(client.get(draft_url)) == draft
    assert files.read_image(case_id, draft["images"][0]["image_id"])[0] == png


@pytest.mark.neo4j
@pytest.mark.parametrize("key", [None, "draft-confirm"])
@pytest.mark.parametrize("failed_write", ["upsert_decision", "link_image_draft"])
def test_f1_draft_confirmation_rolls_back_all_records(
    auxiliary_case, monkeypatch, key, failed_write
):
    client, app, case_id, *_ = auxiliary_case
    intake = app.state.intake_service
    store = app.state.import_service.store
    group = app.state.settings.group_id(case_id)
    enqueue = AsyncMock()
    publish = AsyncMock()
    monkeypatch.setattr(intake, "_enqueue_source", enqueue)
    monkeypatch.setattr(intake._events, "source_progress", publish)
    draft_id = _json(
        client.post(
            f"{_API}/cases/{case_id}/image-drafts",
            files={"files": ("record.png", _make_png_bytes(), "image/png")},
        ),
        202,
    )["draft_id"]
    client.portal.call(intake.wait_for_draft, draft_id)
    draft_path = f"{_API}/image-drafts/{draft_id}"
    draft = _json(client.get(draft_path))
    body = {
        "title": "现场图片",
        "skip_review": True,
        "expected_review_version": draft["review_version"],
    }
    headers = {"Idempotency-Key": key} if key else {}
    write = getattr(store, failed_write)

    async def interrupt(*args, **fields):
        assert current_case_transaction(group) is not None
        await write(*args, **fields)
        raise RuntimeError("interrupt confirmation before commit")

    with monkeypatch.context() as fault:
        fault.setattr(store, failed_write, interrupt)
        with pytest.raises(RuntimeError, match="interrupt confirmation"):
            client.post(f"{draft_path}/confirm", json=body, headers=headers)
    assert client.portal.call(partial(store.list_sources, group_id=group)) == []
    assert (
        client.portal.call(
            partial(
                store.execute_query_scoped,
                "MATCH (n:IG_Chunk {group_id:$group_id}) RETURN n.id",
                group_id=group,
            )
        )
        == []
    )
    assert (
        client.portal.call(
            partial(store.list_decisions, group_id=group, object_id=draft_id)
        )
        == []
    )
    assert _json(client.get(draft_path)) == draft
    assert not list(
        (intake._file_store._safe_case_dir(case_id) / "sources").glob("src-img-*")
    )
    enqueue.assert_not_awaited()
    publish.assert_not_awaited()

    receipt = _json(
        client.post(f"{draft_path}/confirm", json=body, headers=headers), 202
    )
    assert (
        _json(client.post(f"{draft_path}/confirm", json=body, headers=headers), 202)
        == receipt
    )
    source_id = receipt["source_id"]
    assert _json(client.get(draft_path))["confirmed_source_id"] == source_id
    [source] = client.portal.call(partial(store.list_sources, group_id=group))
    assert (source["id"], source["transcription_origin"]) == (source_id, "machine")
    [chunk] = client.portal.call(
        partial(store.list_chunks, group_id=group, source_id=source_id)
    )
    assert chunk["source_id"] == source_id
    [decision] = client.portal.call(
        partial(store.list_decisions, group_id=group, object_id=draft_id)
    )
    assert decision["actor"] == "analyst"
    assert decision["after"]["confirmed_source_id"] == source_id


@pytest.mark.neo4j
@pytest.mark.parametrize("key", [None, "lost-image-ack"])
def test_f1_draft_confirmation_reconciles_commit_and_replays(
    auxiliary_case, monkeypatch, key
):
    client, app, case_id, *_ = auxiliary_case
    intake = app.state.intake_service
    store = app.state.import_service.store
    group = app.state.settings.group_id(case_id)
    files = intake._file_store
    png = _make_png_bytes()

    def upload():
        draft_id = _json(
            client.post(
                f"{_API}/cases/{case_id}/image-drafts",
                files={"files": ("record.png", png, "image/png")},
            ),
            202,
        )["draft_id"]
        client.portal.call(intake.wait_for_draft, draft_id)
        return draft_id

    draft_id = upload()
    request = ConfirmImageDraftRequest(title="现场记录", skip_review=True)
    prepared = files.save_normalized_text
    publish = AsyncMock()
    transaction = store.case_transaction
    drop_ack = True
    waiting = asyncio.Barrier(2)
    participants = 0

    def prepare(*args, **kwargs):
        assert current_case_transaction(group) is not None
        return prepared(*args, **kwargs)

    @asynccontextmanager
    async def lose_commit_ack(**kwargs):
        nonlocal drop_ack, participants
        if participants < 2:
            participants += 1
            await asyncio.wait_for(waiting.wait(), timeout=5)
        async with transaction(**kwargs) as tx:
            yield tx
        if drop_ack:
            drop_ack = False
            raise OSError("confirmation commit acknowledged to database only")

    async def enqueue(_, source_id):
        assert current_case_transaction(group) is None
        source = await store.get_source(group_id=group, source_id=source_id)
        linked = await store.get_image_draft(
            group_id=group, draft_id=source["draft_id"]
        )
        assert linked["confirmed_source_id"] == source_id
        assert await store.list_chunks(group_id=group, source_id=source_id)
        if source["transcription_origin"] == "machine":
            assert await store.list_decisions(
                group_id=group, object_id=source["draft_id"]
            )
        assert files.read_normalized_text(case_id, source_id)

    async def concurrently_confirm():
        other = IntakeService(
            settings=app.state.settings,
            store=store,
            file_store=files,
            pipeline=None,
        )
        monkeypatch.setattr(other._events, "source_progress", publish)
        monkeypatch.setattr(other, "_enqueue_source", enqueue)
        return await asyncio.gather(
            *(
                service.confirm_image_draft(
                    case_id, draft_id, request, idempotency_key=key
                )
                for service in (intake, other)
            )
        )

    monkeypatch.setattr(files, "save_normalized_text", prepare)
    monkeypatch.setattr(intake._events, "source_progress", publish)
    monkeypatch.setattr(intake, "_enqueue_source", enqueue)
    monkeypatch.setattr(store, "case_transaction", lose_commit_ack)
    first, second = client.portal.call(concurrently_confirm)
    assert first == second and not drop_ack
    publish.assert_awaited_once()
    [source] = client.portal.call(partial(store.list_sources, group_id=group))
    assert source["id"] == first.source_id
    assert Path(source["normalized_text_path"]).is_file()
    [decision] = client.portal.call(
        partial(store.list_decisions, group_id=group, object_id=draft_id)
    )
    assert decision["actor"] == "analyst"

    if key:
        another_id = upload()
        another = f"{_API}/image-drafts/{another_id}"
        replay = _json(
            client.post(
                f"{another}/confirm",
                json=request.model_dump(exclude_none=True),
                headers={"Idempotency-Key": key},
            ),
            202,
        )
        assert replay["source_id"] == first.source_id
        assert not _json(client.get(another)).get("confirmed_source_id")
        edited = _json(client.put(another, json={"reviewed_text": "不同的现场记录"}))
        reviewed = {
            "title": "另一张图片",
            "expected_review_version": edited["review_version"],
        }
        different = _json(
            client.post(
                f"{another}/confirm",
                json=reviewed,
                headers={"Idempotency-Key": "other-key"},
            ),
            202,
        )
        assert different["source_id"] != first.source_id
        _json(
            client.post(
                f"{another}/confirm", json=reviewed, headers={"Idempotency-Key": key}
            ),
            409,
        )
        assert (
            _json(client.get(another))["confirmed_source_id"] == different["source_id"]
        )
        assert (
            client.portal.call(
                partial(store.list_decisions, group_id=group, object_id=another_id)
            )
            == []
        )


@pytest.mark.neo4j
def test_f1_reimport_reviewed_image_keeps_confirmed_text_and_shared_image(
    auxiliary_case, monkeypatch
):
    client, app, case_id, *_ = auxiliary_case
    intake = app.state.intake_service
    monkeypatch.setattr(intake, "_enqueue_source", AsyncMock())
    store = app.state.import_service.store
    group_id = app.state.settings.group_id(case_id)
    path = f"{_API}/cases/{case_id}"
    png = _make_png_bytes()
    draft = _json(
        client.post(
            f"{path}/image-drafts", files={"files": ("record.png", png, "image/png")}
        ),
        202,
    )
    draft_id = draft["draft_id"]
    client.portal.call(intake.wait_for_draft, draft_id)
    draft_path = f"{_API}/image-drafts/{draft_id}"
    draft = _json(client.get(draft_path))
    assert draft["machine_text"] == _format_draft_text(draft["images"])
    reviewed = _json(
        client.put(
            draft_path,
            json={
                "reviewed_text": "已经确认的复核正文",
                "expected_review_version": draft["review_version"],
            },
        )
    )
    original_id = _json(
        client.post(
            f"{draft_path}/confirm",
            json={
                "title": "图片信源",
                "expected_review_version": reviewed["review_version"],
            },
        ),
        202,
    )["source_id"]
    client.portal.call(
        partial(
            store.execute_query_scoped,
            "MATCH (s:IG_Source {group_id:$group_id,id:$id}) SET s.status='committed'",
            group_id=group_id,
            params={"id": original_id},
        )
    )
    original = f"{path}/sources/{original_id}"
    replacement_id = _json(client.post(f"{original}/reimport", json={}), 202)[
        "source_id"
    ]
    preview = _json(client.post(f"{original}/delete-preview"))
    _json(client.delete(f"{original}?expected_version={preview['version']}"))
    assert (
        intake._file_store.read_normalized_text(case_id, replacement_id)
        == "已经确认的复核正文"
    )
    replacement = _json(client.get(f"{_API}/sources/{replacement_id}"))
    [image_id] = replacement["image_ids"]
    assert client.get(f"{path}/images/{image_id}").content == png


@pytest.mark.neo4j
@pytest.mark.parametrize("mode", ["failed", "partial", "missing_original"])
def test_f1_retries_only_failed_pages_of_standalone_draft(
    auxiliary_case, monkeypatch, mode
):
    client, app, case_id, _, provider, _ = auxiliary_case
    intake = app.state.intake_service
    store = app.state.import_service.store
    group = app.state.settings.group_id(case_id)
    png = _make_png_bytes()
    partial_result = mode != "failed"
    calls = []
    started, release = asyncio.Event(), asyncio.Event()

    async def transcribe(inputs, prompt, *, thinking_level="off"):
        assert thinking_level == "off"
        calls.append([image_id for image_id, _, _ in inputs])
        if len(calls) == 1:
            images = (
                [{"image_id": calls[0][0], "original_text": "保留的识别结果"}]
                if partial_result
                else []
            )
        else:
            started.set()
            await release.wait()
            images = [
                {"image_id": image_id, "original_text": "补充识别"}
                for image_id in calls[-1]
            ]
        return {"images": images}

    provider.transcribe_images.side_effect = transcribe
    path = f"{_API}/cases/{case_id}/image-drafts"
    draft_id = _json(
        client.post(
            path,
            files=[
                ("files", ("first.png", png, "image/png")),
                ("files", ("second.png", png, "image/png")),
            ]
            + (
                [("files", ("missing.png", png, "image/png"))]
                if mode == "missing_original"
                else []
            ),
        ),
        202,
    )["draft_id"]
    client.portal.call(intake.wait_for_draft, draft_id)
    draft_path = f"{_API}/image-drafts/{draft_id}"
    before = _json(client.put(draft_path, json={"reviewed_text": "人工保留文本"}))
    assert before["status"] == ("awaiting_review" if partial_result else "failed")
    retry = f"{path}/{draft_id}/retry"
    with monkeypatch.context() as expired:
        expired.setattr(
            intake._drafts, "_now_ms_fn", lambda: before["expires_at_ts"] + 1
        )
        assert _json(client.post(retry), 409)["details"]["reason"] == "draft_expired"
    assert _json(client.post(f"{path}/unknown-draft/retry"), 404)["code"] == "not_found"
    if mode == "missing_original":
        intake._file_store.remove_image_files(case_id, before["images"][-1]["image_id"])

    async def concurrent_retry():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as http:
            async with asyncio.TaskGroup() as tasks, asyncio.timeout(5):
                first = tasks.create_task(http.post(retry))
                pending_start = tasks.create_task(started.wait())
                done, _ = await asyncio.wait(
                    {first, pending_start}, return_when=asyncio.FIRST_COMPLETED
                )
                assert pending_start in done, first.result().text
                second = await http.post(retry)
                assert second.status_code == 409
                pending = (await http.get(draft_path)).json()
                assert pending["status"] == "transcribing"
                stale = await http.put(
                    draft_path,
                    json={
                        "reviewed_text": "陈旧文本",
                        "expected_review_version": before["review_version"],
                    },
                )
                assert stale.status_code == 409
                assert stale.json()["details"]["reason"] == "image_draft_changed"
                saved = await http.put(
                    draft_path,
                    json={
                        "reviewed_text": "识别期间保存的文本",
                        "expected_review_version": pending["review_version"],
                    },
                )
                assert saved.status_code == 200
                blocked = await http.post(
                    f"{draft_path}/confirm",
                    json={"title": "不能提前确认", "skip_review": True},
                )
                assert blocked.status_code == 409
                release.set()
            return first.result()

    monkeypatch.setattr(intake, "_enqueue_source", AsyncMock())
    updated = _json(client.portal.call(concurrent_retry))
    assert updated == _json(client.get(draft_path))
    assert updated["status"] == "awaiting_review"
    assert updated["reviewed_text"] == "识别期间保存的文本"
    assert calls == [calls[0], calls[0][1:2] if partial_result else calls[0]]
    if partial_result:
        assert updated["images"][0] == before["images"][0]
    if mode == "missing_original":
        assert updated["images"][-1]["error"] == "source_content_unavailable"
    assert _json(client.post(retry)) == updated
    assert len(calls) == 2
    assert client.portal.call(partial(store.list_sources, group_id=group)) == []
    _json(client.post(f"{draft_path}/confirm", json={"title": "正式确认"}), 202)
    assert _json(client.post(retry), 409)["code"] == "invalid_state"


@pytest.mark.neo4j
@pytest.mark.parametrize("automatic_import_time", [False, True])
def test_sources_resume_drafts_and_import_receipts(
    auxiliary_case, automatic_import_time
):
    client, app, case_id, scripted, provider, texts = auxiliary_case
    office, shipment, image, imported = texts
    path = f"{_API}/cases/{case_id}"

    def drain():
        client.portal.call(drain_case, app.state.intake_service, case_id)

    submit = {
        "kind": "note",
        "title": "钥匙记录",
        "text": office,
        "reference_time_ts": 1000,
    }
    headers = {"Idempotency-Key": "first-source"}
    source_id = _json(
        client.post(f"{path}/sources", json=submit, headers=headers), 202
    )["source_id"]
    drain()
    source_url = f"{_API}/sources/{source_id}"
    initial = _json(client.get(source_url))
    assert initial["status"] == "failed" and initial["reliability_tier"] == 3
    assert initial["tier_origin"] == "automatic"
    assert (
        initial["reference_time_ts"] == 1000
        and initial["reference_time_origin"] == "manual"
    )
    assert _json(client.post(f"{path}/sources", json=submit, headers=headers), 202) == {
        "source_id": source_id
    }
    assert _json(client.post(f"{source_url}/resume"), 202) == {"source_id": source_id}
    drain()
    assert _json(client.get(source_url))["status"] == "committed"
    assert scripted.extract.await_count == 1
    provider.classify_json.assert_awaited_once()
    assert _json(client.get(f"{path}/snapshot"))["relations"][0]["statement"] == office
    assert _json(client.post(f"{path}/sources", json=submit), 409)["details"] == {
        "existing_source_id": source_id
    }

    upload = _json(
        client.post(
            f"{path}/sources",
            data={
                "reference_time_ts": "2000",
                "reliability_tier": "1",
                "title": "交接单",
            },
            files={"file": ("shipment.txt", shipment.encode(), "text/plain")},
        ),
        202,
    )
    drain()
    document = _json(client.get(f"{_API}/sources/{upload['source_id']}"))
    assert document["status"] == "committed" and document["reliability_tier"] == 1
    assert document["kind"] == "document"

    png = _make_png_bytes()
    draft_id = _json(
        client.post(
            f"{path}/image-drafts", files={"files": ("receipt.png", png, "image/png")}
        ),
        202,
    )["draft_id"]
    client.portal.call(app.state.intake_service.wait_for_draft, draft_id)
    draft_path = f"{_API}/image-drafts/{draft_id}"
    draft = _json(client.get(draft_path))
    assert draft["status"] == "awaiting_review"
    assert _json(client.get(f"{path}/image-drafts")) == [draft]
    image_path = f"{path}/images/{draft['images'][0]['image_id']}"
    assert client.get(image_path).content == png
    edited = _json(
        client.put(
            draft_path,
            json={
                "reviewed_text": image,
                "expected_review_version": draft["review_version"],
            },
        )
    )
    confirmation = {
        "title": "图片记录",
        "reference_time_ts": 3000,
        "reliability_tier": 2,
    }
    assert (
        _json(
            client.post(
                f"{draft_path}/confirm",
                json=confirmation
                | {"expected_review_version": draft["review_version"]},
            ),
            409,
        )["details"]["reason"]
        == "image_draft_changed"
    )
    confirmed = _json(
        client.post(
            f"{draft_path}/confirm",
            json=confirmation | {"expected_review_version": edited["review_version"]},
        ),
        202,
    )
    drain()
    assert (
        _json(client.get(draft_path))["confirmed_source_id"] == confirmed["source_id"]
    )

    item_id = str(uuid4())
    import_path = f"{path}/source-imports"
    exif = "2024-06-01T00:00Z"
    document_time = (
        {"exif_capture_time": exif}
        if automatic_import_time
        else {"reference_time_ts": 4000}
    )
    manifest = _json(
        client.post(
            import_path,
            headers={"Idempotency-Key": "manifest"},
            json={
                "name": "批次",
                "items": [
                    {
                        "id": item_id,
                        "kind": "document",
                        "paths": ["batch/log.txt"],
                        "title": "入库清单",
                        **document_time,
                        "reliability_tier": 1,
                    }
                ],
            },
        ),
        201,
    )
    assert _json(client.get(import_path)) == [manifest]
    assert manifest["items"][0]["status"] == "awaiting_upload"
    assert manifest["items"][0]["reference_time_ts"] == document_time.get(
        "reference_time_ts"
    )
    assert manifest["items"][0]["exif_capture_time"] == document_time.get(
        "exif_capture_time"
    )
    item_url = f"{import_path}/{manifest['id']}/items/{item_id}"
    form = {"files": ("log.txt", imported.encode(), "text/plain")}
    item = _json(client.put(f"{item_url}/files", files=form))
    assert item["id"] == item_id and item["reliability_tier"] == 1 and item["source_id"]
    drain()
    committed = _json(client.get(f"{import_path}/{manifest['id']}"))["items"][0]
    assert committed["status"] == "committed"
    assert _json(client.put(f"{item_url}/files", files=form)) == committed
    assert _json(client.post(f"{item_url}/retry")) == committed
    source = _json(client.get(f"{_API}/sources/{item['source_id']}"))
    assert (source["reference_time_ts"], source["reference_time_origin"]) == (
        (1717200000000, "automatic") if automatic_import_time else (4000, "manual")
    )
    assert len(_json(client.get(f"{path}/sources"))) == 4
    assert _json(client.get(f"{path}/snapshot"))["version"] == 4

    image_manifest = _json(
        client.post(
            import_path,
            headers={"Idempotency-Key": "images"},
            json={
                "name": "图片批次",
                "items": [
                    {
                        "id": "scan-1",
                        "kind": "image",
                        "paths": ["scan.png"],
                        "review": False,
                        "title": "扫描记录",
                        **(
                            {"exif_capture_time": exif}
                            if automatic_import_time
                            else {"reference_time_ts": 5000}
                        ),
                        "reliability_tier": 1,
                    }
                ],
            },
        ),
        201,
    )
    image_item = f"{import_path}/{image_manifest['id']}/items/scan-1"
    transcribe = provider.transcribe_images.side_effect
    provider.transcribe_images.side_effect = lambda *_: {"images": []}
    receipt = _json(
        client.put(
            f"{image_item}/files", files={"files": ("scan.png", png, "image/png")}
        )
    )
    client.portal.call(app.state.intake_service.wait_for_draft, receipt["draft_id"])
    image_receipt = f"{import_path}/{image_manifest['id']}"
    [failed_image] = _json(client.get(image_receipt))["items"]
    assert failed_image["status"] == "failed"
    standalone_retry = f"{path}/image-drafts/{receipt['draft_id']}/retry"
    assert _json(client.post(standalone_retry), 409)["details"] == {
        "import_id": image_manifest["id"],
        "item_id": "scan-1",
    }
    assert _json(client.get(image_receipt))["items"] == [failed_image]
    provider.transcribe_images.side_effect = transcribe
    retried = _json(client.post(f"{image_item}/retry"))
    assert retried["source_id"]
    drain()
    [automatically_confirmed] = _json(
        client.get(f"{import_path}/{image_manifest['id']}")
    )["items"]
    assert automatically_confirmed["status"] == "committed"
    assert _json(client.post(f"{image_item}/retry")) == automatically_confirmed
    source = _json(client.get(f"{_API}/sources/{automatically_confirmed['source_id']}"))
    assert source["kind"] == "image" and source["reliability_tier"] == 1
    assert (source["reference_time_ts"], source["reference_time_origin"]) == (
        (1717200000000, "automatic") if automatic_import_time else (5000, "manual")
    )

    duplicate_manifest = _json(
        client.post(
            import_path,
            headers={"Idempotency-Key": "reviewed-copy"},
            json={
                "name": "重复图片",
                "items": [
                    {
                        "id": "copy",
                        "kind": "image",
                        "paths": ["copy.png"],
                        "title": "扫描记录副本",
                        "review": True,
                    }
                ],
            },
        ),
        201,
    )
    duplicate_path = f"{import_path}/{duplicate_manifest['id']}"
    duplicate = _json(
        client.put(
            f"{duplicate_path}/items/copy/files",
            files={"files": ("copy.png", png, "image/png")},
        )
    )
    client.portal.call(app.state.intake_service.wait_for_draft, duplicate["draft_id"])
    confirm_url = f"{_API}/image-drafts/{duplicate['draft_id']}/confirm"
    stale = _json(
        client.post(
            confirm_url,
            json={
                "title": "扫描记录副本",
                "skip_review": True,
                "expected_review_version": "old",
            },
        ),
        409,
    )
    assert stale["details"]["reason"] == "image_draft_changed"
    assert _json(client.get(duplicate_path))["items"][0]["status"] == "awaiting_review"
    duplicate_source = _json(
        client.post(
            confirm_url,
            json={
                "title": "扫描记录副本",
                "skip_review": True,
            },
        ),
        409,
    )
    assert duplicate_source["details"]["existing_source_id"] == source["id"]
    assert _json(client.get(duplicate_path))["items"][0]["status"] == "duplicate"

    document_id = upload["source_id"]
    files = app.state.directory.file_store.root_dir / case_id / "sources" / document_id
    assert files.is_dir()
    deletion = f"{path}/sources/{document_id}"
    preview = _json(client.post(f"{deletion}/delete-preview"))
    assert preview["can_delete"]
    delete_path = f"{deletion}?expected_version={preview['version']}"
    removed = _json(client.delete(delete_path))
    assert _json(client.delete(delete_path)) == removed
    assert not files.exists()
    assert (
        _json(client.get(f"{_API}/sources/{document_id}"), 404)["code"] == "not_found"
    )


@pytest.mark.neo4j
def test_optional_upload_and_manual_relation_assistance_over_http(auxiliary_case):
    client, app, case_id, _, provider, (_, shipment, _, _) = auxiliary_case
    path = f"{_API}/cases/{case_id}"
    with patch.object(
        app.state.intake_service, "_enqueue_source", new_callable=AsyncMock
    ):
        uploaded = _json(
            client.post(
                f"{path}/sources",
                files={"file": ("2024-06-01.txt", shipment.encode(), "text/plain")},
            ),
            202,
        )
    pending = _json(client.get(f"{_API}/sources/{uploaded['source_id']}"))
    assert (
        pending["reference_time_origin"] == "pending"
        and pending["title"] == "2024-06-01"
    )

    a_id, b_id = (f"{case_id}-{name}" for name in "AB")
    for entity, name in ((a_id, "甲"), (b_id, "乙")):
        version = _json(
            client.put(
                f"{path}/manual-entities/{entity}",
                json={"name": name, "type": "Person"},
            )
        )["version"]

    async def suggest(messages, **kwargs):
        assert not app.state.case_locks[case_id].locked()
        assert kwargs["model"] == app.state.settings.llm_small_model
        assert json.loads(messages[-1]["content"])["from_entity"] == "甲"
        return {
            "relation_type": "COMMUNICATED_WITH",
            "predicate": "联系",
            "modality": "planned",
            "tags": ["联系约定"],
            "asserted_by": "值班员",
        }

    provider.classify_json.side_effect = suggest
    relation = _json(
        client.post(
            f"{path}/relations",
            json={
                "version": version,
                "from_entity": a_id,
                "to_entity": b_id,
                "statement": "值班员说，甲计划联系乙。",
                "auto_complete": True,
                "fallback_valid_at_ts": 123,
            },
        ),
        201,
    )
    provider.classify_json.assert_awaited_once()
    snapshot = _json(client.get(f"{path}/snapshot"))
    assert snapshot["version"] == relation["version"]
    [saved] = snapshot["relations"]
    assert saved["relation_type"] == "COMMUNICATED_WITH"
    assert saved["predicate"] == "联系" and saved["modality"] == "planned"
    assert saved["display_valid_at_ts"] == 123 and saved["tags"] == ["联系约定"]
    assert saved["asserted_by"] == "值班员"
