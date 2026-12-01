"""Case-scoped, two-transaction publication and analyst mutations for v2."""

from __future__ import annotations

from neo4j import AsyncGraphDatabase

from app.config import Settings
from app.store.base import Props, PublishChunkPlan, StoreBase, _rows  # noqa: F401
from app.store.chunk_reads import ChunkReadOps
from app.store.chunks import ChunkOps
from app.store.decisions import DecisionOps, decision_object_identity
from app.store.deletion import DeletionOps
from app.store.entities import EntityOps
from app.store.projection_io import (
    ProjectionOps,
    _project,  # noqa: F401
)
from app.store.reads import ReadOps
from app.store.relations import RelationOps
from app.store.reviews import ReviewOps
from app.store.schema import SchemaOps
from app.store.topology import TopologyOps

__all__ = [
    "Props",
    "PublishChunkPlan",
    "V2Neo4jStore",
    "decision_object_identity",
]


class V2Neo4jStore(
    SchemaOps,
    ReadOps,
    DecisionOps,
    EntityOps,
    TopologyOps,
    ReviewOps,
    ProjectionOps,
    RelationOps,
    DeletionOps,
    ChunkReadOps,
    ChunkOps,
    StoreBase,
):
    @classmethod
    def from_settings(cls, settings: Settings) -> V2Neo4jStore:
        return cls(
            AsyncGraphDatabase.driver(
                settings.neo4j_uri, auth=(settings.neo4j_user, settings.neo4j_password)
            )
        )
