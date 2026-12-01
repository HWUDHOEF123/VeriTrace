"""Assemble the public and protected VeriTrace v2 routers [08]."""

from fastapi import APIRouter

from app.api.routes import (
    CaseRevision,
    CreatedObject,
    DecisionResult,
    agent,
    cases,
    drafts,
    entities,
    imports,
    layout,
    relations,
    reviews,
    snapshot_events,
    sources,
    system,
)
from app.api.routes.cases import CreateCaseBody
from app.api.routes.entities import EntityOverlayBody
from app.v2_schemas import PatchRelationRequest

RelationPatchBody = PatchRelationRequest

__all__ = [
    "CaseRevision",
    "CreateCaseBody",
    "CreatedObject",
    "DecisionResult",
    "EntityOverlayBody",
    "RelationPatchBody",
    "public_router",
    "router",
]

public_router = APIRouter(prefix="/api/v1")
public_router.include_router(system.public_router)

router = APIRouter(prefix="/api/v1")
for module in (
    system,
    cases,
    snapshot_events,
    reviews,
    layout,
    relations,
    entities,
    sources,
    imports,
    drafts,
    agent,
):
    router.include_router(module.router)
