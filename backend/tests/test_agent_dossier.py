"""Golden dossier readability and source attribution [F6][Rule 1A]."""

import re
from dataclasses import replace
from datetime import date, datetime, time
from pathlib import Path
from types import SimpleNamespace
from uuid import NAMESPACE_URL, uuid5
from zoneinfo import ZoneInfo

import pytest

from app.agent.dossier import build_dossier, build_timeline_dossier
from app.agent.ledger import SessionLedger
from app.agent.material_reads import project_material_reads
from app.agent.prompt import SYSTEM_PROMPT, estimate_tokens
from app.agent.schemas import AgentViewHint
from app.agent.tools.base import AgentSourceChunk, ToolContext
from app.snapshot.v2_builder import build_v2_snapshot
from app.v2_schemas import EvidenceDetail, SnapshotV2
from tests.agent_read_fixtures import MemoryReads
from tests.test_v2_snapshot import entity, evidence, graph, relation, review, source

SAMPLES = Path(__file__).parent / "golden" / "dossier"


def context(raw, texts):
    snapshot = build_v2_snapshot(raw)
    reads = MemoryReads(
        snapshot,
        {},
        {
            key: [AgentSourceChunk(i, text) for i, text in enumerate(chunks)]
            for key, chunks in texts.items()
        },
    )
    for rel in snapshot.relations:
        if len(rel.evidences) < rel.evidence_count:
            rows = [ev for ev in raw.evidences if ev["relation_id"] == rel.id]
            reads.evidence[rel.id] = [
                build_v2_snapshot(replace(raw, evidences=[ev]))
                .relations[snapshot.relations.index(rel)]
                .evidences[0]
                for ev in rows
            ]
    return ToolContext(
        "case",
        "test__case",
        "owner",
        False,
        "typed",
        100,
        raw.case.timezone,
        SessionLedger([]),
        reads,
    )


def view(ts=100, ids=(), **kwargs):
    return AgentViewHint(selected_ids=list(ids), as_of_ts=ts, **kwargs)


def project(ctx, question="", hint=None, full=12_000, budget=6_000):
    return build_dossier(
        ctx.reads.snapshot, ctx, question, hint or view(), full, budget
    )


async def timeline_context(raw, texts):
    ctx = context(raw, {sid: [text] for sid, text in texts.items()})
    ctx.reads.evidence.clear()
    for row in raw.evidences:
        sid = row["source_id"]
        source_row = next(s for s in raw.sources if s.id == sid)
        detail = EvidenceDetail.model_validate(
            {key: row[key] for key in EvidenceDetail.model_fields if key in row}
            | {
                "asserted_by": row.get("asserted_by"),
                "reliability_tier": source_row.reliability_tier,
                "title": source_row.title,
                "synthetic": source_row.synthetic,
                "valid_at_ts": row.get("valid_at_ts"),
                "invalid_at_ts": row.get("invalid_at_ts"),
                "chunk": {"index": 0, "start": 0, "end": len(texts[sid])},
            }
        )
        ctx.reads.evidence.setdefault(row["relation_id"], []).append(detail)
    reads = await project_material_reads(
        ctx.reads,
        ctx.reads.snapshot,
        case_id=ctx.case_id,
        group_id=ctx.group_id,
        owner_id=ctx.owner_id,
        as_of_ts=ctx.reference_ts,
    )
    return replace(ctx, reads=reads)


@pytest.mark.asyncio
async def test_timeline_shared_passage_keeps_each_assertion_speaker_and_manual_origin():
    quote = "值班台收到了两份交接陈述。"
    original = "前文：" + quote + "留档。"
    record = {"id": "note", "statement": "需对照交接。", "modality": "stated"}
    raw = graph(
        sources=[source().model_copy(update={"speaker": "档案室"})],
        relations=[
            relation("a-manual", origin="manual", analyst_record=record),
            relation("z-extracted", verification_origin="manual"),
        ],
        evidences=[
            evidence(key, rid, excerpt=quote, asserted_by=speaker, modality=modality)
            for key, rid, speaker, modality in [
                ("1", "a-manual", "值班员", "denied"),
                ("2", "a-manual", "接班员", "stated"),
                ("3", "a-manual", "接班员", "stated"),
                ("4", "z-extracted", None, "stated"),
            ]
        ],
    )
    ctx = await timeline_context(raw, {"source": original})
    budget = 260
    dossier, result = build_timeline_dossier(ctx, "", view(), budget)
    text = dossier.text
    assert estimate_tokens(text) <= budget
    assert text.count(quote) == 1
    assert "材料署名：档案室" in text
    assert "陈述者：档案室" not in text
    manual, extracted = [
        tag.tag for tag in result.issued_tags if tag.tag.startswith("R")
    ]
    [passage] = [tag for tag in result.issued_tags if tag.tag.startswith("S")]
    assert original[slice(*passage.char_range)] == result.quotes[passage.tag] == quote
    [manual_row] = [b for b in dossier.blocks if b.startswith(f"[{manual}] 陈青")]
    [extracted_row] = [b for b in dossier.blocks if b.startswith(f"[{extracted}] 陈青")]
    assert "分析师录入" in manual_row and "仅分析师记录" not in manual_row
    assert "分析师录入" not in extracted_row
    manual_links = [b for b in dossier.blocks if b.startswith(f"[{manual}] 的关联摘录")]
    assert len(manual_links) == 1
    assert f"[{passage.tag}]" in manual_links[0]
    assert "值班员（否认）" in manual_links[0]
    assert manual_links[0].count("接班员（陈述）") == 1
    [unknown] = [b for b in dossier.blocks if b.startswith(f"[{extracted}] 的关联摘录")]
    assert f"[{passage.tag}]" in unknown and "未注明（陈述）" in unknown


def narrative(large):
    def midnight(day):
        return int(
            datetime.combine(
                date.fromisoformat(day), time(), ZoneInfo("Asia/Shanghai")
            ).timestamp()
            * 1000
        )

    sources, relations, excerpts, texts = [], [], [], {}
    materials = [
        (
            "2025-08-22",
            2,
            "余澄",
            "余澄对保管方的回信",
            "2025年8月22日，余澄回信：「昨天20时，我亲手把汀棠的借展画交给小满，就在南廊。」",
            "a",
            "z",
            "陈述者称自己亲手交画。",
            "stated",
        ),
        (
            "2025-08-22",
            2,
            "沈满",
            "沈满的补记",
            "2025年8月22日，沈满补记：「大家叫我小满。昨晚20时，我没有在南廊从余澄手里接过那幅画。」",
            "z",
            "a",
            "陈述者否认在南廊接画。",
            "denied",
        ),
        (
            "2025-08-21",
            1,
            "汀棠值班室",
            "汀棠借展画入柜单",
            "2025年8月21日20:35，值班室为这幅借展画登记入柜。经手人一栏空白，入柜单不记录此前交接地点。",
            "room",
            "art",
            "值班室已为借展画登记入柜。",
            "stated",
        ),
    ]
    for i, (day, tier, speaker, title, original, a, b, claim, modality) in enumerate(
        materials
    ):
        sid = str(uuid5(NAMESPACE_URL, title))
        rid = str(uuid5(NAMESPACE_URL, claim))
        ts = midnight(day)
        src = source(sid, tier).model_copy(
            update={"title": title, "speaker": speaker, "reference_time_ts": ts}
        )
        sources.append(src)
        quote = original.split("「")[-1].rstrip("」")
        texts[sid] = [("卷首目录\n" if large else "") + original]
        relations.append(relation(rid, a, b))
        excerpts.append(
            evidence(
                str(i),
                rid,
                source_id=sid,
                source_tier=tier,
                reference_time_ts=ts,
                valid_at_ts=midnight("2025-08-21")
                + (20 * 60 + (35 if i == 2 else 0)) * 60_000,
                origin_key=sid,
                excerpt=quote,
                statement=claim,
                modality=modality,
            )
        )
    if large:
        sid = "appendix"
        sources.append(source(sid).model_copy(update={"title": "库存附册"}))
        texts[sid] = ["未涉及本次交接的库存记录。" * 1250]
    raw = graph(
        sources=sources,
        relations=relations,
        evidences=excerpts,
        entities=[
            entity("a", sources[0].speaker),
            entity("z", sources[1].speaker, aliases=["小满"]),
            entity("room", sources[2].speaker),
            entity("art", "借展画"),
        ],
        reviews=[
            review(
                "comparison",
                "conflict",
                conflict_relation_ids=[r["id"] for r in relations[:2]],
            )
        ],
    )
    raw = replace(raw, case=raw.case.model_copy(update={"timezone": "Asia/Shanghai"}))
    return (
        context(raw, texts),
        "截至2025年8月22日，余澄口中的「小满」与沈满的说法是否冲突？入柜单能解开哪个疑点，哪个仍未解？",
        view(midnight("2025-08-22")),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("large", [False, True], ids=["complete", "selected"])
async def test_dossier_golden(large):
    ctx, question, hint = narrative(large)
    text, result = await project(ctx, question, hint)
    expected = (
        (SAMPLES / ("large.md" if large else "small.md")).read_text().rstrip("\n")
    )
    assert text == expected
    if large:
        assert "冲突复核：成员 1 [R1] [S1] ｜ 成员 2 [R2] [S2]" in text
    else:
        assert not any(
            word in text
            for word in ("[R", "图上状态", "已核实", "未核实", "复核", "材料目录")
        )
    assert not re.search(r"[0-9a-f]{8}-[0-9a-f-]{27}|[{}]", text)
    assert set(re.findall(r"\[([RS]\d+)\]", text)) == {
        t.tag for t in result.issued_tags
    }
    assert len(result.source_ids) == len(result.quotes) == 3
    assert estimate_tokens(text) <= (6000 if large else 12000)


@pytest.mark.asyncio
async def test_supported_relations_share_one_passage_with_view_states_and_manual_reasoning():
    raw = graph(
        relations=[
            relation("r1", invalid_at_ts=150),
            relation("r2", valid_at_ts=151),
            relation("private", hidden=True),
            relation("unlocated"),
            relation(
                "manual",
                origin="manual",
                analyst_record={
                    "id": "rec",
                    "statement": "可能另有交接记录。",
                    "modality": "suspected",
                },
                modality="suspected",
            ),
        ],
        reviews=[review("review", "conflict", conflict_relation_ids=["r1", "r2"])],
        evidences=[
            evidence(k, k, excerpt="一段原话", statement="原文提到两人见面。")
            for k in ("r1", "r2")
        ]
        + [
            evidence("h", "private", excerpt="一段原话", statement="隐藏关系"),
            evidence("u", "unlocated", excerpt="重复", statement="待定位。"),
        ],
    )
    ctx = context(raw, {"source": ["一段原话；重复、重复。"]})
    text, result = await project(
        ctx, hint=view(150, ids=("r1", "r2", "unlocated", "manual")), full=0
    )
    assert "成员 1 [R1] [S1] ｜ 成员 2 [R2] [S1]" in text
    assert text.count("> 一段原话") == 1 and len(result.quotes) == 1
    assert len(re.findall(r"^  - \[R\d+\]", text, re.MULTILINE)) == 2
    assert "事件区间已结束" in text and "事件尚未开始" in text
    assert "尚未定位：[R" in text and "人工推演 · 仅分析师记录：[R" in text
    assert result.summary_zh == "已载入卷宗（1 段原文，1 份材料，2 条无原话记录）"
    assert "隐藏关系" not in text
    assert "其余材料可用工具查阅" in text and estimate_tokens(SYSTEM_PROMPT) <= 600


@pytest.mark.asyncio
async def test_rule_1a_bridge_groups_only_eligible_passages_and_survives_no_wire_roundtrip():
    sources = [
        source(key).model_copy(update={"title": key, "speaker": "同一陈述者"})
        for key in "ABCDEFG"
    ]
    observations = [
        evidence(
            k,
            "r",
            source_id=k,
            excerpt="记载" + k,
            origin_key=origin,
            lineage_id=lineage,
            eligible_for_rule_1a=eligible,
            located=located,
            modality=modality,
            statement="登记完成。",
        )
        for k, lineage, origin, eligible, located, modality in [
            ("A", "line", "one", True, "auto", "stated"),
            ("B", "line", "two", True, "auto", "stated"),
            ("C", "other", "two", True, "auto", "stated"),
            ("D", None, "two", False, "auto", "stated"),
            ("E", None, "two", True, "none", "stated"),
            ("F", None, "two", True, "auto", "denied"),
        ]
    ]
    raw = graph(
        sources=sources,
        relations=[
            relation(
                "r",
                modality_override="stated",
                derived_from=[{"kind": "source", "id": "G"}],
            )
        ],
        evidences=observations,
    )
    ctx = context(raw, {s.id: ["记载" + s.id] for s in sources})
    snapshot = ctx.reads.snapshot
    text, result = await project(ctx, hint=view(ids=("r",)), full=0)
    tags = {t.source_id: t.tag for t in result.issued_tags if t.tag.startswith("S")}
    group = next(row for row in text.splitlines() if row.startswith("同源材料"))
    assert re.findall(r"\[(S\d+)\]", group) == [tags[k] for k in "ABC"]
    assert snapshot._evidence_chains["r"] == {"A": "A", "B": "A", "C": "A"}
    wire = snapshot.model_dump_json()
    ctx.reads.snapshot = SnapshotV2.model_validate_json(wire)
    assert (
        ctx.reads.snapshot.model_dump_json() == wire and "_evidence_chains" not in wire
    )
    assert "_evidence_chains" not in SnapshotV2.model_json_schema()["properties"]
    assert "同源材料" not in (await project(ctx, hint=view(ids=("r",)), full=0))[0]


@pytest.mark.asyncio
async def test_timeline_trigger_and_large_budget_keep_both_roles_and_original_offsets():
    raw = graph(
        relations=[relation("r")],
        evidences=[
            evidence("old", "r", excerpt="原记载"),
            evidence("new", "r", source_id="s2", excerpt="补记终止"),
        ],
        sources=[source(), source("s2")],
        reviews=[
            review(
                "proposal",
                "timeline_proposal",
                target_relation_id="r",
                trigger_evidence_id="new",
                proposed_invalid_at_ts=86_400_000,
            )
        ],
    )
    ctx = context(
        raw, {"source": ["卷首\n原记载" + "附录" * 9000], "s2": ["卷首\n补记终止"]}
    )
    text, result = await project(
        ctx, hint=view(open_detail={"kind": "review", "id": "proposal"}), budget=430
    )
    assert "时间提议：" in text and "终点未定" in text and "建议终点 1970-01-02" in text
    assert "触发材料 [S" in text and "附录" not in text
    assert set(result.quotes.values()) == {"原记载", "补记终止"}
    for b in result.issued_tags:
        if b.tag.startswith("S"):
            start, end = b.char_range
            assert (
                ctx.reads.chunks[b.source_id][0].text[start:end] == result.quotes[b.tag]
            )
    assert estimate_tokens(text) <= 430
    catalog_text, no_seed = await project(ctx, full=0, budget=430)
    assert catalog_text.count("一级材料") == 2 and not no_seed.issued_tags
    assert "其余材料可用工具查阅" in catalog_text


@pytest.mark.asyncio
async def test_large_catalog_compresses_then_truncates_in_date_order():
    sources = [
        source(str(i)).model_copy(
            update={"title": f"材料第{i:03}份", "reference_time_ts": i}
        )
        for i in range(200)
    ]
    ctx = context(graph(sources=sources[::-1]), {})
    for budget in (2500, 300, 12, 1):
        text, result = await project(ctx, full=0, budget=budget)
        assert estimate_tokens(text) <= budget and not result.issued_tags
        if budget == 2500:
            assert (
                sources[-1].title in text
                and "陈述者" not in text
                and "另有" not in text
            )
        elif budget == 300:
            included = re.findall(r"- 材料第(\d+)份", text)
            assert included and list(map(int, included)) == list(range(len(included)))
            assert f"另有 {200 - len(included)} 份，可用 search 查找" in text


@pytest.mark.asyncio
async def test_summary_for_analyst_only_case():
    ctx = context(
        graph(
            sources=[],
            relations=[
                relation(
                    "manual",
                    origin="manual",
                    analyst_record={
                        "id": "note",
                        "statement": "交接有待查证。",
                        "modality": "suspected",
                    },
                )
            ],
        ),
        {},
    )
    text, result = await project(ctx)
    assert result.summary_zh == "已载入卷宗（1 条分析师记录）"
    assert text == "人工推演 · 仅分析师记录：[R1] 交接有待查证。"
    assert not result.quotes and result.issued_tags[0].relation_id == "manual"

    timeline_ctx = replace(
        ctx, reads=SimpleNamespace(snapshot=ctx.reads.snapshot, excerpts={})
    )
    dossier, result = build_timeline_dossier(timeline_ctx, "", view(), 6000)
    assert "仅分析师记录" in dossier.text and "交接有待查证。" in dossier.text
    assert "事件区间内" in dossier.text and "这个时间点没有" not in dossier.text
    assert not result.quotes and result.issued_tags[0].relation_id == "manual"
    entity_only = ctx.reads.snapshot.model_copy(update={"relations": []})
    timeline_ctx = replace(
        timeline_ctx, reads=SimpleNamespace(snapshot=entity_only, excerpts={})
    )
    dossier, result = build_timeline_dossier(timeline_ctx, "", view(ids=("a",)), 6000)
    assert "图谱实体：陈青" in dossier.text and "这个时间点没有" not in dossier.text
    assert not result.issued_tags


@pytest.mark.asyncio
async def test_omitted_material_is_not_a_deletion_dependency_of_its_graph_index():
    raw = graph(
        sources=[source(), source("unread")],
        relations=[relation("r")],
        evidences=[
            evidence("read", "r", excerpt="原话"),
            evidence(
                "unread", "r", source_id="unread", excerpt="其他记载", located="none"
            ),
        ],
    )
    ctx = context(raw, {"source": ["前文\n原话"], "unread": ["其他记载"]})
    text, result = await project(
        ctx, hint=AgentViewHint(selected_ids=["r"], as_of_ts=100), full=0
    )
    assert "[R1]" in text and "其他记载" not in text and result.source_ids == ["source"]
