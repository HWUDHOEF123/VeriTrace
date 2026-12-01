"""F1/F2/F4 chunk extraction, graph-dependent planning, and atomic publication."""

from __future__ import annotations

import json
import logging
import re
from collections import defaultdict
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from itertools import chain
from typing import Any, Protocol, TypedDict
from uuid import NAMESPACE_URL, uuid5

from pydantic import TypeAdapter

from app.config import Settings, get_settings
from app.errors import AppError, invalid_state, stale_version
from app.graph.extractor import GraphExtractor
from app.graph.extractor_types import ExtractionResult, RawExtraction
from app.intake.chunk_checkpoint import (
    _extraction_inputs,
    _raw_checkpoint,
    _raw_fingerprint,
    _saved_raw,
)
from app.intake.excerpt_alignment import _excerpt, _Span, _unit
from app.intake.tiering import parse_case_timezone
from app.neo4j_store import source_image_ids
from app.review.matcher import RelationMatcher, classification_thinking
from app.review.models import (
    CandidateRelation,
    ChunkReplayAudit,
    EvidenceRecord,
    IncomingClaim,
    RelationStateInput,
    ReliabilityTier,
    review_dedup_key,
)
from app.review.projection import (
    compute_origin_key,
    derive_confidence,
    is_conflict_exempt,
    material_conflict_members,
    project_relation,
)
from app.store.relations import RELATION_RECALL_LIMIT, select_candidate_rows
from app.v2_schemas import SourceStage, ThinkingLevel
from app.v2_store import Props, PublishChunkPlan, V2Neo4jStore

logger = logging.getLogger(__name__)
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_MAX_PUBLISH_ATTEMPTS = 3
_PARENTHETICAL_ALIAS = re.compile(r"[()（）]")
_SOURCE_TIER = TypeAdapter(ReliabilityTier)


class ChunkPublishReceipt(TypedDict):
    chunk_id: str
    source_id: str
    episode_name: str
    version: int
    attempt_token: str


class ChunkEmbedder(Protocol):
    async def create_batch(self, input_data_list: list[str]) -> list[list[float]]: ...


@dataclass(slots=True)
class _PreparedChunk:
    extraction: ExtractionResult
    embeddings: list[list[float]]
    excerpts: list[_Span | str | None]


_PREPARED = TypeAdapter(_PreparedChunk)


def _stable_id(group_id: str, episode_name: str, kind: str, *parts: str) -> str:
    return str(uuid5(NAMESPACE_URL, json.dumps([group_id, episode_name, kind, *parts])))


def _reference_ts(source: Props) -> int:
    if (timestamp := source.get("reference_time_ts")) is not None:
        return timestamp
    if (native_time := source.get("reference_time")) is None:
        raise invalid_state("Source has no episode reference time")
    return (native_time.to_native() - _EPOCH) // timedelta(milliseconds=1)


class V2ChunkIngestionPipeline:
    def __init__(
        self,
        *,
        store: V2Neo4jStore,
        extractor: GraphExtractor,
        matcher: RelationMatcher,
        embedder: ChunkEmbedder | None = None,
        before_publish_hook: Callable[[int], Awaitable[None]] | None = None,
    ) -> None:
        self._store = store
        self._extractor = extractor
        self._matcher = matcher
        # Keep the compatibility attribute used by the prefetch tests.
        self._embedder = embedder
        self._before_publish_hook = before_publish_hook

    async def prefetch_chunk(
        self,
        *,
        group_id: str,
        case_id: str,
        source: Props,
        chunk: Props,
        case_timezone: str,
        case_brief: str,
        known_aliases: Sequence[tuple[str, Sequence[str]]],
        settings: Settings,
    ) -> None:
        if chunk.get("status") != "pending" or chunk.get("claim_token"):
            return
        inputs = _extraction_inputs(
            group_id, source, chunk, case_timezone, case_brief, known_aliases
        )
        reference_ts = _reference_ts(source)
        fingerprint = _raw_fingerprint(inputs, reference_ts, source, settings)
        if _saved_raw(chunk, fingerprint) is not None:
            return
        raw = await self._extractor.extract_raw(
            **inputs, reference_time=_EPOCH + timedelta(milliseconds=reference_ts)
        )
        await self._store.save_chunk_replay_audit(
            group_id=group_id,
            case_id=case_id,
            source_id=source["id"],
            chunk_id=chunk["id"],
            attempt_token=None,
            raw_extraction_json=_raw_checkpoint(raw, fingerprint),
        )

    async def ingest_chunk(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        chunk_id: str,
        attempt_token: str,
        replace_attempt_token: str | None = None,
        case_timezone: str = "UTC",
        case_brief: str = "",
        known_aliases: Sequence[tuple[str, Sequence[str]]] = (),
        on_stage: Callable[[SourceStage], Awaitable[None]] | None = None,
        settings: Settings | None = None,
    ) -> ChunkPublishReceipt:
        attempt = {
            "group_id": group_id,
            "case_id": case_id,
            "source_id": source_id,
            "chunk_id": chunk_id,
            "attempt_token": attempt_token,
        }
        claimed = await self._store.claim_chunk(
            **attempt, replace_attempt_token=replace_attempt_token
        )
        if "receipt" in claimed:
            return claimed["receipt"]
        chunk, source = claimed["chunk"], claimed["source"]
        chunk_index, content = chunk["chunk_index"], chunk["text"]
        reference_ts = _reference_ts(source)
        reference_time = _EPOCH + timedelta(milliseconds=reference_ts)
        source_tier = _SOURCE_TIER.validate_python(
            source.get("reliability_tier", source.get("tier"))
        )
        origin_key = source.get("origin_key")
        speaker = (source.get("speaker") or "").strip()
        fetch_url = source.get("url")
        image_ids = source_image_ids(source) or []
        page_starts = json.loads(source.get("image_page_starts_json") or "[]")
        chunk_start = chunk.get("start", 0 if chunk_index == 0 else None)
        machine_transcription = source.get("transcription_origin") == "machine"
        extraction_inputs = _extraction_inputs(
            group_id, source, chunk, case_timezone, case_brief, known_aliases
        )
        thinking_level: ThinkingLevel = extraction_inputs["thinking_level"]
        classification = source.get("pinned_thinking_classification", "off")
        raw_fingerprint = _raw_fingerprint(
            extraction_inputs, reference_ts, source, settings or get_settings()
        )
        fingerprint = sha256(
            json.dumps(
                [
                    extraction_inputs,
                    raw_fingerprint,
                    reference_ts,
                    source_tier,
                    classification,
                    origin_key or compute_origin_key(speaker or fetch_url),
                    machine_transcription,
                ],
                sort_keys=True,
            ).encode()
        ).hexdigest()
        raw = _saved_raw(chunk, raw_fingerprint)
        saved = json.loads(chunk.get("replay_audit_json") or "{}")
        if saved.get("input_fingerprint") != fingerprint or (
            chunk.get("raw_extraction_json") and raw is None
        ):
            saved = {}
        prepared = (
            _PREPARED.validate_python(saved["prepared"])
            if "prepared" in saved
            else None
        )
        audits = saved.get("claims", {})
        diagnostics = saved.get("diagnostics", [])
        episode_name = f"{source_id}:{chunk_index}"
        episode_id = _stable_id(group_id, episode_name, "episode")
        for number in range(1, _MAX_PUBLISH_ATTEMPTS + 1):
            try:
                if prepared is None:
                    if on_stage is not None:
                        await on_stage("extracting_graph")
                    if raw is None:
                        raw = await self._extractor.extract_raw(
                            **extraction_inputs, reference_time=reference_time
                        )
                        receipt = await self._store.save_chunk_replay_audit(
                            **attempt,
                            raw_extraction_json=_raw_checkpoint(raw, raw_fingerprint),
                        )
                        if receipt is not None:
                            return receipt
                    extraction = await self._extractor.resolve(raw, group_id=group_id)
                    if (
                        extraction.group_id != group_id
                        or extraction.episode_name != episode_name
                    ):
                        raise invalid_state(
                            "Extraction does not belong to the claimed chunk"
                        )
                    if on_stage is not None:
                        await on_stage("embedding")
                    prepared = self._prepare_raw(extraction, raw, known_aliases)
                    saved = {
                        "input_fingerprint": fingerprint,
                        "prepared": _PREPARED.dump_python(
                            prepared, mode="json", fallback=str
                        ),
                    }
                    if diagnostics:
                        saved["diagnostics"] = diagnostics
                    receipt = await self._store.save_chunk_replay_audit(
                        **attempt, replay_audit=saved
                    )
                    if receipt is not None:
                        return receipt

                extraction = prepared.extraction
                existing_ids = {
                    entity.uuid for entity in extraction.entities if not entity.is_new
                }
                existing = await self._store.read_publication_entities(
                    group_id, existing_ids
                )
                if existing_ids != existing.keys():
                    prepared = None
                    audits = {}
                    diagnostics = list(
                        dict.fromkeys([*diagnostics, "resolution_invalidated"])
                    )
                    receipt = await self._store.save_chunk_replay_audit(
                        **attempt,
                        replay_audit={
                            "input_fingerprint": fingerprint,
                            "diagnostics": diagnostics,
                        },
                    )
                    if receipt is not None:
                        return receipt
                    raise stale_version(
                        "An extracted member was removed before planning",
                        reason="publication_targets_changed",
                    )

                observations = [
                    EvidenceRecord(
                        id=_stable_id(group_id, episode_name, "evidence", str(index)),
                        source_id=source_id,
                        lineage_id=source.get("lineage_id"),
                        origin_key=origin_key
                        or compute_origin_key(
                            speaker or (draft.asserted_by or "").strip() or fetch_url
                        ),
                        source_tier=source_tier,
                        chunk_index=chunk_index,
                        episode_id=episode_id,
                        raw_from_entity=draft.raw_from_entity,
                        raw_to_entity=draft.raw_to_entity,
                        statement=draft.statement,
                        modality=draft.modality,
                        asserted_by=draft.asserted_by,
                        auto_tags=draft.auto_tags,
                        valid_at_ts=draft.valid_at_ts,
                        invalid_at_ts=draft.invalid_at_ts,
                        reference_time_ts=reference_ts,
                        inferred_start_ts=(
                            draft.display_valid_at_ts
                            if draft.valid_at_ts is None
                            and draft.display_valid_at_ts != reference_ts
                            else None
                        ),
                        located="auto" if excerpt is not None else "none",
                        eligible_for_rule_1a=(
                            draft.valid_for_auto_verify
                            and excerpt is not None
                            and not machine_transcription
                        ),
                        diagnostics=draft.diagnostics
                        + (["unlocated_excerpt"] if excerpt is None else []),
                    )
                    for index, (draft, excerpt) in enumerate(
                        zip(extraction.claims, prepared.excerpts, strict=True)
                    )
                ]
                if on_stage is not None:
                    await on_stage("matching_conflicts")
                pin = classification_thinking.set(classification)
                try:
                    plan, accepted, audits = await self._plan(
                        prepared,
                        observations,
                        content,
                        episode_id,
                        audits,
                        chunk_start,
                        image_ids,
                        page_starts,
                        case_timezone,
                        case_id,
                    )
                finally:
                    classification_thinking.reset(pin)
                replay_audit = {
                    "input_fingerprint": fingerprint,
                    "claims": audits,
                }
                if diagnostics:
                    replay_audit["diagnostics"] = diagnostics
                receipt = await self._store.save_chunk_replay_audit(
                    **attempt, replay_audit=saved | replay_audit
                )
                if receipt is not None:
                    return receipt
                entities, entity_versions = await self._summaries(
                    extraction, existing, accepted, reference_time, thinking_level
                )
                plan = replace(
                    plan,
                    entities=entities,
                    target_versions=dict(plan.target_versions or {})
                    | {"Entity": entity_versions},
                    replay_audit=replay_audit,
                )
                if self._before_publish_hook is not None:
                    await self._before_publish_hook(number)
                if on_stage is not None:
                    await on_stage("publishing")
                return await self._store.publish_chunk_plan(
                    **attempt, expected_version=claimed["version"], plan=plan
                )
            except AppError as exc:
                if exc.code != "stale_version" or number == _MAX_PUBLISH_ATTEMPTS:
                    raise
                # Reclaim checks whether the token is still current before any more inference.
                claimed = await self._store.claim_chunk(**attempt)
                if "receipt" in claimed:
                    return claimed["receipt"]
        raise AssertionError("The bounded publish loop must return or raise")

    @staticmethod
    def _prepare_raw(
        extraction: ExtractionResult,
        raw: RawExtraction,
        known_aliases: Sequence[tuple[str, Sequence[str]]],
    ) -> _PreparedChunk:
        by_id = {claim.metadata.claim_id: claim.embedding for claim in raw.claims}
        embeddings = [_unit(by_id[claim.claim_id]) for claim in extraction.claims]
        excerpts = [None] * len(embeddings)
        if embeddings:
            names = defaultdict(set)
            for node in (*raw.nodes, *raw.materialized_nodes):
                if member := extraction.uuid_map.get(node.uuid):
                    names[member].add(node.name)
            for entity in extraction.entities:
                names[entity.uuid].add(entity.name)
                names[entity.uuid].update(
                    entity.attributes.get("vt_manual_aliases") or ()
                )
            for member_names in names.values():
                member_names.update(
                    part.strip()
                    for name in list(member_names)
                    for part in _PARENTHETICAL_ALIAS.split(name)
                    if part.strip()
                )
                for canonical, aliases in known_aliases:
                    group = (canonical, *aliases)
                    if member_names.intersection(group):
                        member_names.update(group)
            try:
                sentence_vectors = [_unit(vector) for vector in raw.sentence_embeddings]
                excerpts = [
                    _excerpt(
                        vector,
                        raw.sentence_spans,
                        sentence_vectors,
                        content=raw.content,
                        statement=claim.statement,
                        endpoints=(
                            sorted(names[claim.raw_from_entity]),
                            sorted(names[claim.raw_to_entity]),
                        ),
                        modality=claim.modality,
                        asserted_by=claim.asserted_by,
                    )
                    for vector, claim in zip(embeddings, extraction.claims, strict=True)
                ]
            except ValueError:
                logger.warning(
                    "Could not use chunk sentence embeddings; keeping the whole chunk",
                    exc_info=True,
                )
        return _PreparedChunk(extraction, embeddings, excerpts)

    async def _plan(
        self,
        prepared: _PreparedChunk,
        observations: list[EvidenceRecord],
        content: str,
        episode_id: str,
        prior_audits: Props,
        chunk_start: int | None,
        image_ids: list[str],
        page_starts: list[tuple[int, str]],
        case_timezone: str,
        case_id: str,
    ) -> tuple[PublishChunkPlan, set[str], Props]:
        extraction = prepared.extraction
        group_id, episode_name = extraction.group_id, extraction.episode_name
        roots = await self._store.get_active_root_map(group_id)
        zone = parse_case_timezone(case_timezone)
        new_relations: dict[str, Props] = {}
        staged: list[Props] = []
        staged_by_span: dict[_Span, list[CandidateRelation]] = defaultdict(list)
        assessed_versions: dict[str, int] = {}
        supports: dict[str, list[EvidenceRecord]] = defaultdict(list)
        evidence_rows, candidate_reviews, audits = [], [], {}
        accepted = set()

        recalled_by_claim = [
            await self._store.recall_candidate_relations(
                group_id=group_id,
                from_entity=draft.raw_from_entity,
                to_entity=draft.raw_to_entity,
                embedding=embedding,
            )
            for draft, embedding in zip(
                extraction.claims, prepared.embeddings, strict=True
            )
        ]
        recalled_relations = {
            row["relation"]["id"]: row["relation"]
            for row in chain.from_iterable(recalled_by_claim)
        }
        recalled_support = {}
        if recalled_relations:
            details = await self._store.read_relations_evidence_batch_raw(
                group_id, case_id, sorted(recalled_relations)
            )
            for relation_id, detail in details.items():
                relation = recalled_relations[relation_id]
                evidence = max(
                    (
                        row
                        for row in detail["evidences"]
                        if row["statement"] == relation.get("statement")
                        and row["modality"] == relation.get("modality")
                    ),
                    key=lambda row: (
                        row["located"] in {"auto", "manual"},
                        row["eligible_for_rule_1a"] is True,
                    ),
                    default=None,
                )
                if evidence is not None:
                    recalled_support[relation_id] = {
                        "supporting_excerpt": (evidence["excerpt"] or "")[:200] or None
                        if evidence["located"] in {"auto", "manual"}
                        else None,
                        "source_reference_time_ts": evidence.get("reference_time_ts"),
                    }

        for index, (draft, observation, embedding, excerpt, recalled) in enumerate(
            zip(
                extraction.claims,
                observations,
                prepared.embeddings,
                prepared.excerpts,
                recalled_by_claim,
                strict=True,
            )
        ):
            excerpt_start = excerpt_end = None
            if isinstance(excerpt, str):
                # Interrupted jobs may still carry the previous text-only checkpoint.
                start = content.find(excerpt)
                span = (start, start + len(excerpt)) if start >= 0 else None
            else:
                span = excerpt
                excerpt = content[span[0] : span[1]] if span is not None else content
            if span is not None and chunk_start is not None:
                excerpt_start, excerpt_end = (chunk_start + bound for bound in span)
            relation_id = _stable_id(group_id, episode_name, "relation", str(index))
            incoming = IncomingClaim(
                id=relation_id,
                relation_type=draft.relation_type,
                predicate=draft.predicate,
                display_valid_at_ts=draft.display_valid_at_ts,
                supporting_excerpt=excerpt[:200] if span is not None else None,
                source_reference_time_ts=observation.reference_time_ts,
                **observation.model_dump(
                    include={
                        "raw_from_entity",
                        "raw_to_entity",
                        "statement",
                        "modality",
                        "asserted_by",
                        "valid_at_ts",
                        "invalid_at_ts",
                        "source_tier",
                    }
                ),
            )
            duplicates = [
                candidate
                for candidate in staged_by_span.get(span, ())
                if self._matcher.is_staged_duplicate(incoming, candidate, zone)
            ]
            duplicate = duplicates[0] if len(duplicates) == 1 else None
            endpoints = (incoming.raw_from_entity, incoming.raw_to_entity)
            endpoint_roots = {roots.get(member, member) for member in endpoints}
            staged_rows = (
                row
                | {
                    "exact_endpoints": (row["from_entity"], row["to_entity"])
                    == endpoints,
                    # Neo4j's cosine score maps the dot product of unit vectors to [0, 1].
                    "score": (
                        1
                        + sum(
                            a * b
                            for a, b in zip(embedding, row["embedding"], strict=True)
                        )
                    )
                    / 2,
                }
                for row in staged
                if endpoint_roots & row["roots"]
            )
            candidates = {}
            for row in select_candidate_rows(
                chain(recalled, staged_rows), RELATION_RECALL_LIMIT
            ):
                candidate = CandidateRelation.model_validate(
                    row["relation"]
                    | recalled_support.get(row["relation"]["id"], {})
                    | {
                        "raw_from_entity": row["from_entity"],
                        "raw_to_entity": row["to_entity"],
                    }
                )
                if candidate.id not in new_relations and (
                    assessed_versions.setdefault(candidate.id, candidate.version)
                    != candidate.version
                ):
                    raise stale_version(
                        "A recalled relation changed during planning",
                        reason="publication_targets_changed",
                    )
                candidates[candidate.id] = candidate
            if duplicate is not None and duplicate.id not in candidates:
                if len(candidates) == RELATION_RECALL_LIMIT:
                    candidates.pop(next(reversed(candidates)))
                candidates[duplicate.id] = duplicate
            prior = prior_audits.get(relation_id)
            match, audit = await self._matcher.match(
                incoming,
                list(candidates.values()),
                replay_audit=ChunkReplayAudit.model_validate(prior)
                if prior is not None
                else None,
                case_timezone=case_timezone,
                staged_duplicate_id=duplicate.id if duplicate else None,
            )
            audits[relation_id] = audit.model_dump(mode="json")
            target_id = match.attach_to_relation_id or relation_id
            target = candidates.get(target_id)
            if match.create_new_relation:
                accepted.add(draft.claim_id)
                new_relations[relation_id] = {
                    "id": relation_id,
                    "from_entity": incoming.raw_from_entity,
                    "to_entity": incoming.raw_to_entity,
                    "relation_type": draft.relation_type,
                    "predicate": incoming.predicate,
                    "embedding": embedding,
                    "possible_duplicate_of": match.possible_duplicate_of,
                }
                staged_candidate = CandidateRelation.model_validate(
                    incoming.model_dump()
                    | {
                        "version": 1,
                        "confidence": derive_confidence(
                            incoming.source_tier, incoming.modality
                        ),
                        "best_source_tier": incoming.source_tier,
                    }
                )
                if span is not None:
                    staged_by_span[span].append(staged_candidate)
                staged.append(
                    {
                        "relation": staged_candidate.model_dump(),
                        "from_entity": incoming.raw_from_entity,
                        "to_entity": incoming.raw_to_entity,
                        "embedding": embedding,
                        "roots": endpoint_roots,
                    }
                )

            supports[target_id].append(observation)
            page_offset = excerpt_start if excerpt_start is not None else chunk_start
            image_id = next(
                (
                    image
                    for offset, image in reversed(page_starts)
                    if page_offset is not None and offset <= page_offset
                ),
                image_ids[0] if image_ids else None,
            )
            evidence_rows.append(
                observation.model_dump(mode="json", exclude={"lineage_id"})
                | {
                    "relation_id": target_id,
                    "from_entity": observation.raw_from_entity,
                    "to_entity": observation.raw_to_entity,
                    "excerpt": excerpt,
                    "excerpt_start": excerpt_start,
                    "excerpt_end": excerpt_end,
                    "image_id": image_id,
                    "symmetric_endpoints": (
                        target is not None
                        and target.raw_from_entity != observation.raw_from_entity
                    ),
                }
            )
            for conflict in match.conflicts:
                review_id = _stable_id(
                    group_id, episode_name, "conflict", *conflict.member_relation_ids
                )
                candidate_reviews.append(
                    {
                        "id": review_id,
                        "kind": "conflict",
                        "creation_origin": "auto",
                        "conflict_relation_ids": conflict.member_relation_ids,
                        "reason": conflict.reason,
                        "suggested_winner_id": conflict.suggested_winner_id,
                    },
                )
            for proposal in match.timeline_proposals:
                trigger_id = observation.id
                if proposal.trigger_kind == "relation":
                    trigger_id = proposal.trigger_relation_id or target_id
                review_id = _stable_id(
                    group_id,
                    episode_name,
                    "timeline",
                    proposal.target_relation_id,
                    trigger_id,
                )
                candidate_reviews.append(
                    {
                        "id": review_id,
                        "kind": "timeline_proposal",
                        "target_relation_id": proposal.target_relation_id,
                        f"trigger_{proposal.trigger_kind}_id": trigger_id,
                        "proposed_invalid_at_ts": proposal.proposed_invalid_at_ts,
                        "reason": proposal.reason,
                        "diagnostics": proposal.diagnostics,
                    },
                )

        review_references = [
            set(row["conflict_relation_ids"])
            if row["kind"] == "conflict"
            else {
                row[field]
                for field in ("target_relation_id", "trigger_relation_id")
                if field in row
            }
            for row in candidate_reviews
        ]
        review_existing_ids = set().union(*review_references) - new_relations.keys()
        any_status_keys, open_keys = (
            await self._store.read_review_keys(group_id, review_existing_ids)
            if review_existing_ids
            else (set(), set())
        )
        reviews, conflicted = [], set()
        seen_keys: set[tuple[Any, ...]] = set()
        for review, references in zip(
            candidate_reviews, review_references, strict=True
        ):
            key = review_dedup_key(review)
            stored_keys = (
                open_keys if "trigger_evidence_id" in review else any_status_keys
            )
            if key in stored_keys or key in seen_keys:
                continue
            if references - new_relations.keys() - assessed_versions.keys():
                raise stale_version(
                    "A review participant was not assessed during planning",
                    reason="publication_targets_changed",
                )
            seen_keys.add(key)
            reviews.append(review)
            if review["kind"] == "conflict":
                conflicted.update(references)

        existing_ids = (supports.keys() | conflicted) - new_relations.keys()
        (
            affected,
            projection_inputs,
            open_conflicts,
        ) = await self._store.read_publication_projection_context(
            group_id, existing_ids
        )
        if not existing_ids <= projection_inputs.keys():
            raise stale_version(
                "A projection target was removed during planning",
                reason="publication_targets_changed",
            )
        exempt_members = {
            i
            for i, row in projection_inputs.items()
            if is_conflict_exempt(
                row["relation"], len(row["evidence"]) + len(supports.get(i, ()))
            )
        }
        material = material_conflict_members(
            [
                *open_conflicts,
                *(row for row in reviews if row["kind"] == "conflict"),
            ],
            exempt_members,
        )
        relation_updates, evidence_versions = {}, {}
        for relation_id, state in projection_inputs.items():
            relation = state["relation"]
            if relation["version"] != assessed_versions.setdefault(
                relation_id, relation["version"]
            ):
                raise stale_version(
                    "A projection target changed during planning",
                    reason="publication_targets_changed",
                )
            if relation_id not in affected:
                continue
            if relation_id not in supports:
                # The only possible automatic state change here is a new material conflict.
                if (
                    relation_id in material
                    and relation.get("verification_origin", "auto") == "auto"
                    and relation.get("verification_state") != "unverified"
                ):
                    relation_updates[relation_id] = {"verification_state": "unverified"}
                continue
            stored = state["evidence"]
            authored = {}
            evidence_versions.update({item["id"]: item["version"] for item in stored})
            evidence = tuple(EvidenceRecord.model_validate(item) for item in stored)
            if (
                not stored
                and relation["origin"] == "manual"
                and not relation.get("evidence_deleted")
            ):
                for field in ("statement", "tags", "asserted_by"):
                    override = f"{field}_override"
                    if override not in relation and field in relation:
                        authored[override] = relation[field]
            projection = project_relation(
                RelationStateInput.model_validate(
                    relation
                    | authored
                    | {
                        "evidences": (*evidence, *supports[relation_id]),
                        "has_material_open_conflict": relation_id in material,
                    }
                )
            )
            relation_updates[relation_id] = authored | projection.model_dump(
                exclude={"verification_origin", "confidence_origin", "invalid_at_ts"}
            )
        for relation_id, row in new_relations.items():
            evidence = supports[relation_id]
            first = evidence[0]
            row.update(
                project_relation(
                    RelationStateInput(
                        origin="extracted",
                        evidences=tuple(evidence),
                        valid_at_ts=first.valid_at_ts,
                        display_valid_at_ts=first.valid_at_ts
                        if first.valid_at_ts is not None
                        else first.reference_time_ts,
                        invalid_at_ts=first.invalid_at_ts,
                        has_material_open_conflict=relation_id in material,
                    )
                ).model_dump()
            )

        return (
            PublishChunkPlan(
                episode={
                    "uuid": episode_id,
                    "name": episode_name,
                    "content": content,
                    "source": "text",
                    "source_description": "VeriTrace source chunk",
                    "entity_edges": [],
                },
                relations=list(new_relations.values()),
                evidences=evidence_rows,
                reviews=reviews,
                mention_entity_ids=extraction.mentioned_entity_uuids,
                target_versions={
                    "VT_Relation": assessed_versions,
                    "VT_Evidence": evidence_versions,
                },
                relation_updates=relation_updates,
            ),
            accepted,
            audits,
        )

    async def _summaries(
        self,
        extraction: ExtractionResult,
        existing: dict[str, Props],
        accepted: set[str],
        reference_time: datetime,
        thinking_level: ThinkingLevel,
    ) -> tuple[list[Props], dict[str, int]]:
        entities = [
            replace(
                entity,
                name=stored["name"],
                summary=stored.get("summary", ""),
                name_embedding=stored.get("name_embedding"),
            )
            if (stored := existing.get(entity.uuid)) is not None
            else entity
            for entity in extraction.entities
        ]
        if accepted:
            entities = await self._extractor.refresh_entity_summaries(
                replace(extraction, entities=entities),
                reference_time=reference_time,
                newly_accepted_claim_ids=accepted,
                thinking_level=thinking_level,
            )
        rows = [
            {
                "uuid": entity.uuid,
                "name": entity.name,
                "labels": entity.labels,
                "entity_type": entity.entity_type,
                "summary": entity.summary,
                "name_embedding": entity.name_embedding,
            }
            for entity in entities
            if entity.is_new
            or entity.summary != (existing[entity.uuid].get("summary") or "")
        ]
        return rows, {
            identity: row.get("version", 0) for identity, row in existing.items()
        }
