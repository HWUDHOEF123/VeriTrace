"""OpenAI-compatible F6 stream boundary tests."""

import asyncio
from contextlib import asynccontextmanager

import pytest

from app.agent.scripted import _chunk
from app.config import Settings
from app.providers import (
    AgentCompletion,
    AgentDelta,
    OpenAICompatProviders,
    assemble_agent_stream,
)


@pytest.mark.asyncio
async def test_deepseek_thinking_replays_full_native_message(monkeypatch):
    requests = []

    @asynccontextmanager
    async def stream():
        async def chunks():
            yield _chunk(reasoning="前半")
            yield _chunk(reasoning="后半")
            yield _chunk(content="答复")
            yield _chunk(finish_reason="stop")

        yield chunks()

    async def create(**kwargs):
        requests.append(kwargs)
        return stream()

    client = OpenAICompatProviders(
        Settings(_env_file=None, auth_required=False, llm_provider_profile="deepseek")
    )
    completions = client._get_llm_client().chat.completions
    monkeypatch.setattr(completions, "create", create)
    messages = [{"role": "user", "content": "核对"}]
    tool = {
        "type": "function",
        "function": {"name": "read", "parameters": {"type": "object"}},
    }
    try:
        for level in ("low", "low", "off"):
            events = [
                event
                async for event in client.stream_agent(
                    messages.copy(),
                    tools=[tool],
                    tool_choice="auto",
                    thinking_level=level,
                    model="fake",
                    max_tokens=128,
                    deadline=asyncio.get_running_loop().time() + 2,
                )
            ]
            assert events[-1] == AgentCompletion(
                {
                    "role": "assistant",
                    "content": "答复",
                    "reasoning_content": "前半后半",
                },
                "stop",
            )
            if level == "off":
                assert events[:-1] == [AgentDelta("content", "答复")]
            else:
                assert events[:2] == [
                    AgentDelta("reasoning", "前半"),
                    AgentDelta("reasoning", "后半"),
                ]
                messages.append(events[-1].assistant)
        assert requests[0]["extra_body"] == {
            "reasoning_effort": "low",
            "thinking": {"type": "enabled"},
        }
        assert requests[1]["messages"][-1]["reasoning_content"] == "前半后半"
        assert requests[2]["extra_body"] == {"thinking": {"type": "disabled"}}
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_truncated_stream_prioritizes_length_over_incomplete_calls():
    from types import SimpleNamespace

    async def chunks():
        yield _chunk(calls=[SimpleNamespace(index=0, id=None, function=None)])
        yield _chunk(finish_reason="length")

    [completion] = [
        event async for event in assemble_agent_stream(chunks(), thinking_level="off")
    ]
    assert completion.finish_reason == "length"
    assert "tool_calls" not in completion.assistant


@pytest.mark.asyncio
async def test_tool_free_wire_normalizes_history_and_uses_turn_deadline(monkeypatch):
    requests = []

    @asynccontextmanager
    async def stream():
        async def chunks():
            yield _chunk(finish_reason="stop")

        yield chunks()

    async def create(**kwargs):
        requests.append(kwargs)
        return stream()

    client = OpenAICompatProviders(Settings(_env_file=None, auth_required=False))
    monkeypatch.setattr(client._get_llm_client().chat.completions, "create", create)
    messages = [
        {"role": "system", "content": "initial"},
        {"role": "assistant", "content": None, "tool_calls": [{"id": "call"}]},
        {"role": "tool", "tool_call_id": "call", "content": "result"},
        {"role": "system", "content": "retry"},
    ]
    try:
        async for _ in client.stream_agent(
            messages,
            tools=[],
            tool_choice="none",
            thinking_level="off",
            model="fake",
            max_tokens=128,
            deadline=asyncio.get_running_loop().time() + 120,
        ):
            pass
        request = requests[0]
        assert "tool_choice" not in request and "tools" not in request
        assert request["timeout"] > 60
        assert request["messages"][0]["content"] == "initial\nretry"
        assert [m["role"] for m in request["messages"]] == [
            "system",
            "assistant",
            "user",
        ]
        assert all(
            "tool_calls" not in m and "tool_call_id" not in m
            for m in request["messages"]
        )
        assert messages[-1]["role"] == "system"
    finally:
        await client.close()
