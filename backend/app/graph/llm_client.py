"""OpenAI-compatible Graphiti LLM client (thinking extra_body, zh-CN override) & stub reranker."""

from __future__ import annotations

import contextlib
import contextvars
import json
import logging
from collections.abc import Iterable, Iterator
from typing import Any

import openai
from openai import AsyncOpenAI
from pydantic import BaseModel, ValidationError

from app.config import Settings
from app.graph.claim_metadata import unwrap_schema_object
from app.graph.extractor import (
    DEFAULT_MAX_TOKENS,
    CrossEncoderClient,
    EmptyResponseError,
    LLMConfig,
    Message,
    ModelSize,
    OpenAIEmbedder,
    OpenAIEmbedderConfig,
    OpenAIGenericClient,
    RateLimitError,
)
from app.provider_metering import ProviderMeter
from app.providers import (
    MAX_EMBEDDING_BATCH_SIZE,
    intake_provider_slots,
    thinking_extra_body,
)
from app.v2_schemas import ThinkingLevel

logger = logging.getLogger(__name__)


class ValidationErrorRedactionFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if "input_value=" in record.getMessage():
            # A value can span lines and contain its own apparent delimiters.
            record.msg, record.args = "Validation error (input redacted)", ()
        if record.exc_info:
            trace = record.exc_text or logging.Formatter().formatException(
                record.exc_info
            )
            if "input_value=" in trace:
                record.exc_text = type(record.exc_info[1]).__name__
                record.exc_info = None
        return True


# The intake workers also log exceptions propagated by this adapter.
for _name in (__name__, "app.intake.job", "app.intake.worker"):
    logging.getLogger(_name).addFilter(ValidationErrorRedactionFilter())

INTELGRAPH_LANGUAGE_INSTRUCTION = (
    "\n\nLANGUAGE & NAMING POLICY:\n"
    "1. Write all extracted fact descriptions (`fact`) and entity summaries (`summary`) "
    "in Simplified Chinese (`zh-CN`), regardless of whether the source text is Chinese or English.\n"
    "2. Keep canonical entity names in their native/authoritative form "
    '(e.g., "Alice Smith", "Acme Corp", "国家市场监督管理总局") — do not translate an English '
    "entity's canonical name into Chinese or vice versa unless the source only uses one form; "
    "preserve known aliases in other languages inside the summary or attributes when helpful.\n"
    "3. Keep `relation_type` in English SCREAMING_SNAKE_CASE as specified."
)

_CURRENT_PROMPT_NAME: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "intelgraph_current_prompt_name", default=None
)
_CURRENT_THINKING_LEVEL: contextvars.ContextVar[ThinkingLevel | None] = (
    contextvars.ContextVar("intelgraph_current_thinking_level", default=None)
)


@contextlib.contextmanager
def use_thinking_level(level: ThinkingLevel) -> Iterator[None]:
    """Temporarily override the thinking level for Graphiti LLM calls in this task."""
    token = _CURRENT_THINKING_LEVEL.set(level)
    try:
        yield
    finally:
        _CURRENT_THINKING_LEVEL.reset(token)


def sanitize_extracted_attributes(
    parsed: dict[str, Any],
    response_model: type[BaseModel] | None,
    *,
    prompt_name: str | None = None,
) -> dict[str, Any]:
    """Recover the top-level fields of a mirrored stock response schema."""
    if response_model is None:
        return parsed

    unwrapped = unwrap_schema_object(parsed, response_model.model_fields)
    if unwrapped is not None and unwrapped is not parsed:
        logger.warning("Unwrapping nested schema fields from %s response", prompt_name)
        return unwrapped
    return parsed


class IntelGraphLLMClient(OpenAIGenericClient):
    """Graphiti ``OpenAIGenericClient`` with thinking ``extra_body`` and zh-CN override."""

    def __init__(
        self,
        config: LLMConfig,
        *,
        provider_profile: str = "deepseek",
        thinking_level: ThinkingLevel = "off",
        max_tokens: int = 16384,
        structured_output_mode: str = "json_object",
        client: Any = None,
        provider_concurrency_limit: int | None = None,
        meter: ProviderMeter | None = None,
    ) -> None:
        super().__init__(
            config=config,
            cache=False,
            client=client,
            max_tokens=max_tokens,
            structured_output_mode=structured_output_mode,  # type: ignore[arg-type]
        )
        self.provider_profile = provider_profile
        self.thinking_level: ThinkingLevel = thinking_level
        self._provider_concurrency_limit = provider_concurrency_limit
        self._meter = meter or ProviderMeter()

    def _resolve_extra_body(self) -> dict[str, Any] | None:
        level = _CURRENT_THINKING_LEVEL.get() or self.thinking_level
        return thinking_extra_body(self.provider_profile, level)

    async def _generate_response(
        self,
        messages: list[Message],
        response_model: type[BaseModel] | None = None,
        max_tokens: int = DEFAULT_MAX_TOKENS,
        model_size: ModelSize = ModelSize.medium,
        *,
        model: str | None = None,
    ) -> dict[str, Any]:
        openai_messages: list[dict[str, Any]] = []
        for msg in messages:
            if msg.role in ("user", "system", "assistant"):
                openai_messages.append({"role": msg.role, "content": msg.content})

        prompt_name = _CURRENT_PROMPT_NAME.get()
        request_kwargs: dict[str, Any] = {
            "model": model or self.model,  # Graphiti extraction uses LLM_MODEL [07].
            "messages": openai_messages,
            "temperature": self.temperature,
            "max_tokens": max_tokens,
            "response_format": self._build_response_format(response_model),
        }
        extra_body = self._resolve_extra_body()
        if extra_body is not None:
            request_kwargs["extra_body"] = extra_body

        try:
            async with (
                intake_provider_slots(self._provider_concurrency_limit),
                self._meter.attempt("deepseek", request_kwargs) as attempt,
            ):
                response = await attempt.send(
                    self.client.chat.completions.create, **request_kwargs
                )
            raw_text = (
                (response.choices[0].message.content or "").strip()
                if response.choices
                else ""
            )
            if not raw_text:
                raise EmptyResponseError("LLM returned an empty response")
            document = self._strip_code_fences(raw_text)
            parsed = json.loads(document)
            if not isinstance(parsed, dict):
                raise json.JSONDecodeError(
                    "LLM response must be a JSON object", document, 0
                )
            return sanitize_extracted_attributes(
                parsed, response_model, prompt_name=prompt_name
            )
        except openai.RateLimitError as exc:
            raise RateLimitError from exc
        except Exception as exc:
            details = (
                [
                    {"loc": error.get("loc"), "type": error.get("type")}
                    for error in exc.errors(
                        include_url=False, include_context=False, include_input=False
                    )
                ]
                if isinstance(exc, ValidationError)
                else []
            )
            logger.error(
                "Error in generating LLM response (%s): %s", type(exc).__name__, details
            )
            raise

    async def generate_response(
        self,
        messages: list[Message],
        response_model: type[BaseModel] | None = None,
        max_tokens: int | None = None,
        model_size: ModelSize = ModelSize.medium,
        group_id: str | None = None,
        prompt_name: str | None = None,
        *,
        attribute_extraction: bool = False,
        model: str | None = None,
    ) -> dict[str, Any]:
        self._apply_attribute_extraction_preamble(messages, attribute_extraction)
        if max_tokens is None:
            max_tokens = self.max_tokens

        if response_model is not None and self.structured_output_mode == "json_object":
            serialized_model = json.dumps(response_model.model_json_schema())
            messages[-1].content += (
                "\n\nRespond with a flat JSON object whose top-level keys match the "
                "`properties` of the JSON Schema below. Do NOT wrap fields inside "
                "`properties` or `attributes`, and do NOT echo schema keywords such as "
                "`title`, `type`, or `description`:\n\n"
                f"{serialized_model}"
            )

        # Replace Graphiti's default get_extraction_language_instruction(group_id)
        # with IntelGraph's Simplified Chinese + native canonical name policy.
        messages[0].content += INTELGRAPH_LANGUAGE_INSTRUCTION
        for msg in messages:
            msg.content = self._clean_input(msg.content)

        token = _CURRENT_PROMPT_NAME.set(prompt_name)
        try:
            with self.tracer.start_span("llm.generate") as span:
                attributes: dict[str, Any] = {
                    "llm.provider": self.provider_profile,
                    "model.size": model_size.value,
                    "max_tokens": max_tokens,
                }
                if prompt_name:
                    attributes["prompt.name"] = prompt_name
                span.add_attributes(attributes)
                try:
                    # Intake classifies provider failures and owns retry scheduling.
                    return await self._generate_response(
                        messages,
                        response_model,
                        max_tokens=max_tokens,
                        model_size=model_size,
                        model=model,
                    )
                except Exception as exc:
                    span.set_status("error", type(exc).__name__)
                    raise
        finally:
            _CURRENT_PROMPT_NAME.reset(token)


class StubCrossEncoder(CrossEncoderClient):
    """Order-preserving stub CrossEncoderClient requiring no OpenAI API key."""

    async def rank(self, query: str, passages: list[str]) -> list[tuple[str, float]]:
        n = max(len(passages), 1)
        return [(passage, 1.0 - idx / n) for idx, passage in enumerate(passages)]


def make_llm_client(
    settings: Settings, *, thinking_level: ThinkingLevel = "off"
) -> IntelGraphLLMClient:
    """Create the configured ``IntelGraphLLMClient`` from ``Settings``."""
    cfg = LLMConfig(
        api_key=settings.llm_api_key or "unused",
        base_url=settings.llm_base_url,
        model=settings.llm_model,
        small_model=settings.llm_small_model,
        temperature=0.0,
    )
    meter = ProviderMeter(settings)
    return IntelGraphLLMClient(
        cfg,
        provider_profile=settings.llm_provider_profile,
        thinking_level=thinking_level,
        max_tokens=16384,
        structured_output_mode=settings.llm_structured_output,
        provider_concurrency_limit=settings.provider_concurrency_limit,
        meter=meter,
        client=AsyncOpenAI(
            api_key=cfg.api_key, base_url=cfg.base_url, **meter.client_options()
        ),
    )


class ChunkedOpenAIEmbedder(OpenAIEmbedder):
    """``OpenAIEmbedder`` that chunks ``create_batch`` calls and enforces native dimension."""

    def __init__(
        self,
        config: OpenAIEmbedderConfig | None = None,
        client: Any = None,
        *,
        batch_size: int = MAX_EMBEDDING_BATCH_SIZE,
        provider_concurrency_limit: int | None = None,
        meter: ProviderMeter | None = None,
    ) -> None:
        if batch_size < 1:
            raise ValueError(f"batch_size must be >= 1, got {batch_size}")
        super().__init__(config=config, client=client)
        self.batch_size = batch_size
        self._provider_concurrency_limit = provider_concurrency_limit
        self._meter = meter or ProviderMeter()

    def _validate_vector(self, embedding: Iterable[float]) -> list[float]:
        vec = list(embedding)
        expected_dim = self.config.embedding_dim
        if len(vec) != expected_dim:
            raise ValueError(
                f"Embedding dimension mismatch: expected {expected_dim}, got {len(vec)}"
            )
        return vec

    async def create(
        self, input_data: str | list[str] | Iterable[int] | Iterable[Iterable[int]]
    ) -> list[float]:
        # The estimator and SDK must see the same items even for one-shot iterables.
        payload = (
            input_data
            if isinstance(input_data, str)
            else [
                item if isinstance(item, (str, int)) else list(item)
                for item in input_data
            ]
        )
        result = await self._embed(payload)
        return self._validate_vector(result.data[0].embedding)

    async def _embed(self, input_data: Any) -> Any:
        kwargs = {"input": input_data, "model": self.config.embedding_model}
        async with (
            intake_provider_slots(self._provider_concurrency_limit),
            self._meter.attempt("embedding", kwargs) as attempt,
        ):
            return await attempt.send(self.client.embeddings.create, **kwargs)

    async def create_batch(self, input_data_list: list[str]) -> list[list[float]]:
        if not input_data_list:
            return []
        vectors: list[list[float]] = []
        for start in range(0, len(input_data_list), self.batch_size):
            batch = input_data_list[start : start + self.batch_size]
            result = await self._embed(batch)
            ordered = sorted(result.data, key=lambda item: item.index)
            vectors.extend(self._validate_vector(item.embedding) for item in ordered)
        return vectors


def make_embedder(settings: Settings) -> ChunkedOpenAIEmbedder:
    """Create the configured ``ChunkedOpenAIEmbedder`` from ``Settings``."""
    cfg = OpenAIEmbedderConfig(
        embedding_model=settings.embedding_model,
        embedding_dim=settings.embedding_dim,
        api_key=settings.embedding_api_key or settings.llm_api_key or "unused",
        base_url=settings.embedding_base_url or settings.llm_base_url,
    )
    meter = ProviderMeter(settings)
    return ChunkedOpenAIEmbedder(
        cfg,
        client=AsyncOpenAI(
            api_key=cfg.api_key, base_url=cfg.base_url, **meter.client_options()
        ),
        provider_concurrency_limit=settings.provider_concurrency_limit,
        meter=meter,
    )
