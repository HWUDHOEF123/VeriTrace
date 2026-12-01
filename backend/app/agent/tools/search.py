"""Deterministic case search across object metadata and published source lines [F6]."""

import asyncio

from app.agent.material_reads import MaterialReads
from app.agent.passages import (
    _SCAN_CHARS_PER_SPAN,
    _bigrams,
    _matched_excerpt,
    _normalize,
    _Query,
    retrieve_passages,
)
from app.agent.tools._common import (
    _TAG_PLACEHOLDER,
    NO_RESULTS,
    Result,
    Scope,
    error,
    read_args,
    read_snapshot,
)
from app.agent.tools.base import ToolContext
from app.agent.tools.specs import SEARCH, SEARCH_LIMIT

_CHUNK_BATCH = 32
_SOURCE_BATCH = 8
_MAX_SCAN_SOURCES = 64
_MAX_CHUNKS_PER_SOURCE = 64
__all__ = ["SearchTool", "_Query", "_bigrams", "_matched_excerpt", "_normalize"]


class SearchTool:
    spec = SEARCH

    def __init__(self, *, retrieval_candidate: bool = False) -> None:
        self.retrieval_candidate = retrieval_candidate

    async def run(self, ctx: ToolContext, args: dict):
        query = _Query(args["query"])
        if not query.terms:
            return error("invalid_arguments", "请输入要检索的内容。")
        snapshot = await read_snapshot(ctx)
        scoped = isinstance(ctx.reads, MaterialReads)
        scope = Scope(snapshot, args.get("include_hidden", False))
        result = Result(ctx, snapshot.version)
        kinds = set(args.get("kinds") or ("entity", "relation", "source"))
        hits = []
        if "entity" in kinds:
            for entity in snapshot.entities:
                rank = query.rank(
                    entity.name,
                    entity.display_name or "",
                    *entity.aliases,
                    *(member.name for member in entity.merged_members),
                    exact=True,
                )
                if rank is None:
                    continue
                if entity.id in scope.hidden_entities:
                    result.excluded += 1
                    continue
                hits.append(
                    (
                        rank,
                        (entity.id, "entity"),
                        {
                            "kind": "entity",
                            "id": entity.id,
                            "name": entity.display_name or entity.name,
                            "type": entity.type,
                        },
                        None,
                    )
                )
        if "relation" in kinds:
            for relation in snapshot.relations:
                rank = query.rank(
                    relation.statement or "",
                    relation.analyst_record.statement
                    if relation.analyst_record
                    else "",
                    relation.predicate,
                    relation.asserted_by or "",
                    *relation.tags,
                    *(ev.excerpt for ev in relation.evidences if scoped),
                )
                if rank is None:
                    continue
                if relation.id in scope.hidden_relations:
                    result.excluded += 1
                    continue
                hits.append(
                    (
                        rank,
                        (relation.id, "relation"),
                        {
                            "kind": "relation",
                            "id": relation.id,
                            "statement": (
                                relation.statement
                                or (
                                    relation.analyst_record.statement
                                    if relation.analyst_record
                                    else ""
                                )
                            )[:1000]
                            or None,
                            "tag": _TAG_PLACEHOLDER,
                            **({"origin": relation.origin} if scoped else {}),
                        },
                        None,
                    )
                )
        for source in snapshot.sources:
            if (
                "source" in kinds
                and (
                    rank := query.rank(
                        source.title,
                        source.speaker if isinstance(source.speaker, str) else "",
                    )
                )
                is not None
            ):
                hits.append(
                    (
                        rank,
                        (source.id, "source"),
                        {
                            "kind": "source",
                            "id": source.id,
                            "title": source.title,
                        },
                        None,
                    )
                )
        coverage = None
        if "text" in kinds and scoped:
            passages = {}
            visible = ctx.reads.visible_excerpt_ranges(
                args.get("include_hidden", False)
            )
            for ev, start, end in ctx.reads.excerpts.values():
                if (ev.source_id, ev.chunk_index, start, end) not in visible:
                    continue
                rank = query.rank(ev.excerpt)
                if rank is None:
                    continue
                key = ev.source_id, "text", ev.chunk_index, start, end
                passages.setdefault(
                    key,
                    (
                        rank,
                        key,
                        {
                            "kind": "text",
                            "source_id": ev.source_id,
                            "title": scope.sources[ev.source_id].title,
                            "chunk_index": ev.chunk_index,
                            "line": ev.excerpt,
                            "synthetic": ev.synthetic,
                            "tag": _TAG_PLACEHOLDER,
                        },
                        (start, end),
                    ),
                )
            hits.extend(passages.values())
        elif "text" in kinds and self.retrieval_candidate:
            matches, coverage = await retrieve_passages(
                ctx, snapshot, query, limit=args.get("limit", SEARCH_LIMIT)
            )
            for match in matches:
                source = scope.sources[match.source_id]
                hits.append(
                    (
                        match.rank,
                        (source.id, "text", match.chunk_index, match.start),
                        {
                            "kind": "text",
                            "source_id": source.id,
                            "title": source.title,
                            "chunk_index": match.chunk_index,
                            "line": match.text,
                            "synthetic": source.synthetic,
                            "tag": _TAG_PLACEHOLDER,
                        },
                        (match.start, match.end),
                    )
                )
        elif "text" in kinds:
            sources = sorted(
                (
                    source
                    for source in snapshot.sources
                    if source.status in {"committed", "partial"}
                    or source.current_chunk > 0
                ),
                key=lambda source: (source.reference_time_ts, source.id),
            )
            # shortcut: bounded scans can miss records; add an index when exhaustive search is required.
            if len(sources) > _MAX_SCAN_SOURCES:
                coverage = "partial"
                sources = [
                    sources[i * (len(sources) - 1) // (_MAX_SCAN_SOURCES - 1)]
                    for i in range(_MAX_SCAN_SOURCES)
                ]
            for start in range(0, len(sources), _SOURCE_BATCH):
                batches = await asyncio.gather(
                    *(
                        self._source_hits(ctx, query, source, snapshot.version)
                        for source in sources[start : start + _SOURCE_BATCH]
                    )
                )
                for batch, partial in batches:
                    hits.extend(batch)
                    if partial:
                        coverage = "partial"
        hits.sort(key=lambda hit: (hit[0], hit[1]))
        payload = {"items": []}
        for _, _, row, span in hits:
            if len(payload["items"]) >= args.get("limit", SEARCH_LIMIT):
                break
            payload["items"].append(row)
            if not result.fits(payload):
                payload["items"].pop()
                if scoped:
                    continue
                break
            if row["kind"] == "relation":
                result.tag_relation_row(row, scope.relations[row["id"]])
            elif row["kind"] == "source" and self.retrieval_candidate:
                result.sources.add(row["id"])
            elif row["kind"] == "text":
                row["tag"] = result.source_tag(
                    row["source_id"],
                    row["line"],
                    chunk_index=row["chunk_index"],
                    char_range=span,
                )
        count = len(payload["items"])
        summary = NO_RESULTS
        if count:
            summary = f"检索“{args['query'].strip()[:32]}”找到 {count} 条结果。"
        if coverage == "partial":
            if not count:
                summary = "原文检索仅覆盖部分范围，其中未找到匹配文字。"
            else:
                summary += "原文检索仅覆盖部分范围。"
        elif not count and (
            coverage == "empty"
            or (
                "text" in kinds
                and isinstance(ctx.reads, MaterialReads)
                and not scope.sources
            )
        ):
            summary = "当前范围没有可读取的原文。"
        return result.finish(summary, payload)

    async def _source_hits(self, ctx, query, source, version):
        hits = []
        start = 0
        scanned = 0
        partial = False
        while True:
            chunks = await ctx.reads.read_source_chunks(
                **read_args(ctx),
                source_id=source.id,
                snapshot_version=version,
                start_chunk_index=start,
                limit=min(_CHUNK_BATCH, _MAX_CHUNKS_PER_SOURCE - scanned),
            )
            for chunk in chunks:
                partial |= len(chunk.text) > _SCAN_CHARS_PER_SPAN
                offset = chunk.char_start
                for line in chunk.text[:_SCAN_CHARS_PER_SPAN].splitlines(keepends=True):
                    stripped = line.rstrip("\r\n")
                    rank = query.rank(stripped)
                    if rank is not None:
                        excerpt, line_offset = _matched_excerpt(stripped, query)
                        span = offset + line_offset, offset + line_offset + len(excerpt)
                        hits.append(
                            (
                                rank,
                                (source.id, "text", chunk.chunk_index, offset),
                                {
                                    "kind": "text",
                                    "source_id": source.id,
                                    "title": source.title,
                                    "chunk_index": chunk.chunk_index,
                                    "line": excerpt,
                                    "synthetic": source.synthetic,
                                    "tag": _TAG_PLACEHOLDER,
                                },
                                span,
                            )
                        )
                    offset += len(line)
            count = len({chunk.chunk_index for chunk in chunks})
            if count < min(_CHUNK_BATCH, _MAX_CHUNKS_PER_SOURCE - scanned):
                return hits, partial
            scanned += count
            start = chunks[-1].chunk_index + 1
            if scanned >= _MAX_CHUNKS_PER_SOURCE:
                remaining = await ctx.reads.read_source_chunks(
                    **read_args(ctx),
                    source_id=source.id,
                    snapshot_version=version,
                    start_chunk_index=start,
                    limit=1,
                )
                return hits, partial or bool(remaining)
