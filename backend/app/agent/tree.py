"""F6 session path and persistence helpers."""

from dataclasses import dataclass
from typing import Any

from pydantic import MISSING, TypeAdapter

from app.agent.schemas import (
    MAX_ANSWER_PREVIEW_CHARS,
    AgentSession,
    AgentStoredNode,
    AgentTurnErrorCode,
    StoredUserNode,
)
from app.errors import AppError, not_found

REDACTED = "（信源已删除）"
STORED_NODE = TypeAdapter(AgentStoredNode)


@dataclass(frozen=True)
class AgentScope:
    case_id: str
    group_id: str
    owner_id: str
    is_sample: bool


class TurnStopped(Exception):
    def __init__(self, code: AgentTurnErrorCode) -> None:
        self.code = code
        super().__init__(code)


def invalid_state(reason: str, message: str) -> AppError:
    return AppError(409, "invalid_state", message, details={"reason": reason})


def branch_path(
    nodes: list[AgentStoredNode], leaf: str | None
) -> list[AgentStoredNode]:
    by_id = {node.id: node for node in nodes}
    path = []
    while leaf is not None:
        node = by_id.get(leaf)
        if node is None:
            raise not_found("Agent node not found")
        path.append(node)
        leaf = node.parent_id
    return path[::-1]


def completed_parent(
    nodes: list[AgentStoredNode], parent: str | None
) -> list[AgentStoredNode]:
    path = branch_path(nodes, parent)
    if path and path[-1].kind != "assistant":
        raise invalid_state("invalid_parent", "Parent must be a completed answer")
    return path


def project_session(
    session: dict[str, Any], nodes: list[AgentStoredNode], leaf: str | None
) -> AgentSession:
    skeleton = []
    for node in nodes:
        entry = node.model_dump(include={"id", "kind", "status", "parent_id"})
        if isinstance(node, StoredUserNode):
            entry["question_text"] = node.payload.text
            if node.status == "error" and node.stop_code is not MISSING:
                entry["stop_code"] = node.stop_code
        elif node.kind == "assistant":
            preview = " ".join(node.payload.text.split())[:MAX_ANSWER_PREVIEW_CHARS]
            if preview:
                entry["answer_preview"] = preview
        skeleton.append(entry)
    path = []
    for node in branch_path(nodes, leaf):
        payload = node.payload.model_dump(
            exclude={"result_json", "quotes", "inverse", "expected_versions"}
        )
        if node.kind == "action":
            payload["undo_available"] = (
                node.status == "applied" and node.payload.inverse is not None
            )
        path.append(
            node.model_dump(include={"id", "kind", "created_at_ts"})
            | {"payload": payload}
        )
    return AgentSession.model_validate(
        session
        | {
            "nodes": skeleton,
            "path": path,
            "turn_count": sum(node.kind == "user" for node in nodes),
        }
    )
