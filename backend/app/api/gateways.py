"""Case-scoped read interfaces shared by fixture and live routes [08, Rule 3A]."""

from asyncio import to_thread
from collections.abc import Iterable
from typing import Annotated, Protocol

from fastapi import Depends, Request
from starlette.datastructures import State

from app.api.access import request_owner_id
from app.api.decisions import filter_decisions
from app.api.v2_fixture import V2FixtureRepository
from app.errors import AppError, _snapshot_busy, not_found
from app.intake.text import Chunk, chunk_text
from app.v2_schemas import (
    CaseBrief,
    CaseInfoV2,
    CaseLayoutState,
    CaseSummary,
    DecisionRecordV2,
    ImageDraft,
    RelationEvidenceBatch,
    RelationEvidenceResponse,
    SnapshotV2,
    SourceContentChunk,
    SourceContentResponse,
    SourceImport,
    SourceV2,
)


def _source_chunks(chunks: Iterable[Chunk]) -> list[SourceContentChunk]:
    return [
        SourceContentChunk(
            index=chunk.index,
            char_start=chunk.char_start,
            char_end=chunk.char_end,
            text=chunk.text,
        )
        for chunk in chunks
    ]


def _assemble_source_text(chunks: list[SourceContentChunk]) -> str:
    parts: list[str] = []
    end = 0
    for chunk in chunks:
        gap = chunk.char_start - end
        if gap > 0:
            # shortcut: the chunker can omit boundary whitespace, use the normalized file when available.
            parts.append(" " if gap == 1 else "\n" * gap)
        parts.append(chunk.text[max(0, -gap) :])
        end = max(end, chunk.char_end)
    return "".join(parts)


class CaseReadGateway(Protocol):
    is_sample: bool

    async def get_case(self) -> CaseInfoV2: ...

    async def get_snapshot_entry(self) -> tuple[SnapshotV2, str]: ...

    async def get_graph_version(self) -> int: ...

    async def list_sources(self) -> list[SourceV2]: ...

    async def get_source_content(self, source_id: str) -> SourceContentResponse: ...

    async def get_brief(self) -> CaseBrief: ...

    async def list_decisions(
        self, filters: dict[str, str], *, include_layout: bool = True
    ) -> list[DecisionRecordV2]: ...

    async def get_relation_evidence(
        self, relation_id: str, *, snapshot_version: int | None
    ) -> RelationEvidenceResponse: ...

    async def get_relations_evidence(
        self, relation_ids: list[str]
    ) -> RelationEvidenceBatch: ...

    async def list_image_drafts(self) -> list[ImageDraft]: ...

    async def get_image_bytes(self, image_id: str) -> tuple[bytes, str]: ...

    async def get_layout(self) -> CaseLayoutState: ...

    async def list_source_imports(self) -> list[SourceImport]: ...

    async def get_source_import(self, import_id: str) -> SourceImport: ...


class FixtureGateway:
    is_sample = True

    def __init__(self, repo: V2FixtureRepository, case_id: str) -> None:
        self._repo = repo
        self._case_id = case_id

    async def get_case(self) -> CaseInfoV2:
        return self._repo.get_case(self._case_id)

    async def get_snapshot_entry(self) -> tuple[SnapshotV2, str]:
        return self._repo.get_snapshot_entry(self._case_id)

    async def get_graph_version(self) -> int:
        return self._repo.get_snapshot(self._case_id).version

    async def list_sources(self) -> list[SourceV2]:
        return self._repo.list_sources(self._case_id)

    async def get_source_content(self, source_id: str) -> SourceContentResponse:
        source = next(
            (item for item in await self.list_sources() if item.id == source_id), None
        )
        if source is None:
            raise not_found()
        chunks = _source_chunks(
            await to_thread(
                self._repo.read_source_chunks,
                self._case_id,
                source_id,
                snapshot_version=await self.get_graph_version(),
            )
        )
        return SourceContentResponse(
            source_id=source_id,
            title=source.title,
            kind=source.kind,
            text=_assemble_source_text(chunks),
            chunks=chunks,
        )

    async def get_brief(self) -> CaseBrief:
        return self._repo.get_brief(self._case_id)

    async def list_decisions(
        self, filters: dict[str, str], *, include_layout: bool = True
    ) -> list[DecisionRecordV2]:
        return filter_decisions(
            self._repo.list_decisions(self._case_id),
            filters,
            include_layout=include_layout,
        )

    async def get_relation_evidence(
        self, relation_id: str, *, snapshot_version: int | None
    ) -> RelationEvidenceResponse:
        return self._repo.get_relation_evidence(
            self._case_id, relation_id, snapshot_version=snapshot_version
        )

    async def get_relations_evidence(
        self, relation_ids: list[str]
    ) -> RelationEvidenceBatch:
        snapshot = self._repo.get_snapshot(self._case_id)
        return RelationEvidenceBatch(
            version=snapshot.version,
            relations=[
                self._repo.get_relation_evidence(
                    self._case_id, relation_id, snapshot_version=snapshot.version
                )
                for relation_id in dict.fromkeys(relation_ids)
            ],
        )

    async def list_image_drafts(self) -> list[ImageDraft]:
        return self._repo.list_image_drafts(self._case_id)

    async def get_image_bytes(self, image_id: str) -> tuple[bytes, str]:
        return await to_thread(self._repo.get_image_bytes, self._case_id, image_id)

    async def get_layout(self) -> CaseLayoutState:
        layout = self._repo.get_snapshot(self._case_id).layout
        return CaseLayoutState(**layout.model_dump(), undo_decision_id=None)

    async def list_source_imports(self) -> list[SourceImport]:
        return []

    async def get_source_import(self, import_id: str) -> SourceImport:
        raise not_found()


class LiveGateway:
    is_sample = False

    def __init__(self, state: State, case: CaseInfoV2) -> None:
        self._state = state
        self._case = case
        self._group_id = state.settings.group_id(case.id)

    async def get_case(self) -> CaseInfoV2:
        return self._case

    async def get_snapshot_entry(self) -> tuple[SnapshotV2, str]:
        return await self._state.snapshot_service.get_snapshot_entry(
            self._group_id, self._case.id
        )

    async def get_graph_version(self) -> int:
        version, _, _ = await self._state.read_port.get_case_versions(
            self._group_id, self._case.id
        )
        return version

    async def list_sources(self) -> list[SourceV2]:
        return await self._state.intake_service.list_sources(self._case.id)

    async def get_source_content(self, source_id: str) -> SourceContentResponse:
        case_id = self._case.id
        if self._case.deletion_pending:
            raise not_found()
        directory = self._state.directory
        async with self._state.case_locks[case_id]:
            source = await directory.store.get_source(
                group_id=self._group_id, source_id=source_id
            )
            if (
                source is None
                or source.get("case_id") != case_id
                or source.get("deletion_pending")
                or source.get("deleted")
                or source.get("deleted_at_ts") is not None
            ):
                raise not_found()
            rows = await directory.store.list_chunks(
                group_id=self._group_id, source_id=source_id
            )
            try:
                text = await to_thread(
                    directory.file_store.read_normalized_text, case_id, source_id
                )
            except (FileNotFoundError, UnicodeError):
                text = None
            except AppError as exc:
                if exc.code != "not_found":
                    raise
                text = None

            chunks = []
            end = 0
            for row in rows:
                if not (body := row.get("text")):
                    continue
                start = row.get("start")
                if start is None:
                    start = (
                        text.find(body, chunks[-1].char_start + 1 if chunks else 0)
                        if text
                        else -1
                    )
                    if start < 0:
                        start = end + bool(chunks)
                chunk_end = start + len(body)
                end = max(end, chunk_end)
                chunks.append(
                    SourceContentChunk(
                        index=row["chunk_index"],
                        char_start=start,
                        char_end=chunk_end,
                        text=body,
                    )
                )
            if text is None:
                text = _assemble_source_text(chunks)
                if (
                    not chunks
                    and source["kind"] == "image"
                    and (draft_id := source.get("draft_id"))
                ):
                    draft = await directory.store.get_image_draft(
                        group_id=self._group_id, draft_id=draft_id
                    )
                    if draft and draft.get("confirmed_source_id") == source_id:
                        # Match the historical image description chunks used by F6 citations.
                        text = "\n\n".join(
                            description.strip()
                            for image in draft["images"]
                            if (description := image.get("description_zh"))
                            and description.strip()
                        )
                        chunks = _source_chunks(chunk_text(text))
        return SourceContentResponse(
            source_id=source_id,
            title=source.get("display_title") or source["title"],
            kind=source["kind"],
            text=text,
            chunks=chunks,
        )

    async def get_brief(self) -> CaseBrief:
        return await self._state.directory.get_brief(self._case.id)

    async def list_decisions(
        self, filters: dict[str, str], *, include_layout: bool = True
    ) -> list[DecisionRecordV2]:
        return await self._state.decision_service.list(
            self._case,
            filters,
            limit=None if filters else 30,
            include_layout=include_layout,
        )

    async def get_relation_evidence(
        self, relation_id: str, *, snapshot_version: int | None
    ) -> RelationEvidenceResponse:
        for _ in range(3):
            try:
                return await self._state.case_service.read_relation_evidence(
                    group_id=self._group_id,
                    case_id=self._case.id,
                    relation_id=relation_id,
                    snapshot_version=snapshot_version,
                )
            except AppError as exc:
                if exc.code != "stale_version" or snapshot_version is not None:
                    raise
        raise _snapshot_busy()

    async def get_relations_evidence(
        self, relation_ids: list[str]
    ) -> RelationEvidenceBatch:
        for _ in range(3):
            try:
                version = await self.get_graph_version()
                evidence = await self._state.case_service.read_relations_evidence_batch(
                    group_id=self._group_id,
                    case_id=self._case.id,
                    relation_ids=relation_ids,
                    snapshot_version=version,
                )
                return RelationEvidenceBatch(
                    version=version,
                    relations=[
                        RelationEvidenceResponse(relation_id=key, evidences=details)
                        for key, details in evidence.items()
                    ],
                )
            except AppError as exc:
                if exc.code != "stale_version":
                    raise
        raise _snapshot_busy()

    async def list_image_drafts(self) -> list[ImageDraft]:
        return await self._state.intake_service.list_image_drafts(self._case.id)

    async def get_image_bytes(self, image_id: str) -> tuple[bytes, str]:
        return await self._state.intake_service.get_image_bytes(self._case.id, image_id)

    async def get_layout(self) -> CaseLayoutState:
        return await self._state.layout_service.get(self._case.id, self._group_id)

    async def list_source_imports(self) -> list[SourceImport]:
        return await self._state.import_service.list(self._case.id)

    async def get_source_import(self, import_id: str) -> SourceImport:
        return await self._state.import_service.get(self._case.id, import_id)


def case_reads(request: Request, case_id: str) -> CaseReadGateway:
    return request.state.case_reads


CaseReads = Annotated[CaseReadGateway, Depends(case_reads)]


async def list_visible_cases(request: Request) -> list[CaseSummary]:
    state = request.app.state
    samples = state.fixture_repo.list_case_summaries()
    if request.state.fixture_mode:
        return samples
    cases = await state.directory.list_cases(request_owner_id(request))
    sample_ids = {sample.id for sample in samples}
    return samples + [case for case in cases if case.id not in sample_ids]


async def read_bare_source(request: Request, source_id: str) -> SourceV2:
    state = request.app.state
    if request.state.fixture_mode:
        return state.fixture_repo.get_source(source_id)
    return await state.intake_service.get_source(request.state.resource_case, source_id)


async def read_bare_draft(request: Request, draft_id: str) -> ImageDraft:
    state = request.app.state
    if request.state.fixture_mode:
        return state.fixture_repo.get_image_draft(draft_id)
    return await state.intake_service.get_image_draft(
        request.state.resource_case, draft_id
    )
