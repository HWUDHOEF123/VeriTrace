"""EventSource data framing and case replay round-trip checks [M2][08]."""

import json

import pytest

from app.api.sse import CaseEventBus, format_sse_frame


@pytest.mark.parametrize(
    ("data", "expected_lines"),
    [
        ("", [""]),
        ("\n", ["", ""]),
        ("one\rtwo\r\nthree\nfour\r\n", ["one", "two", "three", "four", ""]),
        ("\r\none\n\ntwo", ["", "one", "", "two"]),
    ],
)
def test_format_sse_data_uses_cr_lf_and_crlf(data, expected_lines):
    frame = format_sse_frame(event="note", data=data, event_id="boot:1")
    assert frame.split("\n") == [
        "id: boot:1",
        "event: note",
        *[f"data: {line}" for line in expected_lines],
        "",
        "",
    ]


@pytest.mark.asyncio
async def test_case_brief_unicode_separators_survive_replay():
    bus = CaseEventBus(generation_id="test")
    first = bus.publish("case", "graph.changed", {"version": 1})
    brief = {"version": 2, "text": "第一行\u2028第二行\u2029第三行", "updated_at_ts": 3}
    update = bus.publish("case", "case.brief_updated", brief)

    stream = bus.subscribe("case", last_event_id=first.id, latest_version=2)
    try:
        assert "event: hello" in await anext(stream)
        lines = (await anext(stream)).split("\n")
        assert lines[:2] == [f"id: {update.id}", "event: case.brief_updated"]
        assert (
            json.loads(
                "\n".join(line[6:] for line in lines if line.startswith("data: "))
            )
            == brief
        )
    finally:
        await stream.aclose()


@pytest.mark.asyncio
async def test_queue_overflow_resync_reads_current_version_and_preserves_replay():
    bus = CaseEventBus(
        generation_id="test", max_subscriber_queue=1, heartbeat_interval_s=0.05
    )
    version = 1

    async def read_version() -> int:
        nonlocal version
        observed = version
        if observed == 3:
            version = 4
            bus.publish("case", "graph.changed", {"version": version})
        return observed

    stream = bus.subscribe("case", version_fn=read_version)
    try:
        assert (
            await anext(stream)
            == 'id: test:0\nevent: hello\ndata: {"version":1,"cursor":"test:0"}\n\n'
        )
        bus.publish("case", "graph.changed", {"version": 2})
        version = 3
        last = bus.publish("case", "graph.changed", {"version": version})

        resync = await anext(stream)
        assert resync == (
            f'id: {last.id}\nevent: resync\ndata: {{"version":3,"reason":"queue_overflow"}}\n\n'
        )
        with pytest.raises(StopAsyncIteration):
            await anext(stream)
    finally:
        await stream.aclose()

    cursor = resync.split("\n", 1)[0].removeprefix("id: ")
    reconnect = bus.subscribe("case", last_event_id=cursor, version_fn=read_version)
    try:
        assert (
            await anext(reconnect)
            == 'id: test:3\nevent: hello\ndata: {"version":4,"cursor":"test:3"}\n\n'
        )
        assert await anext(reconnect) == (
            'id: test:3\nevent: graph.changed\ndata: {"version":4}\n\n'
        )
    finally:
        await reconnect.aclose()
