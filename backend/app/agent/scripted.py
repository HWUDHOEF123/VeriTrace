"""Explicitly enabled test provider for F6 golden replays."""

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

from app.agent.prompt import json_text
from app.providers import assemble_agent_stream


def _chunk(*, content=None, reasoning=None, calls=None, finish_reason=None):
    return SimpleNamespace(
        choices=[
            SimpleNamespace(
                delta=SimpleNamespace(
                    content=content, reasoning_content=reasoning, tool_calls=calls
                ),
                finish_reason=finish_reason,
            )
        ]
    )


class ScriptedAgentProvider:
    """Replay native tool call fragments and the golden SSE text boundaries."""

    def __init__(self, script: dict | Path):
        self.script = script

    @classmethod
    def from_path(cls, path: Path) -> "ScriptedAgentProvider":
        return cls(path)

    async def stream_agent(
        self,
        messages,
        *,
        tools,
        tool_choice,
        thinking_level,
        model,
        max_tokens,
        deadline,
    ):
        # Live tests use IDs assigned by the running API when writing their script.
        script = self.script
        if isinstance(script, Path):
            script = json.loads(script.read_text(encoding="utf-8"))
        turn = script
        if "turn_1" in script:
            current_user = next(
                msg for msg in reversed(messages) if msg["role"] == "user"
            )
            question = json.loads(current_user["content"])["text"]
            turn = {
                turn["request"]["text"]: turn
                for key, turn in script.items()
                if key.startswith("turn_")
            }[question]
        round_index = sum(message["role"] == "assistant" for message in messages)
        rounds = turn["model_rounds"]
        tool_round = round_index < len(rounds) and tool_choice != "none"
        current = rounds[round_index] if tool_round else turn["model_final"]

        async def chunks():
            if current.get("delay_s"):
                await asyncio.sleep(current["delay_s"])
            if tool_round:
                if round_index == 0:
                    for frame in turn.get("frames", []):
                        if frame["event"] == "reasoning":
                            yield _chunk(reasoning=frame["data"]["text"])
                text = current.get("text", "")
                pivot_text = len(text) // 2
                if text:
                    yield _chunk(content=text[:pivot_text])
                tails = []
                for index, call in enumerate(current["calls"]):
                    args = json_text(call["arguments"])
                    pivot = len(args) // 2
                    yield _chunk(
                        calls=[
                            SimpleNamespace(
                                index=index,
                                id=call["id"],
                                function=SimpleNamespace(
                                    name=call["name"], arguments=args[:pivot]
                                ),
                            )
                        ]
                    )
                    tails.append(
                        SimpleNamespace(
                            index=index,
                            id=None,
                            function=SimpleNamespace(name=None, arguments=args[pivot:]),
                        )
                    )
                if text:
                    yield _chunk(content=text[pivot_text:])
                for tail in reversed(tails):
                    yield _chunk(calls=[tail])
            else:
                parts = []
                for frame in turn.get("frames", []):
                    if frame["event"] in {"step", "action", "proposal"}:
                        parts.clear()
                    elif frame["event"] == "token":
                        parts.append(frame["data"]["text"])
                for text in parts or [current["text"]]:
                    yield _chunk(content=text)
            yield _chunk(finish_reason=current["finish_reason"])

        async with asyncio.timeout_at(deadline):
            async for event in assemble_agent_stream(
                chunks(), thinking_level=thinking_level
            ):
                yield event
