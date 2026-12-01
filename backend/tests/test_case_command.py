import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import Request

from app.api.http_support import case_command
from app.config import Settings
from app.v2_schemas import VersionResponse


@pytest.mark.asyncio
@pytest.mark.parametrize("version", [1, 2, 3])
async def test_graph_event_requires_advancing_the_version(version):
    lock = asyncio.Lock()

    def assert_locked(*_):
        assert lock.locked()

    publish = Mock(side_effect=assert_locked)
    state = SimpleNamespace(
        settings=Settings(case_namespace="command-tests"),
        case_locks={"case": lock},
        read_port=SimpleNamespace(get_case_versions=AsyncMock(return_value=(2, 0, 7))),
        event_bus=SimpleNamespace(publish=publish),
    )
    request = Request({"type": "http", "app": SimpleNamespace(state=state)})
    async with case_command(request, "case") as cmd:
        assert lock.locked()
        cmd.result = VersionResponse(version=version)
        publish.assert_not_called()
    assert not lock.locked()
    if version == 3:
        publish.assert_called_once_with("case", "graph.changed", {"version": 3})
    else:
        publish.assert_not_called()
