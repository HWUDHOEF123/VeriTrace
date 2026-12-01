"""Version-pinned source and graph reads shared by F6 tools."""

import asyncio
from collections.abc import Sequence
from dataclasses import dataclass

from pydantic import MISSING

from app.agent.tools.base import AgentReads, AgentSourceChunk
from app.api.access import auth_enabled
from app.api.v2_fixture import V2FixtureRepository
from app.api.v2_service import V2CaseService
from app.config import Settings
from app.errors import not_found, stale_version
from app.intake.text import chunk_text
from app.review.models import IndependentExcerpt
from app.review.projection import independent_chains
from app.snapshot.read_port import V2StoreSnapshotReadPort
from app.snapshot.v2_service import V2SnapshotService
from app.v2_schemas import EvidenceDetail, SnapshotV2


def build_agent_reads(
    *,
    settings: Settings,
    fixtures: V2FixtureRepository,
    cases: V2CaseService,
    snapshots: V2SnapshotService,
    read_port: V2StoreSnapshotReadPort,
) -> AgentReads:
    return _CaseReads(settings, fixtures, cases, snapshots, read_port)


@dataclass(frozen=True)
class _CaseReads:
    settings: Settings
    fixtures: V2FixtureRepository
    cases: V2CaseService
    snapshots: V2SnapshotService
    read_port: V2StoreSnapshotReadPort

    async def _authorize(self, case_id: str, group_id: str, owner_id: str) -> bool:
        require_owner = auth_enabled(self.settings)
        if group_id != self.settings.group_id(case_id) or (
            require_owner and not owner_id
        ):
            raise not_found()
        if self.fixtures.has_case(case_id):
            return True
        doc = await self.read_port.directory_store.get_case(
            group_id=group_id, case_id=case_id
        )
        if (
            doc is None
            or doc.get("namespace") != self.settings.namespace
            or doc.get("template") != "general"
            or doc.get("time_mode", "absolute") != "absolute"
            or (require_owner and doc.get("owner_id") != owner_id)
        ):
            raise not_found()
        return False

    async def get_snapshot(
        self, case_id: str, *, group_id: str, owner_id: str
    ) -> SnapshotV2:
        if await self._authorize(case_id, group_id, owner_id):
            snapshot = self.fixtures.get_snapshot(case_id).model_copy(deep=True)
            sources = {source.id: source for source in snapshot.sources}
            for relation in snapshot.relations:
                evidence = self.fixtures.get_relation_evidence(
                    case_id, relation.id, snapshot_version=snapshot.version
                ).evidences
                excerpts = []
                for ev in evidence:
                    if (
                        ev.located == "none"
                        or ev.synthetic
                        or ev.transcription_origin == "machine"
                        or ev.modality != relation.modality
                    ):
                        continue
                    lineage = ev.source_id
                    visited = set()
                    while lineage in sources and lineage not in visited:
                        visited.add(lineage)
                        previous = sources[lineage].replaces_source_id
                        if previous is MISSING:
                            break
                        lineage = previous
                    excerpts.append(
                        IndependentExcerpt(
                            id=ev.id,
                            source_id=ev.source_id,
                            origin_key=ev.origin_key,
                            source_tier=ev.reliability_tier,
                            modality=ev.modality,
                            lineage_id=lineage,
                        )
                    )
                members = {}
                independent_chains(excerpts, members=members)
                if members:
                    snapshot._evidence_chains[relation.id] = members
            return snapshot
        return await self.snapshots.get_snapshot(group_id, case_id)

    async def read_relations_evidence_batch(
        self,
        *,
        case_id: str,
        group_id: str,
        owner_id: str,
        relation_ids: Sequence[str],
        snapshot_version: int,
    ) -> dict[str, list[EvidenceDetail]]:
        if await self._authorize(case_id, group_id, owner_id):
            self.fixtures.get_snapshot(case_id, version=snapshot_version)
            return {
                relation_id: self.fixtures.get_relation_evidence(
                    case_id, relation_id, snapshot_version=snapshot_version
                ).evidences
                for relation_id in dict.fromkeys(relation_ids)
            }
        return await self.cases.read_relations_evidence_batch(
            group_id=group_id,
            case_id=case_id,
            relation_ids=relation_ids,
            snapshot_version=snapshot_version,
        )

    async def read_source_chunks(
        self,
        *,
        case_id: str,
        group_id: str,
        owner_id: str,
        source_id: str,
        snapshot_version: int,
        start_chunk_index: int = 0,
        limit: int = 1,
    ) -> list[AgentSourceChunk]:
        if await self._authorize(case_id, group_id, owner_id):
            chunks = await asyncio.to_thread(
                self.fixtures.read_source_chunks,
                case_id,
                source_id,
                snapshot_version=snapshot_version,
            )
            return [
                AgentSourceChunk(c.index, c.text, source_start=c.char_start)
                for c in chunks[start_chunk_index : start_chunk_index + limit]
            ]
        rows = await self.cases.read_committed_chunks(
            group_id=group_id,
            case_id=case_id,
            source_id=source_id,
            snapshot_version=snapshot_version,
            start_chunk_index=start_chunk_index,
            limit=limit,
            with_offsets=True,
        )
        if rows:
            return [
                AgentSourceChunk(index, text, source_start=offset)
                for index, offset, text in rows
            ]
        return await self._read_image_description(
            case_id, group_id, source_id, snapshot_version, start_chunk_index, limit
        )

    async def _read_image_description(
        self,
        case_id: str,
        group_id: str,
        source_id: str,
        version: int,
        start: int,
        limit: int,
    ) -> list[AgentSourceChunk]:
        directory = self.read_port.directory_store
        source = await directory.get_source(group_id=group_id, source_id=source_id)
        if (
            source is None
            or source.get("case_id") != case_id
            or source.get("kind") != "image"
            or source.get("status") not in {"committed", "partial"}
            or source.get("current_chunk")
            or source.get("deletion_pending")
            or source.get("deleted")
            or source.get("deleted_at_ts") is not None
            or not (draft_id := source.get("draft_id"))
        ):
            return []
        draft = await directory.get_image_draft(group_id=group_id, draft_id=draft_id)
        current, _, _ = await self.read_port.get_case_versions(group_id, case_id)
        if current != version:
            raise stale_version(reason="graph_version_changed", version=current)
        if draft is None or draft.get("confirmed_source_id") != source_id:
            return []
        descriptions = [
            image["description_zh"].strip()
            for image in draft["images"]
            if image.get("description_zh", "").strip()
        ]
        chunks = chunk_text("\n\n".join(descriptions))
        return [
            AgentSourceChunk(c.index, c.text, source_start=c.char_start)
            for c in chunks[start : start + limit]
        ]
