"""Read full, deduplicated evidence details and issue excerpt tags [F6]."""

import asyncio

from pydantic import MISSING

from app.agent.material_reads import MaterialReads
from app.agent.material_time import assertion_start
from app.agent.tools._common import (
    _TAG_PLACEHOLDER,
    NO_RESULTS,
    Result,
    Scope,
    assertion_speaker,
    evidence_group,
    read_args,
    read_snapshot,
    source_time_origin,
    timestamp,
)
from app.agent.tools.base import ToolContext
from app.agent.tools.specs import EVIDENCE_LIMIT, READ_EVIDENCE


class ReadEvidenceTool:
    spec = READ_EVIDENCE

    async def run(self, ctx: ToolContext, args: dict):
        scoped = isinstance(ctx.reads, MaterialReads)
        snapshot = await read_snapshot(ctx)
        scope = Scope(snapshot, args.get("include_hidden", False))
        relation_id = args["relation_id"]
        hidden = relation_id in scope.hidden_relations
        result = Result(ctx, snapshot.version, int(hidden))
        payload = {"items": [], "omitted_count": 0}
        if hidden or relation_id not in scope.relations:
            return result.finish(NO_RESULTS, payload)
        details = await ctx.reads.read_relations_evidence_batch(
            **read_args(ctx),
            relation_ids=[relation_id],
            snapshot_version=snapshot.version,
        )
        evidences = sorted(
            details.get(relation_id, []),
            key=lambda ev: (
                ev.reliability_tier,
                ev.located != "auto",
                ev.source_id,
                ev.id,
            ),
        )
        chains = snapshot._evidence_chains.get(relation_id, {})
        payload["omitted_count"] = len(evidences)
        selections = []
        origins = set()
        zone = snapshot.case.timezone
        for evidence in evidences:
            if len(selections) >= args.get("limit", EVIDENCE_LIMIT):
                break
            source = scope.sources.get(evidence.source_id)
            speaker = (
                assertion_speaker(evidence)
                if scoped
                else evidence.asserted_by or getattr(source, "speaker", None)
            )
            origin = (
                (evidence_group(evidence, chains), evidence.modality, speaker)
                if scoped
                else evidence_group(evidence, chains)
            )
            if origin in origins or source is None or not evidence.excerpt:
                continue
            excerpt = (
                evidence.excerpt
                if scoped and len(evidence.excerpt) <= 3000
                else evidence.excerpt[:600]
            )
            row = {
                "tag": _TAG_PLACEHOLDER,
                "source_id": evidence.source_id,
                "evidence_id": evidence.id,
                "chunk_index": evidence.chunk_index,
                "excerpt": excerpt,
                "reliability_tier": evidence.reliability_tier,
                "title": evidence.title,
                "speaker": speaker if isinstance(speaker, str) else None,
                **timestamp("reference_time", evidence.reference_time_ts, zone),
                "reference_time_origin": source_time_origin(source),
                "located": evidence.located,
                "synthetic": evidence.synthetic,
            }
            if scoped:
                row.update(
                    modality=evidence.modality,
                    **timestamp(
                        "event_start",
                        assertion_start(evidence, scope.relations[relation_id]),
                        zone,
                    ),
                    **timestamp("event_end", evidence.invalid_at_ts, zone),
                )
            payload["items"].append(row)
            if not result.fits(payload):
                payload["items"].pop()
                if scoped:
                    continue
                break
            origins.add(origin)
            selections.append((evidence, row))
            payload["omitted_count"] -= 1

        if scoped:
            for evidence, row in selections:
                _, start, end = ctx.reads.excerpts[evidence.id]
                matching = next(
                    (
                        binding
                        for binding, quote, _ in ctx.ledger.source_bindings(
                            snapshot.version
                        )
                        if binding.source_id == evidence.source_id
                        and binding.chunk_index == evidence.chunk_index
                        and binding.char_range == (start, end)
                        and quote == evidence.excerpt
                    ),
                    None,
                )
                if matching is None:
                    row["tag"] = result.excerpt_tag(evidence)
                else:
                    row["tag"] = result.source_tag(
                        evidence.source_id,
                        evidence.excerpt,
                        evidence_id=None
                        if matching.evidence_id is MISSING
                        else matching.evidence_id,
                        chunk_index=evidence.chunk_index,
                        char_range=(start, end),
                    )
        else:
            await self._tag_originals(ctx, snapshot, result, selections)
        count = len(selections)
        titles = "、".join(dict.fromkeys(row["title"][:24] for _, row in selections))
        summary = f"读到 {count} 条原文摘录（{titles[:64]}）。" if count else NO_RESULTS
        if scoped and not count and payload["omitted_count"]:
            summary = "关联原文超出结果长度限制。"
        elif count and payload["omitted_count"]:
            summary += f"另有 {payload['omitted_count']} 条未列出。"
        return result.finish(summary, payload)

    @staticmethod
    async def _tag_originals(ctx, snapshot, result, selections):
        keys = list(
            dict.fromkeys((ev.source_id, ev.chunk_index) for ev, _ in selections)
        )
        pages = await asyncio.gather(
            *(
                ctx.reads.read_source_chunks(
                    **read_args(ctx),
                    source_id=source_id,
                    snapshot_version=snapshot.version,
                    start_chunk_index=index,
                    limit=1,
                )
                for source_id, index in keys
            )
        )
        texts = {
            (source_id, index): [c for c in chunks if c.chunk_index == index]
            for (source_id, index), chunks in zip(keys, pages, strict=True)
            if chunks and chunks[0].chunk_index == index
        }
        for evidence, row in selections:
            quote = row["excerpt"]
            positions = []
            for part in texts.get((evidence.source_id, evidence.chunk_index), []):
                pos = part.text.find(evidence.excerpt)
                if pos >= 0:
                    positions.append(part.char_start + pos)
                    if part.text.find(evidence.excerpt, pos + 1) >= 0:
                        positions.append(None)
            span = (
                (positions[0], positions[0] + len(evidence.excerpt))
                if len(positions) == 1
                else None
            )
            row["tag"] = result.source_tag(
                evidence.source_id,
                quote,
                evidence_id=evidence.id,
                chunk_index=evidence.chunk_index,
                char_range=span,
            )
