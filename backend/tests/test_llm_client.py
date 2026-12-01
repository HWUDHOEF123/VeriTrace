"""Graphiti-compatible provider behavior using scripted clients."""

from __future__ import annotations

import json
import logging
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from pydantic import BaseModel, ValidationError

from app.config import Settings
from app.graph.extractor import LLMConfig, Message, OpenAIEmbedderConfig
from app.graph.llm_client import (
    ChunkedOpenAIEmbedder,
    IntelGraphLLMClient,
    StubCrossEncoder,
    make_embedder,
    make_llm_client,
    sanitize_extracted_attributes,
)
from app.graph.ontology import CORE_EDGE_TYPE_MAP, CORE_EDGE_TYPES, CORE_ENTITY_TYPES
from app.graph_types import CORE_ENTITY_TYPE_ORDER
from app.intake.failures import classify


def test_stock_ontology_keeps_nodes_fieldless_and_directed_signatures() -> None:
    assert tuple(CORE_ENTITY_TYPES) == CORE_ENTITY_TYPE_ORDER
    assert all(not cls.model_fields for cls in CORE_ENTITY_TYPES.values())
    assert "AFFILIATED_WITH" in CORE_EDGE_TYPES
    assert "AFFILIATED_WITH" in CORE_EDGE_TYPE_MAP[("Entity", "Entity")]


@pytest.mark.asyncio
async def test_stub_cross_encoder_preserves_order() -> None:
    stub = StubCrossEncoder()
    ranked = await stub.rank("q", ["a", "b", "c"])
    assert [p for p, _ in ranked] == ["a", "b", "c"]
    assert ranked[0][1] > ranked[1][1] > ranked[2][1]


@pytest.mark.asyncio
async def test_chunked_openai_embedder_create_batch() -> None:
    """ChunkedOpenAIEmbedder chunks create_batch and rejects native dim mismatches [M1][A1][P2-09]."""

    batch_sizes: list[int] = []

    class _FakeEmbeddings:
        async def create(self, *, input: Any, model: str) -> Any:
            if isinstance(input, str):
                return SimpleNamespace(
                    data=[SimpleNamespace(index=0, embedding=[1.0, 2.0, 3.0])]
                )
            batch_sizes.append(len(input))
            items = [
                SimpleNamespace(
                    index=idx,
                    embedding=[float(int(text.split("-")[1])), 1.0, 2.0],
                )
                for idx, text in enumerate(input)
            ]
            items.reverse()
            return SimpleNamespace(data=items)

    fake_client = SimpleNamespace(embeddings=_FakeEmbeddings())
    cfg = OpenAIEmbedderConfig(
        embedding_model="text-embedding-v4",
        embedding_dim=3,
        api_key="fake",
    )
    embedder = ChunkedOpenAIEmbedder(config=cfg, client=fake_client)

    assert await embedder.create("single") == [1.0, 2.0, 3.0]
    assert await embedder.create_batch([]) == []

    inputs = [f"item-{i}" for i in range(25)]
    vectors = await embedder.create_batch(inputs)

    assert batch_sizes == [10, 10, 5]
    assert len(vectors) == 25
    assert all(len(v) == 3 for v in vectors)
    assert [v[0] for v in vectors] == [float(i) for i in range(25)]

    class _BadDimEmbeddings:
        async def create(self, *, input: Any, model: str) -> Any:
            return SimpleNamespace(
                data=[SimpleNamespace(index=0, embedding=[1.0, 2.0, 3.0, 99.0])]
            )

    bad_embedder = ChunkedOpenAIEmbedder(
        config=cfg, client=SimpleNamespace(embeddings=_BadDimEmbeddings())
    )
    with pytest.raises(ValueError, match="expected 3, got 4"):
        await bad_embedder.create("mismatch")
    with pytest.raises(ValueError, match="expected 3, got 4"):
        await bad_embedder.create_batch(["mismatch"])


def test_sanitize_extracted_attributes_unwraps_stock_response_properties() -> None:
    class EdgeList(BaseModel):
        edges: list[str]

    assert sanitize_extracted_attributes(
        {"title": "EdgeList", "type": "object", "properties": {"edges": ["a"]}},
        EdgeList,
        prompt_name="extract_edges.edge",
    ) == {"edges": ["a"]}

    assert sanitize_extracted_attributes(
        {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "required": ["edges"],
            "attributes": {
                "type": "object",
                "description": "EdgeList",
                "properties": {"edges": ["a"]},
            },
        },
        EdgeList,
    ) == {"edges": ["a"]}
    flat = {"edges": ["b"]}
    assert (
        sanitize_extracted_attributes(
            flat,
            EdgeList,
            prompt_name="extract_edges.edge",
        )
        == flat
    )


@pytest.mark.asyncio
async def test_llm_client_json_object_suffix_forbids_schema_wrapping() -> None:
    """Verify generate_response appends flat-JSON non-wrapping instruction when response_model is set."""

    class DummyModel(BaseModel):
        edges: list[str]

    captured_calls: list[dict[str, Any]] = []

    async def fake_create(**kwargs: Any) -> Any:
        captured_calls.append(kwargs)
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content='{"edges": []}'))]
        )

    fake_openai = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(side_effect=fake_create))
        )
    )
    client = IntelGraphLLMClient(
        config=LLMConfig(api_key="fake", base_url="http://127.0.0.1:1", model="fake"),
        client=fake_openai,
    )

    with patch.object(client, "_clean_input", wraps=client._clean_input) as clean:
        await client.generate_response(
            messages=[
                Message(role="system", content="System prompt"),
                Message(role="user", content="User prompt"),
            ],
            response_model=DummyModel,
            prompt_name="extract_edges.edge",
        )
    assert clean.call_count == 2
    assert captured_calls[0]["extra_body"] == {"thinking": {"type": "disabled"}}
    assert "Simplified Chinese (`zh-CN`)" in captured_calls[0]["messages"][0]["content"]
    user_msg = captured_calls[-1]["messages"][-1]["content"]
    assert "Respond with a flat JSON object whose top-level keys match the" in user_msg
    assert "Do NOT wrap fields inside `properties` or `attributes`" in user_msg


@pytest.mark.asyncio
@pytest.mark.parametrize("content", ["[]", "null", '{"edges":'])
async def test_graphiti_primitive_malformed_json_is_retryable(content) -> None:
    response = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))]
    )
    sdk = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(return_value=response))
        )
    )
    client = IntelGraphLLMClient(LLMConfig(api_key="fake", model="fake"), client=sdk)
    with pytest.raises(json.JSONDecodeError) as exc:
        await client.generate_response([Message(role="user", content="Extract nodes")])
    failure = classify(exc.value)
    assert failure.retryable and failure.delay_s == 30


@pytest.mark.asyncio
@pytest.mark.parametrize("factory", [make_llm_client, make_embedder])
@pytest.mark.parametrize("auth_required", [False, True])
async def test_graphiti_client_transport_bounds(factory, auth_required) -> None:
    settings = Settings(
        _env_file=None,
        auth_required=auth_required,
        llm_api_key="fake",
        embedding_api_key="fake",
    )
    async with factory(settings).client as client:
        assert client.timeout == 60
        assert client.max_retries == (0 if auth_required else 2)


@pytest.mark.asyncio
async def test_validation_logs_omit_input(caplog) -> None:
    class Response(BaseModel):
        count: int

    secret = "private source text, input_type=delimiter"
    with pytest.raises(ValidationError) as caught:
        Response.model_validate({"count": secret})
    assert "input_value=" in str(caught.value)
    fake_openai = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(side_effect=caught.value))
        )
    )
    client = IntelGraphLLMClient(config=LLMConfig(api_key="fake"), client=fake_openai)
    worker_logger = logging.getLogger("app.intake.job")
    with pytest.raises(ValidationError):
        try:
            await client.generate_response(
                [Message(role="user", content="Analyze source")],
                response_model=Response,
            )
        except ValidationError as exc:
            worker_logger.exception("Source job failed")
            worker_logger.error("Validation failed: %s", exc)
            raise

    assert "ValidationError" in caplog.text
    assert "count" in caplog.text
    assert "int_parsing" in caplog.text
    assert "input_value=" not in caplog.text
    assert secret not in caplog.text
