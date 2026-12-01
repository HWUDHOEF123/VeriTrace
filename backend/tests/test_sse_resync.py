"""Replay, resync and deletion coverage for the case event stream [08]."""

import asyncio
import json
from contextlib import aclosing

import pytest

from app.api.sse import CaseEventBus

CASE = "case"
VERSION = 7


async def read_frame(stream):
    frame = await asyncio.wait_for(anext(stream), timeout=1)
    event_id, event, data, end = frame.split("\n", 3)
    assert end == "\n"
    return (
        event_id.removeprefix("id: "),
        event.removeprefix("event: "),
        json.loads(data.removeprefix("data: ")),
    )


def publish_graph(bus, version):
    return bus.publish(CASE, "graph.changed", {"version": version})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("reason", "cursor", "hello_seq", "resync_seq"),
    [
        ("generation_mismatch", "old:3", 3, 3),
        ("invalid_cursor", "boot:-1", 3, 3),
        ("buffer_empty", "boot:1", 0, 0),
        ("buffer_evicted", "boot:0", 3, 3),
        ("buffer_evicted", "boot:4", 3, 3),
        ("layout_changed", "boot:0", 1, 1),
        ("queue_overflow", None, 0, 2),
    ],
)
async def test_resync_frames(reason, cursor, hello_seq, resync_seq):
    bus = CaseEventBus(generation_id="boot", buffer_size=2, max_subscriber_queue=1)
    if reason == "layout_changed":
        bus.publish_layout_changed(CASE, graph_version=VERSION, layout_version=2)
    else:
        for version in range(hello_seq):
            publish_graph(bus, version)

    hello_id = f"boot:{hello_seq}"
    async with aclosing(
        bus.subscribe(CASE, last_event_id=cursor, latest_version=VERSION)
    ) as stream:
        assert await read_frame(stream) == (
            hello_id,
            "hello",
            {"version": VERSION, "cursor": hello_id},
        )
        if reason == "queue_overflow":
            publish_graph(bus, VERSION - 1)
            publish_graph(bus, VERSION)
        assert await read_frame(stream) == (
            f"boot:{resync_seq}",
            "resync",
            {"version": VERSION, "reason": reason},
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(("cursor", "replay"), [("boot:1", [2, 3]), ("boot:3", [])])
async def test_replay_accepts_both_cursor_boundaries(cursor, replay):
    bus = CaseEventBus(generation_id="boot", buffer_size=2)
    for version in range(1, 4):
        publish_graph(bus, version)

    async with aclosing(
        bus.subscribe(CASE, last_event_id=cursor, latest_version=3)
    ) as stream:
        assert await read_frame(stream) == (
            "boot:3",
            "hello",
            {"version": 3, "cursor": "boot:3"},
        )
        publish_graph(bus, 4)
        for seq in [*replay, 4]:
            assert await read_frame(stream) == (
                f"boot:{seq}",
                "graph.changed",
                {"version": seq},
            )


@pytest.mark.asyncio
async def test_live_queue_skips_an_event_already_replayed():
    bus = CaseEventBus(generation_id="boot")
    replayed = publish_graph(bus, 1)

    async def read_version():
        # Populate the live queue with an event already selected for replay.
        [subscriber] = bus._subscribers[CASE]
        subscriber.queue.put_nowait(replayed)
        publish_graph(bus, 2)
        return 2

    async with aclosing(
        bus.subscribe(CASE, last_event_id="boot:0", version_fn=read_version)
    ) as stream:
        assert (await read_frame(stream))[1] == "hello"
        assert await read_frame(stream) == ("boot:1", "graph.changed", {"version": 1})
        assert await read_frame(stream) == ("boot:2", "graph.changed", {"version": 2})


@pytest.mark.asyncio
@pytest.mark.parametrize("close_during_lookup", [False, True])
async def test_subscribing_during_case_deletion(close_during_lookup):
    bus = CaseEventBus(generation_id="boot", heartbeat_interval_s=0.01)
    publish_graph(bus, 1)

    async def read_version():
        if close_during_lookup:
            bus.close_case(CASE)
        else:
            bus.pause_case(CASE)
        return VERSION

    async with aclosing(
        bus.subscribe(CASE, last_event_id="boot:0", version_fn=read_version)
    ) as stream:
        if not close_during_lookup:
            assert await asyncio.wait_for(anext(stream), timeout=1) == ": ping\n\n"
            bus.close_case(CASE)
        assert await read_frame(stream) == ("boot:2", "case.deleted", {})
        with pytest.raises(StopAsyncIteration):
            await anext(stream)
    assert CASE not in bus._buffers
    assert CASE not in bus._subscribers


@pytest.mark.asyncio
async def test_close_case_discards_pending_frames_and_terminates_live_stream():
    bus = CaseEventBus(generation_id="boot")
    async with aclosing(bus.subscribe(CASE, latest_version=VERSION)) as stream:
        assert (await read_frame(stream))[1] == "hello"
        publish_graph(bus, VERSION + 1)
        bus.close_case(CASE)
        assert await read_frame(stream) == ("boot:2", "case.deleted", {})
        with pytest.raises(StopAsyncIteration):
            await anext(stream)
