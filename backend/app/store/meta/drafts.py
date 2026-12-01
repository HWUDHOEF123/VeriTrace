from __future__ import annotations

from contextlib import nullcontext
from typing import Any

from app.errors import not_found
from app.store.meta.base import _dumps, _loads, current_case_transaction, fingerprint


class DraftOps:
    async def image_is_referenced(
        self, group_id: str, image_id: str, now_ms: int
    ) -> bool:
        # Legacy JSON properties are decoded for exact identity, including drafts
        # whose transcription text happens to contain another image's ID.
        rows = await self.execute_query_scoped(
            """
            MATCH (s:IG_Source {group_id:$group_id})
            WHERE s.image_ids_json CONTAINS $token
            RETURN s.image_ids_json AS sources, null AS drafts
            UNION ALL
            MATCH (d:IG_ImageDraft {group_id:$group_id})
            WHERE d.images_json CONTAINS $token AND
                (d.expires_at_ts >= $now OR EXISTS {
                    MATCH (:IG_Source {group_id:$group_id,id:d.confirmed_source_id}) })
            RETURN null AS sources, d.images_json AS drafts""",
            group_id=group_id,
            params={"token": _dumps(image_id), "now": now_ms},
        )
        return any(
            image_id in _loads(r["sources"], [])
            or any(img["image_id"] == image_id for img in _loads(r["drafts"], []))
            for r in rows
        )

    async def upsert_image_draft(
        self,
        *,
        group_id: str,
        draft_id: str,
        case_id: str,
        status: str,
        expires_at_ts: int,
        images: list[dict[str, Any]],
        reviewed_text: str | None = None,
        confirmed_source_id: str | None = None,
    ) -> dict[str, Any]:
        rows = await self.execute_query_scoped(
            """
            MATCH (c:IG_Case {group_id:$group_id}) SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE c.id=$case_id AND NOT coalesce(c.deletion_pending,false)
                AND NOT EXISTS {MATCH (:IG_RetiredRequest {group_id:$group_id,id:$token})}
            MERGE (d:IG_ImageDraft {group_id:$group_id,id:$id})
            SET d += $props RETURN properties(d) AS props""",
            group_id=group_id,
            params={
                "token": "draft:" + fingerprint(draft_id),
                "case_id": case_id,
                "id": draft_id,
                "props": {
                    "case_id": case_id,
                    "status": status,
                    "expires_at_ts": expires_at_ts,
                    "images_json": _dumps(images),
                    "reviewed_text": reviewed_text,
                    "confirmed_source_id": confirmed_source_id,
                },
            },
        )
        if not rows:
            raise not_found()
        props = rows[0]["props"]
        return self._decode_image_draft(props)

    async def get_image_draft(
        self, *, group_id: str, draft_id: str
    ) -> dict[str, Any] | None:
        props = await self._get_node(
            "IG_ImageDraft", group_id=group_id, node_id=draft_id
        )
        return self._decode_image_draft(props) if props else None

    async def link_image_draft(
        self, group_id: str, case_id: str, draft_id: str, source_id: str
    ) -> None:
        rows = await self.execute_query_scoped(
            """
            MATCH (d:IG_ImageDraft {group_id:$group_id,case_id:$case_id,id:$draft_id})
            MATCH (s:IG_Source {group_id:$group_id,case_id:$case_id,id:$source_id})
            WHERE d.confirmed_source_id IS NULL AND NOT EXISTS {
                MATCH (:IG_RetiredRequest {group_id:$group_id,id:$token})
            }
            SET d.confirmed_source_id = s.id
            RETURN d.id AS id
            """,
            group_id=group_id,
            params={
                "case_id": case_id,
                "draft_id": draft_id,
                "source_id": source_id,
                "token": "draft:" + fingerprint(draft_id),
            },
        )
        if not rows:
            raise not_found()

    async def list_image_drafts(self, *, group_id: str) -> list[dict[str, Any]]:
        rows = await self._list_nodes("IG_ImageDraft", group_id=group_id)
        return [self._decode_image_draft(r) for r in rows]

    async def delete_expired_image_draft(
        self, group_id: str, draft_id: str, now_ms: int
    ) -> dict[str, Any] | None:
        """Remove an expired draft and carry the expiry onto its import receipt [04]."""
        bound = current_case_transaction(group_id)
        async with (
            nullcontext(bound) if bound is not None else self._scoped_write(group_id)
        ):
            rows = await self.execute_query_scoped(
                """
                MATCH (c:IG_Case {group_id:$group_id}) SET c._mutation_lock=true REMOVE c._mutation_lock
                WITH c WHERE NOT coalesce(c.deletion_pending,false)
                MATCH (d:IG_ImageDraft {group_id:$group_id,id:$id,case_id:c.id})
                WHERE d.expires_at_ts < $now AND d.confirmed_source_id IS NULL
                  AND NOT EXISTS { MATCH (:IG_Source {group_id:$group_id,draft_id:$id}) }
                  AND NOT EXISTS {
                    MATCH (i:IG_SourceImportItem {group_id:$group_id,reserved_draft_id:$id})
                    MATCH (:IG_Source {group_id:$group_id,idempotency_key:i.source_key})
                  }
                OPTIONAL MATCH (i:IG_SourceImportItem {group_id:$group_id,reserved_draft_id:$id})
                WITH d, properties(d) AS props, collect(i{.id, .import_id, .digest}) AS items
                DELETE d
                RETURN props, items
                """,
                group_id=group_id,
                params={"id": draft_id, "now": now_ms},
            )
            if not rows:
                return None
            for item in rows[0]["items"]:
                await self.reject_import_upload(
                    group_id,
                    item["import_id"],
                    item["id"],
                    item.get("digest"),
                    "draft_expired",
                )
            return self._decode_image_draft(rows[0]["props"])

    @staticmethod
    def _decode_image_draft(props: dict[str, Any]) -> dict[str, Any]:
        out = dict(props)
        out["images"] = _loads(out.pop("images_json", None), [])
        return out
