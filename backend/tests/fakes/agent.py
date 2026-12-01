"""ASGI F6 doubles, independent of A2 tools and Neo4j."""

import json
from pathlib import Path

from pydantic import MISSING

from app.agent.prompt import agent_prompt_version
from app.agent.schemas import AgentSessionSummary, AgentTurnRequest
from app.agent.tree import AgentScope, completed_parent, invalid_state
from app.errors import not_found

GOLDEN = json.loads(
    (
        Path(__file__).resolve().parents[3]
        / "fixtures/contracts/agent-turn-golden.json"
    ).read_text(encoding="utf-8")
)
TURN_BODY = {
    "text": "有哪些依据？",
    "parent_id": None,
    "view": {"selected_ids": [], "as_of_ts": 1000},
    "origin": "typed",
}


class MemoryAgentStore:
    def __init__(self, version=7):
        self.version = version
        self.sessions = {}
        self.nodes = {}
        self.sources = {}

    def _key(self, scope: AgentScope, session_id: str):
        key = scope.group_id, session_id
        if key not in self.sessions or self.sessions[key]["owner_id"] != scope.owner_id:
            raise not_found("Agent session not found")
        return key

    async def agent_list_sessions(self, scope):
        return [
            AgentSessionSummary(
                id=data["id"],
                title=data["title"],
                mode=data["mode"],
                updated_at_ts=data["updated_at_ts"],
                turn_count=sum(node.kind == "user" for node in self.nodes[key]),
            )
            for key, data in self.sessions.items()
            if key[0] == scope.group_id and data["owner_id"] == scope.owner_id
        ]

    async def agent_create_session(self, scope, sid, now, title):
        key = scope.group_id, sid
        self.sessions[key] = {
            "id": sid,
            "mode": "read_only" if scope.is_sample else "review",
            "title": title,
            "created_at_ts": now,
            "updated_at_ts": now,
            "last_leaf_id": None,
            "prompt_version": agent_prompt_version,
            "owner_id": scope.owner_id,
        }
        self.nodes[key] = []
        self.sources[key] = {}
        return {k: v for k, v in self.sessions[key].items() if k != "owner_id"}

    async def agent_session_tree(self, scope, sid):
        key = self._key(scope, sid)
        info = {k: v for k, v in self.sessions[key].items() if k != "owner_id"}
        return info, list(self.nodes[key]), self.sources[key].copy()

    async def agent_patch_session(self, scope, sid, fields, now):
        key = self._key(scope, sid)
        if "last_leaf_id" in fields:
            completed_parent(self.nodes[key], fields["last_leaf_id"])
        self.sessions[key].update(fields, updated_at_ts=now)

    async def agent_delete_session(self, scope, sid):
        key = self._key(scope, sid)
        del self.sessions[key], self.nodes[key], self.sources[key]

    async def agent_quote_step(self, scope, node_id, tag):
        for key, items in self.nodes.items():
            if (
                key[0] == scope.group_id
                and self.sessions[key]["owner_id"] == scope.owner_id
            ):
                for node in items:
                    if (
                        node.id == node_id
                        and node.kind == "step"
                        and tag in node.payload.quotes
                    ):
                        return node.payload.model_dump(mode="json"), node.source_ids
        raise not_found("Agent quote not found")

    async def agent_begin_turn(
        self, scope, node, sample_version, lease_until, expected_mode=MISSING
    ):
        key = self._key(scope, node.session_id)
        mode = "read_only" if scope.is_sample else self.sessions[key]["mode"]
        if expected_mode is not MISSING and expected_mode != mode:
            raise invalid_state("session_mode_changed", "The session mode changed")
        completed_parent(self.nodes[key], node.parent_id)
        node.payload.mode = mode
        node = node.model_copy(
            update={"case_version": sample_version if scope.is_sample else self.version}
        )
        if not self.sessions[key]["title"] and not self.nodes[key]:
            self.sessions[key]["title"] = node.payload.text[:24]
        self.sessions[key]["updated_at_ts"] = node.created_at_ts
        self.nodes[key].append(node)
        return node, 0

    async def agent_check_sources(self, scope, initial, source_ids):
        pass

    async def agent_append_node(
        self, scope, node, initial, source_ids, context_sources
    ):
        key = self._key(scope, node.session_id)
        self.nodes[key].append(node)
        if node.kind == "assistant":
            self._finish(self.nodes[key], node.turn_id, "done")
            self.sessions[key].update(
                last_leaf_id=node.id, updated_at_ts=node.created_at_ts
            )
            self.sources[key][node.id] = set(node.source_ids) | context_sources

    async def agent_fail_turn(self, scope, user, *, canceled, stop_code=None):
        self._finish(
            self.nodes[self._key(scope, user.session_id)],
            user.id,
            "canceled" if canceled else "error",
            stop_code=stop_code,
        )

    @staticmethod
    def _finish(nodes, turn_id, status, *, stop_code=None):
        for idx, node in enumerate(nodes):
            if node.id == turn_id:
                nodes[idx] = node.model_copy(
                    update={"status": status, "stop_code": stop_code or MISSING}
                )


def frames(text):
    result = []
    for block in text.strip().split("\n\n"):
        if block.startswith("event: "):
            event, data = block.split("\n", 1)
            result.append(
                {
                    "event": event.removeprefix("event: "),
                    "data": json.loads(data.removeprefix("data: ")),
                }
            )
    return result


def turn_request(**fields):
    return AgentTurnRequest.model_validate(TURN_BODY | fields)
