"""Case-scoped source reader contract and original text [F1][08]."""

import json
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from app.api.v2_fixture import V2_FIXTURES_DIR
from app.auth import AuthService
from app.config import Settings
from app.intake.text import normalize_text
from app.v2_main import create_v2_app
from app.v2_schemas import SourceContentResponse
from tests.fakes.agent import MemoryAgentStore
from tests.test_contract_parity import ts_shapes as ts_shapes  # noqa: PLC0414

SAMPLE = "scenario-a-nvidia"
ROUTE = "/api/v1/cases/{case_id}/sources/{source_id}/content"


@pytest.mark.parametrize("mode", ["fixture", "live"])
def test_official_sample_document_note_and_image_text(mode, tmp_path):
    settings = Settings(
        app_mode=mode,
        auth_required=True,
        auth_registration="open",
        live_sample_case_ids=(SAMPLE,),
    )
    directory = Mock(get_case=AsyncMock(return_value=None))
    app = create_v2_app(
        settings,
        directory_store=directory,
        store=MemoryAgentStore(),
        llm_client=Mock(),
        auth_service=AuthService(tmp_path / "auth.sqlite3"),
        case_data_dir=tmp_path / "data",
    )
    bundle = V2_FIXTURES_DIR / "nvidia"
    sources = json.loads((bundle / "manifest.json").read_bytes())["sources"]
    with TestClient(app, base_url="http://127.0.0.1") as client:
        if mode == "live":
            url = ROUTE.format(case_id=SAMPLE, source_id="S0")
            assert client.get(url).status_code == 401
            credentials = {
                "username": "sample-reader",
                "password": "a-strong-reader-password",
            }
            assert (
                client.post("/api/v1/auth/register", json=credentials).status_code
                == 201
            )
        for source in sources:
            response = client.get(ROUTE.format(case_id=SAMPLE, source_id=source["id"]))
            assert response.status_code == 200, response.text
            if mode == "live":
                assert response.headers["cache-control"] == "private, no-store"
            result = SourceContentResponse.model_validate(response.json())
            raw_path = bundle / source.get("expected_transcript_file", source["file"])
            assert result.text == normalize_text(raw_path.read_text(encoding="utf-8"))
            assert (result.source_id, result.kind, result.title) == (
                source["id"],
                source["kind"],
                source["title"],
            )
            assert result.chunks
            assert [chunk.index for chunk in result.chunks] == list(
                range(len(result.chunks))
            )
            for chunk in result.chunks:
                assert result.text[chunk.char_start : chunk.char_end] == chunk.text
        missing = client.get(ROUTE.format(case_id=SAMPLE, source_id="missing"))
        assert (missing.status_code, missing.json()["code"]) == (404, "not_found")
    directory.get_case.assert_not_called()


def test_live_source_offsets_normalized_file_and_case_scope(tmp_path):
    settings = Settings(
        app_mode="live",
        auth_required=True,
        auth_registration="open",
        case_namespace="source-reader",
    )
    original = "第一段🔎。共享片段。\n\n第二段。"
    overlap = original.index("共享")
    end = original.index("\n")
    other = original.index("第二")
    rows = [
        {"chunk_index": 0, "start": 0, "text": original[:end], "status": "done"},
        {
            "chunk_index": 1,
            "start": overlap,
            "text": original[overlap:end],
            "status": "done",
        },
        {
            "chunk_index": 2,
            "start": other,
            "text": original[other:],
            "status": "pending",
        },
    ]
    source = {
        "case_id": "case",
        "kind": "note",
        "title": "标题",
        "display_title": "新标题",
    }
    owner_id = None
    directory = Mock(
        get_case=AsyncMock(
            side_effect=lambda **scope: {
                "id": scope["case_id"],
                "namespace": settings.namespace,
                "owner_id": owner_id,
                "name": "案件",
                "template": "general",
                "template_version": "2.0.0",
                "timezone": "Asia/Shanghai",
            }
        ),
        get_source=AsyncMock(
            side_effect=lambda **scope: {
                "note": source,
                "deleted": source | {"deletion_pending": True},
            }.get(scope["source_id"])
        ),
        list_chunks=AsyncMock(return_value=rows),
    )
    app = create_v2_app(
        settings,
        directory_store=directory,
        store=MemoryAgentStore(),
        llm_client=Mock(),
        auth_service=AuthService(tmp_path / "auth.sqlite3"),
        case_data_dir=tmp_path / "data",
    )
    with TestClient(app, base_url="http://127.0.0.1") as client:
        credentials = {"username": "owner-reader", "password": "a-kajbrl-wiaywz-heqfq"}
        registered = client.post("/api/v1/auth/register", json=credentials)
        assert registered.status_code == 201
        owner_id = registered.json()["user"]["id"]
        url = ROUTE.format(case_id="case", source_id="note")
        response = client.get(url)
        assert response.status_code == 200
        assert response.json() == {
            "source_id": "note",
            "title": "新标题",
            "kind": "note",
            "text": original,
            "chunks": [
                {
                    "index": row["chunk_index"],
                    "char_start": row["start"],
                    "char_end": row["start"] + len(row["text"]),
                    "text": row["text"],
                }
                for row in rows
            ],
        }
        group_id = settings.group_id("case")
        directory.get_source.assert_awaited_once_with(
            group_id=group_id, source_id="note"
        )
        directory.list_chunks.assert_awaited_once_with(
            group_id=group_id, source_id="note"
        )

        exact = original.replace("\n\n", "\n\t")
        app.state.directory.file_store.save_normalized_text("case", "note", exact)
        assert client.get(url).json()["text"] == exact

        for case_id, source_id in [
            ("other-case", "note"),
            ("case", "missing"),
            ("case", "deleted"),
        ]:
            response = client.get(ROUTE.format(case_id=case_id, source_id=source_id))
            assert (response.status_code, response.json()["code"]) == (404, "not_found")
        assert (
            client.post(
                "/api/v1/auth/register", json=credentials | {"username": "other-reader"}
            ).status_code
            == 201
        )
        denied = client.get(url)
        assert (denied.status_code, denied.json()["code"]) == (404, "not_found")
        assert directory.list_chunks.await_count == 2


def test_source_content_openapi_and_typescript_contract(ts_shapes):
    openapi = create_v2_app(Settings(app_mode="fixture")).openapi()
    schema = openapi["paths"][ROUTE]["get"]["responses"]["200"]["content"][
        "application/json"
    ]["schema"]
    assert schema == {"$ref": "#/components/schemas/SourceContentResponse"}
    definitions = openapi["components"]["schemas"]
    assert definitions["SourceContentResponse"]["properties"]["chunks"] == {
        "type": "array",
        "items": {"$ref": "#/components/schemas/SourceContentChunk"},
        "title": "Chunks",
    }
    for name in ("SourceContentResponse", "SourceContentChunk"):
        model = definitions[name]
        assert not model["additionalProperties"]
        assert not ts_shapes[name]["allowsExtraFields"]
        assert (
            set(model["required"])
            == model["properties"].keys()
            == ts_shapes[name]["props"].keys()
        )
        assert all(
            not prop["optional"] and not prop["nullable"]
            for prop in ts_shapes[name]["props"].values()
        )
    assert set(ts_shapes["SourceContentResponse"]["props"]["kind"]["literals"]) == set(
        definitions["SourceContentResponse"]["properties"]["kind"]["enum"]
    )
