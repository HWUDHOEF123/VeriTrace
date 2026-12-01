from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest

from app.api.case_directory import CaseDirectoryService
from app.config import Settings, get_settings
from app.neo4j_store import Neo4jStore
from tests.fakes.metadata_store import delete_group_data


def case_node(namespace, case_id):
    return {
        "id": case_id,
        "group_id": f"{namespace}__{case_id}",
        "namespace": namespace,
        "name": case_id,
        "template": "general",
        "template_version": "2.0.0",
        "timezone": "UTC",
    }


@pytest.mark.asyncio
async def test_directory_reads_multiple_cases_with_one_query(tmp_path):
    settings = Settings(case_namespace="directory-test")
    store = Neo4jStore.from_settings(settings)
    await store.close()
    store._driver = MagicMock()
    session = store._driver.session.return_value.__aenter__.return_value
    session.run.return_value.data = AsyncMock(
        return_value=[
            {
                "props": case_node(settings.namespace, case_id),
                "source_count": 0,
                "open_review_count": 0,
                "updated_at_ts": None,
            }
            for case_id in ("alpha", "beta", "gamma")
        ]
    )

    summaries = await CaseDirectoryService(store, settings, tmp_path).list_cases(
        "owner"
    )

    assert [summary.id for summary in summaries] == ["alpha", "beta", "gamma"]
    session.run.assert_awaited_once()


@pytest.mark.neo4j
@pytest.mark.asyncio
async def test_live_case_summaries_count_scoped_records_and_use_latest_activity(
    tmp_path,
):
    settings = get_settings().model_copy(
        update={"case_namespace": f"test-{uuid4().hex}"}
    )
    store = Neo4jStore.from_settings(settings)
    directory = CaseDirectoryService(store, settings, tmp_path)
    active, empty, foreign = ("active", "empty", "foreign")
    try:
        for case_id in (active, empty, foreign):
            await store.execute_query_scoped(
                "CREATE (c:IG_Case) SET c = $props",
                group_id=settings.group_id(case_id),
                params={
                    "props": case_node(settings.namespace, case_id)
                    | {
                        "owner_id": "other" if case_id == foreign else "owner",
                        "created_at_ts": 100 if case_id != empty else None,
                        "deletion_pending": case_id == empty,
                    }
                },
            )
        group_id = settings.group_id(active)

        async def summaries():
            return {row.id: row for row in await directory.list_cases("owner")}

        rows = await summaries()
        assert rows.keys() == {active, empty}
        assert rows[active].updated_at_ts == 100
        assert rows[empty].deletion_pending
        assert (rows[empty].source_count, rows[empty].open_review_count) == (0, 0)
        assert rows[empty].updated_at_ts is None

        await store.execute_query_scoped(
            """
            CREATE (:IG_Source {group_id:$group_id, id:$group_id+'-queued', status:'queued',
                                created_at_ts:200, updated_at_ts:1000}),
                   (:IG_Source {group_id:$group_id, id:$group_id+'-failed', status:'failed',
                                created_at_ts:190}),
                   (:IG_Source {group_id:$group_id, id:$group_id+'-deleted', deleted:true}),
                   (:IG_ImageDraft {group_id:$group_id, id:'draft', created_at_ts:1000}),
                   (:VT_ReviewItem {group_id:$group_id, id:'conflict', kind:'conflict',
                                    status:'open', updated_at_ts:160}),
                   (:VT_ReviewItem {group_id:$group_id, id:'timeline', kind:'timeline_proposal',
                                    status:'open', updated_at_ts:180}),
                   (:VT_ReviewItem {group_id:$group_id, id:'resolved', kind:'conflict',
                                    status:'resolved', updated_at_ts:170})
            """,
            group_id=group_id,
        )
        row = (await summaries())[active]
        assert (row.source_count, row.open_review_count, row.updated_at_ts) == (
            2,
            2,
            200,
        )

        for ts, cypher in [
            (
                300,
                """CREATE (:IG_Chunk {group_id:$group_id, id:$group_id+'-chunk', status:'done',
                                        published_version:1, updated_at_ts:$ts})""",
            ),
            (
                400,
                """CREATE (:IG_Decision {group_id:$group_id, id:'deletion', action:'delete_source',
                                           object_type:'source', created_at_ts:$ts})""",
            ),
            (
                500,
                """CREATE (:IG_Decision {group_id:$group_id, id:'rename', action:'rename_case',
                                           object_type:'case', created_at_ts:$ts})""",
            ),
            (
                600,
                """CREATE (:IG_Decision {group_id:$group_id, id:'settings', action:'settings_change',
                                           object_type:'case', created_at_ts:$ts})""",
            ),
            (
                700,
                """CREATE (:IG_BriefVersion {group_id:$group_id, id:'brief', updated_at_ts:$ts}),
                             (:IG_Decision {group_id:$group_id, id:'layout', object_type:'layout',
                                            created_at_ts:1000})""",
            ),
            (
                800,
                """CREATE (:VT_Evidence {group_id:$group_id, id:'manual', record_kind:'analyst_record',
                                          created_at_ts:$ts})""",
            ),
            (
                810,
                """CREATE (:Entity {group_id:$group_id, uuid:'directory-test-' + $group_id,
                                     vt_manual_created_at_ts:$ts})""",
            ),
            (
                820,
                "CREATE (:IG_EntityOverlay {group_id:$group_id, id:'overlay', updated_at_ts:$ts})",
            ),
            (
                830,
                "MATCH (s:IG_Source {group_id:$group_id, id:$group_id+'-failed'}) SET s.deleted_at_ts=$ts",
            ),
        ]:
            await store.execute_query_scoped(
                cypher, group_id=group_id, params={"ts": ts}
            )
            assert (await summaries())[active].updated_at_ts == ts
        assert (await summaries())[active].source_count == 1
    finally:
        try:
            for case_id in (active, empty, foreign):
                await delete_group_data(store, settings.group_id(case_id))
        finally:
            await store.close()
