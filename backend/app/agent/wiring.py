"""Wire F6 to the shared read and tool ports."""

import os
from functools import partial

from app.agent.loop import AgentLoop
from app.agent.reads import build_agent_reads
from app.agent.scripted import ScriptedAgentProvider
from app.agent.service import AgentService
from app.agent.tools.registry import build_tools
from app.agent.writes import AgentWrites
from app.store.agent_sessions import AgentSessionStore
from app.store.base import _now
from app.v2_store import V2Neo4jStore


def build_agent_service(settings, state, store, provider) -> AgentService:
    if settings.app_mode == "live" and settings.agent_provider == "scripted":
        if os.getenv("VERITRACE_TEST_MODE") != "1":
            raise ValueError("AGENT_PROVIDER=scripted is restricted to test mode")
        if settings.agent_script_path is None:
            raise ValueError("AGENT_SCRIPT_PATH is required for the scripted agent")
        provider = ScriptedAgentProvider.from_path(settings.agent_script_path)
    reads = build_agent_reads(
        settings=settings,
        fixtures=state.fixture_repo,
        cases=state.case_service,
        snapshots=state.snapshot_service,
        read_port=state.read_port,
    )
    sessions = (
        AgentSessionStore(store.driver) if isinstance(store, V2Neo4jStore) else store
    )
    writes = (
        AgentWrites(
            state.case_service,
            store,
            sessions,
            state.case_locks.__getitem__,
            state.event_bus.publish,
            _now,
        )
        if isinstance(store, V2Neo4jStore)
        else None
    )
    service = AgentService(
        AgentLoop(
            settings,
            provider,
            reads,
            sessions,
            partial(build_tools, retrieval_candidate=True)
            if settings.agent_retrieval_candidate
            else build_tools,
            write=writes,
            now=_now,
        ),
        writes=writes,
    )
    if isinstance(store, V2Neo4jStore):
        store.set_agent_source_deleted_hook(service.source_deleted)
    return service
