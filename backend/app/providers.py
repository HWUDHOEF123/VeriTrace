"""OpenAI-compatible LLM, vision, and embedding provider helpers (zero Graphiti imports)."""

from __future__ import annotations

import asyncio
import base64
import json
import re
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from openai import AsyncOpenAI

from app.config import Settings, get_settings
from app.errors import AppError
from app.provider_metering import ProviderMeter
from app.v2_schemas import ThinkingLevel, ThinkingSettings

MAX_EMBEDDING_BATCH_SIZE = 10
MAX_AGENT_CALLS_PER_ROUND = 6
_MAX_VISION_OUTPUT_TOKENS = 8192
_VISION_CONTENT_INDEX_RE = re.compile(r"content\[(\d+)\]")
_intake_loop: asyncio.AbstractEventLoop | None = None
_intake_slots: dict[int, asyncio.Semaphore] = {}


@dataclass(frozen=True)
class AgentDelta:
    kind: Literal["reasoning", "content"]
    text: str


@dataclass(frozen=True)
class AgentCompletion:
    assistant: dict[str, Any]
    finish_reason: str


AgentStreamEvent = AgentDelta | AgentCompletion


class AgentProvider(Protocol):
    def stream_agent(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]],
        tool_choice: Literal["auto", "none"],
        thinking_level: ThinkingLevel,
        model: str,
        max_tokens: int,
        deadline: float,
    ) -> AsyncIterator[AgentStreamEvent]: ...


async def assemble_agent_stream(
    chunks: AsyncIterator[Any], *, thinking_level: ThinkingLevel
) -> AsyncIterator[AgentStreamEvent]:
    reasoning, content, calls = [], [], {}
    finish_reason = None
    too_many_calls = False
    async for chunk in chunks:
        if not chunk.choices:
            continue
        choice = chunk.choices[0]
        delta = choice.delta
        if text := getattr(delta, "reasoning_content", None):
            reasoning.append(text)
            if thinking_level != "off":
                yield AgentDelta("reasoning", text)
        if text := delta.content:
            content.append(text)
            yield AgentDelta("content", text)
        for fragment in delta.tool_calls or ():
            if fragment.index not in calls and len(calls) >= MAX_AGENT_CALLS_PER_ROUND:
                too_many_calls = True
                continue
            call = calls.setdefault(
                fragment.index,
                {
                    "id": "",
                    "type": "function",
                    "function": {"name": "", "arguments": ""},
                },
            )
            call["id"] += fragment.id or ""
            if fragment.function:
                call["function"]["name"] += fragment.function.name or ""
                call["function"]["arguments"] += fragment.function.arguments or ""
        if choice.finish_reason:
            finish_reason = choice.finish_reason
    if finish_reason not in {"stop", "tool_calls", "length"}:
        raise ValueError("Provider stream did not complete")
    assistant: dict[str, Any] = {"role": "assistant", "content": "".join(content)}
    if thinking_level != "off" or reasoning:
        assistant["reasoning_content"] = "".join(reasoning)
    if finish_reason != "length" and too_many_calls:
        raise ValueError("Provider exceeded the tool call limit")
    if calls and finish_reason != "length":
        ordered = [calls[index] for index in sorted(calls)]
        ids = {call["id"] for call in ordered}
        if "" in ids or len(ids) != len(calls):
            raise ValueError("Provider sent missing or duplicate tool call IDs")
        assistant["tool_calls"] = ordered
    yield AgentCompletion(assistant, finish_reason)


def intake_provider_slots(limit: int | None = None) -> asyncio.Semaphore:
    """Share one intake request budget across the API process's serving loop [07]."""
    global _intake_loop
    loop = asyncio.get_running_loop()
    limit = get_settings().provider_concurrency_limit if limit is None else limit
    if loop is not _intake_loop:
        _intake_loop = loop
        _intake_slots.clear()
    if limit not in _intake_slots:
        _intake_slots[limit] = asyncio.Semaphore(limit)
    return _intake_slots[limit]


TOOL_MARKUP_BY_PROFILE = {
    "deepseek": ("<｜｜DSML｜｜", "</｜｜DSML｜｜", "<｜tool▁"),
}

THINKING_PROFILES: dict[str, dict[ThinkingLevel, dict[str, Any]]] = {
    "deepseek": {
        "off": {"thinking": {"type": "disabled"}},
        "low": {"reasoning_effort": "low"},
        "medium": {"reasoning_effort": "medium"},
        "high": {"reasoning_effort": "high"},
    },
    "none": {},
}


def supported_thinking_levels(profile: str) -> list[ThinkingLevel]:
    """Return the supported thinking levels for a configured provider profile."""
    return list(THINKING_PROFILES.get(profile, {}).keys())


def thinking_extra_body(profile: str, level: ThinkingLevel) -> dict[str, Any] | None:
    """Return the provider-specific ``extra_body`` for a thinking level, or None if unsupported."""
    mapping = THINKING_PROFILES.get(profile)
    if not mapping:
        return None
    body = mapping.get(level)
    return dict(body) if body is not None else None


def validate_thinking_settings(profile: str, thinking: ThinkingSettings) -> None:
    """Validate ``ThinkingSettings`` against ``supported_thinking_levels(profile)``."""
    supported = supported_thinking_levels(profile)
    allowed = set(supported) if supported else {"off"}
    invalid = {
        field_name: value
        for field_name, value in (
            ("extraction", thinking.extraction),
            ("classification", thinking.classification),
            ("qa_default", thinking.qa_default),
        )
        if value not in allowed
    }
    if invalid:
        raise AppError(
            422,
            "invalid_state",
            f"Unsupported thinking level(s) for profile '{profile}': {invalid}",
            details={
                "profile": profile,
                "supported": supported,
                "invalid": invalid,
            },
        )


def parse_invalid_vision_content_index(exc: Exception) -> int | None:
    """Extract integer ``i`` from provider 400 errors referencing ``content[i]``."""
    candidates: list[str] = [str(exc)]
    msg = getattr(exc, "message", None)
    if isinstance(msg, str) and msg:
        candidates.append(msg)
    body = getattr(exc, "body", None)
    if isinstance(body, (dict, list)):
        candidates.append(json.dumps(body, ensure_ascii=False))
    elif isinstance(body, str) and body:
        candidates.append(body)
    for text in candidates:
        match = _VISION_CONTENT_INDEX_RE.search(text)
        if match is not None:
            return int(match.group(1))
    return None


def map_content_index_to_image_index(content_idx: int, num_images: int) -> int | None:
    """Map ``user_content[i]`` in ``transcribe_images`` back to ``0 <= k < num_images``."""
    if num_images <= 0 or content_idx < 1 or content_idx > 2 * num_images:
        return None
    return (content_idx - 1) // 2


class OpenAICompatProviders:
    """Lazy OpenAI-compatible client wrapper for classification, vision, and agent streaming."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._meter = ProviderMeter(settings)
        self._llm_client: AsyncOpenAI | None = None

    def _get_llm_client(self) -> AsyncOpenAI:
        if self._llm_client is None:
            self._llm_client = AsyncOpenAI(
                api_key=self._settings.llm_api_key or "unused",
                base_url=self._settings.llm_base_url,
                **self._meter.client_options(),
            )
        return self._llm_client

    async def classify_json(
        self,
        messages: list[dict[str, Any]],
        *,
        thinking_level: ThinkingLevel = "off",
        model: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 2048,
    ) -> dict[str, Any]:
        """Run a JSON-object chat completion (defaults to ``settings.llm_small_model`` for P2)."""
        client = self._get_llm_client()
        kwargs: dict[str, Any] = {
            "model": model or self._settings.llm_small_model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
            "response_format": {"type": "json_object"},
        }
        extra_body = thinking_extra_body(
            self._settings.llm_provider_profile, thinking_level
        )
        if extra_body is not None:
            kwargs["extra_body"] = extra_body

        async with (
            intake_provider_slots(self._settings.provider_concurrency_limit),
            self._meter.attempt("deepseek", kwargs) as attempt,
        ):
            response = await attempt.send(client.chat.completions.create, **kwargs)
        if not response.choices:
            raise RuntimeError("Provider returned empty choices")
        content = response.choices[0].message.content or "{}"
        parsed = json.loads(content)
        if not isinstance(parsed, dict):
            raise TypeError(
                f"Expected JSON object from classify_json, got {type(parsed).__name__}"
            )
        return parsed

    async def stream_agent(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]],
        tool_choice: Literal["auto", "none"],
        thinking_level: ThinkingLevel,
        model: str,
        max_tokens: int,
        deadline: float,
    ) -> AsyncIterator[AgentStreamEvent]:
        """Keep the SDK stream and its accounting within the turn deadline [F6]."""
        client = self._get_llm_client()
        outgoing = []
        for message in messages:
            item = message.copy()
            if (
                item.get("role") == "system"
                and outgoing
                and outgoing[0].get("role") == "system"
            ):
                outgoing[0]["content"] += "\n" + item["content"]
                continue
            if not tools and item.get("role") == "tool":
                item = {
                    "role": "user",
                    "content": "工具结果：" + (item.get("content") or ""),
                }
            elif not tools and item.get("tool_calls"):
                item = {
                    "role": "assistant",
                    "content": (item.get("content") or "")
                    + "\n工具调用："
                    + json.dumps(item["tool_calls"], ensure_ascii=False),
                }
            outgoing.append(item)
        kwargs: dict[str, Any] = {
            "model": model,
            "messages": outgoing,
            "max_tokens": max_tokens,
            "stream": True,
            "timeout": max(1.0, deadline - asyncio.get_running_loop().time()),
        }
        if tools:
            kwargs.update(tools=tools, tool_choice=tool_choice)
        extra_body = thinking_extra_body(
            self._settings.llm_provider_profile, thinking_level
        )
        if extra_body is not None:
            if (
                self._settings.llm_provider_profile == "deepseek"
                and thinking_level != "off"
            ):
                extra_body["thinking"] = {"type": "enabled"}
            kwargs["extra_body"] = extra_body

        async with (
            asyncio.timeout_at(deadline),
            self._meter.attempt("deepseek", kwargs) as attempt,
        ):
            stream = await attempt.send(client.chat.completions.create, **kwargs)
            async with stream as chunks:
                async for event in assemble_agent_stream(
                    attempt.observe_stream(chunks), thinking_level=thinking_level
                ):
                    if isinstance(event, AgentCompletion):
                        # Assembly emits completion after draining any trailing usage.
                        attempt.check_finish_reason(event.finish_reason)
                    yield event

    async def transcribe_images(
        self,
        images: list[tuple[str, bytes, str]],
        prompt: str,
    ) -> dict[str, Any]:
        """Transcribe 1..N sanitized images in a single vision request (thinking forced ``off``)."""
        client = self._get_llm_client()
        user_content: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
        for image_id, raw_bytes, mime_type in images:
            b64 = base64.b64encode(raw_bytes).decode("ascii")
            user_content.append({"type": "text", "text": f"[image_id={image_id}]"})
            user_content.append(
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:{mime_type};base64,{b64}"},
                }
            )

        kwargs: dict[str, Any] = {
            "model": self._settings.llm_model,
            "messages": [{"role": "user", "content": user_content}],
            "temperature": 0.0,
            "max_tokens": _MAX_VISION_OUTPUT_TOKENS,
            "response_format": {"type": "json_object"},
        }
        extra_body = thinking_extra_body(self._settings.llm_provider_profile, "off")
        if extra_body is not None:
            kwargs["extra_body"] = extra_body

        async with (
            intake_provider_slots(self._settings.provider_concurrency_limit),
            self._meter.attempt("deepseek", kwargs) as attempt,
        ):
            response = await attempt.send(client.chat.completions.create, **kwargs)
        if not response.choices:
            raise RuntimeError("Provider returned empty choices")
        content = response.choices[0].message.content or "{}"
        parsed = json.loads(content)
        if not isinstance(parsed, dict):
            raise TypeError(
                f"Expected JSON object from transcribe_images, got {type(parsed).__name__}"
            )
        return parsed

    async def close(self) -> None:
        if self._llm_client is not None:
            await self._llm_client.close()
            self._llm_client = None


class JsonClassifierProvider(Protocol):
    """Minimal provider protocol matching ``OpenAICompatProviders.classify_json``."""

    async def classify_json(
        self,
        messages: list[dict[str, Any]],
        *,
        thinking_level: ThinkingLevel = "off",
        model: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 2048,
    ) -> dict[str, Any]: ...
