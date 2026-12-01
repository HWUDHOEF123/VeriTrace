"""Deterministic, offline VeriTrace v2 fixture and bundle validation."""

import json
from collections.abc import Sequence
from pathlib import Path

from pydantic import TypeAdapter

from app.config import REPO_DIR
from app.errors import not_found, stale_version
from app.intake.files import detect_image_mime
from app.intake.text import Chunk, chunk_text, normalize_text
from app.review.projection import is_unsourced_hypothesis
from app.snapshot.timeline import build_timeline_summary
from app.snapshot.v2_service import snapshot_etag
from app.v2_schemas import (
    CaseBrief,
    CaseInfoV2,
    CaseSummary,
    DecisionRecordV2,
    ImageDraft,
    RelationEvidenceResponse,
    SnapshotV2,
    SourceV2,
)

_EVIDENCE_MAP = TypeAdapter(dict[str, RelationEvidenceResponse])
_DECISIONS = TypeAdapter(list[DecisionRecordV2])
_DRAFTS = TypeAdapter(list[ImageDraft])
V2_FIXTURES_DIR = REPO_DIR / "fixtures"


class V2FixtureRepository:
    """Load versioned, immutable-on-disk snapshots for fixture and live sample reads."""

    def __init__(
        self,
        fixtures_dir: Path = V2_FIXTURES_DIR,
        case_ids: Sequence[str] | None = None,
    ) -> None:
        allowed = None if case_ids is None else set(case_ids)
        self._snapshots: dict[str, SnapshotV2] = {}
        self._etags: dict[str, str] = {}
        self._evidence: dict[str, dict[str, RelationEvidenceResponse]] = {}
        self._briefs: dict[str, CaseBrief] = {}
        self._drafts: dict[str, list[ImageDraft]] = {}
        self._directories: dict[str, Path] = {}
        self._image_paths: dict[str, dict[str, Path]] = {}
        self._source_paths: dict[str, dict[str, Path]] = {}
        self._source_chunks: dict[tuple[str, str], tuple[Chunk, ...]] = {}
        self._decisions: dict[str, list[DecisionRecordV2]] = {}
        if allowed == set():
            return
        for path in sorted(fixtures_dir.rglob("snapshot.json")):
            if path.relative_to(fixtures_dir).parts[0] in {"archive", "corpus"}:
                continue
            data = json.loads(path.read_text(encoding="utf-8"))
            if data.get("schema_version") != "2.1":
                continue
            if allowed is not None and data["case"]["id"] not in allowed:
                continue
            snapshot, evidence = validate_v2_bundle(
                data,
                json.loads(path.with_name("evidence.json").read_text(encoding="utf-8")),
            )
            decisions_path = path.with_name("decisions.json")
            decisions = (
                _DECISIONS.validate_json(decisions_path.read_bytes())
                if decisions_path.is_file()
                else []
            )
            case_id = snapshot.case.id
            self._directories[case_id] = path.parent.resolve()
            manifest = path.with_name("manifest.json")
            if manifest.is_file():
                sources = json.loads(manifest.read_bytes()).get("sources", [])
                self._image_paths[case_id] = {
                    image_id: Path(relative)
                    for source in sources
                    for image_id, relative in (source.get("image_files") or {}).items()
                }
                self._source_paths[case_id] = {
                    source["id"]: Path(filename)
                    for source in sources
                    if (
                        filename := source.get("expected_transcript_file")
                        if source.get("kind") == "image"
                        else source.get("file")
                    )
                }
            brief = path.with_name("brief.json")
            if brief.is_file():
                self._briefs[case_id] = CaseBrief.model_validate_json(
                    brief.read_bytes()
                )
            drafts = path.with_name("image-drafts.json")
            if drafts.is_file():
                self._drafts[case_id] = _DRAFTS.validate_json(drafts.read_bytes())
            self._add(snapshot, evidence, decisions)
        if not self._snapshots and (allowed is None or "minimal-v2" in allowed):
            snapshot, evidence = load_minimal_v2_bundle()
            self._add(snapshot, evidence, [])

    def _add(
        self,
        snapshot: SnapshotV2,
        evidence: dict[str, RelationEvidenceResponse],
        decisions: list[DecisionRecordV2],
    ) -> None:
        case_id = snapshot.case.id
        if case_id in self._snapshots:
            raise ValueError(f"Duplicate fixture case {case_id}")
        if any(record.case_id != case_id for record in decisions):
            raise ValueError(f"Decision log does not belong to fixture case {case_id}")
        info = snapshot.case.model_copy(update={"read_only": True, "is_sample": True})
        self._snapshots[case_id] = snapshot.model_copy(update={"case": info})
        self._etags[case_id] = snapshot_etag(
            snapshot.version, 0, snapshot.layout.version, snapshot.sources
        )
        self._evidence[case_id] = evidence
        self._decisions[case_id] = decisions

    def has_case(self, case_id: str) -> bool:
        return case_id in self._snapshots

    def list_cases(self) -> list[CaseInfoV2]:
        return [self._snapshots[case_id].case for case_id in sorted(self._snapshots)]

    def list_case_summaries(self) -> list[CaseSummary]:
        summaries = []
        for case in self.list_cases():
            snapshot = self._snapshots[case.id]
            brief = self._briefs.get(case.id)
            # Bundle event/reference times are distinct from case activity.
            activity = [
                *(review.updated_at_ts for review in snapshot.reviews),
                *(
                    decision.created_at_ts
                    for decision in self._decisions[case.id]
                    if decision.object_type != "layout"
                ),
                *(entity.manual_created_at_ts for entity in snapshot.entities),
                *(
                    relation.analyst_record.created_at_ts
                    for relation in snapshot.relations
                    if relation.analyst_record is not None
                ),
                brief.updated_at_ts if brief is not None else None,
            ]
            summaries.append(
                CaseSummary(
                    **case.model_dump(),
                    source_count=len(snapshot.sources),
                    open_review_count=sum(
                        review.status == "open" for review in snapshot.reviews
                    ),
                    updated_at_ts=max(
                        (ts for ts in activity if ts is not None), default=None
                    ),
                )
            )
        return summaries

    def get_case(self, case_id: str) -> CaseInfoV2:
        return self.get_snapshot(case_id).case

    def get_snapshot(self, case_id: str, *, version: int | None = None) -> SnapshotV2:
        snapshot = self._snapshots.get(case_id)
        if snapshot is None:
            raise not_found()
        if version is not None and version != snapshot.version:
            raise stale_version(
                reason="graph_version_changed", version=snapshot.version
            )
        return snapshot

    def get_relation_evidence(
        self, case_id: str, relation_id: str, *, snapshot_version: int | None = None
    ) -> RelationEvidenceResponse:
        self.get_snapshot(case_id, version=snapshot_version)
        response = self._evidence[case_id].get(relation_id)
        if response is None:
            raise not_found()
        return response

    def get_snapshot_entry(self, case_id: str) -> tuple[SnapshotV2, str]:
        return self.get_snapshot(case_id), self._etags[case_id]

    def list_sources(self, case_id: str) -> list[SourceV2]:
        return self.get_snapshot(case_id).sources

    def read_source_chunks(
        self, case_id: str, source_id: str, *, snapshot_version: int
    ) -> tuple[Chunk, ...]:
        """Rebuild official-sample chunks from the manifest's original text [F6]."""
        snapshot = self.get_snapshot(case_id, version=snapshot_version)
        if not any(source.id == source_id for source in snapshot.sources):
            raise not_found("Source is missing")
        key = case_id, source_id
        if key not in self._source_chunks:
            self._source_chunks[key] = self._load_source_chunks(case_id, source_id)
        return self._source_chunks[key]

    def _load_source_chunks(self, case_id: str, source_id: str) -> tuple[Chunk, ...]:
        relative = self._source_paths.get(case_id, {}).get(source_id)
        if relative is not None:
            root = self._directories[case_id]
            path = (root / relative).resolve()
            if path.is_relative_to(root / "sources") and path.is_file():
                try:
                    text = path.read_text(encoding="utf-8")
                except (OSError, UnicodeError):
                    return ()
                if text.strip():
                    return tuple(chunk_text(normalize_text(text)))

        descriptions = [
            image.description_zh.strip()
            for draft in self.list_image_drafts(case_id)
            if draft.confirmed_source_id == source_id
            for image in draft.images
            if image.description_zh.strip()
        ]
        return tuple(chunk_text("\n\n".join(descriptions)))

    def list_decisions(self, case_id: str) -> list[DecisionRecordV2]:
        self.get_case(case_id)
        return self._decisions[case_id]

    def get_source(self, source_id: str) -> SourceV2:
        matches = [
            source
            for snapshot in self._snapshots.values()
            for source in snapshot.sources
            if source.id == source_id
        ]
        if len(matches) != 1:
            raise not_found()
        return matches[0]

    def get_brief(self, case_id: str) -> CaseBrief:
        self.get_case(case_id)
        return self._briefs.get(case_id, CaseBrief(version=0, text="", updated_at_ts=0))

    def list_image_drafts(self, case_id: str) -> list[ImageDraft]:
        self.get_case(case_id)
        return self._drafts.get(case_id, [])

    def get_image_draft(self, draft_id: str) -> ImageDraft:
        matches = [
            draft
            for drafts in self._drafts.values()
            for draft in drafts
            if draft.id == draft_id
        ]
        if len(matches) != 1:
            raise not_found()
        return matches[0]

    def get_image_bytes(self, case_id: str, image_id: str) -> tuple[bytes, str]:
        known = {
            image
            for source in self.list_sources(case_id)
            for image in (
                [] if "image_ids" not in source.model_fields_set else source.image_ids
            )
        }
        known.update(
            image.image_id
            for draft in self.list_image_drafts(case_id)
            for image in draft.images
        )
        known.update(
            evidence.image_id
            for response in self._evidence[case_id].values()
            for evidence in response.evidences
            if "image_id" in evidence.model_fields_set
        )
        root = self._directories.get(case_id)
        if root is None or image_id not in known or Path(image_id).name != image_id:
            raise not_found()
        candidates = [
            Path("images") / f"{image_id}.{extension}"
            for extension in ("png", "jpg", "jpeg", "webp", "gif")
        ]
        if relative := self._image_paths.get(case_id, {}).get(image_id):
            candidates.append(relative)
        for candidate in candidates:
            path = (root / candidate).resolve()
            if path.is_relative_to(root) and path.is_file():
                data = path.read_bytes()
                if mime := detect_image_mime(data):
                    return data, mime
        raise not_found()


def validate_v2_bundle(
    snapshot_data: object, evidence_map: object
) -> tuple[SnapshotV2, dict[str, RelationEvidenceResponse]]:
    """Validate a decoded snapshot and its complete per-relation evidence map."""
    snapshot = SnapshotV2.model_validate(snapshot_data)
    responses = _EVIDENCE_MAP.validate_python(evidence_map, strict=True)

    def unique_ids(ids: list[str], kind: str) -> set[str]:
        unique = set(ids)
        if len(unique) != len(ids):
            raise ValueError(f"Duplicate {kind} ID")
        return unique

    relation_ids = unique_ids(
        [relation.id for relation in snapshot.relations], "relation"
    )
    if responses.keys() != relation_ids:
        raise ValueError("Evidence map must have one entry per snapshot relation")

    projected_entity_ids = [entity.id for entity in snapshot.entities]
    raw_entity_ids = unique_ids(
        projected_entity_ids
        + [
            member.id
            for entity in snapshot.entities
            for member in entity.merged_members
        ],
        "entity",
    )
    entity_ids = set(projected_entity_ids)
    source_ids = unique_ids([source.id for source in snapshot.sources], "source")
    review_ids = unique_ids([review.id for review in snapshot.reviews], "review")
    unique_ids(
        [detail.id for response in responses.values() for detail in response.evidences],
        "evidence",
    )
    details = {
        (relation_id, detail.id): detail
        for relation_id, response in responses.items()
        for detail in response.evidences
    }
    provenance_fields = {"source_id", "reliability_tier", "synthetic", "located"}
    relations = []
    for relation in snapshot.relations:
        if {relation.from_entity, relation.to_entity} - entity_ids:
            raise ValueError(f"Unknown projected endpoint on relation {relation.id}")
        if {relation.raw_from_entity, relation.raw_to_entity} - raw_entity_ids:
            raise ValueError(f"Unknown raw endpoint on relation {relation.id}")
        if set(relation.open_review_ids) - review_ids:
            raise ValueError(f"Unknown review on relation {relation.id}")
        response = responses[relation.id]
        if response.relation_id != relation.id:
            raise ValueError(f"Evidence map key does not match relation {relation.id}")
        for evidence in [*relation.evidences, *response.evidences]:
            if evidence.source_id not in source_ids:
                raise ValueError(f"Unknown source on evidence {evidence.id}")
        unique_ids([summary.id for summary in relation.evidences], "evidence summary")
        for summary in relation.evidences:
            detail = details.get((relation.id, summary.id))
            if detail is None:
                raise ValueError(f"Missing evidence detail on relation {relation.id}")
            if summary.model_dump(include=provenance_fields) != detail.model_dump(
                include=provenance_fields
            ):
                raise ValueError(f"Mismatched provenance on evidence {summary.id}")
        if len(response.evidences) != relation.evidence_count:
            raise ValueError(f"Evidence count does not match relation {relation.id}")
        if relation.is_unsourced_hypothesis != is_unsourced_hypothesis(
            dict(relation), relation.evidence_count
        ):
            raise ValueError(f"Hypothesis flag does not match relation {relation.id}")
        has_synthetic = any(detail.synthetic for detail in response.evidences)
        if relation.has_synthetic_evidence != has_synthetic:
            relation = relation.model_copy(
                update={"has_synthetic_evidence": has_synthetic}
            )
        relations.append(relation)

    for review in snapshot.reviews:
        linked_ids = set(review.conflict_relation_ids)
        linked_ids.update(
            relation_id
            for relation_id in (review.target_relation_id, review.trigger_relation_id)
            if relation_id is not None
        )
        if linked_ids - relation_ids:
            raise ValueError(f"Unknown relation on review {review.id}")
        if (
            review.trigger_evidence_id is not None
            and (review.target_relation_id, review.trigger_evidence_id) not in details
        ):
            raise ValueError(
                f"Unknown trigger evidence on review {review.id} for its target"
            )
    timeline = build_timeline_summary(
        snapshot.entities, relations, snapshot.sources, snapshot.case.timezone
    )
    return snapshot.model_copy(
        update={"relations": relations, "timeline": timeline}
    ), responses


def load_minimal_v2_bundle() -> tuple[SnapshotV2, dict[str, RelationEvidenceResponse]]:
    path = Path(__file__).with_name("minimal_v2.json")
    bundle = json.loads(path.read_text(encoding="utf-8"))
    return validate_v2_bundle(bundle["snapshot"], bundle["evidence"])
