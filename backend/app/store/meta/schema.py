from __future__ import annotations

IG_LABELS: tuple[str, ...] = (
    "IG_Case",
    "IG_BriefVersion",
    "IG_Source",
    "IG_DeletedSource",
    "IG_RetiredRequest",
    "IG_SourceImport",
    "IG_SourceImportItem",
    "IG_Chunk",
    "IG_ImageDraft",
    "IG_FactSupport",
    "IG_FactTagOverlay",
    "IG_FactVisibilityOverlay",
    "IG_KeptClosure",
    "IG_Merge",
    "IG_EntityOverlay",
    "IG_ManualEntity",
    "IG_ManualFact",
    "IG_Hypothesis",
    "IG_Layout",
    "IG_Decision",
)


class SchemaOps:
    async def ensure_ig_indexes(self) -> None:
        """Create idempotent range indexes for IG_* labels and wait for them online."""
        statements: list[str] = []
        for label in IG_LABELS:
            slug = label.lower()
            statements.append(
                f"CREATE INDEX {slug}_group IF NOT EXISTS FOR (n:{label}) ON (n.group_id)"
            )
            statements.append(
                f"CREATE INDEX {slug}_id IF NOT EXISTS FOR (n:{label}) ON (n.id)"
            )

        statements.extend(
            [
                (
                    "CREATE CONSTRAINT ig_import_identity IF NOT EXISTS FOR (n:IG_SourceImport) "
                    "REQUIRE (n.group_id, n.id) IS UNIQUE"
                ),
                (
                    "CREATE CONSTRAINT ig_import_item_identity IF NOT EXISTS FOR (n:IG_SourceImportItem) "
                    "REQUIRE (n.group_id, n.import_id, n.id) IS UNIQUE"
                ),
                (
                    "CREATE CONSTRAINT ig_hypothesis_identity IF NOT EXISTS FOR (n:IG_Hypothesis) "
                    "REQUIRE (n.group_id, n.id) IS UNIQUE"
                ),
                (
                    "CREATE CONSTRAINT ig_fact_tag_overlay_identity IF NOT EXISTS FOR (n:IG_FactTagOverlay) "
                    "REQUIRE (n.group_id, n.id) IS UNIQUE"
                ),
                (
                    "CREATE CONSTRAINT ig_fact_visibility_overlay_identity IF NOT EXISTS "
                    "FOR (n:IG_FactVisibilityOverlay) REQUIRE (n.group_id, n.id) IS UNIQUE"
                ),
                (
                    "CREATE CONSTRAINT ig_manual_entity_identity IF NOT EXISTS FOR (n:IG_ManualEntity) "
                    "REQUIRE (n.group_id, n.id) IS UNIQUE"
                ),
                (
                    "CREATE CONSTRAINT ig_manual_fact_identity IF NOT EXISTS FOR (n:IG_ManualFact) "
                    "REQUIRE (n.group_id, n.id) IS UNIQUE"
                ),
                (
                    "CREATE INDEX ig_import_item_draft IF NOT EXISTS FOR (n:IG_SourceImportItem) "
                    "ON (n.group_id, n.reserved_draft_id)"
                ),
                (
                    "CREATE INDEX ig_import_item_digest IF NOT EXISTS FOR (n:IG_SourceImportItem) "
                    "ON (n.group_id, n.digest)"
                ),
                (
                    "CREATE INDEX ig_source_idempotency IF NOT EXISTS FOR (n:IG_Source) "
                    "ON (n.group_id, n.idempotency_key)"
                ),
                (
                    "CREATE RANGE INDEX ig_source_content_hash IF NOT EXISTS FOR (n:IG_Source) "
                    "ON (n.group_id, n.content_hash)"
                ),
                (
                    "CREATE INDEX ig_case_namespace IF NOT EXISTS "
                    "FOR (n:IG_Case) ON (n.namespace)"
                ),
                (
                    "CREATE INDEX ig_case_namespace_owner IF NOT EXISTS "
                    "FOR (n:IG_Case) ON (n.namespace, n.owner_id)"
                ),
                (
                    "CREATE CONSTRAINT ig_case_creation_key IF NOT EXISTS "
                    "FOR (n:IG_Case) REQUIRE (n.namespace, n.creation_key) IS UNIQUE"
                ),
                (
                    "CREATE INDEX ig_chunk_source_idx IF NOT EXISTS "
                    "FOR (n:IG_Chunk) ON (n.group_id, n.source_id, n.chunk_index)"
                ),
                (
                    "CREATE INDEX ig_fact_support_fact IF NOT EXISTS "
                    "FOR (n:IG_FactSupport) ON (n.group_id, n.fact_id)"
                ),
                (
                    "CREATE INDEX ig_fact_support_source IF NOT EXISTS "
                    "FOR (n:IG_FactSupport) ON (n.group_id, n.source_id)"
                ),
                (
                    "CREATE INDEX ig_entity_overlay_entity IF NOT EXISTS "
                    "FOR (n:IG_EntityOverlay) ON (n.group_id, n.entity_id)"
                ),
            ]
        )

        async with self._driver.session() as session:
            for stmt in statements:
                await (await session.run(stmt)).consume()
            await (await session.run("CALL db.awaitIndexes(300)")).consume()
