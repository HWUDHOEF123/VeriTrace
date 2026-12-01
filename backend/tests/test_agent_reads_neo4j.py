"""Agent original-text reads against isolated Neo4j case rows [F6]."""

import itertools
import json
from uuid import uuid4

import pytest

from app.agent.ledger import SessionLedger
from app.agent.material_reads import project_material_reads
from app.agent.reads import build_agent_reads
from app.agent.tools.base import AgentSourceChunk, ToolContext
from app.agent.tools.get import GetTool
from app.agent.tools.lookup import LookupTool
from app.agent.tools.search import SearchTool
from app.api.v2_fixture import V2FixtureRepository
from app.api.v2_service import V2CaseService
from app.config import get_settings
from app.errors import AppError
from app.intake.files import LocalFileStore, compute_sha256_text
from app.intake.projection import project_source
from app.intake.text import chunk_text
from app.neo4j_store import Neo4jStore
from app.snapshot.read_port import V2StoreSnapshotReadPort
from app.snapshot.v2_service import V2SnapshotService
from app.v2_store import V2Neo4jStore
from tests.test_agent_material_time import epoch


@pytest.mark.neo4j
@pytest.mark.asyncio
async def test_live_agent_reads_only_committed_chunks_in_order_for_owner():
    settings = get_settings().model_copy(
        update={"app_mode": "live", "auth_required": True}
    )
    case_id = f"test-agent-{uuid4().hex}"
    group_id = settings.group_id(case_id)
    source_id = f"{case_id}-source"
    owner_id = f"{case_id}-owner"
    directory = Neo4jStore.from_settings(settings)
    store = V2Neo4jStore.from_settings(settings)
    read_port = V2StoreSnapshotReadPort(store, directory, project_source)
    reads = build_agent_reads(
        settings=settings,
        fixtures=V2FixtureRepository(case_ids=[]),
        cases=V2CaseService(store),
        snapshots=V2SnapshotService(read_port),
        read_port=read_port,
    )
    scope = {"case_id": case_id, "group_id": group_id, "owner_id": owner_id}
    try:
        await directory.upsert_case(
            **scope,
            name="原文读取",
            template="general",
            template_version="2.0.0",
            timezone="Asia/Shanghai",
            settings={},
            version=9,
            created_at_ts=1,
            namespace=settings.namespace,
            schema_version="2.1",
        )
        await directory.execute_query_scoped(
            """
            CREATE (s:IG_Source {group_id:$group_id,case_id:$case_id,id:$source_id,
                    kind:'document',title:'测试原文',source_type:'log', tier:2,synthetic:false,
                    status:'extracting',reference_time_origin:'manual',reference_time_ts:0,
                    current_chunk:3,chunk_count:4})
            WITH s UNWIND [
              {i:2,state:'done',text:'第三块'},
              {i:0,state:'done',text:'第一块'},
              {i:1,state:'processing',text:'处理中'},
              {i:3,state:'pending',text:'未提交'}
            ] AS row
            CREATE (:IG_Chunk {group_id:$group_id,source_id:s.id,
                    id:s.id+':'+toString(row.i),chunk_index:row.i,status:row.state,text:row.text})
            """,
            group_id=group_id,
            params={"case_id": case_id, "source_id": source_id},
        )
        snapshot = await reads.get_snapshot(
            case_id, group_id=group_id, owner_id=owner_id
        )
        assert snapshot.version == 9
        args = {**scope, "source_id": source_id, "snapshot_version": snapshot.version}
        assert await reads.read_source_chunks(**args, limit=10) == [
            AgentSourceChunk(0, "第一块"),
            AgentSourceChunk(2, "第三块"),
        ]
        assert await reads.read_source_chunks(**args, start_chunk_index=1) == [
            AgentSourceChunk(2, "第三块"),
        ]
        assert await reads.read_source_chunks(**args, start_chunk_index=3) == []
        assert await reads.read_source_chunks(**(args | {"source_id": "another"})) == []
        with pytest.raises(AppError) as denied:
            await reads.read_source_chunks(**(args | {"owner_id": "other"}))
        assert denied.value.code == "not_found"
        with pytest.raises(AppError) as stale:
            await reads.read_source_chunks(**(args | {"snapshot_version": 8}))
        assert stale.value.code == "stale_version"
        await directory.execute_query_scoped(
            "MATCH (s:IG_Source {group_id:$group_id,id:$source_id}) SET s.deletion_pending=true",
            group_id=group_id,
            params={"source_id": source_id},
        )
        assert await reads.read_source_chunks(**args, limit=10) == []
        for confirmed in (True, False):
            suffix = "confirmed" if confirmed else "unconfirmed"
            image_source = f"{source_id}-{suffix}"
            draft_id = f"{image_source}-draft"
            await directory.execute_query_scoped(
                """
                CREATE (:IG_Source {group_id:$group_id,case_id:$case_id,id:$source_id,
                        kind:'image',status:'committed',draft_id:$draft_id,current_chunk:0}),
                       (:IG_ImageDraft {group_id:$group_id,id:$draft_id,
                        confirmed_source_id:$confirmed_source,images_json:$images})
                """,
                group_id=group_id,
                params={
                    "case_id": case_id,
                    "source_id": image_source,
                    "draft_id": draft_id,
                    "confirmed_source": image_source if confirmed else None,
                    "images": json.dumps(
                        [{"description_zh": "仓库装置的中文画面描述。"}]
                    ),
                },
            )
            expected = (
                [AgentSourceChunk(0, "仓库装置的中文画面描述。")] if confirmed else []
            )
            assert (
                await reads.read_source_chunks(**(args | {"source_id": image_source}))
                == expected
            )
    finally:
        try:
            await directory.execute_query_scoped(
                "MATCH (n {group_id:$group_id}) DETACH DELETE n",
                group_id=group_id,
            )
        finally:
            await directory.close()
            await store.close()


@pytest.mark.neo4j
@pytest.mark.asyncio
async def test_timeline_reads_manual_records_and_only_linked_chunks(
    tmp_path, monkeypatch
):
    case_id = "test-" + uuid4().hex
    settings = get_settings().model_copy(
        update={
            "app_mode": "live",
            "auth_required": True,
            "case_namespace": "cutoff-" + uuid4().hex,
        }
    )
    group_id = settings.group_id(case_id)
    scope = {"case_id": case_id, "group_id": group_id, "owner_id": "test-owner"}
    case_scope = {"case_id": case_id, "group_id": group_id}
    directory = Neo4jStore.from_settings(settings)
    store = V2Neo4jStore.from_settings(settings)
    read_port = V2StoreSnapshotReadPort(store, directory, project_source)
    reads = build_agent_reads(
        settings=settings,
        fixtures=V2FixtureRepository(case_ids=[]),
        cases=V2CaseService(store),
        snapshots=V2SnapshotService(read_port),
        read_port=read_port,
    )
    source_id = f"{case_id}-text"
    text = (
        "2025-03-01：甲号部件已验收。"
        + "早期记录" * 300
        + "\n\n2025-03-10：未来告警内容。"
        + "迟来信息" * 300
        + "\n\n2025-03-03：𠮷号设备随单交付。"
    )
    chunks = chunk_text(text)
    assert any(r.char_start > l.char_end for l, r in itertools.pairwise(chunks))
    path = LocalFileStore(tmp_path).save_normalized_text(case_id, source_id, text)
    try:
        await directory.upsert_case(
            **scope,
            name="未来案件别名",
            template="general",
            template_version="2.0.0",
            timezone="Asia/Shanghai",
            settings={},
            version=9,
            created_at_ts=1,
            namespace=settings.namespace,
            schema_version="2.1",
        )
        await directory.execute_query_scoped(
            """
            CREATE (s:IG_Source {group_id:$group_id,case_id:$case_id,id:$source_id,
                kind:'document',title:'未来告警内容',source_type:'log',tier:2,synthetic:false,
                status:'committed',reference_time_origin:'fallback',reference_time_ts:$imported,
                current_chunk:size($chunks),chunk_count:size($chunks),normalized_text_path:$path,
                created_at_ts:$imported,content_hash:$text_hash})
            WITH s UNWIND $chunks AS row
            CREATE (:IG_Chunk {group_id:$group_id,source_id:s.id,
                id:s.id+':'+toString(row.i),chunk_index:row.i,status:'done',
                text:row.text,start:row.start,end:row.end})
            """,
            group_id=group_id,
            params={
                "case_id": case_id,
                "source_id": source_id,
                "path": str(path),
                "imported": epoch("2025-03-20"),
                "text_hash": compute_sha256_text(text),
                "chunks": [
                    {
                        "i": c.index,
                        "text": c.text,
                        "start": c.char_start,
                        "end": c.char_end,
                    }
                    for c in chunks
                ],
            },
        )
        monkeypatch.setattr("app.store.entities._now", lambda: epoch("2025-03-01"))
        monkeypatch.setattr("app.store.relations._now", lambda: epoch("2025-03-01"))
        for key, name in [
            ("left", "甲号部件"),
            ("right", "乙号设备"),
            ("edited", "丙号设备"),
        ]:
            publish = await store.create_manual_entity(
                **case_scope,
                entity_id=key,
                name=name,
                type="Object",
                notes="私人记录",
            )
        relation_args = dict(
            **case_scope,
            from_entity="left",
            relation_type="RELATED_TO",
            predicate="待核查",
            modality="suspected",
            valid_at_ts=epoch("2025-04-01"),
        )
        early = await store.create_manual_relation(
            **relation_args,
            expected_version=publish["version"],
            to_entity="right",
            statement="甲号部件和乙号设备可能共用备件。",
            note="私人关系记录",
        )
        unsafe = await store.create_manual_relation(
            **(relation_args | {"valid_at_ts": epoch("2025-04-02")}),
            expected_version=early["version"],
            to_entity="edited",
            statement="遮蔽关系内容",
        )
        monkeypatch.setattr("app.store.entities._now", lambda: epoch("2025-03-10"))
        await store.create_manual_entity(
            **case_scope,
            entity_id="edited",
            name="后来实体名",
            type="Object",
            expected_version=unsafe["version"],
        )
        cursor = epoch("2025-04-01")
        snapshot = await reads.get_snapshot(**scope)
        projection = await project_material_reads(
            reads, snapshot, **scope, as_of_ts=cursor
        )
        assert not projection.omitted
        assert {e.id for e in projection.snapshot.entities} == {"left", "right"}
        assert [r.id for r in projection.snapshot.relations] == [early["id"]]
        assert projection.snapshot.relations[0].analyst_record.note is None
        assert projection.snapshot.relations[0].display_valid_at_ts == cursor
        assert projection.snapshot.relations[0].modality == "suspected"
        assert not projection.snapshot.sources
        args = dict(
            **scope,
            source_id=source_id,
            snapshot_version=snapshot.version,
            limit=len(chunks),
        )
        raw_chunks = await reads.read_source_chunks(**args)
        assert [c.source_start for c in raw_chunks] == [c.char_start for c in chunks]
        assert await projection.read_source_chunks(**args) == []
        ctx = ToolContext(
            case_id,
            group_id,
            scope["owner_id"],
            True,
            "typed",
            cursor,
            snapshot.case.timezone,
            SessionLedger([]),
            projection,
        )
        found = await SearchTool().run(
            ctx, {"query": "共用备件", "kinds": ["relation"]}
        )
        assert [row["id"] for row in found.payload["items"]] == [early["id"]]
        handles = await LookupTool().run(ctx, {"query": "后来实体名"})
        assert handles.payload["items"] == []
        details = await GetTool().run(
            ctx, {"ids": [early["id"], unsafe["id"], "edited"]}
        )
        assert [row["id"] for row in details.payload["items"]] == [early["id"]]
        wire = projection.snapshot.model_dump_json()
        assert all(
            s not in wire for s in ("未来告警内容", "私人", "后来实体名", "遮蔽关系")
        )
        with pytest.raises(AppError) as denied:
            await project_material_reads(
                reads,
                snapshot,
                **(scope | {"owner_id": "other"}),
                as_of_ts=cursor,
            )
        assert denied.value.code == "not_found"
    finally:
        try:
            await directory.execute_query_scoped(
                "MATCH (n {group_id:$group_id}) DETACH DELETE n",
                group_id=group_id,
            )
        finally:
            await directory.close()
            await store.close()
