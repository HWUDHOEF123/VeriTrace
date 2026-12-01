"""Read and cite a bounded page of published source wording [F6]."""

from app.agent.material_reads import MaterialReads
from app.agent.tools._common import (
    _TAG_PLACEHOLDER,
    NO_RESULTS,
    Cursor,
    Result,
    Scope,
    error,
    read_args,
    read_snapshot,
)
from app.agent.tools.base import ToolContext
from app.agent.tools.specs import READ_SOURCE

_PAGE_CHARS = 3000


class ReadSourceTool:
    spec = READ_SOURCE

    async def run(self, ctx: ToolContext, args: dict):
        scoped = isinstance(ctx.reads, MaterialReads)
        snapshot = await read_snapshot(ctx)
        scope = Scope(snapshot, args.get("include_hidden", False))
        source_id = args["source_id"]
        result = Result(ctx, snapshot.version)
        initial = args.get("chunk_index", "first")
        try:
            cursor = Cursor(ctx, self.spec.name, args, snapshot.version)
            if cursor.position is not None and (
                not isinstance(cursor.position, list)
                or len(cursor.position) != (3 if scoped else 2)
                or any(type(value) is not int or value < 0 for value in cursor.position)
            ):
                raise ValueError
        except ValueError:
            return error("invalid_arguments", "分页游标与信源查询不匹配。")
        index, offset, *rest = cursor.position or (
            0 if initial == "first" else initial,
            0,
        )
        source = scope.sources.get(source_id)
        if source is None:
            return result.finish(
                cursor.summary(NO_RESULTS), {"status": "not_found", "next_cursor": ""}
            )
        chunks = await ctx.reads.read_source_chunks(
            **read_args(ctx),
            source_id=source_id,
            snapshot_version=snapshot.version,
            start_chunk_index=index,
            limit=2,
            **({"include_hidden": args.get("include_hidden", False)} if scoped else {}),
        )
        must_match_index = initial != "first" or cursor.position is not None
        if not chunks or (must_match_index and chunks[0].chunk_index != index):
            reason = (
                "no_text_chunks"
                if source.kind == "image" and source.current_chunk == 0 and index == 0
                else "text_unavailable"
            )
            return result.finish(
                cursor.summary("该信源没有可读取的原文。"),
                {"status": reason, "next_cursor": ""},
            )
        chunk = chunks[0]
        selected = 0
        if cursor.position is None:
            offset = chunk.char_start
        elif scoped:
            selected = next(
                (
                    i
                    for i, part in enumerate(chunks)
                    if (part.chunk_index, part.char_start, part.char_end)
                    == (index, offset, rest[0])
                ),
                None,
            )
            if selected is None:
                return result.finish(
                    cursor.summary(NO_RESULTS),
                    {"status": "text_unavailable", "next_cursor": ""},
                )
            chunk = chunks[selected]
        if offset >= chunk.char_end:
            return error("invalid_arguments", "分页偏移超出原文范围。")

        def page(end: int) -> dict:
            if end < chunk.char_end:
                next_cursor = cursor.encode([chunk.chunk_index, end])
            elif selected + 1 < len(chunks):
                following = chunks[selected + 1]
                position = [following.chunk_index, following.char_start]
                if scoped:
                    position.append(following.char_end)
                next_cursor = cursor.encode(position)
            else:
                next_cursor = ""
            payload = {
                "status": "ok",
                "source_id": source_id,
                "title": source.title,
                "chunk_index": chunk.chunk_index,
                "char_start": offset,
                "char_end": end,
                "text": chunk.text[offset - chunk.char_start : end - chunk.char_start],
                "synthetic": source.synthetic,
                "tag": _TAG_PLACEHOLDER,
                "next_cursor": next_cursor,
            }
            cursor.mark_restart(payload)
            return payload

        end = chunk.char_end if scoped else min(offset + _PAGE_CHARS, chunk.char_end)
        payload = page(end)
        while not scoped and not result.fits(payload) and end > offset + 1:
            end = offset + (end - offset) // 2
            payload = page(end)
        if not result.fits(payload):
            return result.finish(
                cursor.summary("原文页超出结果长度限制。"),
                {"status": "text_unavailable", "next_cursor": payload["next_cursor"]},
            )
        payload["tag"] = result.source_tag(
            source_id,
            payload["text"],
            chunk_index=chunk.chunk_index,
            char_range=(offset, end),
        )
        return result.finish(
            cursor.summary(
                f"读到《{source.title[:32]}》第 {chunk.chunk_index + 1} 块原文，共 {end - offset} 字。"
            ),
            payload,
        )
