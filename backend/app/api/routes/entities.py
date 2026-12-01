"""Entity editing, visibility, merges, and object deletion [F2][08]."""

from __future__ import annotations

import re
from typing import Annotated

from fastapi import Request
from pydantic import (
    MISSING,
    Field,
    model_validator,
)

from app.api.http_support import (
    case_group_id,
    mutate,
)
from app.api.routes import (
    CASE_PATH,
    CaseRevision,
    case_router,
)
from app.v2_schemas import (
    ObjectDeleteTargets,
    ObjectDeletionPreviewV2,
    ObjectDeletionRequestV2,
    PutManualEntityRequest,
    UpdateManualEntityRequest,
    UpdateVisibilityRequest,
    VersionResponse,
)

router = case_router()


_MANUAL_ENTITY = CASE_PATH + "/manual-entities/{entity_id}"


class EntityOverlayBody(CaseRevision):
    display_name: str | None | MISSING = MISSING
    first_seen_override_ts: int | None | MISSING = MISSING


# Use Python's whitespace rules to match the storage identity check.
_MergeId = Annotated[str, Field(pattern=re.compile(r"\S"))]


class _MergeTarget(CaseRevision):
    canonical_id: _MergeId
    canonical_name: str | None = None


class MergeBody(_MergeTarget):
    alias_id: _MergeId


class BatchMergeBody(_MergeTarget):
    alias_ids: list[_MergeId] = Field(min_length=1)

    @model_validator(mode="after")
    def _check_aliases(self):
        if len(set(self.alias_ids)) != len(self.alias_ids):
            raise ValueError("Alias IDs must be unique")
        if self.canonical_id in self.alias_ids:
            raise ValueError("Alias IDs must exclude the canonical ID")
        return self


@router.put(_MANUAL_ENTITY)
async def create_manual_entity(
    request: Request, case_id: str, entity_id: str, body: PutManualEntityRequest
) -> VersionResponse:
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.create_manual_entity,
        entity_id=entity_id,
        request=body,
    )


@router.patch(_MANUAL_ENTITY)
async def update_manual_entity(
    request: Request, case_id: str, entity_id: str, body: UpdateManualEntityRequest
) -> VersionResponse:
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.create_manual_entity,
        entity_id=entity_id,
        expected_version=body.version,
        request=PutManualEntityRequest.model_validate(
            body.model_dump(exclude={"version"})
        ),
    )


@router.patch(CASE_PATH + "/entities/{entity_id}/overlay")
async def patch_entity_overlay(
    request: Request, case_id: str, entity_id: str, body: EntityOverlayBody
) -> VersionResponse:
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.patch_entity_overlay,
        entity_id=entity_id,
        expected_version=body.version,
        **body.model_dump(exclude={"version"}),
    )


@router.patch(CASE_PATH + "/visibility")
async def update_visibility(
    request: Request, case_id: str, body: UpdateVisibilityRequest
) -> VersionResponse:
    return await mutate(
        request, case_id, request.app.state.case_service.update_visibility, request=body
    )


@router.post(CASE_PATH + "/merges")
async def merge_entities(
    request: Request, case_id: str, body: MergeBody | BatchMergeBody
) -> VersionResponse:
    members = (
        {"member_id": body.alias_id}
        if isinstance(body, MergeBody)
        else {"member_ids": body.alias_ids}
    )
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.merge_entities,
        target_id=body.canonical_id,
        canonical_name=body.canonical_name,
        expected_version=body.version,
        **members,
    )


@router.post(CASE_PATH + "/merges/{merge_id}/split")
async def split_member(
    request: Request, case_id: str, merge_id: str, body: CaseRevision
) -> VersionResponse:
    return await mutate(
        request,
        case_id,
        request.app.state.case_service.split_merge_member,
        merge_id=merge_id,
        expected_version=body.version,
    )


@router.post(CASE_PATH + "/objects/delete-preview")
async def preview_object_deletion(
    request: Request, case_id: str, body: ObjectDeleteTargets
) -> ObjectDeletionPreviewV2:
    return await request.app.state.case_service.preview_object_deletion(
        group_id=case_group_id(request, case_id), case_id=case_id, request=body
    )


@router.post(CASE_PATH + "/objects/delete")
async def delete_objects(
    request: Request, case_id: str, body: ObjectDeletionRequestV2
) -> VersionResponse:
    return await mutate(
        request, case_id, request.app.state.case_service.delete_objects, request=body
    )
