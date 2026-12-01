"""Assemble the F6 tools available for a turn."""

from collections.abc import Sequence

from app.agent.tools.act import ActTool
from app.agent.tools.base import Tool
from app.agent.tools.case_overview import CaseOverviewTool
from app.agent.tools.find_path import FindPathTool
from app.agent.tools.get import GetTool
from app.agent.tools.list_relations import ListRelationsTool
from app.agent.tools.list_reviews import ListReviewsTool
from app.agent.tools.lookup import LookupTool
from app.agent.tools.read_evidence import ReadEvidenceTool
from app.agent.tools.read_source import ReadSourceTool
from app.agent.tools.search import SearchTool


def build_tools(
    *, writable: bool, small: bool = False, retrieval_candidate: bool = False
) -> list[Tool]:
    """Build tools in tool_specs_for(writable) order."""
    if small:
        tools: list[Tool] = (
            [SearchTool(retrieval_candidate=True), GetTool()]
            if retrieval_candidate
            else []
        )
        if writable:
            tools.extend((LookupTool(), ActTool()))
        return tools
    tools = [
        CaseOverviewTool(),
        SearchTool(retrieval_candidate=True) if retrieval_candidate else SearchTool(),
        GetTool(),
        ListRelationsTool(),
        ReadEvidenceTool(),
        ReadSourceTool(),
        ListReviewsTool(),
        FindPathTool(),
    ]
    if writable:
        tools.append(ActTool())
    return tools


def tool_by_name(tools: Sequence[Tool], name: str) -> Tool | None:
    return next((tool for tool in tools if tool.spec.name == name), None)
