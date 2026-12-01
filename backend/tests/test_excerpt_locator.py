"""F1 excerpt reranking uses only the existing sentence and claim embeddings."""

import math

import pytest

from app.intake.text import sentence_spans
from app.intake.v2_pipeline import _excerpt


def locate(
    text, scores, *, statement="陈宁将与海川合作", modality="planned", asserted_by=None
):
    return _excerpt(
        [1, 0],
        sentence_spans(text),
        [[score, math.sqrt(1 - score**2)] for score in scores],
        content=text,
        statement=statement,
        endpoints=(("陈宁", "亚历克斯"), ("海川公司", "海川")),
        modality=modality,
        asserted_by=asserted_by,
    )


def test_alias_and_body_support_win_over_headline():
    heading = "陈宁或将开展合作"
    body = "按发言人赵云的说明，亚历克斯计划与海川签订合作协议。"
    text = f"{heading}\n{body}"
    assert locate(text, [0.91, 0.84], asserted_by="赵云") == (
        len(heading) + 1,
        len(text),
    )


@pytest.mark.parametrize("modality", ["planned", "suspected", "stated"])
def test_explicit_denial_cannot_support_a_non_denied_claim(modality):
    text = "陈宁否认与海川合作。会议随即结束。"
    assert locate(text, [0.90, 0.84], modality=modality) is None


def test_located_denial_uses_the_compatible_sentence():
    affirmative = "陈宁宣布与海川合作。"
    denial = "陈宁否认与海川合作。"
    text = f"{affirmative}\n{denial}"
    assert locate(text, [0.92, 0.86], modality="denied") == (
        len(affirmative) + 1,
        len(text),
    )
    assert locate(affirmative, [0.92], modality="denied") is None


def test_adjacent_window_preserves_original_offsets():
    text = "记录如下。陈宁介绍下一步的合作计划。\n  合作方是海川公司。"
    start = text.index("陈宁")
    assert locate(text, [0.1, 0.9, 0.82]) == (start, len(text))


def test_attribution_outranks_cosine_within_margin():
    first = "林飞称陈宁计划与海川合作。"
    second = "赵云称陈宁计划与海川合作。"
    text = f"{first}{second}"
    assert locate(text, [0.91, 0.83], asserted_by="赵云") == (len(first), len(text))
    assert locate(text, [0.91, 0.75], asserted_by="赵云") == (0, len(first))
