"""Engineering witnesses for F6. No answers, provider calls, or formal clusters."""

from dataclasses import replace

import pytest

from app.agent.prompt import estimate_tokens, json_text
from tests.agent_context_quality import (
    BUDGET,
    CITATION,
    Delivered,
    Span,
    compare,
    engineering_gate,
    from_dossier,
    measure,
    pack,
    packets,
    passages,
    selections,
    visible,
)
from tests.agent_context_quality_cases import CASES, Material, materials


@pytest.mark.parametrize("case", CASES, ids=lambda c: c.cluster)
def test_paired_sizes_share_exact_original_witnesses_and_cutoff(case):
    small, large = materials(case), materials(case, True)
    assert all(large[sid] == doc for sid, doc in small.items())
    assert len(large) >= 25
    for docs, is_large in [(small, False), (large, True)]:
        assert (
            sum(estimate_tokens(visible(doc)) for doc in docs.values()) > 12_000
        ) == is_large
        for sid, witness in case.required:
            assert visible(docs[sid]).count(witness) == 1
        full = pack(docs, passages(docs))
        metrics = measure(case, docs, full)
        assert all(metrics["witness_ranks"])
        for sid, forbidden in case.forbidden:
            assert forbidden in docs[sid].text[len(visible(docs[sid])) :]
            with pytest.raises(AssertionError):
                measure(case, docs, replace(full, text=full.text + forbidden))


def test_repeated_quote_in_later_or_unbound_material_earns_no_credit():
    case = CASES[0]
    docs = materials(case)
    _, witness = case.required[0]
    off = docs["D5"].text.index(witness)
    with pytest.raises(AssertionError):
        measure(
            case,
            docs,
            Delivered(f"[S8] {witness}", {"S8": Span("D5", off, off + len(witness))}),
        )
    assert measure(case, docs, Delivered(witness, {}))["first_hit"] is None
    all_text = pack(docs, passages(docs))
    reordered = Delivered(all_text.text, dict(reversed(all_text.refs.items())))
    assert measure(case, docs, reordered) == measure(case, docs, all_text)


@pytest.mark.asyncio
async def test_existing_dossier_capture_retains_multiline_original_and_absolute_offsets():
    from tests.test_agent_dossier import context, project
    from tests.test_v2_snapshot import graph, source

    case = CASES[1]
    docs = materials(case)
    eligible = {sid: [visible(d)] for sid, d in docs.items() if visible(d)}
    # Pre-filter only for this adapter test. Integration supplies the raw logs to
    # production and asks the actual cutoff projection to decide their visibility.
    eligible["D2"] = ["杏雨匣", eligible["D2"][0][3:]]
    sources = [
        source(sid).model_copy(update={"title": docs[sid].title}) for sid in eligible
    ]
    ctx = context(graph(sources=sources), eligible)
    text, result = await project(ctx, case.question)
    starts = {
        (sid, i): sum(map(len, rows[:i]))
        for sid, rows in eligible.items()
        for i in range(len(rows))
    }
    captured = from_dossier(text, result, starts)
    assert captured.text == text and any(
        s.source == "D2" and s.start == 3 for s in captured.refs.values()
    )
    assert all(measure(case, docs, captured)["witness_ranks"])


def test_single_lookup_matches_whole_identifier_and_stops_after_one_hop():
    case = replace(CASES[0], question="观测何时恢复？")
    docs = {
        "D1": Material("观测何时恢复", "观测何时恢复？登记号 CT-412。"),
        "D2": Material("观测排期", "CT-4129 登记了备用设备。"),
        "D3": Material("对照卡", "CT-412 后续转为 NY-838。"),
        "D4": Material("工时", "NY-838 仍在等待。"),
    }
    _, candidate = selections(case, docs, 55)
    assert [s.source for s in candidate.refs.values()] == ["D1", "D3"]
    named = docs | {
        "D1": Material("观测何时恢复", "观测何时恢复？见（又称青篱）。"),
        "D3": Material("对照卡", "青篱后续转为 NY-838。"),
    }
    assert [s.source for s in selections(case, named, 55)[1].refs.values()] == [
        "D1",
        "D3",
    ]


def test_equal_budget_reports_unique_and_displaced_witnesses_by_cluster():
    rows = []
    for case in CASES:
        docs = materials(case, True)
        a, b = selections(case, docs)
        result = compare(case, docs, a, b)
        rows.append(result)
        assert all(
            0 < result[arm]["estimated_context_tokens"] <= BUDGET
            for arm in ("plain", "candidate")
        )
        assert compare(case, docs, b, a)["lost"] == result["unique"]
    assert rows[0]["unique"] == [CASES[0].required[1]]
    assert (
        rows[1]["plain"]["witness_ranks"]
        == rows[1]["candidate"]["witness_ranks"]
        == [2, None]
    )
    assert all(row["lost"] == [] for row in rows)
    # Duplicating repeats or sizes cannot manufacture a second independent gain.
    assert engineering_gate(rows + rows) == "do_not_enable"
    gained = [*rows]
    gained[1] = gained[1] | {"unique": [CASES[1].required[1]]}
    assert engineering_gate(gained) == "eligible_for_independent_evaluation"
    assert engineering_gate(gained[:2]) == "do_not_enable"
    assert (
        engineering_gate([*gained[:3], gained[3] | {"lost": [CASES[3].required[0]]}])
        == "do_not_enable"
    )


@pytest.mark.parametrize("large", [False, True])
def test_external_inputs_isolate_citations_exact_context_and_oracle(large):
    case = CASES[1]
    docs = materials(case, large)
    # Preserve an actual capture's tag, wording, formatting and order byte for byte.
    span = next(passages(docs))
    evidence = "摘录\n[S93]\n" + docs[span.source].text[span.start : span.end]
    capture = Delivered(evidence, {"S93": span})
    jobs = list(packets(case, docs, capture, large=large, capture_kind="test_capture"))
    arms = {j["arm"] for j in jobs}
    assert arms == {"plain_full", "plain_selected", "same_delivered", "oracle"} | (
        {"plain_truncated"} if large else set()
    )
    assert len(jobs) == len(arms) * 3
    for arm in arms:
        group = [j for j in jobs if j["arm"] == arm]
        assert {j["citation"] for j in group} == CITATION.keys()
        assert len({j["request"]["messages"][0]["content"] for j in group}) == 3
        assert len({json_text(j["request"]["messages"][1:]) for j in group}) == 1
    for j in jobs:
        req = j["request"]
        context = req["messages"][1]["content"]
        assert j["estimated_input_tokens"] == estimate_tokens(json_text(req))
        assert j["set"] == "dev" and req["tool_choice"] == "none"
        assert not (set(req) & {"tools", "grader_input", "refs", "arm"})
        assert all(f not in json_text(req) for _, f in case.forbidden)
        assert all(f not in json_text(req) for f in case.facts)
        assert j["grader_input"]["question"]["facts"] == case.facts
        if j["arm"] == "same_delivered":
            assert context == evidence
            assert j["refs"] == {
                "S93": [{"source": "D1", "quote": visible(docs["D1"])}]
            }
        if j["arm"] in {"plain_full", "oracle"}:
            assert all(w in context for _, w in case.required)
        if j["arm"] == "oracle":
            assert docs["D3"].text not in context
        if j["arm"] in {"plain_selected", "plain_truncated"}:
            assert estimate_tokens(context) <= BUDGET
