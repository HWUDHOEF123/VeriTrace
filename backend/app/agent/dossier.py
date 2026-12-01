"""Version-pinned original passages with their graph provenance [F6]."""

import asyncio
from collections import defaultdict
from dataclasses import replace

from app.agent.dossier_shared import (
    DossierBlocks,
    Passage,
    _heading,
    _index,
    _passage_text,
    _seeds,
)
from app.agent.dossier_timeline import EMPTY_TIMELINE, build_timeline_dossier
from app.agent.ledger import SessionLedger
from app.agent.material_reads import MaterialReads
from app.agent.passages import _Query, retrieve_passages
from app.agent.prompt import estimate_tokens
from app.agent.tools._common import (
    QuoteSupport,
    Result,
    Scope,
    format_case_time,
    hydrate_evidence,
    read_args,
    review_members,
)

_GRAPH_CHUNKS = 64
__all__ = [
    "EMPTY_TIMELINE",
    "DossierBlocks",
    "Passage",
    "build_dossier",
    "build_dossier_blocks",
    "build_timeline_dossier",
    "catalog",
]


def _ordered_sources(snapshot):
    return sorted(snapshot.sources, key=lambda s: (s.reference_time_ts, s.title, s.id))


def catalog(snapshot, budget=None):
    sources = _ordered_sources(snapshot)
    lines = ["材料目录", *("- " + _heading(s, snapshot.case.timezone) for s in sources)]
    text = "\n".join(lines)
    if budget is None or estimate_tokens(text) <= budget:
        return text
    titles = ["- " + s.title for s in sources]
    text = "\n".join(["材料目录", *titles])
    if estimate_tokens(text) <= budget:
        return text
    lines = ["材料目录"]
    used = estimate_tokens(lines[0])
    for index, title in enumerate(titles):
        omitted = f"另有 {len(titles) - index} 份，可用 search 查找"
        if (
            used + estimate_tokens("\n" + title) + estimate_tokens("\n" + omitted)
            > budget
        ):
            text = "\n".join([*lines, omitted])
            if estimate_tokens(text) <= budget:
                return text
            return omitted if estimate_tokens(omitted) <= budget else ""
        lines.append(title)
        used += estimate_tokens("\n" + title)
    return "\n".join(lines)


async def _corpus(snapshot, ctx, budget):
    if budget == 0:
        return None
    chunks = []
    for source in _ordered_sources(snapshot):
        start = 0
        while True:
            page = await ctx.reads.read_source_chunks(
                **read_args(ctx),
                source_id=source.id,
                snapshot_version=snapshot.version,
                start_chunk_index=start,
                limit=8,
            )
            for chunk in page:
                if chunk.text.strip():
                    passage = Passage(
                        source.id,
                        chunk.chunk_index,
                        0,
                        len(chunk.text),
                        chunk.text,
                        True,
                    )
                    budget -= estimate_tokens(
                        _passage_text(
                            passage, source, snapshot.case.timezone, "S9999999999"
                        )
                        + "\n\n"
                    )
                    if budget < 0:
                        return None
                    chunks.append((source.id, chunk))
            if len({chunk.chunk_index for chunk in page}) < 8:
                break
            start = page[-1].chunk_index + 1
    return chunks


async def _graph_chunks(ctx, version, keys):
    pages = []
    for source, index in sorted(keys):
        if pages and pages[-1][0] == source and pages[-1][2] == index:
            pages[-1] = source, pages[-1][1], index + 1
        else:
            pages.append((source, index, index + 1))

    chunks = []
    for start in range(0, len(pages), 8):
        batch = pages[start : start + 8]
        rows = await asyncio.gather(
            *(
                ctx.reads.read_source_chunks(
                    **read_args(ctx),
                    source_id=source,
                    snapshot_version=version,
                    start_chunk_index=first,
                    limit=end - first,
                )
                for source, first, end in batch
            )
        )
        for (source, first, end), page in zip(batch, rows, strict=True):
            chunks.extend((source, c) for c in page if first <= c.chunk_index < end)
    return chunks


async def _passages(scope, ctx, chunks, relation_ids, small):
    # Use a private ledger for exact matching. Only selected passages enter the turn ledger.
    trial = Result(replace(ctx, ledger=SessionLedger([])), scope.snapshot.version)
    for (source, index), text in chunks.items():
        trial.source_tag(
            source, text, chunk_index=index, char_range=(0, len(text)), full_chunk=True
        )
    support = await QuoteSupport.load(trial.ctx, scope, relation_ids)
    located = defaultdict(list)
    for rid in relation_ids:
        spans = support.spans.get(rid, set())
        for ev in scope.relations[rid].evidences:
            key = ev.source_id, ev.chunk_index
            text = chunks.get(key, "")
            if ev.located != "auto" or not ev.excerpt:
                continue
            start = text.find(ev.excerpt)
            end = start + len(ev.excerpt)
            if (*key, start, end) in spans:
                located[key].append((start, end, rid, ev.id))

    passages = []
    for (source, index), text in chunks.items():
        current = None
        if small:
            current = Passage(source, index, 0, len(text), text, True)
            passages.append(current)
        for start, end, rid, eid in sorted(located[source, index]):
            if not small:
                left = text.rfind("\n", 0, start) + 1
                right = text.find("\n", end)
                if right == -1:
                    right = len(text)
                if current is None or current.end <= left:
                    current = Passage(
                        source, index, left, right, text[left:right], False, start, end
                    )
                    passages.append(current)
                elif current.end < right:
                    current.end = right
                    current.text = text[current.start : right]
                current.full = current.start == 0 and current.end == len(text)
                current.excerpt_end = max(current.excerpt_end, end)
            current.evidence[rid].add(eid)
    return passages


def _retrieved_passage(match):
    return Passage(
        match.source_id,
        match.chunk_index,
        match.start,
        match.end,
        match.text,
        match.full,
        match.start,
        match.end,
    )


def _coverage(passages, scope):
    titles = dict.fromkeys(scope.sources[p.source].title for p in passages)
    return (
        "覆盖材料：" + "、".join(titles) + "。" if titles else "尚未载入原文。"
    ) + "其余材料可用工具查阅。"


def _select(passages, reviews, scope, budget, *, pair_all=False):
    # Keep one passage from each available side of an open review together.
    groups = defaultdict(list)
    for review in reviews:
        members = review_members(review)
        candidates = [
            next((p for p in passages if key in p.evidence), None) for key in members
        ]
        if review.trigger_evidence_id:
            candidates.append(
                next(
                    (
                        p
                        for p in passages
                        if review.trigger_evidence_id
                        in p.evidence.get(review.target_relation_id, ())
                    ),
                    None,
                )
            )
        for p in candidates:
            if p is not None:
                groups[p].extend(q for q in candidates if q is not None)
        if pair_all and review.kind == "conflict":
            for p in passages:
                if p not in candidates and p.evidence.keys() & set(members):
                    groups[p].extend(
                        q
                        for key, q in zip(members, candidates, strict=True)
                        if q is not None and key not in p.evidence
                    )
    selected = {}
    used = 0
    for p in passages:
        if p in selected:
            continue
        batch = {q: q for q in [p, *groups[p]] if q not in selected}
        for compact in (False, True):
            if compact:
                for key, q in batch.items():
                    left, right = q.excerpt_start, q.excerpt_end
                    if left != q.start or right != q.end:
                        batch[key] = replace(
                            q,
                            start=left,
                            end=right,
                            full=False,
                            text=q.text[left - q.start : right - q.start],
                        )
            cost = sum(
                estimate_tokens(
                    _passage_text(
                        q,
                        scope.sources[q.source],
                        scope.snapshot.case.timezone,
                        "S9999999999",
                    )
                    + "\n\n"
                )
                for q in batch.values()
            )
            note = _coverage([*selected.values(), *batch.values()], scope)
            if used + cost + estimate_tokens(note) <= budget:
                selected.update(batch)
                used += cost
                break
    return list(selected.values())


async def build_dossier(snapshot, ctx, question, view, fulltext_budget, dossier_budget):
    dossier, result = await build_dossier_blocks(
        snapshot, ctx, question, view, fulltext_budget, dossier_budget
    )
    return dossier.text, result


async def build_dossier_blocks(
    snapshot,
    ctx,
    question,
    view,
    fulltext_budget,
    dossier_budget,
    *,
    retrieval_candidate=False,
):
    if isinstance(ctx.reads, MaterialReads):
        return build_timeline_dossier(ctx, question, view, dossier_budget)
    scope = Scope(snapshot, False)
    zone = snapshot.case.timezone
    chunks = await _corpus(snapshot, ctx, fulltext_budget)
    small = chunks is not None
    # Complete the snapshot's capped summaries once, including review triggers.
    details = await hydrate_evidence(
        ctx,
        (r for r in snapshot.relations if r.id not in scope.hidden_relations),
        snapshot.version,
    )
    for key, evidence in details.items():
        scope.relations[key] = scope.relations[key].model_copy(
            update={"evidences": evidence}
        )
    ranks, sources, reviews = _seeds(scope, question, view)
    seeded = any(ranks.values()) or any(sources.values())
    query = _Query(question)
    if retrieval_candidate and not small and not seeded:
        # Review links nominate both sides, but only pinned and uniquely located quotes are used.
        for review in reviews:
            if review.kind != "conflict":
                continue
            members = [rid for rid in review_members(review) if rid in ranks]
            if any(
                ev.located == "auto" and ev.excerpt and query.rank(ev.excerpt)
                for rid in members
                for ev in scope.relations[rid].evidences
            ):
                for rid in members:
                    ranks[rid] = 1
    ids = sorted(
        k
        for k in ranks
        if small or ranks[k] or (not sources and scope.relations[k].analyst_record)
    )
    if not small:
        chunks = []
        keys_by_relation = {
            rid: sorted(
                {
                    (ev.source_id, ev.chunk_index)
                    for ev in scope.relations[rid].evidences
                    if ev.located == "auto"
                    and ev.excerpt
                    and (not retrieval_candidate or ev.source_id in scope.sources)
                }
            )
            for rid in ids
        }
        keys = sorted({key for refs in keys_by_relation.values() for key in refs})
        if retrieval_candidate:
            ordered_ids = sorted(ids, key=lambda rid: -ranks[rid])
            first = (refs[0] for rid in ordered_ids if (refs := keys_by_relation[rid]))
            keys = list(dict.fromkeys([*first, *keys]))[:_GRAPH_CHUNKS]
        chunks = await _graph_chunks(ctx, snapshot.version, keys[:_GRAPH_CHUNKS])
    passages = await _passages(
        scope, ctx, {(sid, c.chunk_index): c.text for sid, c in chunks}, ids, small
    )
    raw_fallback = (
        not retrieval_candidate
        and not small
        and not passages
        and not snapshot.relations
    )
    if raw_fallback:
        matches, _ = await retrieve_passages(ctx, snapshot, query)
        passages = [_retrieved_passage(match) for match in matches]
        text_ranks = dict(zip(passages, (match.rank for match in matches), strict=True))
        seeded |= any(text_ranks.values())
    reviewed = {key for review in reviews for key in review_members(review)}

    def priority(p):
        rank = max([sources.get(p.source, 0), *(ranks[k] for k in p.evidence)])
        date = scope.sources[p.source].reference_time_ts
        if raw_fallback:
            return (
                text_ranks[p] or (3, 0),
                -rank,
                date,
                len(p.text),
                p.source,
                p.chunk,
                p.start,
            )
        events = [scope.relations[k].display_valid_at_ts for k in p.evidence]
        window = view.window_start_ts
        distance = min(
            (
                max(
                    0,
                    (window if isinstance(window, int) else view.as_of_ts) - ts,
                    ts - view.as_of_ts,
                )
                for ts in events
            ),
            default=abs(date - view.as_of_ts),
        )
        return (
            -rank,
            -bool(rank and reviewed.intersection(p.evidence)),
            distance if rank else 0,
            date,
            scope.sources[p.source].title,
            p.source,
            p.chunk,
            p.start,
        )

    passages.sort(key=priority)
    if small:
        source_order = {
            source: index
            for index, source in enumerate(dict.fromkeys(p.source for p in passages))
        }
        passages.sort(key=lambda p: (source_order[p.source], p.chunk, p.start))
        result = Result(ctx, snapshot.version)
        blocks = []
        for p in passages:
            tag = result.source_tag(
                p.source,
                p.text,
                chunk_index=p.chunk,
                char_range=(p.start, p.end),
                full_chunk=p.full,
            )
            blocks.append(_passage_text(p, scope.sources[p.source], zone, tag))
        remaining = fulltext_budget - estimate_tokens("\n\n".join(blocks))
        for rid in ids:
            rel = scope.relations[rid]
            if (
                rel.origin != "manual"
                or rel.evidence_count
                or not rel.analyst_record
                or (retrieval_candidate and passages)
                or (passages and not ranks[rid])
            ):
                continue
            record = rel.analyst_record.statement
            label = (
                "人工推演 · 仅分析师记录"
                if rel.is_unsourced_hypothesis
                else "仅分析师记录"
            )
            cost = estimate_tokens(f"{label}：[R9999999999] {record}\n\n")
            if cost <= remaining:
                remaining -= cost
                blocks.append(f"{label}：[{result.relation_tag(rel)}] {record}")
        evidence_indices = tuple(range(len(blocks)))
        summary = (
            f"{len(passages)} 段原文，{len(result.sources)} 份材料"
            if passages
            else f"{len(evidence_indices)} 条分析师记录"
            if evidence_indices
            else "无可用原文"
        )
        return DossierBlocks(tuple(blocks), evidence_indices), result.finish(
            f"已载入卷宗（{summary}）", {}
        )

    if retrieval_candidate:
        matches, _ = await retrieve_passages(
            ctx, snapshot, query, limit=20 if seeded and passages else None
        )
        for match in matches:
            if any(
                (p.source, p.chunk) == (match.source_id, match.chunk_index)
                and p.start < match.end
                and match.start < p.end
                for p in passages
            ):
                continue
            passages.append(_retrieved_passage(match))
    located_relations = {rid for p in passages for rid in p.evidence}
    passage_budget = dossier_budget
    if dossier_budget >= 600 and (scope.relations or reviews):
        passage_budget = max(int(dossier_budget * 0.72), dossier_budget - 1500)
    passages = _select(
        passages, reviews, scope, passage_budget, pair_all=retrieval_candidate
    )

    result = Result(ctx, snapshot.version)
    coverage = _coverage(passages, scope)
    notes = [coverage] if estimate_tokens(coverage) <= dossier_budget else []
    catalog_budget = (
        dossier_budget - estimate_tokens(coverage + "\n\n") if notes else dossier_budget
    )
    if raw_fallback or retrieval_candidate:
        catalog_budget -= sum(
            estimate_tokens(
                _passage_text(p, scope.sources[p.source], zone, "S9999999999") + "\n\n"
            )
            for p in passages
        )
    catalog_text = (
        catalog(snapshot, catalog_budget)
        if catalog_budget > 0
        and (not seeded or (not passages and not any(ranks.values())))
        and (not retrieval_candidate or scope.sources)
        else ""
    )
    if retrieval_candidate and catalog_text:
        result.sources.update(scope.sources)
    blocks = [catalog_text] if catalog_text else []
    evidence_indices = []
    annotations = []
    indexes = []
    tag_indices = {}
    by_relation = defaultdict(list)
    by_evidence = defaultdict(list)
    for p in passages:
        tag = result.source_tag(
            p.source,
            p.text,
            chunk_index=p.chunk,
            char_range=(p.start, p.end),
            full_chunk=p.full,
        )
        blocks.append(_passage_text(p, scope.sources[p.source], zone, tag))
        evidence_indices.append(len(blocks) - 1)
        tag_indices[f"[{tag}]"] = len(blocks) - 1
        for rid, eids in sorted(p.evidence.items()):
            indexes.append((len(blocks) - 1, rid))
            by_relation[rid].append(f"[{tag}]")
            for eid in eids:
                by_evidence[eid].append(f"[{tag}]")
    remaining = dossier_budget - estimate_tokens("\n\n".join([*blocks, *notes]))

    def add(line, *, relation_ids=(), block=None, cited_passages=()):
        nonlocal remaining
        cost = estimate_tokens(line.replace("[R#]", "[R9999999999]") + "\n\n")
        if cost > remaining:
            return False
        for rid in relation_ids:
            rel = scope.relations[rid]
            line = line.replace("[R#]", f"[{result.relation_tag(rel)}]", 1)
        remaining -= cost
        if block is None:
            if cited_passages:
                annotations.append(
                    (len(blocks), frozenset(tag_indices[tag] for tag in cited_passages))
                )
            blocks.append(line)
        else:
            blocks[block] += "\n" + line
        return True

    for review in reviews:
        members = review_members(review)
        cited_passages = [tag for key in members for tag in by_relation[key]]
        if not cited_passages:
            continue

        def references(key):
            return "[R#] " + (" ".join(by_relation[key]) or "尚未定位")

        if review.kind == "conflict":
            sides = []
            for i, key in enumerate(members, 1):
                role = (
                    "（建议采信，待复核）" if key == review.suggested_winner_id else ""
                )
                sides.append(f"成员 {i}{role} {references(key)}")
            add(
                "冲突复核：" + " ｜ ".join(sides),
                relation_ids=members,
                cited_passages=cited_passages,
            )
        else:
            target = scope.relations[review.target_relation_id]
            old = scope.relation_row(target, view.as_of_ts)["display_valid_at"]
            end = format_case_time(target.invalid_at_ts, zone)
            interval = f"{old} 至 {end}（不含）" if end else f"{old} 起，终点未定"
            proposed = format_case_time(review.proposed_invalid_at_ts, zone)
            if review.stale:
                proposed = f"{proposed}（提议已过时）"
            trigger = (
                references(review.trigger_relation_id)
                if review.trigger_relation_id
                else " ".join(by_evidence[review.trigger_evidence_id]) or "尚未定位"
            )
            add(
                f"时间提议：目标 {references(target.id)} · 原区间 {interval} · 触发材料 {trigger} · 建议终点 {proposed}",
                relation_ids=members,
                cited_passages=(
                    cited_passages
                    if review.trigger_relation_id
                    else cited_passages + by_evidence[review.trigger_evidence_id]
                ),
            )
    for block, rid in indexes:
        rel = scope.relations[rid]
        add(
            "  - [R#] " + _index(scope, rel, view.as_of_ts),
            relation_ids=(rid,),
            block=block,
        )
    for rid, members in snapshot._evidence_chains.items():
        if not by_relation[rid]:
            continue
        groups = defaultdict(set)
        for eid, chain in members.items():
            groups[chain].update(by_evidence[eid])
        for tags in groups.values():
            if len(tags) > 1:
                add(
                    "同源材料（"
                    + (scope.relations[rid].statement or scope.relations[rid].predicate)
                    + "）："
                    + " ".join(sorted(tags, key=lambda t: int(t[2:-1]))),
                    cited_passages=tags,
                )
    unlocated = 0
    for rid in ids:
        rel = scope.relations[rid]
        if rid in located_relations:
            continue
        label = (
            "人工推演 · 仅分析师记录"
            if rel.is_unsourced_hypothesis
            else "仅分析师记录"
            if rel.analyst_record and not rel.evidence_count
            else "尚未定位"
        )
        if add(
            label + "：[R#] " + _index(scope, rel, view.as_of_ts),
            relation_ids=(rid,),
        ):
            unlocated += 1
            evidence_indices.append(len(blocks) - 1)
    blocks.extend(notes)
    if passages:
        counts = [
            f"{len(passages)} 段原文",
            f"{len({p.source for p in passages})} 份材料",
        ]
        if unlocated:
            counts.append(f"{unlocated} 条无原话记录")
    elif unlocated:
        counts = [f"{unlocated} 条图谱记录", "无原文"]
    else:
        counts = ["材料目录"] if catalog_text else ["无可用原文"]
    summary = f"已载入卷宗（{'，'.join(counts)}）"
    return DossierBlocks(
        tuple(blocks), tuple(evidence_indices), tuple(annotations)
    ), result.finish(summary, {"partial": True})
