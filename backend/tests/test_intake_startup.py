"""Startup replay restores F1 source order before scheduling vision jobs."""

import asyncio
from unittest.mock import AsyncMock, Mock, call

import pytest

from app.intake.recovery import StartupRecovery


@pytest.mark.asyncio
async def test_f1_startup_repairs_imports_then_releases_sources_then_schedules_drafts():
    steps = Mock()
    steps.repair = AsyncMock()
    steps.expire = AsyncMock()
    store = Mock(
        list_sources=AsyncMock(return_value=[{"id": "source", "status": "queued"}]),
        list_image_drafts=AsyncMock(
            return_value=[
                {
                    "id": "draft",
                    "case_id": "case",
                    "status": "transcribing",
                    "expires_at_ts": 100,
                }
            ]
        ),
    )
    cases = Mock(
        store=store,
        lock=Mock(return_value=asyncio.Lock()),
        recovery_ids=AsyncMock(return_value=["case"]),
    )
    steps.restore.return_value = ["source"]
    recovery = StartupRecovery(
        cases,
        Mock(read_sources_for_recovery=store.list_sources),
        Mock(),
        Mock(restore=steps.restore, release=steps.release),
        Mock(tracks=Mock(return_value=False), schedule_transcription=steps.transcribe),
        Mock(cleanup_deleted_sources=AsyncMock()),
        Mock(expire=steps.expire, start=steps.start_janitor),
        lambda: 50,
    )
    assert await recovery.run(Mock(recover_cases=steps.repair)) == [("case", "source")]
    assert steps.mock_calls == [
        call.repair(["case"]),
        call.restore("case", [], ["source"]),
        call.release(),
        call.expire(["case"]),
        call.transcribe("case", "draft", restarted=True),
        call.start_janitor(),
    ]
    cases.recovery_ids.assert_awaited_once_with()
