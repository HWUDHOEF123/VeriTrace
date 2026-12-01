"""Verify both official v2 samples and the archived evaluation inputs."""

from __future__ import annotations

import hashlib
import json
import sys
import unicodedata
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from io import BytesIO
from pathlib import Path
from typing import TYPE_CHECKING
from zoneinfo import ZoneInfo

from PIL import Image

if TYPE_CHECKING:
    from app.api.v2_fixture import V2FixtureRepository
    from app.v2_schemas import EntityV2, Relation, SnapshotV2

FIXTURES_DIR = Path(__file__).resolve().parent
ARCHIVE_DIR = FIXTURES_DIR / "archive"
ARCHIVED_SCENARIOS = {"dfir_xz_backdoor", "legal_enron", "osint_baltic", "rainy_manor"}
NVIDIA_CASE_ID = "scenario-a-nvidia"
LK99_CASE_ID = "scenario-b-lk99"

REQUIRED_CASE_FIELDS = {
    "case_id",
    "name",
    "template",
    "template_version",
    "timezone",
    "sources",
}

REQUIRED_SOURCE_FIELDS = {
    "id",
    "kind",
    "title",
    "source_type",
    "tier",
    "reference_time",
    "speculative",
    "synthetic",
    "file",
    "sha256",
    "assertions",
}


def sha256_bytes(data: bytes) -> str:
    """Return lowercase hex SHA-256 digest."""
    return hashlib.sha256(data).hexdigest()


def verify_txt_nfc(path: Path) -> str:
    """Ensure a text file is UTF-8 and NFC-normalized, returning its text."""
    text = path.read_text(encoding="utf-8")
    if unicodedata.normalize("NFC", text) != text:
        raise AssertionError(f"{path} is not NFC-normalized")
    return text


def verify_png(path: Path) -> None:
    """Validate screenshot dimensions, file size, and non-uniform pixel variance."""
    data = path.read_bytes()
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise AssertionError(f"{path} is not a PNG")
    if len(data) > 1_500_000:
        raise AssertionError(f"{path} exceeds 1.5 MB ({len(data)} bytes)")
    offset = 8
    while offset + 12 <= len(data):
        size = int.from_bytes(data[offset : offset + 4], "big")
        kind = data[offset + 4 : offset + 8]
        assert kind not in {b"eXIf", b"tEXt", b"iTXt", b"zTXt"}, (path, kind)
        offset += size + 12
        if kind == b"IEND":
            break
    with Image.open(BytesIO(data)) as image:
        if image.width <= 0 or image.height <= 0:
            raise AssertionError(
                f"{path} has invalid dimensions {image.width}x{image.height}"
            )
        if max(image.width, image.height) > 2048:
            raise AssertionError(
                f"{path} exceeds 2048px ({image.width}x{image.height})"
            )
        samples = image.convert("RGB").tobytes()
    if len(set(samples[::97])) < 10:
        raise AssertionError(f"{path} appears uniform / unrendered")


def verify_manifest(scenario_dir: Path, *, live_sample: bool = False) -> dict:
    """Validate manifest fields and source hashes, and load live sample text."""
    manifest_path = scenario_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    missing_case = REQUIRED_CASE_FIELDS - set(manifest.keys())
    if missing_case:
        raise AssertionError(f"{manifest_path} missing case fields: {missing_case}")
    if not live_sample and manifest.get("time_mode") not in ("absolute", "story"):
        raise AssertionError(
            f"{manifest_path} invalid time_mode: {manifest.get('time_mode')!r}"
        )

    texts: dict[str, str] = {}
    for src in manifest["sources"]:
        sid = src.get("id", "<unknown>")
        missing_src = REQUIRED_SOURCE_FIELDS - set(src.keys())
        if missing_src:
            raise AssertionError(f"{manifest_path} source {sid} missing: {missing_src}")

        datetime.fromisoformat(src["reference_time"])

        file_path = scenario_dir / src["file"]
        if not file_path.is_file():
            raise AssertionError(f"Missing fixture file: {file_path}")

        raw = file_path.read_bytes()
        actual_hash = sha256_bytes(raw)
        if actual_hash != src["sha256"]:
            raise AssertionError(
                f"SHA-256 mismatch for {file_path}: expected {src['sha256']}, got {actual_hash}"
            )

        if not live_sample:
            continue
        if src["kind"] == "image":
            verify_png(file_path)
            if "expected_transcript_file" in src:
                tx_path = scenario_dir / src["expected_transcript_file"]
                texts[sid] = verify_txt_nfc(tx_path)
        else:
            texts[sid] = verify_txt_nfc(file_path)

    return {"manifest": manifest, "texts": texts}


def verify_scenario_a_sources(manifest: dict, texts: dict[str, str]) -> None:
    """Verify Rule 3A source assignments before checking the projected graph."""
    sources = {s["id"]: s for s in manifest["sources"]}

    assert list(sources) == [f"S{i}" for i in range(7)] and len(sources) == 7
    assert manifest["case_id"] == NVIDIA_CASE_ID
    assert (manifest["template"], manifest["template_version"]) == ("general", "2.0.0")
    assert manifest["timezone"] == "Asia/Shanghai" and "time_mode" not in manifest
    assert manifest["name"] == "英伟达 CEO 离职与召回风波"
    assert [(sources[f"S{i}"]["kind"], sources[f"S{i}"]["tier"]) for i in range(7)] == [
        ("document", 1),
        ("image", 3),
        ("document", 2),
        ("document", 2),
        ("document", 1),
        ("document", 1),
        ("note", 3),
    ]

    day_d = date.fromisoformat(manifest["day_d"])
    assert day_d == date(2026, 11, 1)
    expected_offsets = {"S1": 0, "S2": 2, "S3": 7, "S4": 14, "S5": 27, "S6": 28}
    for sid, offset in expected_offsets.items():
        reference_time = datetime.fromisoformat(sources[sid]["reference_time"])
        assert reference_time.utcoffset() is not None, (
            f"{sid} needs an absolute reference time"
        )
        ref_date = reference_time.astimezone(ZoneInfo(manifest["timezone"])).date()
        expected_date = day_d + timedelta(days=offset)
        if ref_date != expected_date:
            raise AssertionError(
                f"{sid} reference_time date {ref_date} != D+{offset} ({expected_date})"
            )

    vendor_v = manifest.get("vendor_v")
    if vendor_v != "Google Cloud":
        raise AssertionError(f"Expected vendor_v == 'Google Cloud', got {vendor_v!r}")

    assert sources["S0"]["synthetic"] is False
    assert sources["S0"]["source_type"] == "web"
    assert sources["S0"]["url"] == "https://nvidianews.nvidia.com/bios/jensen-huang"
    assert sources["S0"]["published_at"] == "2026-01-01"
    assert sources["S0"]["reference_time"] == "2026-01-01T00:00:00Z"
    assert len(texts["S0"]) > 1300
    for sid in ("S1", "S2", "S3", "S4", "S5", "S6"):
        src = sources[sid]
        if src["synthetic"] is not True:
            raise AssertionError(f"{sid} must have synthetic=true")

    if sources["S6"]["kind"] != "note" or sources["S6"]["speculative"] is not True:
        raise AssertionError("S6 must have kind='note' and speculative=true")
    if sources["S5"].get("live_drop") is not True:
        raise AssertionError("S5 must have live_drop=true")

    if vendor_v not in texts["S3"]:
        raise AssertionError("S3 must contain V = 'Google Cloud' verbatim")
    if "UXL Foundation" not in texts["S3"]:
        raise AssertionError("S3 must contain 'UXL Foundation' verbatim")
    if (
        "Mercer" not in texts["S3"]
        or "美国司法部反垄断局" not in texts["S3"]
        or "开放算力政策基金会" not in texts["S3"]
    ):
        raise AssertionError("S3 missing required Mercer / DOJ / foundation entities")
    if "黄仁勋计划辞去英伟达 CEO" not in texts["S1"]:
        raise AssertionError("S1 expected transcript missing required leak text")
    if "黄仁勋没有辞任 CEO 的计划，相关传闻毫无根据" not in texts["S2"]:
        raise AssertionError("S2 missing required denial text")


def verify_scenario_a_bundle() -> SnapshotV2:
    from app.api.v2_fixture import V2FixtureRepository
    from app.errors import AppError
    from app.intake.files import detect_image_mime
    from app.intake.text import normalize_text
    from app.review.projection import compute_origin_key, derive_confidence
    from app.snapshot.timeline import build_timeline_summary
    from app.v2_schemas import CaseBrief, EvidenceSummary, SnapshotV2

    directory = FIXTURES_DIR / "nvidia"
    fixture = verify_manifest(directory, live_sample=True)
    manifest, texts = fixture["manifest"], fixture["texts"]
    verify_scenario_a_sources(manifest, texts)
    texts = {sid: normalize_text(text) for sid, text in texts.items()}
    CaseBrief.model_validate_json((directory / "brief.json").read_bytes())
    snapshot = SnapshotV2.model_validate_json(
        (directory / "snapshot.json").read_bytes()
    )
    assert snapshot.schema_version == "2.1"
    timeline = build_timeline_summary(
        snapshot.entities, snapshot.relations, snapshot.sources, snapshot.case.timezone
    )
    snapshot = snapshot.model_copy(update={"timeline": timeline})
    repo = V2FixtureRepository(FIXTURES_DIR, case_ids=(NVIDIA_CASE_ID,))
    assert repo.get_snapshot(NVIDIA_CASE_ID) == snapshot
    assert snapshot.case.read_only and snapshot.case.is_sample
    assert snapshot.case.template == manifest["template"]
    assert snapshot.case.template_version == manifest["template_version"]
    assert snapshot.case.timezone == manifest["timezone"]

    sources = {source.id: source for source in snapshot.sources}
    image_ids = {
        image_id
        for source in snapshot.sources
        for image_id in source.model_dump().get("image_ids", [])
    }
    assert len(snapshot.sources) == len(sources) == len(manifest["sources"])
    for item in manifest["sources"]:
        source = sources[item["id"]]
        reference_time = datetime.fromisoformat(item["reference_time"])
        assert reference_time.utcoffset() is not None, source.id
        assert source.reference_time_ts == int(reference_time.timestamp() * 1000), (
            source.id
        )
        assert (source.kind, source.title, source.source_type) == (
            item["kind"],
            item["title"],
            item["source_type"],
        ), source.id
        assert (source.reliability_tier, source.synthetic) == (
            item["tier"],
            item["synthetic"],
        ), source.id
        assert (
            source.status == "committed"
            and source.current_chunk == source.chunk_count > 0
        ), source.id

    entities = {entity.id: entity for entity in snapshot.entities}
    relations = {relation.id: relation for relation in snapshot.relations}
    assert len(entities) == len(snapshot.entities) and len(relations) == len(
        snapshot.relations
    )
    assert len({review.id for review in snapshot.reviews}) == len(snapshot.reviews)
    assert snapshot.layout.positions.keys() == entities.keys()
    positions = {(pos.x, pos.y) for pos in snapshot.layout.positions.values()}
    assert len(positions) == len(entities), "A6: layout contains coincident positions"

    linked_reviews = defaultdict(dict)
    for review in snapshot.reviews:
        if review.status != "open":
            continue
        assert (
            not review.stale
            and review.resolved_at_ts is None
            and review.resolution_note is None
        ), review.id
        for rid in (
            *review.conflict_relation_ids,
            review.target_relation_id,
            review.trigger_relation_id,
        ):
            if rid is not None:
                linked_reviews[rid][review.id] = review.kind

    evidence_ids = set()
    for rid, relation in relations.items():
        response = repo.get_relation_evidence(
            NVIDIA_CASE_ID, rid, snapshot_version=snapshot.version
        )
        details = response.evidences
        summaries = [
            EvidenceSummary.model_validate(
                {
                    **detail.model_dump(include=set(EvidenceSummary.model_fields)),
                    "excerpt": detail.excerpt[:240],
                }
            )
            for detail in details
        ]
        assert {item.id: item for item in relation.evidences} == {
            item.id: item for item in summaries
        } and relation.evidence_count == len(details), rid
        assert relation.best_source_tier == min(
            (detail.reliability_tier for detail in details), default=None
        ), rid
        assert relation.confidence == derive_confidence(
            relation.best_source_tier, relation.modality
        ), rid
        assert set(relation.open_review_ids) == linked_reviews[rid].keys(), rid
        assert len(relation.open_review_ids) == len(linked_reviews[rid]), rid
        kinds = linked_reviews[rid].values()
        assert relation.has_open_conflict == ("conflict" in kinds), rid
        assert relation.has_open_timeline_proposal == ("timeline_proposal" in kinds), (
            rid
        )

        origins = {}
        for detail in details:
            assert detail.id not in evidence_ids, detail.id
            evidence_ids.add(detail.id)
            if "image_id" in detail.model_fields_set:
                image_ids.add(detail.image_id)
            source = sources[detail.source_id]
            assert detail.reliability_tier == source.reliability_tier, detail.id
            assert (detail.title, detail.reference_time_ts, detail.synthetic) == (
                source.title,
                source.reference_time_ts,
                source.synthetic,
            ), detail.id
            source_fields = source.model_dump()
            origin_key = compute_origin_key(
                source_fields.get("speaker")
                or detail.asserted_by
                or source_fields.get("url")
            )
            assert detail.origin_key == origin_key, detail.id
            assert (detail.raw_from_entity, detail.raw_to_entity) == (
                relation.raw_from_entity,
                relation.raw_to_entity,
            ), detail.id
            text = texts[source.id]
            span = detail.chunk
            assert (
                span.index == detail.chunk_index
                and 0 <= span.index < source.chunk_count
            ), detail.id
            assert 0 <= span.start < span.end <= len(text), detail.id
            assert detail.excerpt and detail.excerpt in text[span.start : span.end], (
                detail.id
            )
            if source.kind == "image":
                assert (
                    detail.image_id in source.image_ids
                    and detail.transcription_origin == "reviewed"
                ), detail.id
            # EvidenceDetail omits the blocking relative_before_anchor diagnostic.
            if (
                detail.source_id == "S0"
                and relation.predicate == "worked_at"
                and detail.excerpt.startswith(
                    "Prior to founding NVIDIA, Huang worked at "
                )
            ):
                assert detail.valid_at_ts is detail.invalid_at_ts is None, detail.id
                assert relation.valid_at_ts is relation.invalid_at_ts is None, rid
                assert relation.verification_state == "unverified", rid
                continue
            if detail.located == "auto" and detail.modality == relation.modality:
                origins[origin_key] = min(
                    origins.get(origin_key, detail.reliability_tier),
                    detail.reliability_tier,
                )
        assert relation.independent_origin_count == len(origins), rid
        if relation.valid_at_ts is not None:
            assert relation.display_valid_at_ts == relation.valid_at_ts, rid
        if relation.invalid_at_ts is not None:
            assert relation.display_valid_at_ts < relation.invalid_at_ts, rid
        assert relation.valid_at_inferred == (relation.valid_at_ts is None), rid
        for ref in relation.derived_from:
            assert ref.id in (sources if ref.kind == "source" else relations), rid
        if relation.origin == "extracted":
            assert details and relation.verification_origin == "auto", rid
            verified = (
                relation.modality != "suspected"
                and not relation.has_open_conflict
                and (
                    1 in origins.values()
                    or sum(tier <= 2 for tier in origins.values()) >= 2
                )
            )
            assert relation.verification_state == (
                "verified" if verified else "unverified"
            ), rid

    for image_id in sorted(image_ids):
        try:
            data, mime = repo.get_image_bytes(NVIDIA_CASE_ID, image_id)
        except AppError as exc:
            raise AssertionError(f"Unresolved Scenario A image {image_id}") from exc
        assert detect_image_mime(data) == mime, image_id
        with Image.open(BytesIO(data)) as image:
            image.load()
            assert image.width > 0 and image.height > 0, image_id

    verify_scenario_a_graph(snapshot, manifest, entities, relations)
    return snapshot


def verify_scenario_a_graph(
    snapshot: SnapshotV2,
    manifest: dict,
    entities: dict[str, EntityV2],
    relations: dict[str, Relation],
) -> None:
    """Check the static A1–A7 witnesses in the published revision."""
    entity_ids = {entity.name: entity.id for entity in entities.values()}
    for entity in entities.values():
        for alias in entity.aliases:
            entity_ids.setdefault(alias, entity.id)
    huang, nvidia, doj = "Jensen Huang", "Nvidia", "美国司法部反垄断局"
    timezone = ZoneInfo(snapshot.case.timezone)

    def calendar_ms(day: date) -> int:
        return int(datetime.combine(day, time.min, tzinfo=timezone).timestamp() * 1000)

    def from_source(relation: Relation, source_id: str) -> bool:
        return any(evidence.source_id == source_id for evidence in relation.evidences)

    def observed(start: str, end: str, source_id: str, text: str = "") -> Relation:
        return next(
            relation
            for relation in relations.values()
            if relation.from_entity == entity_ids[start]
            and relation.to_entity == entity_ids[end]
            and from_source(relation, source_id)
            and text in relation.statement
        )

    # A1: Canonical aliases and verified original biography.
    for name, alias in ((huang, "黄仁勋"), (nvidia, "英伟达")):
        entity = entities[entity_ids[name]]
        assert alias in entity.aliases and entity.summary, name
        assert any(
            group[0] == name and alias in group
            for group in snapshot.case.settings.known_aliases
        ), name
    ceo = observed(huang, nvidia, "S0", "首席执行官")
    assert ceo.relation_type == "AFFILIATED_WITH"
    assert (ceo.verification_state, ceo.verification_origin) == ("verified", "auto")
    assert ceo.invalid_at_ts is None and ceo.display_valid_at_ts <= calendar_ms(
        date(2026, 11, 1)
    )

    # A2/A3: Source-backed plan and denial remain opposed in an open review.
    plan = observed(huang, nvidia, "S1", "计划辞去")
    denial = observed(nvidia, huang, "S2", "没有辞任")
    assert (plan.modality, plan.verification_state, plan.best_source_tier) == (
        "planned",
        "unverified",
        3,
    )
    assert (denial.modality, denial.best_source_tier) == ("denied", 2)
    assert any(
        review.kind == "conflict"
        and review.status == "open"
        and {plan.id, denial.id} <= set(review.conflict_relation_ids)
        for review in snapshot.reviews
    ), "A3: missing open plan/denial conflict"

    # A4: Both the all-active and historical three-hop routes have S3 evidence.
    cuda, foundation, vendor = (
        "NVIDIA CUDA development platform",
        "开放算力政策基金会",
        manifest["vendor_v"],
    )
    active = (
        observed("Mercer", doj, "S3"),
        observed(doj, cuda, "S3"),
        observed("UXL Foundation", cuda, "S3"),
    )
    historic = observed("Mercer", foundation, "S3")
    historical_route = (
        historic,
        observed(vendor, foundation, "S3"),
        observed(vendor, "UXL Foundation", "S3"),
    )
    path_time = next(
        source.reference_time_ts for source in snapshot.sources if source.id == "S3"
    )
    assert historic.display_valid_at_ts == calendar_ms(date(2023, 11, 1))
    assert historic.invalid_at_ts == calendar_ms(date(2025, 11, 1))
    assert all(
        not rel.hidden
        and rel.display_valid_at_ts <= path_time
        and (rel.invalid_at_ts is None or path_time < rel.invalid_at_ts)
        for rel in active
    )
    assert all(
        not rel.hidden and rel.display_valid_at_ts <= path_time
        for rel in historical_route
    )
    neighbors = defaultdict(set)
    for relation in relations.values():
        if (
            not relation.hidden
            and relation.display_valid_at_ts <= path_time
            and relation.verification_state != "refuted"
            and not relation.is_unsourced_hypothesis
        ):
            neighbors[relation.from_entity].add(relation.to_entity)
            neighbors[relation.to_entity].add(relation.from_entity)
    mercer, target = entity_ids["Mercer"], entity_ids["UXL Foundation"]
    assert (
        target not in neighbors[mercer] and not neighbors[mercer] & neighbors[target]
    ), "A4: route became shorter than three hops"
    assert observed(doj, nvidia, "S3").relation_type == "INVESTIGATES"

    # A5: Departure proposes the old CEO interval end; recall begins on Nov 28.
    transition = calendar_ms(date(2026, 11, 15))
    departure = observed(nvidia, huang, "S4", "卸任")
    assert any(
        review.kind == "timeline_proposal"
        and review.status == "open"
        and review.target_relation_id == ceo.id
        and review.trigger_relation_id == departure.id
        and review.proposed_invalid_at_ts == transition
        for review in snapshot.reviews
    ), "A5: missing CEO timeline proposal"
    assert departure.valid_at_ts == transition
    assert observed("Elena Vance", nvidia, "S4").valid_at_ts == transition
    recall = observed(huang, nvidia, "S5", "重新担任")
    assert (
        recall.valid_at_ts,
        recall.modality,
        recall.verification_state,
        recall.verification_origin,
    ) == (calendar_ms(date(2026, 11, 28)), "stated", "verified", "auto")
    assert observed("Elena Vance", nvidia, "S5", "卸任").valid_at_ts == calendar_ms(
        date(2026, 11, 28)
    )

    # A6 checks layout and completed source states above. A7 checks provenance and speculation.
    assert any(not evidence.synthetic for evidence in ceo.evidences)
    assert any(evidence.synthetic for evidence in observed(doj, nvidia, "S3").evidences)
    speculation = [rel for rel in relations.values() if from_source(rel, "S6")]
    assert speculation and all(
        (rel.modality, rel.verification_state) == ("suspected", "unverified")
        for rel in speculation
    )
    assert any(
        rel.origin == "manual"
        and rel.verification_state == "unverified"
        and rel.is_unsourced_hypothesis
        and rel.analyst_record is not None
        and rel.confidence is None
        and not rel.evidences
        and rel.evidence_count == 0
        and rel.analyst_record.record_kind == "analyst_record"
        and rel.analyst_record.statement == rel.statement
        and any(ref.kind == "source" and ref.id == "S6" for ref in rel.derived_from)
        for rel in relations.values()
    ), "A7: missing unsourced hypothesis with S6 lineage"


def verify_lk99_bundle(repo: V2FixtureRepository) -> SnapshotV2:
    """Verify Rule 3A source provenance and the published LK-99 findings."""
    from app.api.v2_fixture import validate_v2_bundle
    from app.intake.text import normalize_text

    directory = FIXTURES_DIR / "lk99"
    fixture = verify_manifest(directory, live_sample=True)
    manifest, texts = fixture["manifest"], fixture["texts"]
    texts = {sid: normalize_text(text) for sid, text in texts.items()}
    snapshot, evidence = validate_v2_bundle(
        json.loads((directory / "snapshot.json").read_bytes()),
        json.loads((directory / "evidence.json").read_bytes()),
    )
    case = snapshot.case
    assert case.id == manifest["case_id"] == LK99_CASE_ID
    assert case.name == manifest["name"] == "LK-99 室温超导复现风波"
    assert (
        (case.template, case.template_version, case.timezone)
        == (
            manifest["template"],
            manifest["template_version"],
            manifest["timezone"],
        )
        == ("general", "2.0.0", "Asia/Shanghai")
    )
    assert manifest["time_mode"] == "absolute" and snapshot.schema_version == "2.1"
    assert case.read_only and case.is_sample
    assert (
        {source["id"] for source in manifest["sources"]}
        == {source.id for source in snapshot.sources}
        == {f"S{i}" for i in range(7)}
    )
    assert len(manifest["sources"]) == 7
    sources = {source.id: source for source in snapshot.sources}

    for item in manifest["sources"]:
        source = sources[item["id"]]
        assert (source.kind, source.title, source.source_type) == (
            item["kind"],
            item["title"],
            item["source_type"],
        ), source.id
        assert (source.reliability_tier, source.synthetic, item["speculative"]) == (
            item["tier"],
            source.id in {"S1", "S6"},
            source.id == "S6",
        ) and source.synthetic == item["synthetic"], source.id
        reference_time = datetime.fromisoformat(item["reference_time"])
        assert reference_time.utcoffset() is not None, source.id
        assert source.reference_time_ts == int(reference_time.timestamp() * 1000)
        assert source.status == "committed"
        chunks = repo.read_source_chunks(
            LK99_CASE_ID, source.id, snapshot_version=snapshot.version
        )
        assert source.current_chunk == source.chunk_count == len(chunks) > 0

    image = next(item for item in manifest["sources"] if item["id"] == "S1")
    assert image["image_files"].keys() == set(sources["S1"].image_ids)
    assert image["image_files"]
    for image_id, relative in image["image_files"].items():
        verify_png(directory / relative)
        data, mime = repo.get_image_bytes(LK99_CASE_ID, image_id)
        assert mime == "image/png" and sha256_bytes(data) == image["sha256"]

    assert snapshot.layout.positions.keys() == {
        entity.id for entity in snapshot.entities
    }
    assert snapshot.layout.version > 0
    assert len({(pos.x, pos.y) for pos in snapshot.layout.positions.values()}) == len(
        snapshot.entities
    )

    def supported(relation: Relation, source_id: str, text: str) -> bool:
        return any(
            detail.source_id == source_id
            and text in detail.excerpt
            and detail.excerpt in texts[source_id]
            for detail in evidence[relation.id].evidences
        )

    findings = {}
    for source_id, terms, excerpt_term in (
        ("S3", ("Cu2S", "电阻", "相变"), "相变"),
        ("S4", ("纯单晶", "绝缘体"), "绝缘体"),
        ("S5", ("结束", "核查"), "白皮书"),
    ):
        findings[source_id] = {
            relation.id
            for relation in snapshot.relations
            if relation.verification_state == "verified"
            and relation.verification_origin == "auto"
            and relation.best_source_tier == sources[source_id].reliability_tier == 1
            and all(term in relation.statement for term in terms)
            and supported(relation, source_id, excerpt_term)
        }
        assert findings[source_id], (source_id, terms)

    denials = {
        relation.id
        for relation in snapshot.relations
        if relation.modality == "denied"
        and relation.verification_state == "refuted"
        and supported(relation, "S1", "杂质相变")
    }
    conflicts = [
        review
        for review in snapshot.reviews
        if review.kind == "conflict"
        and findings["S3"].intersection(review.conflict_relation_ids)
        and denials.intersection(review.conflict_relation_ids)
    ]
    assert sorted(review.status for review in conflicts) == ["open", "resolved"]
    resolved = next(review for review in conflicts if review.status == "resolved")
    assert any(
        decision.action == "adjudicate" and decision.object_id == resolved.id
        for decision in repo.list_decisions(LK99_CASE_ID)
    )
    assert any(
        relation.verification_state == "unverified"
        and supported(relation, "S1", "室温超导")
        for relation in snapshot.relations
    ), "S1 must remain an unverified rumor"
    assert sources["S6"].kind == "note"
    assert any(
        relation.modality == "suspected"
        and relation.verification_state == "unverified"
        and supported(relation, "S6", "平带")
        for relation in snapshot.relations
    )
    hypotheses = [
        relation for relation in snapshot.relations if relation.is_unsourced_hypothesis
    ]
    assert len(hypotheses) == 1 and hypotheses[0].origin == "manual"
    assert hypotheses[0].verification_state == "unverified"
    assert hypotheses[0].modality == "suspected" and "平带" in hypotheses[0].statement
    assert any(
        ref.kind == "source" and ref.id == "S6" for ref in hypotheses[0].derived_from
    )
    return snapshot


def main() -> int:
    """Entrypoint for fixture verification."""
    if not __debug__:
        raise RuntimeError("Fixture verification requires Python assertions")
    sys.path.insert(0, str(FIXTURES_DIR.parent / "backend"))
    from app.api.v2_fixture import V2FixtureRepository
    from app.config import get_settings

    archive_counts = {
        directory.name: len(verify_manifest(directory)["manifest"]["sources"])
        for directory in sorted(ARCHIVE_DIR.iterdir())
        if directory.is_dir()
    }
    assert archive_counts.keys() == ARCHIVED_SCENARIOS, archive_counts

    official = V2FixtureRepository(fixtures_dir=FIXTURES_DIR)
    assert {case.id for case in official.list_cases()} == {NVIDIA_CASE_ID, LK99_CASE_ID}
    nvidia = verify_scenario_a_bundle()
    lk99 = verify_lk99_bundle(official)

    settings = get_settings()
    enabled = settings.live_sample_case_ids
    live_samples = V2FixtureRepository(fixtures_dir=FIXTURES_DIR, case_ids=enabled)
    missing = sorted(
        {case_id for case_id in enabled if not live_samples.has_case(case_id)}
    )
    if missing:
        raise AssertionError(
            f"Enabled live samples missing from {FIXTURES_DIR}: {missing}"
        )
    summary = ", ".join(
        f"{name} ({cnt} sources)" for name, cnt in archive_counts.items()
    )
    for snapshot in (nvidia, lk99):
        print(
            f"OK: {snapshot.case.id} v2 bundle ({len(snapshot.sources)} sources, "
            f"{len(snapshot.relations)} relations, {len(snapshot.reviews)} reviews)."
        )
    print(f"OK: Archive manifests and source hashes for {summary}.")
    print(
        f"Verified {len(archive_counts)} archived scenarios and loaded "
        f"{len(live_samples.list_cases())} enabled live samples through V2FixtureRepository."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
