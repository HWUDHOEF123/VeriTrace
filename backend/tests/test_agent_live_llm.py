"""Opt-in native DeepSeek thinking/tool-call smoke [F6]."""

import asyncio
import json
import os
from contextlib import aclosing

import pytest

from app.config import get_settings
from app.providers import AgentCompletion, AgentDelta, OpenAICompatProviders


@pytest.mark.live_llm
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("RUN_AGENT_LIVE_LLM") != "1", reason="opt-in live model calls"
)
async def test_thinking_round_trips_native_messages_over_three_tool_steps():
    cfg = get_settings()
    if not cfg.llm_api_key or cfg.llm_provider_profile != "deepseek":
        pytest.skip("requires configured DeepSeek thinking")
    provider = OpenAICompatProviders(cfg.model_copy(update={"auth_required": False}))
    tools = [
        {
            "type": "function",
            "function": {
                "name": "read_observation",
                "description": "Read a synthetic observation for the given sequence number.",
                "parameters": {
                    "type": "object",
                    "properties": {"index": {"type": "integer"}},
                    "required": ["index"],
                },
            },
        }
    ]

    async def complete(messages, deadline, *, choice):
        reasoning = []
        async with aclosing(
            provider.stream_agent(
                messages,
                tools=tools,
                tool_choice=choice,
                thinking_level="low",
                model=cfg.llm_model,
                max_tokens=1024,
                deadline=deadline,
            )
        ) as stream:
            async for item in stream:
                if isinstance(item, AgentCompletion):
                    assert item.assistant["reasoning_content"] == "".join(reasoning)
                    return item
                if isinstance(item, AgentDelta) and item.kind == "reasoning":
                    reasoning.append(item.text)
        pytest.fail("The provider stream did not complete")

    try:
        replayed_reasoning = False
        for question in ("甲的记录是什么？", "乙的记录是什么？"):
            deadline = asyncio.get_running_loop().time() + 75
            messages = [
                {
                    "role": "system",
                    "content": (
                        "你必须依次调用 read_observation 三次，参数 index 分别取 1、2、3。"
                        "在收到每次工具结果前不能请求下一次。直到收到第 3 条后，回答用户。"
                    ),
                },
                {"role": "user", "content": question},
            ]
            for step in range(1, 4):
                reply = await complete(messages, deadline, choice="auto")
                assert reply.finish_reason == "tool_calls"
                [call] = reply.assistant["tool_calls"]
                assert json.loads(call["function"]["arguments"]) == {"index": step}
                replayed_reasoning |= bool(reply.assistant["reasoning_content"])
                messages.append(reply.assistant)
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": call["id"],
                        "content": json.dumps(
                            {"index": step, "result": f"observation-{step}"}
                        ),
                    }
                )
            answer = await complete(messages, deadline, choice="none")
            assert answer.finish_reason == "stop" and answer.assistant["content"]
        assert replayed_reasoning, "The provider emitted no reasoning in tool steps"
    finally:
        await provider.close()
