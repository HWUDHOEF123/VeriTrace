from __future__ import annotations

from typing import Any

from app.errors import not_found
from app.store.meta.base import _loads, fingerprint


class ImportOps:
    async def create_source_import(
        self,
        group_id: str,
        import_id: str,
        name: str,
        created_at_ts: int,
        request_hash: str,
        items: list[dict[str, Any]],
    ) -> str:
        """Create the manifest and all item identities in one transaction [F1]."""
        rows = await self.execute_query_scoped(
            """
            MATCH (c:IG_Case {group_id:$group_id})
            SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE NOT coalesce(c.deletion_pending,false) AND
                (EXISTS {MATCH (:IG_SourceImport {group_id:$group_id,id:$id})}
                OR NOT EXISTS {MATCH (r:IG_RetiredRequest {group_id:$group_id}) WHERE r.id IN $tokens})
            MERGE (m:IG_SourceImport {group_id: $group_id, id: $id})
            ON CREATE SET m.name = $name, m.created_at_ts = $ts,
                m.request_hash = $hash, m.received_bytes = 0, m.creating=true
            FOREACH (props IN CASE WHEN m.creating THEN $items ELSE [] END |
                MERGE (i:IG_SourceImportItem {group_id: $group_id, import_id: $id, id: props.id})
                ON CREATE SET i += props
            )
            REMOVE m.creating
            WITH m WHERE NOT coalesce(m.retired,false)
            RETURN m.request_hash AS request_hash
            """,
            group_id=group_id,
            params={
                "id": import_id,
                "name": name,
                "ts": created_at_ts,
                "hash": request_hash,
                "items": items,
                "tokens": ["item:" + fingerprint(i["id"]) for i in items],
            },
        )
        if not rows:
            raise not_found()
        return rows[0]["request_hash"]

    async def read_source_imports(
        self,
        group_id: str,
        import_id: str | None = None,
        item_id: str | None = None,
    ) -> list[dict[str, Any]]:
        """Join only case-scoped records; omit source text and binary content."""
        rows = await self.execute_query_scoped(
            """
            MATCH (m:IG_SourceImport {group_id: $group_id})
            WHERE $import_id IS NULL OR m.id = $import_id
            MATCH (i:IG_SourceImportItem {group_id: $group_id, import_id: m.id})
            WHERE $item_id IS NULL OR i.id = $item_id
            OPTIONAL MATCH (d:IG_ImageDraft {group_id: $group_id, id: i.reserved_draft_id})
            OPTIONAL MATCH (own:IG_Source {group_id: $group_id, idempotency_key: i.source_key})
            OPTIONAL MATCH (s:IG_Source {group_id: $group_id,
                id: coalesce(i.duplicate_id, d.confirmed_source_id, own.id)})
            WITH m, i, d, s ORDER BY i.position
            RETURN m.id AS id, m.name AS name, m.created_at_ts AS created_at_ts,
                collect(i{.*, draft_id: d.id, draft_status: d.status, expires: d.expires_at_ts,
                    images_json: d.images_json, confirmed_id: d.confirmed_source_id,
                    has_reviewed_text: trim(coalesce(d.reviewed_text, '')) <> '',
                    source_id: s.id, source_status: s.status,
                    source_error: s.error}) AS items
            ORDER BY created_at_ts DESC, id
            """,
            group_id=group_id,
            params={"import_id": import_id, "item_id": item_id},
        )
        for row in rows:
            for item in row["items"]:
                item["image_errors"] = [
                    img["error"]
                    for img in _loads(item.pop("images_json", None), [])
                    if img.get("error")
                ]
        return rows

    async def reserve_import_upload(
        self,
        group_id: str,
        import_id: str,
        item_id: str,
        digest: str,
        size: int,
        max_bytes: int,
        source_key: str,
        draft_id: str | None,
    ) -> str:
        # Acquire the manifest write lock before reading its quota or the item's digest.
        rows = await self.execute_query_scoped(
            """
            MATCH (c:IG_Case {group_id:$group_id}) SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE NOT coalesce(c.deletion_pending,false)
            MATCH (m:IG_SourceImport {group_id: $group_id, id: $import_id})
            MATCH (i:IG_SourceImportItem {group_id: $group_id, import_id: $import_id, id: $item_id})
            SET m.received_bytes = m.received_bytes + 0
            WITH m, i, CASE WHEN i.error = 'source_canceled' THEN 'canceled'
                WHEN i.digest = $digest THEN 'replay'
                WHEN i.digest IS NOT NULL THEN 'changed'
                WHEN m.received_bytes + $size > $max_bytes THEN 'over_quota'
                ELSE 'reserved' END AS result
            FOREACH (_ IN CASE WHEN result = 'reserved' THEN [1] ELSE [] END |
                SET m.received_bytes = m.received_bytes + $size,
                    i.digest = $digest, i.size = $size, i.source_key = $source_key,
                    i.reserved_draft_id = $draft_id, i.error = null)
            RETURN result
            """,
            group_id=group_id,
            params={
                "import_id": import_id,
                "item_id": item_id,
                "size": size,
                "digest": digest,
                "max_bytes": max_bytes,
                "source_key": source_key,
                "draft_id": draft_id,
            },
        )
        if not rows:
            raise not_found()
        return rows[0]["result"]

    async def reject_import_upload(
        self,
        group_id: str,
        import_id: str,
        item_id: str,
        digest: str | None,
        error: str,
    ) -> None:
        """Refund a validation failure only if no durable intake artifact owns these bytes."""
        await self.execute_query_scoped(
            """
            MATCH (c:IG_Case {group_id:$group_id}) SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE NOT coalesce(c.deletion_pending,false)
            MATCH (m:IG_SourceImport {group_id: $group_id, id: $import_id})
            MATCH (i:IG_SourceImportItem {group_id: $group_id, import_id: $import_id, id: $item_id})
            SET m.received_bytes = m.received_bytes + 0
            WITH m, i WHERE (i.digest = $digest OR (i.digest IS NULL AND $digest IS NULL))
                AND coalesce(i.error,'') <> 'source_canceled'
                AND i.duplicate_id IS NULL
                AND NOT EXISTS { MATCH (:IG_ImageDraft {group_id: $group_id, id: i.reserved_draft_id}) }
                AND NOT EXISTS { MATCH (:IG_Source {group_id: $group_id, idempotency_key: i.source_key}) }
            SET m.received_bytes = m.received_bytes - coalesce(i.size, 0),
                i.error = $error, i.digest = null, i.size = null,
                i.source_key = null, i.reserved_draft_id = null
            """,
            group_id=group_id,
            params={
                "import_id": import_id,
                "item_id": item_id,
                "digest": digest,
                "error": error,
            },
        )

    async def record_import_outcome(
        self,
        group_id: str,
        import_id: str,
        item_id: str,
        *,
        error: str | None = None,
        duplicate_id: str | None = None,
    ) -> None:
        rows = await self.execute_query_scoped(
            """
            MATCH (c:IG_Case {group_id:$group_id}) SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE NOT coalesce(c.deletion_pending,false)
            MATCH (i:IG_SourceImportItem {group_id: $group_id, import_id: $import_id, id: $item_id})
            OPTIONAL MATCH (s:IG_Source {group_id: $group_id, id: $duplicate_id})
            WITH i, s WHERE $duplicate_id IS NULL OR s IS NOT NULL
            FOREACH (_ IN CASE WHEN i.error = 'source_canceled' THEN [] ELSE [1] END |
                SET i.error = $error, i.duplicate_id = coalesce(s.id, i.duplicate_id))
            RETURN i.id AS id
            """,
            group_id=group_id,
            params={
                "import_id": import_id,
                "item_id": item_id,
                "error": error,
                "duplicate_id": duplicate_id,
            },
        )
        if not rows:
            raise not_found()

    async def confirmed_image_source_for_digest(
        self, group_id: str, digest: str, draft_id: str
    ) -> str | None:
        rows = await self.execute_query_scoped(
            """
            MATCH (c:IG_Case {group_id:$group_id}) SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE NOT coalesce(c.deletion_pending,false)
            MATCH (i:IG_SourceImportItem {group_id: $group_id, digest: $digest, kind: 'image'})
            WHERE i.reserved_draft_id <> $draft_id
            MATCH (d:IG_ImageDraft {group_id: $group_id, id: i.reserved_draft_id})
            MATCH (s:IG_Source {group_id: $group_id, id: d.confirmed_source_id, kind: 'image'})
            WITH s ORDER BY s.created_at_ts,s.id LIMIT 1
            MATCH (own:IG_SourceImportItem {group_id:$group_id,reserved_draft_id:$draft_id})
            SET own.duplicate_id=s.id RETURN s.id AS id
            """,
            group_id=group_id,
            params={"digest": digest, "draft_id": draft_id},
        )
        return rows[0]["id"] if rows else None

    async def import_item_for_draft(
        self, group_id: str, draft_id: str
    ) -> dict[str, str] | None:
        rows = await self.execute_query_scoped(
            "MATCH (i:IG_SourceImportItem {group_id: $group_id, reserved_draft_id: $draft}) "
            "RETURN i.import_id AS import_id, i.id AS item_id",
            group_id=group_id,
            params={"draft": draft_id},
        )
        return rows[0] if rows else None
