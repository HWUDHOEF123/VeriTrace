"""Timeline projection detects unavailable evidence and stale or denied pins [F6]."""

from unittest.mock import AsyncMock

import pytest

from app.agent.material_reads import project_material_reads
from app.errors import AppError, not_found
from tests import agent_read_fixtures

neutral = agent_read_fixtures.neutral


@pytest.mark.asyncio
async def test_empty_timeline_has_no_material_reads(neutral):
    raw = neutral.reads
    raw.read_relations_evidence_batch = AsyncMock(side_effect=AssertionError)
    raw.read_source_chunks = AsyncMock(side_effect=AssertionError)
    projection = await project_material_reads(
        raw,
        raw.snapshot,
        case_id=neutral.case_id,
        group_id=neutral.group_id,
        owner_id=neutral.owner_id,
        as_of_ts=0,
    )
    assert not projection.snapshot.entities
    assert not projection.snapshot.relations
    assert not projection.snapshot.sources
    assert not projection.omitted


@pytest.mark.asyncio
@pytest.mark.parametrize("page", [{}, {"r1": [], "r2": [], "r-history": []}])
async def test_incomplete_batch_is_unavailable_rather_than_empty(neutral, page):
    raw = neutral.reads
    raw.read_relations_evidence_batch = AsyncMock(return_value=page)
    with pytest.raises(AppError, match="Timeline evidence data unavailable") as failure:
        await project_material_reads(
            raw,
            raw.snapshot,
            case_id=neutral.case_id,
            group_id=neutral.group_id,
            owner_id=neutral.owner_id,
            as_of_ts=neutral.reference_ts,
        )
    assert failure.value.code == "invalid_state"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["stale", "deleted", "denied"])
async def test_projection_rechecks_pin_and_owner(neutral, failure):
    raw = neutral.reads
    snapshot = raw.snapshot
    if failure == "stale":
        raw.get_snapshot = AsyncMock(
            side_effect=[
                snapshot,
                snapshot.model_copy(update={"version": snapshot.version + 1}),
            ]
        )
    elif failure == "deleted":
        raw.get_snapshot = AsyncMock(side_effect=[snapshot, not_found()])
    else:
        raw.get_snapshot = AsyncMock(side_effect=not_found())
    with pytest.raises(AppError) as caught:
        await project_material_reads(
            raw,
            snapshot,
            case_id=neutral.case_id,
            group_id=neutral.group_id,
            owner_id=neutral.owner_id,
            as_of_ts=neutral.reference_ts,
        )
    assert caught.value.code == ("stale_version" if failure == "stale" else "not_found")


@pytest.mark.asyncio
async def test_projected_reads_preserve_scope_and_pin(neutral):
    raw = neutral.reads
    scope = {
        "case_id": neutral.case_id,
        "group_id": neutral.group_id,
        "owner_id": neutral.owner_id,
    }
    projection = await project_material_reads(
        raw, raw.snapshot, **scope, as_of_ts=neutral.reference_ts
    )
    with pytest.raises(AppError) as denied:
        await projection.get_snapshot(**(scope | {"owner_id": "other"}))
    assert denied.value.code == "not_found"
    with pytest.raises(AppError) as stale:
        await projection.read_relations_evidence_batch(
            **scope, relation_ids=["r1"], snapshot_version=raw.snapshot.version + 1
        )
    assert stale.value.code == "stale_version"
