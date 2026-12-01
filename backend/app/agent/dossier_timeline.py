"""Render graph records and located originals for an F6 timeline turn."""

from collections import defaultdict

from pydantic import MISSING

from app.agent.dossier_shared import (
    _MODALITY,
    DossierBlocks,
    Passage,
    _explicit_ids,
    _index,
    _passage_text,
    _seeds,
    _statement,
)
from app.agent.passages import _Query
from app.agent.prompt import estimate_tokens
from app.agent.tools._common import (
    Result,
    Scope,
    assertion_speaker,
    evidence_group,
    format_case_time,
    review_members,
)

EMPTY_TIMELINE = "当前时间点没有可分析的图谱记录。"


def build_timeline_dossier(ctx, question, view, budget):
    reads = ctx.reads
    snapshot = reads.snapshot
    scope = Scope(snapshot, False)
    zone = snapshot.case.timezone
    result = Result(ctx, snapshot.version)
    ranks, source_ranks, reviews = _seeds(scope, question, view)
    query = _Query(question)
    focused_review_members = {
        rid
        for key in _explicit_ids(view) & scope.reviews.keys() - scope.hidden_reviews
        for rid in review_members(scope.reviews[key])
    }
    candidates = {
        rid: [
            reads.excerpts[ev.id][0]
            for ev in scope.relations[rid].evidences
            if ev.id in reads.excerpts and ev.source_id in scope.sources
        ]
        for rid in ranks
    }
    relations = sorted(
        (scope.relations[rid] for rid in ranks),
        key=lambda r: (
            ranks[r.id] != 4 and r.id not in focused_review_members,
            query.rank(_statement(r), *(ev.excerpt for ev in candidates[r.id]))
            or (3, 0),
            -ranks[r.id],
            -r.display_valid_at_ts,
            r.id,
        ),
    )
    entities = {
        key: item
        for key, item in scope.entities.items()
        if key not in scope.hidden_entities
    }
    if not relations and not entities:
        return DossierBlocks((EMPTY_TIMELINE,)), result.finish(
            EMPTY_TIMELINE, {"partial": True, "empty_timeline": True}
        )

    blocks, evidence_indices, annotations = [], [], []
    remaining = budget

    def add(text, *, depends=None):
        nonlocal remaining
        cost = estimate_tokens(text + "\n\n")
        if cost > remaining:
            return None
        index = len(blocks)
        if depends is None:
            evidence_indices.append(index)
        else:
            annotations.append((index, frozenset(depends)))
        blocks.append(text)
        remaining -= cost
        return index

    def name(key):
        entity = entities[key]
        return entity.display_name or entity.name

    def include_entity(key):
        entity = entities[key]
        first = entity.first_seen_override_ts
        if first is None:
            first = entity.first_seen_ts
        analyst = " · 分析师录入" if entity.origin != "graphiti" else ""
        add(
            f"图谱实体：{name(key)} · 首次出现：{format_case_time(first, zone)}{analyst}"
        )

    focused = {scope.entity_id(key) for key in view.selected_ids}
    if view.open_detail not in (MISSING, None) and view.open_detail.kind == "entity":
        focused.add(scope.entity_id(view.open_detail.id))
    for key in sorted(focused.intersection(entities)):
        include_entity(key)

    records, passages = {}, {}
    groups = defaultdict(dict)
    pending = []

    def passage_key(ev):
        _, start, end = reads.excerpts[ev.id]
        return ev.source_id, ev.chunk_index, start, end

    def include_excerpt(rid, key, assertions):
        index, tag = records[rid]
        speakers = "、".join(
            dict.fromkeys(
                f"{assertion_speaker(ev) or '未注明'}（{_MODALITY[ev.modality]}）"
                for ev in assertions
            )
        )
        link = f"[{tag}] 的关联摘录：[S9999999999] · 陈述者：{speakers}"
        if key not in passages:
            ev = assertions[0]
            p = Passage(*key, ev.excerpt, False)
            heading = _passage_text(
                p, scope.sources[p.source], zone, "S9999999999", source_signature=True
            )
            if ev.synthetic:
                heading = "推演材料 · " + heading
            # Admit a quote only if its assertion attribution also fits.
            if (
                estimate_tokens(heading + "\n\n") + estimate_tokens(link + "\n\n")
                > remaining
            ):
                return False
            offset = add(heading)
            ref = result.source_tag(
                p.source, p.text, chunk_index=p.chunk, char_range=(p.start, p.end)
            )
            blocks[offset] = heading.replace("[S9999999999]", f"[{ref}]", 1)
            passages[key] = offset, ref
        offset, ref = passages[key]
        if (
            add(link.replace("[S9999999999]", f"[{ref}]", 1), depends=[index, offset])
            is None
        ):
            return False
        chains = snapshot._evidence_chains.get(rid, {})
        for ev in assertions:
            if ev.id in chains:
                groups[rid, chains[ev.id]][ref] = offset
        return True

    for rel in relations:
        start = format_case_time(
            rel.display_valid_at_ts, zone, inferred=rel.valid_at_inferred
        )
        end = format_case_time(rel.invalid_at_ts, zone) or "未定"
        speaker = f" · 陈述者：{rel.asserted_by}" if rel.asserted_by else ""
        analyst = ""
        if rel.is_unsourced_hypothesis:
            analyst = " · 人工推演 · 仅分析师记录"
        elif rel.origin == "manual" or rel.analyst_record:
            analyst = " · 分析师录入" if rel.evidence_count else " · 仅分析师记录"
        text = (
            f"[R9999999999] {name(rel.from_entity)} → {name(rel.to_entity)} · "
            f"{_index(scope, rel, view.as_of_ts)} · 起点：{start} · 终点（不含）：{end}"
            f"{speaker}{analyst}"
        )
        index = add(text)
        if index is None:
            continue
        tag = result.relation_tag(rel)
        blocks[index] = text.replace("[R9999999999]", f"[{tag}]", 1)
        records[rel.id] = index, tag
        ranked = sorted(
            candidates[rel.id],
            key=lambda ev: (
                -source_ranks[ev.source_id],
                query.rank(ev.excerpt) or (3, 0),
                ev.source_id,
                ev.chunk_index,
                reads.excerpts[ev.id][1],
                ev.id,
            ),
        )
        chains = snapshot._evidence_chains.get(rel.id, {})
        excerpts = defaultdict(list)
        seen = set()
        for ev in ranked:
            dedup = (
                evidence_group(ev, chains),
                ev.modality,
                assertion_speaker(ev),
                ev.excerpt,
            )
            if dedup not in seen:
                seen.add(dedup)
                excerpts[passage_key(ev)].append(ev)
        first = next(
            (
                key
                for key, rows in excerpts.items()
                if include_excerpt(rel.id, key, rows)
            ),
            None,
        )
        pending.extend(
            (rel.id, key, rows) for key, rows in excerpts.items() if key != first
        )

    for rid, key, rows in pending:
        include_excerpt(rid, key, rows)

    for review in reviews:
        members = [rid for rid in review_members(review) if rid in records]
        if not members:
            continue
        refs = "、".join(f"[{records[rid][1]}]" for rid in members)
        label = "冲突复核" if review.kind == "conflict" else "时间提议"
        add(f"{label}：{refs}", depends=[records[rid][0] for rid in members])

    for (rid, _), group in groups.items():
        if len(group) > 1:
            index, tag = records[rid]
            refs = " ".join(f"[{ref}]" for ref in group)
            add(f"[{tag}] 的同源摘录：{refs}", depends=[index, *group.values()])

    related = {key for rel in relations for key in (rel.from_entity, rel.to_entity)}
    for key in sorted(entities.keys() - related - focused):
        include_entity(key)

    if not evidence_indices:
        blocks.append("当前卷宗预算未能载入图谱记录，可通过工具查阅本轮记录。")
    summary = f"已载入时间点卷宗（{len(records)} 条关系，{len(passages)} 段原文）"
    return DossierBlocks(
        tuple(blocks), tuple(evidence_indices), tuple(annotations)
    ), result.finish(summary, {"partial": True})
