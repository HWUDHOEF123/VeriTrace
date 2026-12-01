"""Scoped VeriTrace v2 analyst commands and their wire responses [F1][F2][F4]."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from pydantic import MISSING, TypeAdapter, ValidationError

from app.api.decisions import graph_decision_records
from app.errors import AppError, not_found, stale_version
from app.providers import JsonClassifierProvider
from app.review.matcher import RelationMatcher, classification_thinking
from app.review.models import CandidateRelation, ConflictProposalPlan, IncomingClaim
from app.review.relation_assist import complete_manual_relation
from app.store.agent_writes import AgentMutation
from app.v2_schemas import (
    CheckRelationConflictsRequest,
    CheckRelationConflictsResponse,
    ConflictCreateRequest,
    CreateRelationRequest,
    DecisionRecordV2,
    EvidenceDetail,
    ObjectDeleteTargets,
    ObjectDeletionPreviewV2,
    ObjectDeletionRequestV2,
    PatchRelationRequest,
    PatchRelationResponse,
    PatchRelationTimesRequest,
    PatchSourceTitleRequest,
    PutManualEntityRequest,
    RelationEvidenceResponse,
    ReviewResolveRequest,
    SourceDeletePreviewRequest,
    SourceDeletionPreviewV2,
    SourceDeletionRequestV2,
    ThinkingLevel,
    VersionResponse,
)
from app.v2_store import V2Neo4jStore

_REVIEW_RESOLUTION = TypeAdapter(ReviewResolveRequest)


def _validate(validate, request):
    try:
        return validate(request)
    except ValidationError as exc:
        raise AppError.validation_failed(exc.errors()) from exc


def _evidence_details(rows: Sequence[Mapping[str, Any]]) -> list[EvidenceDetail]:
    evidence = []
    for props in rows:
        detail = {
            key: props.get(key)
            for key in EvidenceDetail.model_fields
            if key
            not in {
                "image_id",
                "transcription_origin",
                "reliability_tier",
                "record_kind",
            }
        }
        detail["reliability_tier"] = props["source_tier"]
        for key in ("image_id", "transcription_origin"):
            if props.get(key) is not None:
                detail[key] = props[key]
        evidence.append(EvidenceDetail.model_validate(detail))
    return evidence


class V2CaseService:
    """The caller supplies the already-authorized case scope."""

    def __init__(
        self,
        store: V2Neo4jStore,
        matcher: RelationMatcher | None = None,
        *,
        classifier_provider: JsonClassifierProvider | None = None,
        llm_model: str = "",
    ) -> None:
        self._store = store
        self._matcher = matcher
        self._classifier_provider = classifier_provider
        self._llm_model = llm_model

    async def create_relation(
        self,
        *,
        group_id: str,
        case_id: str,
        request: CreateRelationRequest | Mapping,
        agent: AgentMutation | None = None,
    ) -> dict[str, Any]:
        body = _validate(CreateRelationRequest.model_validate, request)
        assert not body.auto_complete, (
            "Prepare relation suggestions before entering the case command"
        )
        data = body.model_dump(exclude={"auto_complete", "fallback_valid_at_ts"})
        return await self._store.create_manual_relation(
            group_id=group_id,
            case_id=case_id,
            expected_version=data.pop("version"),
            **({"agent": agent} if agent else {}),
            **data,
        )

    async def prepare_relation(
        self, *, group_id: str, case_id: str, request: CreateRelationRequest
    ) -> CreateRelationRequest:
        """Read only the pinned case and endpoints before requesting F2 suggestions."""
        context = await self._store.read_relation_autocomplete_context(
            group_id, case_id, request.from_entity, request.to_entity
        )
        if context is None:
            version, _, _ = await self._store.get_case_versions(group_id, case_id)
            if version != request.version:
                raise stale_version(reason="graph_version_changed", version=version)
            raise not_found("Case or relation endpoint is missing")
        if context["version"] != request.version:
            raise stale_version(
                reason="graph_version_changed", version=context["version"]
            )
        fallback = request.fallback_valid_at_ts
        if fallback is None:
            fallback = context["created_at_ts"] or 0
        suggested = await complete_manual_relation(
            self._classifier_provider,
            model=self._llm_model,
            from_name=context["from_name"],
            to_name=context["to_name"],
            statement=request.statement,
            case_timezone=context["timezone"],
            fallback_valid_at_ts=fallback,
            valid_at_ts=request.valid_at_ts,
        )
        data = request.model_dump()
        for field in (
            "relation_type",
            "predicate",
            "modality",
            "valid_at_ts",
            "invalid_at_ts",
            "asserted_by",
        ):
            if data[field] is None:
                data[field] = getattr(suggested, field)
        if not data["tags"]:
            data["tags"] = suggested.tags
        if (
            data["invalid_at_ts"] is not None
            and data["invalid_at_ts"] <= data["valid_at_ts"]
        ):
            data["invalid_at_ts"] = None
        data["auto_complete"] = False
        return _validate(CreateRelationRequest.model_validate, data)

    async def patch_relation(
        self,
        *,
        group_id: str,
        case_id: str,
        relation_id: str,
        request: PatchRelationRequest | Mapping,
        hidden: bool | MISSING = MISSING,
        agent: AgentMutation | None = None,
    ) -> PatchRelationResponse | dict[str, Any]:
        data = _validate(PatchRelationRequest.model_validate, request).model_dump()
        result = await self._store.patch_relation(
            group_id=group_id,
            case_id=case_id,
            relation_id=relation_id,
            expected_version=data.pop("version"),
            hidden=hidden,
            **({"agent": agent} if agent else {}),
            **data,
        )
        return result if agent else PatchRelationResponse.model_validate(result)

    async def patch_relation_times(
        self,
        *,
        group_id: str,
        case_id: str,
        relation_id: str,
        request: PatchRelationTimesRequest | Mapping,
        agent: AgentMutation | None = None,
    ) -> dict[str, Any]:
        data = _validate(PatchRelationTimesRequest.model_validate, request).model_dump()
        return await self._store.patch_relation_times(
            group_id=group_id,
            case_id=case_id,
            relation_id=relation_id,
            expected_version=data.pop("version"),
            **({"agent": agent} if agent else {}),
            **data,
        )

    async def plan_relation_conflicts(
        self,
        *,
        group_id: str,
        case_id: str,
        relation_id: str,
        request: CheckRelationConflictsRequest,
        thinking_level: ThinkingLevel = "off",
        case_timezone: str = "UTC",
    ) -> tuple[dict[str, int], list[ConflictProposalPlan]]:
        relation = await self._store.read_conflict_check_relation(
            group_id, case_id, relation_id, expected_version=request.version
        )
        rows = await self._store.recall_candidate_relations(
            group_id=group_id,
            from_entity=relation["raw_from_entity"],
            to_entity=relation["raw_to_entity"],
            embedding=relation.get("embedding"),
            exclude_relation_id=relation_id,
        )
        candidates = [
            CandidateRelation.model_validate(
                row["relation"]
                | {
                    "raw_from_entity": row["from_entity"],
                    "raw_to_entity": row["to_entity"],
                }
            )
            for row in rows
        ]
        claim = IncomingClaim.model_validate(
            relation
            | {
                "statement": relation.get("statement_override")
                or relation.get("statement")
                or "",
                "source_tier": relation.get("best_source_tier"),
                "effective_confidence": relation.get("confidence"),
            }
        )
        if self._matcher is None:
            raise RuntimeError("Conflict check matcher is not configured")
        token = classification_thinking.set(thinking_level)
        try:
            plan, audit = await self._matcher.match(
                claim, candidates, conflict_check=True, case_timezone=case_timezone
            )
        finally:
            classification_thinking.reset(token)
        return audit.assessed_candidate_versions | {
            relation_id: relation["version"]
        }, plan.conflicts

    async def publish_relation_conflicts(
        self,
        *,
        group_id: str,
        case_id: str,
        relation_id: str,
        expected_version: int,
        assessed_versions: Mapping[str, int],
        conflicts: Sequence[ConflictProposalPlan],
    ) -> CheckRelationConflictsResponse:
        result = await self._store.publish_relation_conflicts(
            group_id=group_id,
            case_id=case_id,
            relation_id=relation_id,
            expected_version=expected_version,
            assessed_versions=assessed_versions,
            conflicts=conflicts,
        )
        return CheckRelationConflictsResponse.model_validate(result)

    async def create_manual_conflict(
        self, *, group_id: str, case_id: str, request: ConflictCreateRequest | Mapping
    ) -> dict[str, Any]:
        data = _validate(ConflictCreateRequest.model_validate, request).model_dump()
        return await self._store.create_manual_conflict(
            group_id=group_id,
            case_id=case_id,
            expected_version=data.pop("version"),
            **data,
        )

    async def resolve_review(
        self,
        *,
        group_id: str,
        case_id: str,
        review_id: str,
        request: ReviewResolveRequest | Mapping,
        expected_version: int | None = None,
        expected_target_versions: Mapping[str, int] | None = None,
        agent: AgentMutation | None = None,
    ) -> dict[str, Any]:
        data = _validate(_REVIEW_RESOLUTION.validate_python, request).model_dump()
        body_target_versions = data.pop("expected_target_versions", None)
        return await self._store.resolve_review(
            group_id=group_id,
            case_id=case_id,
            review_id=review_id,
            expected_review_version=data.pop("version"),
            expected_version=expected_version,
            expected_target_versions=expected_target_versions
            if expected_target_versions is not None
            else body_target_versions,
            **({"agent": agent} if agent else {}),
            **data,
        )

    async def undo_decision(
        self,
        *,
        group_id: str,
        case_id: str,
        decision_id: str,
        expected_version: int | None = None,
        agent: AgentMutation | None = None,
    ) -> VersionResponse:
        try:
            result = await self._store.undo_decision(
                group_id=group_id,
                case_id=case_id,
                decision_id=decision_id,
                expected_version=expected_version,
                **({"agent": agent} if agent else {}),
            )
        except AppError as exc:
            if (
                exc.code == "not_undoable"
                and (exc.details or {}).get("reason") == "target_revision_changed"
            ):
                raise stale_version(str(exc), reason="target_revision_changed") from exc
            raise
        return VersionResponse(version=result["version"])

    async def create_manual_entity(
        self,
        *,
        group_id: str,
        case_id: str,
        entity_id: str,
        request: PutManualEntityRequest | Mapping,
        expected_version: int | None = None,
    ) -> VersionResponse:
        data = _validate(PutManualEntityRequest.model_validate, request)
        result = await self._store.create_manual_entity(
            group_id=group_id,
            case_id=case_id,
            entity_id=entity_id,
            expected_version=expected_version,
            **data.model_dump(),
        )
        return VersionResponse.model_validate(result)

    async def patch_entity_overlay(
        self,
        *,
        group_id: str,
        case_id: str,
        entity_id: str,
        expected_version: int,
        display_name: str | None | MISSING = MISSING,
        hidden: bool | MISSING = MISSING,
        first_seen_override_ts: int | None | MISSING = MISSING,
    ) -> VersionResponse:
        result = await self._store.patch_entity_overlay(
            group_id=group_id,
            case_id=case_id,
            entity_id=entity_id,
            expected_version=expected_version,
            display_name=display_name,
            hidden=hidden,
            first_seen_override_ts=first_seen_override_ts,
        )
        return VersionResponse.model_validate(result)

    async def merge_entities(
        self,
        *,
        group_id: str,
        case_id: str,
        target_id: str,
        expected_version: int,
        canonical_name: str | None = None,
        member_id: str | None = None,
        member_ids: Sequence[str] | None = None,
        agent: AgentMutation | None = None,
    ) -> VersionResponse | dict[str, Any]:
        result = await self._store.merge_entities(
            group_id=group_id,
            case_id=case_id,
            member_id=member_id,
            target_id=target_id,
            expected_version=expected_version,
            canonical_name=canonical_name,
            **({"member_ids": member_ids} if member_ids is not None else {}),
            **({"agent": agent} if agent else {}),
        )
        return result if agent else VersionResponse(version=result["version"])

    async def update_visibility(
        self, *, group_id, case_id, request, agent: AgentMutation | None = None
    ) -> VersionResponse:
        result = await self._store.update_visibility(
            group_id=group_id,
            case_id=case_id,
            expected_version=request.version,
            entities={target.id: target.hidden for target in request.entities},
            relations={target.id: target.hidden for target in request.relations},
            **({"agent": agent} if agent else {}),
        )
        return VersionResponse.model_validate(result)

    async def split_merge_member(
        self, *, group_id: str, case_id: str, merge_id: str, expected_version: int
    ) -> VersionResponse:
        result = await self._store.split_merge_member(
            group_id, case_id, merge_id, expected_version=expected_version
        )
        return VersionResponse(version=result["version"])

    async def split_entity_member(
        self, *, group_id: str, case_id: str, member_id: str, expected_version: int
    ) -> VersionResponse:
        result = await self._store.split_entity_member(
            group_id=group_id,
            case_id=case_id,
            member_id=member_id,
            expected_version=expected_version,
        )
        return VersionResponse(version=result["version"])

    async def patch_source_title(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        request: PatchSourceTitleRequest,
    ) -> VersionResponse:
        version = await self._store.patch_source_title(
            group_id=group_id,
            case_id=case_id,
            source_id=source_id,
            expected_version=request.version,
            title=request.title,
        )
        return VersionResponse(version=version)

    async def preview_source_deletion(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        request: SourceDeletePreviewRequest | None = None,
    ) -> SourceDeletionPreviewV2:
        result = await self._store.preview_source_deletion(
            group_id=group_id,
            case_id=case_id,
            source_id=source_id,
            retain_relation_ids=request.retain_relation_ids if request else (),
        )
        return SourceDeletionPreviewV2.model_validate(result)

    async def cancel_source(
        self, *, group_id: str, case_id: str, source_id: str
    ) -> VersionResponse:
        result = await self._store.delete_source(
            group_id=group_id,
            case_id=case_id,
            source_id=source_id,
            expected_version=None,
            cancel=True,
        )
        return VersionResponse(version=result["version"])

    async def delete_source(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        expected_version: int,
        request: SourceDeletionRequestV2 | Mapping | None = None,
    ) -> VersionResponse:
        data = _validate(
            SourceDeletionRequestV2.model_validate, {} if request is None else request
        )
        result = await self._store.delete_source(
            group_id=group_id,
            case_id=case_id,
            source_id=source_id,
            expected_version=expected_version,
            retain_relation_ids=data.retain_relation_ids,
        )
        return VersionResponse(version=result["version"])

    async def preview_object_deletion(
        self, *, group_id: str, case_id: str, request: ObjectDeleteTargets | Mapping
    ) -> ObjectDeletionPreviewV2:
        data = _validate(ObjectDeleteTargets.model_validate, request)
        result = await self._store.preview_object_deletion(
            group_id=group_id, case_id=case_id, **data.model_dump()
        )
        return ObjectDeletionPreviewV2.model_validate(result)

    async def delete_objects(
        self, *, group_id: str, case_id: str, request: ObjectDeletionRequestV2 | Mapping
    ) -> VersionResponse:
        data = _validate(ObjectDeletionRequestV2.model_validate, request).model_dump()
        data.pop("version", None)
        result = await self._store.delete_objects(
            group_id=group_id,
            case_id=case_id,
            **data,
        )
        return VersionResponse(version=result["version"])

    async def read_relation_evidence(
        self,
        *,
        group_id: str,
        case_id: str,
        relation_id: str,
        snapshot_version: int | None,
    ) -> RelationEvidenceResponse:
        row = await self._store.read_relation_evidence_raw(
            group_id, case_id, relation_id, snapshot_version=snapshot_version
        )
        if row is None:
            raise not_found("Relation is missing")
        if snapshot_version is not None and row["version"] != snapshot_version:
            raise stale_version(reason="graph_version_changed", version=row["version"])
        return RelationEvidenceResponse(
            relation_id=relation_id, evidences=_evidence_details(row["evidences"])
        )

    async def read_relations_evidence_batch(
        self,
        *,
        group_id: str,
        case_id: str,
        relation_ids: Sequence[str],
        snapshot_version: int | None = None,
    ) -> dict[str, list[EvidenceDetail]]:
        rows = await self._store.read_relations_evidence_batch_raw(
            group_id, case_id, relation_ids, snapshot_version=snapshot_version
        )
        if set(relation_ids) - rows.keys():
            raise not_found("Relation is missing")
        return {
            key: _evidence_details(rows[key]["evidences"])
            for key in dict.fromkeys(relation_ids)
        }

    async def read_committed_chunks(
        self,
        *,
        group_id: str,
        case_id: str,
        source_id: str,
        snapshot_version: int,
        start_chunk_index: int,
        limit: int,
        with_offsets: bool = False,
    ) -> list[tuple[int, str]] | list[tuple[int, int | None, str]]:
        return await self._store.read_committed_chunks(
            group_id=group_id,
            case_id=case_id,
            source_id=source_id,
            snapshot_version=snapshot_version,
            start_chunk_index=start_chunk_index,
            limit=limit,
            with_offsets=with_offsets,
        )

    async def list_decisions(
        self, *, group_id: str, case_id: str, limit: int = 30
    ) -> list[DecisionRecordV2]:
        rows = await self._store.list_decisions(group_id, case_id, limit)
        return graph_decision_records(rows, case_id)
