"""Score candidate source spans against extracted claims [F1]."""

import re
from collections.abc import Sequence
from itertools import pairwise
from math import hypot, isfinite
from unicodedata import normalize

from app.v2_schemas import Modality

_Span = tuple[int, int]
_EXCERPT_THRESHOLD = 0.35
_EXCERPT_MARGIN = 0.12
_EXPLICIT_DENIAL = re.compile(
    r"否认|驳斥|辟谣|不属实|排除|\b(?:den(?:y|ies|ied|ial)|refut(?:e|es|ed)|ruled out)\b"
)
_NEGATED_ACTION = re.compile(
    r"并非|并未|从未|未曾|没有|\b(?:never|(?:did|does|do|is|was|were|will|has|have) not|"
    r"\w+n['’]t|no plans?)\b"
)
_EXCERPT_WORDS = re.compile(r"[a-z0-9]+|[\u3400-\u9fff]+")


def _unit(vector: list[float]) -> list[float]:
    length = hypot(*vector)
    if not length or not isfinite(length):
        raise ValueError("Expected a finite nonzero embedding")
    return [value / length for value in vector]


def _excerpt(
    claim: list[float],
    spans: list[_Span],
    sentence_vectors: list[list[float]],
    *,
    content: str,
    statement: str,
    endpoints: tuple[Sequence[str], Sequence[str]],
    modality: Modality,
    asserted_by: str | None,
) -> _Span | None:
    if any(not 0 <= start < end <= len(content) for start, end in spans) or any(
        left[1] > right[0] for left, right in pairwise(spans)
    ):
        raise ValueError("Expected ordered sentence spans inside the chunk")
    scores = [
        sum(a * b for a, b in zip(claim, vector, strict=True))
        for _, vector in zip(spans, sentence_vectors, strict=True)
    ]
    if not scores:
        return None
    best = max(range(len(scores)), key=scores.__getitem__)
    if scores[best] < _EXCERPT_THRESHOLD:
        return None
    threshold = max(_EXCERPT_THRESHOLD, scores[best] - _EXCERPT_MARGIN)
    near = [i for i, score in enumerate(scores) if score >= threshold]
    normalized_statement = _excerpt_text(statement).rstrip("。.!！？?")
    words = _excerpt_terms(normalized_statement)
    names = tuple(tuple(_excerpt_text(name) for name in group) for group in endpoints)
    speaker = _excerpt_text(asserted_by or "")
    denied = modality == "denied"
    negated_statement = bool(_NEGATED_ACTION.search(normalized_statement))

    def signals(span: _Span) -> tuple[set[int], bool, int, bool, bool]:
        start, end = span
        text = _excerpt_text(content[start:end])
        hits = {
            i for i, group in enumerate(names) if any(_name_hit(n, text) for n in group)
        }
        explicit_denial = bool(_EXPLICIT_DENIAL.search(text))
        negated = bool(_NEGATED_ACTION.search(text))
        polarity_matches = (
            explicit_denial or negated
            if denied
            else not explicit_denial and negated == negated_statement
        )
        return (
            hits,
            _name_hit(speaker, text),
            len(words & _excerpt_terms(text)),
            polarity_matches,
            text.rstrip("。.!！？?") == normalized_statement,
        )

    windows = sorted(
        {left for i in near for left in (i - 1, i) if 0 <= left < len(spans) - 1}
    )
    evidence = {
        i: signals(spans[i])
        for i in set(near) | set(windows) | {left + 1 for left in windows}
    }
    first_line = content.find("\n")
    top_contradicts = not evidence[best][3]
    ranked = []
    for i in near:
        span = spans[i]
        hits, speaker_hit, overlap, polarity_matches, exact = evidence[i]
        headline = 0 < first_line <= 60 and span[0] == 0 and span[1] <= first_line
        if polarity_matches and (
            not top_contradicts or len(hits) == 2 or (hits and overlap) or overlap >= 2
        ):
            ranked.append(
                (
                    (
                        len(hits),
                        speaker_hit,
                        exact,
                        overlap,
                        not headline,
                        scores[i],
                        -span[0],
                    ),
                    span,
                )
            )
    if ranked:
        rank, strongest = max(ranked)
        if rank[0] == 2 or rank[2]:
            return strongest
    for i in windows:
        left, right = evidence[i], evidence[i + 1]
        if (
            len(left[0]) == 2
            or len(right[0]) == 2
            or len(left[0] | right[0]) != 2
            or content[spans[i][1] : spans[i + 1][0]].strip()
        ):
            continue
        span = (spans[i][0], spans[i + 1][1])
        _, speaker_hit, overlap, polarity_matches, _ = signals(span)
        if polarity_matches:
            ranked.append(
                (
                    (
                        2,
                        speaker_hit,
                        False,
                        overlap,
                        False,
                        max(scores[i : i + 2]),
                        -span[0],
                    ),
                    span,
                )
            )
    return max(ranked)[1] if ranked else None


def _excerpt_text(value: str) -> str:
    return " ".join(normalize("NFKC", value).casefold().split())


def _excerpt_terms(text: str) -> set[str]:
    return {
        term
        for word in _EXCERPT_WORDS.findall(_excerpt_text(text))
        for term in (
            {word}
            if word.isascii()
            else {word[i : i + 2] for i in range(len(word) - 1)}
        )
    }


def _name_hit(name: str, text: str) -> bool:
    if not name:
        return False
    if name.isascii():
        return (
            re.search(rf"(?<![a-z0-9]){re.escape(name)}(?![a-z0-9])", text) is not None
        )
    return name in text
