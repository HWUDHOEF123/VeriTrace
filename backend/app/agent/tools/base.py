"""Ports shared by the F6 loop and tool implementations."""

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol

from pydantic import Field, JsonValue
from pydantic.json_schema import JsonSchemaValue

from app.agent.schemas import (
    AgentToolName,
    AgentTurnOrigin,
    IssuedTag,
    SourceTag,
    _QuoteText,
    _SourceTagName,
)
from app.v2_schemas import EvidenceDetail, SnapshotV2, _WireModel


@dataclass(frozen=True)
class ToolSpec:
    name: AgentToolName
    description: str
    parameters: JsonSchemaValue
    kind: Literal["read", "write"]


class ToolResult(_WireModel):
    summary_zh: str
    payload: dict[str, JsonValue]
    issued_tags: list[IssuedTag]
    quotes: dict[_SourceTagName, _QuoteText]
    source_ids: list[str]
    version: int
    excluded_hidden_count: int = Field(ge=0)


class ToolError(_WireModel):
    code: str
    message: str
    summary_zh: str


class TagLedger(Protocol):
    """Allocate stable, session-wide tag numbers and reuse identical bindings."""

    def issue_relation(self, relation_id: str, version: int) -> str: ...

    def issue_source(
        self,
        source_id: str,
        *,
        evidence_id: str | None = None,
        chunk_index: int | None = None,
        char_range: tuple[int, int] | None = None,
        version: int,
        quote: str = "",
        full_chunk: bool = False,
    ) -> str: ...

    def source_bindings(
        self, version: int
    ) -> Sequence[tuple[SourceTag, str, bool]]: ...


@dataclass(frozen=True)
class AgentSourceChunk:
    chunk_index: int
    text: str
    char_start: int = 0
    full_chunk: bool = True
    source_start: int | None = field(default=None, compare=False)

    @property
    def char_end(self) -> int:
        return self.char_start + len(self.text)


class AgentReads(Protocol):
    """Scope every read to the same case and account, including official samples."""

    async def get_snapshot(
        self, case_id: str, *, group_id: str, owner_id: str
    ) -> SnapshotV2:
        """Latest snapshot (pinned for a read batch), with case timezone and hidden flags."""
        ...

    async def read_relations_evidence_batch(
        self,
        *,
        case_id: str,
        group_id: str,
        owner_id: str,
        relation_ids: Sequence[str],
        snapshot_version: int,
    ) -> dict[str, list[EvidenceDetail]]: ...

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
        """Page by committed chunk index; a scoped chunk can contain several passages."""
        ...


@dataclass(frozen=True)
class ToolContext:
    case_id: str
    group_id: str
    owner_id: str
    writable: bool
    turn_origin: AgentTurnOrigin
    reference_ts: int
    timezone: str
    ledger: TagLedger
    reads: AgentReads


class Tool(Protocol):
    spec: ToolSpec

    async def run(
        self, ctx: ToolContext, args: dict[str, JsonValue]
    ) -> ToolResult | ToolError: ...
