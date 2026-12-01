"""F1/07 prefetch ordering, staged work and process-level provider concurrency."""

import asyncio
from collections import Counter
from contextlib import asynccontextmanager
from time import perf_counter
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.config import get_settings
from app.errors import AppError
from app.graph.llm_client import Message, make_embedder, make_llm_client
from app.intake.service import IntakeService
from app.intake.v2_pipeline import V2ChunkIngestionPipeline
from app.neo4j_store import Neo4jStore
from app.providers import AgentDelta, OpenAICompatProviders
from tests.fakes.intake_store import drain_case
from tests.test_v2_pipeline_neo4j import Claim, Script, _nodes, _source
from tests.test_v2_pipeline_neo4j import pipeline_cases as pipeline_cases  # noqa: PLC0414 - pytest fixture

pytestmark = pytest.mark.asyncio


async def _queued(case, source_id, texts, *, assess_title=False):
    await _source(case, *texts, source_id=source_id)
    await case.query(
        """
        MATCH (c:IG_Case {group_id:$group_id}), (s:IG_Source {group_id:$group_id,id:$source_id})
        SET c.timezone='UTC', s.status='queued', s.chunk_count=$count, s.kind='note',
            s.title='原始标题', s.tier=1, s.title_origin=$title_origin
        """,
        source_id=source_id,
        count=len(texts),
        title_origin="pending" if assess_title else "manual",
    )


def _pipeline(case, texts):
    script = Script(case, {text: [Claim(text, "甲", "乙")] for text in texts})
    embedder = script.extractor._embedder
    embedder.by_name.update({text: [1.0, 0.0] for text in texts})
    return V2ChunkIngestionPipeline(
        store=case.store,
        extractor=script.extractor,
        matcher=script.matcher,
        embedder=embedder,
    )


@asynccontextmanager
async def _intake(case, pipeline, *, depth=2, provider=None):
    settings = get_settings().model_copy(
        update={
            "case_namespace": case.group_id.split("__")[0],
            "intake_prefetch_depth": depth,
        }
    )
    directory = Neo4jStore.from_settings(settings)
    intake = IntakeService(
        settings=settings,
        store=directory,
        pipeline=pipeline,
        file_store=None,
        tier_provider=provider,
        event_publisher=AsyncMock(),
    )
    try:
        yield intake
    finally:
        await intake.stop()
        await directory.close()


@pytest.mark.neo4j
@pytest.mark.parametrize("depth", [0, 2])
async def test_f1_prefetch_order_and_ten_chunk_timing(
    pipeline_cases, monkeypatch, depth
):
    case = await pipeline_cases()
    texts = [f"甲乙核对材料{index}。" for index in range(10)]
    await _queued(case, case.source_id, texts)
    pipeline = _pipeline(case, texts)
    events = []
    extract, resolve, publish = (
        pipeline._extractor.extract_raw,
        pipeline._extractor.resolve,
        case.store.publish_chunk_plan,
    )
    completions = pipeline._extractor._llm_client.client.chat.completions
    create = completions.create

    async def delayed_provider(**kwargs):
        await asyncio.sleep(0.025)
        return await create(**kwargs)

    async def raw(**inputs):
        result = await extract(**inputs)
        events.append(("raw", result.episode_name))
        return result

    async def resolution(result, **kwargs):
        events.append(("resolve", result.episode_name))
        output = await resolve(result, **kwargs)
        assert {entity.is_new for entity in output.entities} == {
            result.episode_name == case.key("s:0")
        }
        return output

    async def publication(**kwargs):
        receipt = await publish(**kwargs)
        events.append(("publish", kwargs["chunk_id"]))
        return receipt

    monkeypatch.setattr(pipeline._extractor, "extract_raw", raw)
    monkeypatch.setattr(pipeline._extractor, "resolve", resolution)
    monkeypatch.setattr(case.store, "publish_chunk_plan", publication)
    monkeypatch.setattr(completions, "create", delayed_provider)
    async with _intake(case, pipeline, depth=depth) as intake:
        start = perf_counter()
        await intake._enqueue_source(case.case_id, case.source_id)
        await asyncio.wait_for(drain_case(intake, case.case_id), 15)
        print(
            f"10 chunks, scripted 25 ms per LLM request, depth {depth}: {perf_counter() - start:.3f} s"
        )

    ids = [case.key(f"s:{index}") for index in range(10)]
    serial = [(stage, identity) for identity in ids for stage in ("resolve", "publish")]
    assert [event for event in events if event[0] != "raw"] == serial
    assert Counter(identity for stage, identity in events if stage == "raw") == Counter(
        ids
    )
    if depth == 0:
        assert events == [
            (stage, identity)
            for identity in ids
            for stage in ("raw", "resolve", "publish")
        ]
    else:
        assert events.index(("raw", case.key("s:1"))) < events.index(
            ("publish", case.key("s:0"))
        )
        assert events.index(("raw", case.key("s:2"))) < events.index(
            ("publish", case.key("s:0"))
        )
    assert {row["name"] for row in await _nodes(case, "Entity")} == {"甲", "乙"}
    assert (
        pipeline._embedder.batches.count([texts[1]]) == 2
    )  # Claim and sentence once each.
    assert all(
        "raw_extraction_json" not in row for row in await _nodes(case, "IG_Chunk")
    )


@pytest.mark.neo4j
async def test_f1_cancel_discards_prefetch_before_claim(pipeline_cases, monkeypatch):
    case = await pipeline_cases()
    later_id = case.key("later")
    texts = ["甲乙核对记录。", "甲乙核对凭证。", "甲乙核对附件。"]
    await _queued(case, case.key("first"), texts[:1])
    await _queued(case, later_id, texts[1:], assess_title=True)
    pipeline = _pipeline(case, texts)
    assess = AsyncMock(return_value={"suggested_title": "评估标题"})
    stored, extracting, interrupted, publishing = (asyncio.Event() for _ in range(4))
    raw = pipeline._extractor.extract_raw
    save = case.store.save_chunk_replay_audit
    cache = {}

    async def delayed(**inputs):
        if inputs["source_id"] == later_id and inputs["chunk_index"] == 1:
            extracting.set()
            try:
                await asyncio.Future()
            finally:
                interrupted.set()
        return await raw(**inputs)

    async def checkpoint(**kwargs):
        result = await save(**kwargs)
        if kwargs["chunk_id"] == f"{later_id}:0" and kwargs["attempt_token"] is None:
            cache.update(kwargs)
            stored.set()
        return result

    async def before_publish(_):
        publishing.set()
        await interrupted.wait()

    monkeypatch.setattr(pipeline._extractor, "extract_raw", delayed)
    monkeypatch.setattr(case.store, "save_chunk_replay_audit", checkpoint)
    pipeline._before_publish_hook = before_publish
    async with _intake(
        case, pipeline, provider=SimpleNamespace(classify_json=assess)
    ) as intake:
        await intake._enqueue_source(case.case_id, case.key("first"))
        await asyncio.wait_for(publishing.wait(), 10)
        await intake._enqueue_source(case.case_id, later_id)
        await asyncio.wait_for(asyncio.gather(stored.wait(), extracting.wait()), 10)
        assert (await case.props("IG_Source", later_id))["title"] == "评估标题"
        pending = await case.props("IG_Chunk", f"{later_id}:0")
        assert pending["raw_extraction_json"] and "replay_audit_json" not in pending

        # R3-E's cancel route owns this queued/unclaimed check and scoped deletion.
        async with case.store.case_transaction(case.group_id, case.case_id) as tx:
            result = await tx.run(
                """
                MATCH (s:IG_Source {group_id:$group_id,id:$later,status:'queued'}),
                      (ch:IG_Chunk {group_id:$group_id,source_id:s.id,status:'pending'})
                WHERE ch.claim_token IS NULL
                WITH s, collect(ch) AS chunks
                FOREACH (ch IN chunks | DETACH DELETE ch)
                DETACH DELETE s
                RETURN size(chunks) AS removed
                """,
                group_id=case.group_id,
                later=later_id,
            )
            assert (await result.single())["removed"] == 2
        intake._workers.discard(case.case_id, later_id)
        await asyncio.wait_for(drain_case(intake, case.case_id), 10)
    assess.assert_awaited_once()
    assert interrupted.is_set()
    with pytest.raises(AppError) as err:
        await save(**cache)
    assert err.value.code == "not_found"
    assert [row["id"] for row in await _nodes(case, "IG_Chunk")] == [
        case.key("first:0")
    ]


@pytest.mark.neo4j
@pytest.mark.parametrize("change", ["assessed_metadata", "prefetch_failure"])
async def test_f1_current_chunk_retries_unusable_prefetch(
    pipeline_cases, monkeypatch, change
):
    case = await pipeline_cases()
    first_id, later_id = map(case.key, ("first", "later"))
    texts = ["甲乙核对记录。", "甲乙核对凭证。"]
    await _queued(case, first_id, texts[:1])
    await _queued(case, later_id, texts[1:])
    pipeline = _pipeline(case, texts)
    raw, cached = pipeline._extractor.extract_raw, asyncio.Event()
    save = case.store.save_chunk_replay_audit
    calls = Counter()

    async def extract(**inputs):
        source_id = inputs["source_id"]
        calls[source_id] += 1
        if (
            source_id == later_id
            and calls[source_id] == 1
            and change == "prefetch_failure"
        ):
            cached.set()
            raise TimeoutError("scripted prefetch failure")
        return await raw(**inputs)

    async def checkpoint(**kwargs):
        result = await save(**kwargs)
        if kwargs["source_id"] == later_id and kwargs["attempt_token"] is None:
            cached.set()
        return result

    async def invalidate(_):
        if calls[later_id] < 2:
            await asyncio.wait_for(cached.wait(), 5)
            if change == "assessed_metadata":
                await case.query(
                    "MATCH (s:IG_Source {group_id:$group_id,id:$later,status:'queued'}) "
                    "SET s.title='更新后的标题', s.title_origin='automatic'",
                    later=later_id,
                )

    monkeypatch.setattr(pipeline._extractor, "extract_raw", extract)
    monkeypatch.setattr(case.store, "save_chunk_replay_audit", checkpoint)
    pipeline._before_publish_hook = invalidate
    async with _intake(case, pipeline) as intake:
        await intake._enqueue_source(case.case_id, first_id)
        await intake._enqueue_source(case.case_id, later_id)
        await asyncio.wait_for(drain_case(intake, case.case_id), 10)
    assert calls == {first_id: 1, later_id: 2}
    assert (await case.props("IG_Chunk", f"{first_id}:0"))["published_version"] == 2
    assert (await case.props("IG_Chunk", f"{later_id}:0"))["published_version"] == 3


@pytest.mark.neo4j
async def test_f1_resume_resolves_again_without_reextracting_raw(pipeline_cases):
    case = await pipeline_cases()
    texts = ["甲乙核对记录。", "甲乙核对凭证。"]
    await _source(case, *texts)
    pipeline = _pipeline(case, texts)
    raw = pipeline._extractor.extract_raw = AsyncMock(
        wraps=pipeline._extractor.extract_raw
    )
    resolve = pipeline._extractor.resolve = AsyncMock(wraps=pipeline._extractor.resolve)
    await pipeline.ingest_chunk(**case.attempt())
    original = next(
        row["uuid"] for row in await _nodes(case, "Entity") if row["name"] == "甲"
    )

    async def interrupt(_):
        raise RuntimeError("interrupted after resolution checkpoint")

    pipeline._before_publish_hook = interrupt
    with pytest.raises(RuntimeError, match="interrupted after resolution"):
        await pipeline.ingest_chunk(**case.attempt(index=1))
    metadata = Neo4jStore.from_settings(get_settings())
    try:
        await metadata.fail_v2_chunk(
            case.group_id, case.source_id, case.key("s:1"), "worker", "interrupted"
        )
    finally:
        await metadata.close()
    targets = {"entity_ids": [original]}
    preview = await case.store.preview_object_deletion(**case.scope, **targets)
    deletion = await case.store.delete_objects(
        **case.scope, **targets, expected_target_versions=preview["target_versions"]
    )
    pipeline._before_publish_hook = None
    receipt = await pipeline.ingest_chunk(
        **case.attempt(index=1, token="resume"), replace_attempt_token="worker"
    )
    assert receipt["version"] == deletion["version"] + 1
    assert raw.await_count == 2
    assert [call.args[0].episode_name for call in resolve.await_args_list] == [
        case.key("s:0"),
        case.key("s:1"),
        case.key("s:1"),
    ]
    assert original not in {row["uuid"] for row in await _nodes(case, "Entity")}


@pytest.mark.neo4j
async def test_07_concurrent_case_jobs_share_the_intake_provider_limit(pipeline_cases):
    first, second = await pipeline_cases(), await pipeline_cases()
    texts = ["甲乙核对记录。", "甲乙核对凭证。"]
    for case, text in zip((first, second), texts, strict=True):
        await _queued(case, case.case_id, [text], assess_title=True)
    settings = get_settings().model_copy(
        update={"provider_concurrency_limit": 1, "auth_required": False}
    )
    release, first_at_sdk, second_at_provider = (asyncio.Event() for _ in range(3))
    sdk_calls = []

    def provider(case):
        result = OpenAICompatProviders(settings)

        async def assess(**_):
            sdk_calls.append(case.case_id)
            first_at_sdk.set()
            await release.wait()
            return SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(
                            content='{"suggested_title":"评估标题"}'
                        )
                    )
                ]
            )

        result._llm_client = SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=assess))
        )
        return result

    first_provider, second_provider = provider(first), provider(second)
    assess = second_provider.classify_json

    async def observe_second(*args, **kwargs):
        second_at_provider.set()
        return await assess(*args, **kwargs)

    second_provider.classify_json = observe_second
    async with (
        _intake(first, _pipeline(first, texts), provider=first_provider) as left,
        _intake(second, _pipeline(second, texts), provider=second_provider) as right,
    ):
        await left._enqueue_source(first.case_id, first.case_id)
        await asyncio.wait_for(first_at_sdk.wait(), 5)
        try:
            await right._enqueue_source(second.case_id, second.case_id)
            await asyncio.wait_for(second_at_provider.wait(), 5)
            assert sdk_calls == [first.case_id]
        finally:
            release.set()
        await asyncio.wait_for(
            asyncio.gather(
                drain_case(left, first.case_id), drain_case(right, second.case_id)
            ),
            10,
        )
    assert sdk_calls == [first.case_id, second.case_id]
    for case in (first, second):
        assert (await case.props("IG_Source", case.case_id))["status"] == "committed"


async def test_07_intake_requests_share_cap_and_agent_bypasses_it(monkeypatch):
    settings = get_settings().model_copy(
        update={
            "provider_concurrency_limit": 2,
            "embedding_dim": 2,
            "auth_required": False,
        }
    )
    release, saturated = asyncio.Event(), asyncio.Event()
    active = peak = 0
    seen = []

    async def request(kind, response):
        nonlocal active, peak
        seen.append(kind)
        active += 1
        peak = max(peak, active)
        if active == 2:
            saturated.set()
        try:
            await release.wait()
            return response
        finally:
            active -= 1

    async def chat(**kwargs):
        if kwargs.get("stream"):

            async def stream():
                yield SimpleNamespace(
                    choices=[
                        SimpleNamespace(
                            delta=SimpleNamespace(content="回答", tool_calls=None),
                            finish_reason=None,
                        )
                    ]
                )

            @asynccontextmanager
            async def connection():
                yield stream()

            return connection()
        return await request(
            "chat",
            SimpleNamespace(
                choices=[
                    SimpleNamespace(message=SimpleNamespace(content='{"ok":true}')),
                ]
            ),
        )

    async def embed(**kwargs):
        return await request(
            "embedding",
            SimpleNamespace(
                data=[
                    SimpleNamespace(index=0, embedding=[1.0, 0.0]),
                ]
            ),
        )

    async def close():
        pass

    sdk = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=chat)),
        embeddings=SimpleNamespace(create=embed),
        close=close,
    )
    first, second = OpenAICompatProviders(settings), OpenAICompatProviders(settings)
    for provider in (first, second):
        monkeypatch.setattr(provider, "_llm_client", sdk)
    llm, embedder = make_llm_client(settings), make_embedder(settings)
    await llm.client.close()
    await embedder.client.close()
    llm.client = embedder.client = sdk
    jobs = asyncio.gather(
        first.classify_json([]),
        second.transcribe_images([], "视觉"),
        llm.generate_response([Message(role="user", content="抽取")]),
        embedder.create(["词"]),
        embedder.create_batch(["词"]),
        embedder.create_batch(["证据"]),
    )
    try:
        await asyncio.wait_for(saturated.wait(), 2)
        stream = first.stream_agent(
            [],
            tools=[],
            tool_choice="none",
            thinking_level="off",
            model="test",
            max_tokens=128,
            deadline=asyncio.get_running_loop().time() + 3,
        )
        try:
            assert await anext(stream) == AgentDelta("content", "回答")
        finally:
            await stream.aclose()
        assert active == peak == 2
        assert len(seen) == 2
    finally:
        release.set()
        await asyncio.wait_for(jobs, 2)
    assert peak == 2
    assert Counter(seen) == {"chat": 3, "embedding": 3}
