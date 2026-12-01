"""In-memory F1 rows and the file-registration callback used by intake tests."""

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

from app.config import Settings
from app.intake.files import LocalFileStore, to_data_uri
from app.intake.service import IntakeService

CASE_ID = "case"
SETTINGS = Settings(case_namespace="recovery-test")
GROUP_ID = SETTINGS.group_id(CASE_ID)


class MemorySources:
    def __init__(self):
        self.sources = {}
        self.chunks = {}
        self.publications = []
        self.settle_active_source_job = AsyncMock(side_effect=self.settle)
        self.fail_v2_chunk = AsyncMock(side_effect=self.fail)
        self.update_source_assessment = AsyncMock(side_effect=self.assess)

    @asynccontextmanager
    async def case_transaction(self, *, group_id, case_id):
        assert (group_id, case_id) == (GROUP_ID, CASE_ID)
        yield

    async def require_fresh_request(self, group_id, kind, value):
        assert group_id == GROUP_ID

    def add(
        self, source_id="source", *, status="queued", states=("pending",), **fields
    ):
        self.chunks[source_id] = [
            {
                "id": f"{source_id}:{index}",
                "status": state,
                "text": "撰稿：陈青\n内容。",
                "claim_token": "old" if state != "pending" else None,
            }
            for index, state in enumerate(states)
        ]
        self.sources[source_id] = {
            "id": source_id,
            "case_id": CASE_ID,
            "kind": "note",
            "status": status,
            "title": "记录",
            "source_type": "note",
            "synthetic": False,
            "tier": 3,
            "tier_origin": "manual",
            "reference_time_ts": 1,
            "reference_time_origin": "manual",
            "created_at_ts": len(self.sources) + 1,
            "current_chunk": states.count("done"),
            "chunk_count": len(states),
            **fields,
        }
        return self.sources[source_id]

    async def get_case(self, *, group_id, case_id):
        assert (group_id, case_id) == (GROUP_ID, CASE_ID)
        return {"id": case_id, "template_version": "2.0.0", "timezone": "UTC"}

    async def list_cases_by_namespace(self, **kwargs):
        assert kwargs["namespace_prefix"] == f"{SETTINGS.namespace}__"
        return [await self.get_case(group_id=GROUP_ID, case_id=CASE_ID)]

    async def list_image_drafts(self, **_):
        return []

    async def pending_source_cleanup(self, _):
        return []

    async def list_sources(self, *, group_id):
        assert group_id == GROUP_ID
        return [dict(row) for row in self.sources.values()]

    async def list_chunks(self, *, group_id, source_id):
        assert group_id == GROUP_ID
        return [dict(row) for row in self.chunks[source_id]]

    async def get_source(self, *, group_id, source_id):
        assert group_id == GROUP_ID
        return dict(self.sources[source_id])

    async def update_source_progress(self, *, group_id, source_id, **fields):
        assert group_id == GROUP_ID
        self.sources[source_id].update(fields)
        return dict(self.sources[source_id])

    async def assess(self, *, group_id, source_id, **fields):
        assert group_id == GROUP_ID
        self.sources[source_id].update(fields)
        return dict(self.sources[source_id])

    async def settle(self, group_id, source_id, reason):
        assert group_id == GROUP_ID
        for row in self.chunks[source_id]:
            if row["status"] == "processing":
                row.update(status="error", error=reason)
        source = self.sources[source_id]
        completed = sum(row["status"] == "done" for row in self.chunks[source_id])
        source.update(
            status="partial" if completed else "failed",
            current_chunk=completed,
            error=reason,
        )
        return dict(source)

    async def fail(self, group_id, source_id, chunk_id, token, error, **_):
        chunk = next(row for row in self.chunks[source_id] if row["id"] == chunk_id)
        assert chunk["claim_token"] == token
        return None, await self.settle(group_id, source_id, error)

    async def resume_source_job(self, group_id, source_id, _):
        assert group_id == GROUP_ID
        source = self.sources[source_id]
        if source["status"] in ("partial", "failed"):
            source.update(status="queued", error=None)
            for row in self.chunks[source_id]:
                if row["status"] == "error":
                    row.update(status="pending", error=None)
        return dict(source)

    async def ingest(
        self, *, source_id, chunk_id, attempt_token, replace_attempt_token, **_
    ):
        chunk = next(row for row in self.chunks[source_id] if row["id"] == chunk_id)
        assert chunk["claim_token"] in (attempt_token, replace_attempt_token)
        assert chunk["status"] != "done"
        chunk.update(status="done", claim_token=attempt_token)
        source = self.sources[source_id]
        source["current_chunk"] += 1
        if source["current_chunk"] == source["chunk_count"]:
            source["status"] = "committed"
        self.publications.append(chunk_id)
        return {"version": len(self.publications)}


def source_registration_mock(persist):
    """Run file registration before passing the rows to the test's store callback."""

    async def register(*, group_id, source_props, chunks, persist_files):
        props = {**source_props, "normalized_text_path": persist_files()}
        return await persist(group_id=group_id, source_props=props, chunks=chunks)

    return AsyncMock(side_effect=register)


def read_image_data_uri(store: LocalFileStore, case_id: str, image_id: str) -> str:
    data, mime_type = store.read_image(case_id, image_id)
    return to_data_uri(data, mime_type)


async def drain_case(intake: IntakeService, case_id: str) -> None:
    await intake._workers.drain(case_id)
