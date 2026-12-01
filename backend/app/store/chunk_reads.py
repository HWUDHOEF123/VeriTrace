"""Version-pinned reads of committed source text [F6]."""

from app.errors import invalid_state, stale_version
from app.store.base import _identity, _rows, active_source_where


class ChunkReadOps:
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
        """Read an inclusive page of original text at the published graph revision [F6]."""
        scope = {
            "group_id": _identity(group_id, "group_id"),
            "case_id": _identity(case_id, "case_id"),
        }
        _identity(source_id, "source_id")
        if start_chunk_index < 0 or limit < 1:
            raise invalid_state("Invalid source chunk page")
        async with self._driver.session() as session:
            version, deletion_version, _ = await self._case_versions(session, **scope)
            if version != snapshot_version:
                raise stale_version(reason="graph_version_changed", version=version)
            rows = await _rows(
                session,
                f"""
                MATCH (s:IG_Source {{group_id:$group_id,id:$source_id,case_id:$case_id}})
                WHERE {active_source_where()}
                MATCH (ch:IG_Chunk {{group_id:$group_id,source_id:$source_id,status:'done'}})
                WHERE ch.chunk_index >= $start_chunk_index AND ch.text <> ''
                RETURN ch.chunk_index AS chunk_index, ch.start AS source_start, ch.text AS text
                ORDER BY chunk_index LIMIT $limit
                """,
                **scope,
                source_id=source_id,
                start_chunk_index=start_chunk_index,
                limit=limit,
            )
            current, current_deletion, _ = await self._case_versions(session, **scope)
            if (current, current_deletion) != (version, deletion_version):
                raise stale_version(
                    reason="deletion_version_changed"
                    if current_deletion != deletion_version
                    else "snapshot_changed_during_read",
                    version=current,
                )
        if with_offsets:
            return [
                (row["chunk_index"], row["source_start"], row["text"]) for row in rows
            ]
        return [(row["chunk_index"], row["text"]) for row in rows]

    _read_committed_chunks = read_committed_chunks
