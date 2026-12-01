"""Offline regressions for API request and stream lifetimes [08][10][F6]."""

import asyncio
from collections import defaultdict
from contextlib import aclosing
from types import SimpleNamespace

import pytest
from starlette.requests import ClientDisconnect, Request

from app.agent.tree import AgentScope
from app.api.http_support import event_response
from app.api.multipart import bounded_json
from app.api.routes.agent import delete_session
from app.api.sse import CaseEventBus
from app.errors import AppError


@pytest.mark.asyncio
async def test_bounded_json_maps_client_disconnect():
    async def receive():
        return {"type": "http.disconnect"}

    request = Request({"type": "http"}, receive)
    with pytest.raises(AppError) as error:
        await bounded_json(request, 100)
    assert (error.value.status_code, error.value.code) == (422, "invalid_state")


@pytest.mark.asyncio
async def test_event_bus_keeps_active_cases_and_resyncs_after_idle_eviction():
    bus = CaseEventBus(max_cases=2, generation_id="boot")
    async with aclosing(bus.subscribe("active")) as active:
        assert "event: hello" in await anext(active)
        bus.publish("active", "graph.changed", {"version": 1})
        old = bus.publish("evicted", "graph.changed", {"version": 1})
        bus.publish("other", "graph.changed", {"version": 1})
        assert set(bus._buffers) == set(bus._next_seqs) == {"active", "other"}
        assert "event: graph.changed" in await anext(active)

    bus.publish("evicted", "graph.changed", {"version": 2})
    async with aclosing(bus.subscribe("evicted", last_event_id=old.id)) as resumed:
        assert "event: hello" in await anext(resumed)
        resync = await anext(resumed)
        assert "event: resync" in resync and '"reason":"buffer_evicted"' in resync


@pytest.mark.asyncio
async def test_event_bus_trims_when_an_active_case_becomes_idle():
    bus = CaseEventBus(max_cases=1, generation_id="boot")
    async with aclosing(bus.subscribe("first")) as first:
        await anext(first)
        bus.publish("first", "graph.changed", {"version": 1})
        async with aclosing(bus.subscribe("second")) as second:
            await anext(second)
            old = bus.publish("second", "graph.changed", {"version": 1})
            assert set(bus._buffers) == {"first", "second"}
        assert set(bus._buffers) == set(bus._next_seqs) == {"first"}
    # The last published cursor cannot resume a new buffer after eviction.
    bus.publish("second", "graph.changed", {"version": 2})
    async with aclosing(bus.subscribe("second", last_event_id=old.id)) as resumed:
        await anext(resumed)
        assert "event: resync" in await anext(resumed)


@pytest.mark.asyncio
async def test_event_bus_replays_from_a_new_cases_hello_after_eviction():
    bus = CaseEventBus(max_cases=1, generation_id="boot")
    bus.publish("old", "graph.changed", {"version": 1})
    bus.publish("new", "graph.changed", {"version": 1})
    async with aclosing(bus.subscribe("empty")) as stream:
        cursor = (await anext(stream)).splitlines()[0].removeprefix("id: ")
    first = bus.publish("empty", "graph.changed", {"version": 1})
    async with aclosing(bus.subscribe("empty", last_event_id=cursor)) as resumed:
        await anext(resumed)
        assert (await anext(resumed)) == first.frame(layout_events=False)


@pytest.mark.asyncio
async def test_stream_send_failure_releases_subscriber():
    bus = CaseEventBus()
    scope = {"type": "http", "asgi": {"spec_version": "2.4"}}
    response = event_response(Request(scope), bus.subscribe("case"))

    async def send(message):
        if message["type"] == "http.response.body":
            raise OSError("Client disconnected")

    with pytest.raises(ClientDisconnect):
        await response(scope, None, send)
    assert not bus._subscribers


@pytest.mark.asyncio
async def test_sample_agent_lock_serializes_each_owner_independently():
    sample, entered, release = "sample", asyncio.Event(), asyncio.Event()
    finished = []

    async def delete(scope, session_id):
        if session_id == "blocked":
            entered.set()
            await release.wait()
        finished.append((scope.owner_id, session_id))

    state = SimpleNamespace(
        case_locks=defaultdict(asyncio.Lock),
        agent_service=SimpleNamespace(delete_session=delete),
    )
    request = Request({"type": "http", "app": SimpleNamespace(state=state)})
    owner = AgentScope(sample, "test__sample", "owner", True)
    peer = AgentScope(sample, "test__sample", "peer", True)
    async with asyncio.timeout(1), asyncio.TaskGroup() as tasks:
        tasks.create_task(delete_session(request, owner, "blocked"))
        await entered.wait()
        tasks.create_task(delete_session(request, owner, "queued"))
        await delete_session(request, peer, "independent")
        assert finished == [("peer", "independent")]
        release.set()
    assert finished == [
        ("peer", "independent"),
        ("owner", "blocked"),
        ("owner", "queued"),
    ]
