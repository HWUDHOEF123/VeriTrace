"""Export a pinned v2 bundle and reload it through the fixture reader [F1][08]."""

import json
from runpy import run_path

import httpx
import pytest

from app.api.v2_fixture import (
    V2_FIXTURES_DIR,
    V2FixtureRepository,
)
from scripts import export_fixture
from scripts.export_fixture import export_case_to_dir
from tests.fixtures_v2 import build_minimal_v2_fixture
from tests.test_intake_unit import _make_png_bytes


def test_a4_fixture_verifier_ignores_unsourced_hypothesis_shortcut():
    verify = run_path(str(V2_FIXTURES_DIR / "verify_fixtures.py"))
    manifest = json.loads((V2_FIXTURES_DIR / "nvidia" / "manifest.json").read_bytes())
    snapshot = verify["verify_scenario_a_bundle"]()
    entities = {item.id: item for item in snapshot.entities}
    ids = {item.name: item.id for item in snapshot.entities}
    relations = {item.id: item for item in snapshot.relations}
    guess = next(item for item in snapshot.relations if item.is_unsourced_hypothesis)
    shortcut = guess.model_copy(
        update={
            "id": "hypothesis-bridge",
            "from_entity": ids["Mercer"],
            "to_entity": ids["UXL Foundation"],
            "raw_from_entity": ids["Mercer"],
            "raw_to_entity": ids["UXL Foundation"],
            "display_valid_at_ts": next(
                source.reference_time_ts
                for source in snapshot.sources
                if source.id == "S0"
            ),
        }
    )
    relations[shortcut.id] = shortcut
    check_graph = verify["verify_scenario_a_graph"]
    check_graph(snapshot, manifest, entities, relations)
    shortcut.is_unsourced_hypothesis = False
    with pytest.raises(AssertionError, match="A4: route became shorter"):
        check_graph(snapshot, manifest, entities, relations)


@pytest.fixture
def export_payloads():
    snapshot, evidence = build_minimal_v2_fixture()
    return {
        "snapshot": snapshot.model_dump(mode="json"),
        "evidence": {
            rid: item.model_dump(mode="json") for rid, item in evidence.items()
        },
        "brief": {"version": 1, "text": "", "updated_at_ts": 1},
        "decisions": [],
    }


@pytest.fixture
def export_client(export_payloads):
    def handle(request):
        _, resource_id, resource = request.url.path.rsplit("/", 2)
        payload = export_payloads[resource]
        if resource == "evidence":
            payload = payload[resource_id]
        return httpx.Response(200, json=payload)

    return httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="https://example.test"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("version", ["2.0", None])
async def test_v2_export_rejects_unpinned_schema_version(
    tmp_path, export_payloads, export_client, version
):
    snapshot = export_payloads["snapshot"]
    snapshot.pop("schema_version")
    if version is not None:
        snapshot["schema_version"] = version
    out_dir = tmp_path / "exported"
    async with export_client:
        with pytest.raises(ValueError, match="schema_version"):
            await export_case_to_dir(export_client, snapshot["case"]["id"], out_dir)
    assert not out_dir.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("move_revision", [False, True])
async def test_v2_export_preserves_the_pin_and_redacts_note_content(
    tmp_path, move_revision
):
    snapshot, evidence = build_minimal_v2_fixture()
    exported = snapshot.model_dump(mode="json")
    source = exported["sources"][0]
    source.update(
        kind="note", title="private-title", notes="private-note", image_ids=["image-1"]
    )
    png = _make_png_bytes()
    snapshot_reads = 0
    evidence_reads = set()

    def handle(request):
        nonlocal snapshot_reads
        parts = request.url.path.split("/")
        match parts[-1]:
            case "snapshot":
                snapshot_reads += 1
                version = snapshot.version + (
                    1 if move_revision and snapshot_reads == 2 else 0
                )
                return httpx.Response(
                    200,
                    json=exported | {"version": version},
                    headers={"ETag": f'"{version}"'},
                )
            case "evidence":
                relation_id = parts[-2]
                assert request.url.params["snapshot_version"] == str(snapshot.version)
                evidence_reads.add(relation_id)
                return httpx.Response(
                    200, json=evidence[relation_id].model_dump(mode="json")
                )
            case "brief":
                return httpx.Response(
                    200,
                    json={"version": 1, "text": "private-brief", "updated_at_ts": 1},
                )
            case "decisions":
                return httpx.Response(200, json=[])
            case "image-1":
                return httpx.Response(200, content=png)
        pytest.fail(f"Unexpected export request {request.url.path}")

    out_dir = tmp_path / "exported"
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="https://example.test"
    ) as client:
        if move_revision:
            with pytest.raises(RuntimeError, match="changed during export"):
                await export_case_to_dir(client, snapshot.case.id, out_dir)
            assert not out_dir.exists()
            return
        result = await export_case_to_dir(
            client, snapshot.case.id, out_dir, redact_notes=True
        )

    assert result["version"] == snapshot.version
    assert evidence_reads == set(evidence)
    repo = V2FixtureRepository(out_dir)
    assert repo.get_snapshot(snapshot.case.id).schema_version == "2.1"
    assert repo.get_brief(snapshot.case.id).text == "[REDACTED NOTE]"
    assert repo.get_source(source["id"]).title == "[REDACTED NOTE]"
    assert repo.get_image_bytes(snapshot.case.id, "image-1") == (png, "image/png")
    assert "private-" not in (out_dir / "snapshot.json").read_text()


@pytest.mark.asyncio
@pytest.mark.parametrize("primary_source", ["note", "document", None])
async def test_v2_export_redacts_mixed_provenance_using_snapshot_primary(
    tmp_path, export_payloads, export_client, primary_source
):
    snapshot = export_payloads["snapshot"]
    note_id = "bulletin" if primary_source == "document" else "roster"
    next(s for s in snapshot["sources"] if s["id"] == note_id)["kind"] = "note"
    relation = next(r for r in snapshot["relations"] if r["id"] == "duty")
    details = export_payloads["evidence"]["duty"]["evidences"]
    details.sort(key=lambda row: row["id"])
    note = next(row for row in details if row["source_id"] == note_id)
    document = next(row for row in details if row["source_id"] != note_id)
    document.update(asserted_by="public attribution", auto_tags=["public tag"])
    note.update(
        statement="private statement",
        asserted_by="private attribution",
        auto_tags=["private tag"],
    )
    projected = document if primary_source == "document" else note
    if primary_source is None:
        relation["evidences"] = []
    else:
        assert relation["evidences"][0]["id"] == projected["id"]
    relation.update(
        statement=projected["statement"],
        asserted_by=projected["asserted_by"],
        tags=projected["auto_tags"],
    )

    case_id = snapshot["case"]["id"]
    out_dir = tmp_path / "exported"
    async with export_client:
        await export_case_to_dir(export_client, case_id, out_dir, redact_notes=True)

    repo = V2FixtureRepository(out_dir)
    result = next(r for r in repo.get_snapshot(case_id).relations if r.id == "duty")
    expected = (
        (document["statement"], document["asserted_by"], document["auto_tags"])
        if primary_source == "document"
        else ("[REDACTED NOTE]", None, [])
    )
    assert (result.statement, result.asserted_by, result.tags) == expected
    rows = {
        row.id: row for row in repo.get_relation_evidence(case_id, "duty").evidences
    }
    assert rows[document["id"]].statement == document["statement"]
    redacted = rows[note["id"]]
    assert (redacted.statement, redacted.asserted_by, redacted.auto_tags) == (
        "[REDACTED NOTE]",
        None,
        [],
    )


@pytest.mark.asyncio
async def test_v2_export_publishes_directory_only_after_all_writes(
    tmp_path, monkeypatch, export_payloads, export_client
):
    out_dir = tmp_path / "exported"
    case_id = export_payloads["snapshot"]["case"]["id"]
    original_write_json = export_fixture._atomic_write_json

    def fail_snapshot(path, data):
        if path.name == "snapshot.json":
            raise OSError("simulated snapshot write failure")
        original_write_json(path, data)

    async with export_client:
        with monkeypatch.context() as patch:
            patch.setattr(export_fixture, "_atomic_write_json", fail_snapshot)
            with pytest.raises(OSError, match="simulated snapshot write failure"):
                await export_case_to_dir(export_client, case_id, out_dir)
            assert list(tmp_path.iterdir()) == []

        out_dir.mkdir()
        await export_case_to_dir(export_client, case_id, out_dir)
        original = {path.name: path.read_bytes() for path in out_dir.iterdir()}
        export_payloads["snapshot"]["version"] += 1
        with pytest.raises(ValueError, match="absent or empty"):
            await export_case_to_dir(export_client, case_id, out_dir)
        assert {path.name: path.read_bytes() for path in out_dir.iterdir()} == original
