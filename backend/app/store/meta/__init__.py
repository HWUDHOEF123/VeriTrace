from __future__ import annotations

from neo4j import AsyncDriver

from app.config import Settings
from app.store.meta.base import MetaStoreBase
from app.store.meta.cases import CaseOps
from app.store.meta.decisions import DecisionOps
from app.store.meta.drafts import DraftOps
from app.store.meta.imports import ImportOps
from app.store.meta.layout import LayoutOps
from app.store.meta.schema import SchemaOps
from app.store.meta.sources import SourceOps


class Neo4jStore(
    SchemaOps,
    CaseOps,
    SourceOps,
    DraftOps,
    ImportOps,
    LayoutOps,
    DecisionOps,
    MetaStoreBase,
):
    """Case-scoped Neo4j metadata store for VeriTrace."""

    @classmethod
    def from_settings(
        cls,
        settings: Settings,
        *,
        driver: AsyncDriver | None = None,
        owns_driver: bool = False,
    ) -> Neo4jStore:
        return cls(
            uri=settings.neo4j_uri,
            user=settings.neo4j_user,
            password=settings.neo4j_password,
            driver=driver,
            owns_driver=owns_driver,
        )
