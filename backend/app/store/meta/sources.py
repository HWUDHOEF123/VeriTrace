from __future__ import annotations

from collections.abc import Callable
from typing import Any

from app.errors import AppError, duplicate_source, invalid_state, not_found
from app.store.base import active_source_where
from app.store.meta.base import (
    _dumps,
    _loads,
    current_case_transaction,
    fingerprint,
    require_group_id,
)

_RECORD_DUPLICATE_KEY = """MATCH (s:IG_Source {group_id:$group_id,id:$id})
            WITH s,coalesce(s.duplicate_keys,[]) AS keys
            SET s.duplicate_keys=CASE WHEN $token IN keys THEN keys ELSE keys+$token END
            WITH s OPTIONAL MATCH (i:IG_SourceImportItem {group_id:$group_id,source_key:$key})
            SET i.duplicate_id=s.id RETURN s.id"""


def source_image_ids(props: dict[str, Any]) -> list[str] | None:
    return _loads(props.get("image_ids_json"), props.get("image_ids"))


_NO_CHUNK_WRITES = """
    NOT EXISTS {
        MATCH (ep:Episodic {group_id:$group_id})
        WHERE ep.name=ch.episode_name OR ep.uuid=ch.episode_uuid
    } AND NOT EXISTS {
        MATCH (:IG_FactSupport {group_id:$group_id,source_id:ch.source_id,
                               chunk_index:ch.chunk_index})
    }
"""

# Legacy error rows may have lost the captured UUID even though the native episode exists.
_SAFE_UNCAPTURED_CHUNK = f"""
    ch.episode_uuid IS NULL AND ch.closure_data_json IS NULL
    AND ch.episode_name = ch.source_id + ':' + toString(ch.chunk_index)
    AND ({_NO_CHUNK_WRITES})
"""


class SourceOps:
    async def pending_source_cleanup(self, group_id: str) -> list[dict]:
        return await self.execute_query_scoped(
            "MATCH (t:IG_DeletedSource {group_id:$group_id,cleanup_pending:true}) "
            "RETURN t.id AS source_id,t.image_ids AS image_ids",
            group_id=group_id,
        )

    async def finish_source_cleanup(self, group_id: str, source_id: str) -> None:
        await self.execute_query_scoped(
            "MATCH (t:IG_DeletedSource {group_id:$group_id,id:$source}) "
            "REMOVE t.cleanup_pending,t.image_ids",
            group_id=group_id,
            params={"source": source_id},
        )

    async def require_fresh_request(self, group_id: str, kind: str, value: str) -> None:
        rows = await self.execute_query_scoped(
            "MATCH (t:IG_RetiredRequest {group_id:$group_id,id:$id}) RETURN t.id",
            group_id=group_id,
            params={"id": kind + ":" + fingerprint(value)},
        )
        if rows:
            raise not_found()

    async def get_source(
        self, *, group_id: str, source_id: str
    ) -> dict[str, Any] | None:
        props = await self._get_node("IG_Source", group_id=group_id, node_id=source_id)
        return self._decode_source(props) if props else None

    async def find_source_by_idempotency_key(
        self, *, group_id: str, idempotency_key: str
    ) -> dict[str, Any] | None:
        await self.require_fresh_request(group_id, "key", idempotency_key)
        rows = await self._list_nodes(
            "IG_Source",
            group_id=group_id,
            extra_match="n.idempotency_key = $idempotency_key",
            order_by="n.created_at_ts ASC, n.id ASC",
            params={"idempotency_key": idempotency_key},
        )
        return self._decode_source(rows[0]) if rows else None

    async def find_source_by_content_hash(
        self, *, group_id: str, content_hash: str
    ) -> dict[str, Any] | None:
        rows = await self._list_nodes(
            "IG_Source",
            group_id=group_id,
            extra_match="n.content_hash = $content_hash",
            order_by="n.created_at_ts ASC, n.id ASC",
            params={"content_hash": content_hash},
        )
        return self._decode_source(rows[0]) if rows else None

    async def update_source_assessment(
        self,
        *,
        group_id: str,
        source_id: str,
        tier: int,
        tier_origin: str,
        tier_reason: str,
        reference_time_ts: int,
        reference_time_origin: str,
        reference_time_reason: str,
        suggested_title: str | None,
    ) -> dict[str, Any] | None:
        """Finalize pending F1 source fields in the same scoped write."""
        gid = require_group_id(group_id)
        rows = await self.execute_query_scoped(
            "MATCH (c:IG_Case {group_id:$group_id}) "
            "SET c._mutation_lock=true REMOVE c._mutation_lock "
            "WITH c WHERE NOT coalesce(c.deletion_pending,false) "
            "MATCH (s:IG_Source {group_id: $group_id, id: $source_id}) "
            "WHERE s.status = 'queued' "
            "FOREACH (_ IN CASE WHEN s.tier_origin = 'pending' "
            "  THEN [1] ELSE [] END | SET s += $tier_props) "
            "FOREACH (_ IN CASE WHEN s.reference_time_origin = 'pending' "
            "  THEN [1] ELSE [] END | SET s += $reference_props) "
            "FOREACH (_ IN CASE WHEN s.title_origin = 'pending' "
            "  THEN [1] ELSE [] END | SET s.title = coalesce($suggested_title, s.title), "
            "  s.title_origin = CASE WHEN $suggested_title IS NULL "
            "  THEN 'fallback' ELSE 'automatic' END) "
            "RETURN properties(s) AS props",
            group_id=gid,
            params={
                "source_id": source_id,
                "tier_props": {
                    "tier": tier,
                    "reliability_tier": tier,
                    "tier_origin": tier_origin,
                    "tier_reason": tier_reason,
                },
                "reference_props": {
                    "reference_time_ts": reference_time_ts,
                    "reference_time_origin": reference_time_origin,
                    "reference_time_reason": reference_time_reason,
                },
                "suggested_title": suggested_title,
            },
        )
        return self._decode_source(dict(rows[0]["props"])) if rows else None

    async def resume_source_job(self, group_id: str, source_id: str, now: int) -> dict:
        rows = await self.execute_query_scoped(
            f"""
            MATCH (c:IG_Case {{group_id:$group_id}}) SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE NOT coalesce(c.deletion_pending,false)
            MATCH (s:IG_Source {{group_id:$group_id,id:$id}})
            WITH s,s.status AS old
            FOREACH (_ IN CASE WHEN old IN ['partial','failed'] THEN [1] ELSE [] END |
                SET s.status='queued', s.error=null, s.updated_at_ts=$now)
            WITH s,old
            OPTIONAL MATCH (ch:IG_Chunk {{group_id:$group_id,source_id:$id,status:'error'}})
            WHERE {_SAFE_UNCAPTURED_CHUNK}
            FOREACH (_ IN CASE WHEN ch IS NOT NULL AND old IN ['partial','failed'] THEN [1] ELSE [] END |
                SET ch.status='pending', ch.error=null, ch.updated_at_ts=$now)
            RETURN DISTINCT properties(s) AS props""",
            group_id=group_id,
            params={"id": source_id, "now": now},
        )
        if not rows:
            raise not_found()
        return self._decode_source(rows[0]["props"])

    async def settle_active_source_job(
        self, group_id: str, source_id: str, error: str
    ) -> dict[str, Any] | None:
        """Retire orphaned claims without overwriting a committed publication [F1]."""
        rows = await self.execute_query_scoped(
            """
            MATCH (c:IG_Case {group_id:$group_id}) SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE NOT coalesce(c.deletion_pending,false)
            MATCH (s:IG_Source {group_id:$group_id,id:$source_id,case_id:c.id})
            WHERE s.status IN ['queued','parsing','extracting','applying_policy']
            OPTIONAL MATCH (ch:IG_Chunk {group_id:$group_id,source_id:$source_id})
            WITH s, collect(ch) AS chunks,
                 count(CASE WHEN ch.status = 'done' THEN 1 END) AS completed
            WITH s, chunks, completed, completed > 0 AND completed = size(chunks) AS finished
            FOREACH (ch IN [chunk IN chunks WHERE chunk.status = 'processing'] |
                SET ch.status='error', ch.error=$error, ch.updated_at_ts=timestamp())
            SET s.status=CASE WHEN finished THEN 'committed'
                              WHEN completed > 0 THEN 'partial' ELSE 'failed' END,
                s.current_chunk=completed, s.error=CASE WHEN finished THEN null ELSE $error END,
                s.updated_at_ts=timestamp()
            RETURN properties(s) AS props
            """,
            group_id=group_id,
            params={"source_id": source_id, "error": error},
        )
        return self._decode_source(rows[0]["props"]) if rows else None

    async def record_duplicate_key(
        self, group_id: str, source_id: str, key: str
    ) -> None:
        rows = await self.execute_query_scoped(
            """
            MATCH (c:IG_Case {group_id:$group_id}) SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE NOT coalesce(c.deletion_pending,false) """
            + _RECORD_DUPLICATE_KEY,
            group_id=group_id,
            params={"id": source_id, "key": key, "token": fingerprint(key)},
        )
        if not rows:
            raise not_found()

    async def fail_v2_chunk(
        self,
        group_id: str,
        source_id: str,
        chunk_id: str,
        token: str,
        error: str,
        *,
        previous_token: str | None = None,
    ) -> tuple[dict | None, dict | None]:
        """Replay a committed attempt or fail it with its durable source progress."""
        rows = await self.execute_query_scoped(
            """MATCH (c:IG_Case {group_id:$group_id})
               SET c._mutation_lock=true REMOVE c._mutation_lock
               WITH c WHERE NOT coalesce(c.deletion_pending,false)
               MATCH (s:IG_Source {group_id:$group_id,id:$source_id,case_id:c.id}),
                     (ch:IG_Chunk {group_id:$group_id,source_id:$source_id,id:$id})
               WHERE ch.claim_token=$token
                  OR (ch.status IN ['pending','error']
                      AND (ch.claim_token IS NULL OR ch.claim_token=$previous_token))
               OPTIONAL MATCH (done:IG_Chunk {group_id:$group_id,source_id:$source_id,status:'done'})
               WITH s,ch,count(done) AS completed,
                    ch.status IN ['pending','processing','error'] AND s.status <> 'committed' AS failed
               FOREACH (_ IN CASE WHEN failed THEN [1] ELSE [] END |
                   SET ch.status='error', ch.error=$error, ch.updated_at_ts=timestamp(),
                       s.status=CASE WHEN completed > 0 THEN 'partial' ELSE 'failed' END,
                       s.current_chunk=completed, s.error=$error, s.updated_at_ts=timestamp())
               RETURN CASE WHEN ch.status='done' THEN ch.completion_receipt_json END AS receipt,
                      CASE WHEN failed THEN properties(s) END AS source""",
            group_id=group_id,
            params={
                "source_id": source_id,
                "id": chunk_id,
                "token": token,
                "previous_token": previous_token,
                "error": error,
            },
        )
        if not rows:
            return None, None
        row = rows[0]
        return _loads(row["receipt"], None), row["source"]

    async def update_source_progress(
        self,
        *,
        group_id: str,
        source_id: str,
        status: str,
        current_chunk: int,
        error: str | None,
        updated_at_ts: int,
    ) -> dict[str, Any] | None:
        """Update source progress fields without overwriting ``tier``."""
        gid = require_group_id(group_id)
        rows = await self.execute_query_scoped(
            "MATCH (c:IG_Case {group_id:$group_id}) "
            "SET c._mutation_lock=true REMOVE c._mutation_lock "
            "WITH c WHERE NOT coalesce(c.deletion_pending,false) "
            "MATCH (n:IG_Source {group_id: $group_id, id: $source_id}) "
            "SET n.status = $status, n.current_chunk = $current_chunk, "
            "n.error = $error, n.updated_at_ts = $updated_at_ts "
            "RETURN properties(n) AS props",
            group_id=gid,
            params={
                "source_id": source_id,
                "status": status,
                "current_chunk": current_chunk,
                "error": error,
                "updated_at_ts": updated_at_ts,
            },
        )
        return self._decode_source(dict(rows[0]["props"])) if rows else None

    async def create_source_with_chunks(
        self,
        *,
        group_id: str,
        source_props: dict[str, Any],
        chunks: list[dict[str, Any]],
        persist_files: Callable[[], str] | None = None,
    ) -> dict[str, Any]:
        """Atomically create ``IG_Source`` and all ``IG_Chunk`` nodes in a single transaction."""
        gid = require_group_id(group_id)
        if (tx := current_case_transaction(gid)) is not None:
            result = await self._write_source_with_chunks(
                tx, gid, source_props, chunks, persist_files
            )
        else:
            async with self._scoped_write(gid) as tx:
                result = await self._write_source_with_chunks(
                    tx, gid, source_props, chunks, persist_files
                )
        if isinstance(result, AppError):
            raise result
        return result

    async def _write_source_with_chunks(
        self,
        tx,
        gid: str,
        source_props: dict[str, Any],
        chunks: list[dict[str, Any]],
        persist_files: Callable[[], str] | None,
    ) -> dict[str, Any] | AppError:
        src_clean = dict(source_props)
        source_id = src_clean.pop("id", None) or src_clean.pop("source_id", None)
        if not source_id:
            raise ValueError("source_props must include 'id' or 'source_id'")
        src_clean.pop("group_id", None)
        if "tier" in src_clean:
            src_clean.setdefault("reliability_tier", src_clean["tier"])
        if "image_ids" in src_clean:
            image_ids = src_clean.pop("image_ids")
            src_clean["image_ids_json"] = (
                _dumps(image_ids) if image_ids is not None else None
            )

        chunk_items: list[dict[str, Any]] = []
        for chunk in chunks:
            ch_clean = dict(chunk)
            chunk_id = ch_clean.pop("id", None) or ch_clean.pop("chunk_id", None)
            if not chunk_id:
                raise ValueError("Each chunk must include 'id' or 'chunk_id'")
            ch_clean.pop("group_id", None)
            ch_clean.setdefault("source_id", source_id)
            if "closure_data" in ch_clean:
                cd = ch_clean.pop("closure_data")
                ch_clean["closure_data_json"] = _dumps(cd) if cd is not None else None
            if "p2_labels" in ch_clean:
                p2 = ch_clean.pop("p2_labels")
                ch_clean["p2_labels_json"] = _dumps(p2) if p2 is not None else None
            chunk_items.append({"id": chunk_id, "props": ch_clean})

        # Serialize with erasure and concurrent creates from other app processes.
        key = src_clean.get("idempotency_key")
        result = await tx.run(
            f"""MATCH (c:IG_Case {{group_id:$group_id}})
            SET c._mutation_lock=true REMOVE c._mutation_lock
            WITH c WHERE NOT coalesce(c.deletion_pending,false)
                AND ($case_id IS NULL OR (c.id=$case_id AND c.group_id = c.namespace + '__' + c.id))
            OPTIONAL MATCH (t:IG_RetiredRequest {{group_id:$group_id,id:$token}})
            OPTIONAL MATCH (s:IG_Source {{group_id:$group_id,idempotency_key:$key}})
            OPTIONAL MATCH (original:IG_Source {{group_id:$group_id,id:$replaces,case_id:c.id}})
            WHERE {active_source_where("original")}
            OPTIONAL MATCH (dup:IG_Source {{group_id:$group_id,content_hash:$hash}})
            WHERE ({active_source_where("dup")}) AND ($replaces IS NULL OR dup.id <> $replaces)
            WITH t,s,original,dup ORDER BY dup.created_at_ts,dup.id
            WITH t,s,original,head(collect(dup.id)) AS duplicate
            RETURN t IS NOT NULL OR EXISTS {{
                MATCH (:IG_DeletedSource {{group_id:$group_id,id:$source_id}})
            }} AS retired, properties(s) AS existing, duplicate,
                original.id AS original,
                coalesce(original.status IN ['queued','parsing','extracting','applying_policy'],false)
                OR EXISTS {{
                    MATCH (:IG_Chunk {{group_id:$group_id,source_id:$replaces,status:'processing'}})
                }} AS original_busy""",
            {
                "group_id": gid,
                "token": "key:" + fingerprint(key) if key else None,
                "key": key,
                "source_id": source_id,
                "case_id": src_clean.get("case_id")
                if persist_files is not None
                else None,
                "hash": src_clean.get("content_hash"),
                "replaces": src_clean.get("replaces_source_id"),
            },
        )
        guard = await result.single()
        await result.consume()
        if guard is None or guard["retired"]:
            raise not_found()
        if guard["existing"]:
            return self._decode_source(guard["existing"])
        if src_clean.get("replaces_source_id") and guard["original"] is None:
            raise not_found("Source is missing")
        if guard["original_busy"]:
            raise invalid_state("Source is busy", {"reason": "source_busy"})
        if guard["duplicate"]:
            if key:
                await (
                    await tx.run(
                        _RECORD_DUPLICATE_KEY,
                        {
                            "group_id": gid,
                            "id": guard["duplicate"],
                            "token": fingerprint(key),
                            "key": key,
                        },
                    )
                ).consume()
            return duplicate_source(guard["duplicate"])
        if persist_files is not None:
            src_clean["normalized_text_path"] = persist_files()
        res = await tx.run(
            "MERGE (s:IG_Source {group_id: $group_id, id: $id}) "
            "SET s += $props "
            "RETURN properties(s) AS props",
            {"group_id": gid, "id": source_id, "props": src_clean},
        )
        src_rows = await res.data()
        await res.consume()
        if chunk_items:
            await (
                await tx.run(
                    "UNWIND $chunks AS ch "
                    "MERGE (c:IG_Chunk {group_id: $group_id, id: ch.id}) "
                    "SET c += ch.props",
                    {"group_id": gid, "chunks": chunk_items},
                )
            ).consume()
        return self._decode_source(dict(src_rows[0]["props"]))

    async def list_sources(self, *, group_id: str) -> list[dict[str, Any]]:
        rows = await self._list_nodes(
            "IG_Source",
            group_id=group_id,
            order_by="n.created_at_ts ASC, n.id ASC",
        )
        return [self._decode_source(r) for r in rows]

    @staticmethod
    def _decode_source(props: dict[str, Any]) -> dict[str, Any]:
        out = dict(props)
        out["image_ids"] = source_image_ids(out)
        out.pop("image_ids_json", None)
        return out

    async def list_chunks(
        self, *, group_id: str, source_id: str
    ) -> list[dict[str, Any]]:
        rows = await self._list_nodes(
            "IG_Chunk",
            group_id=group_id,
            extra_match="n.source_id = $source_id",
            order_by="n.chunk_index ASC",
            params={"source_id": source_id},
        )
        return [self._decode_chunk(r) for r in rows]

    @staticmethod
    def _decode_chunk(props: dict[str, Any]) -> dict[str, Any]:
        out = dict(props)
        raw = out.pop("closure_data_json", None)
        out["closure_data"] = _loads(raw, None)
        out["p2_labels"] = _loads(out.pop("p2_labels_json", None), None)
        return out
