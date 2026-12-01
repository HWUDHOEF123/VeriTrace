"""Hold F6 provider markup and provisional answer prefixes at stream boundaries."""

import re

from app.agent.citations import split_next_steps

_PLAN_OPENINGS = tuple(
    lead + verb
    for lead in (
        "我先",
        "我来",
        "我会",
        "我会先",
        "我将",
        "我将先",
        "我来先",
        "我打算",
        "我准备",
        "我需要先",
        "让我",
        "让我先",
        "接下来",
        "接下来我",
        "接下来我先",
        "接下来我会",
        "接下来将",
        "下一步",
        "下一步将",
        "下一步会",
        "下一步我会",
        "下一步我将",
        "下一步：",
        "接下来：",
        "随后",
        "然后",
        "然后再",
        "再",
    )
    for verb in (
        "查一下",
        "找一下",
        "看一下",
        "看看",
        "查查",
        "查阅",
        "查询",
        "查看",
        "查找",
        "检索",
        "核对",
        "核查",
        "核实",
        "复核",
        "对照",
        "比对",
        "确认",
    )
)
_CLAUSE_BREAK = re.compile(r"[，,。!！?？；;\r\n]|\.(?=\s|$)")
_PLAN_TRANSITIONS = {"下一步", "接下来", "然后", "随后"}
_COMPLETED_CHECK = re.compile(r"^[了过]|(?:后|时)(?:发现|看到|查到|确认|证实)")


def _answer_body(text: str, *, partial: bool = False) -> str:
    if "#" not in text:
        return text.strip()
    body, _ = split_next_steps(text)
    if partial:
        # A follow-up heading may arrive across several provider deltas.
        lines = body.splitlines()
        if lines and "##下一步".startswith("".join(lines[-1].split())):
            return "\n".join(lines[:-1]).strip()
    return body


def _plan_only(body: str, *, partial: bool = False) -> bool:
    clauses = _CLAUSE_BREAK.split(body)
    matched = False
    for index, segment in enumerate(clauses):
        clause = segment.strip()
        if not clause or clause in _PLAN_TRANSITIONS:
            continue
        for start in _PLAN_OPENINGS:
            if clause.startswith(start):
                if _COMPLETED_CHECK.search(clause[len(start) :]):
                    return False
                matched = True
                break
        else:
            if (
                partial
                and index == len(clauses) - 1
                and any(start.startswith(clause) for start in _PLAN_OPENINGS)
            ):
                continue
            return False
    return partial or matched


def _retry_reason(answer: str, markers: tuple[str, ...]) -> str | None:
    if any(marker in answer for marker in markers):
        return "tool_markup"
    body = _answer_body(answer)
    if not body:
        return "empty"
    if _plan_only(body):
        return "plan_only"
    return None


def _partial_markup(
    text: str, marker_prefixes: tuple[str, ...], *, allow_literal_angle: bool = False
) -> bool:
    return any(
        text.endswith(prefix) and (len(prefix) >= 2 or not allow_literal_angle)
        for prefix in marker_prefixes
    ) or (
        bool(marker_prefixes)
        and any(
            (start := text.rfind(prefix)) >= 0 and ">" not in text[start:]
            for prefix in ("<｜", "<|")
        )
    )


def _hold_answer_prefix(
    text: str, marker_prefixes: tuple[str, ...], published: bool
) -> bool:
    if _partial_markup(text, marker_prefixes):
        return True
    if published:
        return False
    return _plan_only(_answer_body(text, partial=True), partial=True)


class AnswerBuffer:
    def __init__(self, markers: tuple[str, ...], prefixes: tuple[str, ...]) -> None:
        self.markers = markers
        self.prefixes = prefixes
        self.pending: str | None = ""
        self.published = False

    def add(self, text: str) -> str | None:
        if self.pending is None:
            return None
        self.pending += text
        if any(marker in self.pending for marker in self.markers):
            self.pending = None
        elif not _hold_answer_prefix(self.pending, self.prefixes, self.published):
            return self._release()
        return None

    def finish(self, assistant: dict, reason: str) -> str | None:
        if (
            reason != "length"
            and self.pending
            and not _partial_markup(
                self.pending, self.prefixes, allow_literal_angle=reason == "stop"
            )
            and (
                assistant.get("tool_calls")
                or self.published
                or not _retry_reason(assistant["content"], self.markers)
            )
        ):
            return self._release()
        return None

    def _release(self) -> str | None:
        text, self.pending = self.pending, ""
        self.published = True
        return text
