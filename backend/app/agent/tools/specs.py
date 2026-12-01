"""Model-facing function parameters for the eight F6 tools."""

from dataclasses import replace
from typing import get_args

from pydantic.json_schema import JsonSchemaValue

from app.agent.schemas import AgentProposalKind
from app.agent.tools.base import ToolSpec
from app.v2_schemas import Modality, ReviewStatus, VerificationState

SEARCH_LIMIT = 20
GET_IDS_LIMIT = 10
RELATION_LIMIT = 40
EVIDENCE_LIMIT = 5
REVIEW_LIMIT = 40
REVIEW_DEFAULT_LIMIT = 20
VISIBILITY_TARGET_LIMIT = 20

_STRING: JsonSchemaValue = {"type": "string"}
_INTEGER: JsonSchemaValue = {"type": "integer"}
_BOOLEAN: JsonSchemaValue = {"type": "boolean"}
_VISIBLE_SCOPE = {
    "type": "boolean",
    "description": "Use false unless the analyst explicitly asks to include hidden objects in this turn.",
}
_NO_FILTER = "Use an empty array for no filter."
_CURSOR = {
    "type": "string",
    "description": "Use an empty string for the first page, then pass the returned cursor verbatim.",
}


def _object(**properties: JsonSchemaValue) -> JsonSchemaValue:
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties),
        "additionalProperties": False,
    }


def _enum(*values: str) -> JsonSchemaValue:
    return {"type": "string", "enum": list(values)}


def _array(items: JsonSchemaValue, description: str = _NO_FILTER) -> JsonSchemaValue:
    return {"type": "array", "items": items, "description": description}


def _limit(maximum: int, *, default: int | None = None) -> JsonSchemaValue:
    return {
        "type": "integer",
        "minimum": 1,
        "maximum": maximum,
        "default": default or maximum,
    }


CASE_OVERVIEW = ToolSpec(
    name="case_overview",
    description="Summarize case counts, review status, and the event-time span and milestones.",
    parameters=_object(include_hidden=_VISIBLE_SCOPE),
    kind="read",
)

SEARCH = ToolSpec(
    name="search",
    description="Find case objects by name, alias, tags, or statement, and search source text when requested.",
    parameters=_object(
        query=_STRING,
        kinds=_array(
            _enum("entity", "relation", "source", "text"),
            "Use an empty array to search entities, relations and sources. Include text to find source lines.",
        ),
        limit=_limit(SEARCH_LIMIT),
        include_hidden=_VISIBLE_SCOPE,
    ),
    kind="read",
)

GET = ToolSpec(
    name="get",
    description="Read details for a known set of case object IDs.",
    parameters=_object(
        ids=_array(
            _STRING, f"One to {GET_IDS_LIMIT} entity, relation, source or review IDs."
        ),
        include_hidden=_VISIBLE_SCOPE,
    ),
    kind="read",
)

LIST_RELATIONS = ToolSpec(
    name="list_relations",
    description="Filter, count, and page relations at a reference time or over an intersecting time window.",
    parameters=_object(
        entity_ids=_array(_STRING),
        other_entity_ids=_array(_STRING),
        source_ids=_array(_STRING),
        types=_array(_STRING),
        verification_states=_array(_enum(*get_args(VerificationState))),
        modalities=_array(_enum(*get_args(Modality))),
        has_open_review={"anyOf": [_BOOLEAN, _enum("any")]},
        at_ts={
            "anyOf": [_INTEGER, _enum("reference")],
            "description": "UTC epoch milliseconds or reference for the turn reference time. Use reference with a window.",
        },
        window={
            "anyOf": [_object(start=_INTEGER, end=_INTEGER), _enum("none")],
            "description": "Intersect a half-open range in UTC epoch milliseconds. Use none to query at a single time.",
        },
        include_history={"type": "boolean", "description": "Use true by default."},
        include_future={"type": "boolean", "description": "Use false by default."},
        order={**_enum("time", "strength"), "description": "Use time by default."},
        cursor=_CURSOR,
        limit=_limit(RELATION_LIMIT),
        include_hidden=_VISIBLE_SCOPE,
    ),
    kind="read",
)

READ_EVIDENCE = ToolSpec(
    name="read_evidence",
    description="Read deduplicated evidence excerpts for a relation, with attribution and original wording.",
    parameters=_object(
        relation_id=_STRING,
        limit=_limit(EVIDENCE_LIMIT),
        include_hidden=_VISIBLE_SCOPE,
    ),
    kind="read",
)

READ_SOURCE = ToolSpec(
    name="read_source",
    description="Read a page of original case source text and obtain a tag for the passage.",
    parameters=_object(
        source_id=_STRING,
        chunk_index={
            "anyOf": [{"type": "integer", "minimum": 0}, _enum("first")],
            "description": "Use first to start at the first chunk. Use the cursor for later pages.",
        },
        cursor=_CURSOR,
        include_hidden=_VISIBLE_SCOPE,
    ),
    kind="read",
)

LIST_REVIEWS = ToolSpec(
    name="list_reviews",
    description="List compact case reviews and their members, optionally for one relation.",
    parameters=_object(
        status={
            **_enum(*get_args(ReviewStatus)),
            "description": "Use open by default.",
        },
        relation_id={
            "type": "string",
            "description": "Use an empty string for all relations.",
        },
        limit=_limit(REVIEW_LIMIT, default=REVIEW_DEFAULT_LIMIT),
        include_hidden=_VISIBLE_SCOPE,
    ),
    kind="read",
)

FIND_PATH = ToolSpec(
    name="find_path",
    kind="read",
    description="Find the shortest undirected path (up to 6 hops) between two entities at a reference time, preferring stronger evidence at equal length.",
    parameters=_object(
        from_entity_id=_STRING,
        to_entity_id=_STRING,
        at_ts={
            "anyOf": [_INTEGER, _enum("reference")],
            "description": "UTC epoch milliseconds or reference for the turn reference time.",
        },
        include_history={"type": "boolean", "description": "Use true by default."},
        include_hypotheses={"type": "boolean", "description": "Use false by default."},
        include_refuted={"type": "boolean", "description": "Use false by default."},
        include_hidden=_VISIBLE_SCOPE,
    ),
)

_NOTE = {"type": "string", "description": "Use an empty string when there is no note."}
_TAGS = _array(_STRING, "Up to eight tags. Use an empty array for no tags.")
_TIME_EDIT = {
    "anyOf": [_INTEGER, _enum("unchanged", "clear")],
    "description": "UTC epoch milliseconds, unchanged to leave this field alone, or clear to remove its value.",
}
_MUTABLE_TARGET = _object(id=_STRING, hidden=_BOOLEAN)

# The loop checks the selected kind against its exact args schema after parsing the call.
ACT_ARGUMENT_SCHEMAS: dict[AgentProposalKind, JsonSchemaValue] = {
    "create_hypothesis": _object(
        from_entity=_STRING,
        to_entity=_STRING,
        relation_type=_STRING,
        predicate=_STRING,
        statement=_STRING,
        modality=_enum(*get_args(Modality)),
        valid_at_ts=_INTEGER,
        invalid_at_ts={
            "anyOf": [_INTEGER, _enum("open")],
            "description": "UTC epoch milliseconds or open for an interval without an end.",
        },
        tags=_TAGS,
    ),
    "set_visibility": _object(
        entities=_array(
            _MUTABLE_TARGET,
            f"Entity visibility changes. At most {VISIBILITY_TARGET_LIMIT} total targets.",
        ),
        relations=_array(
            _MUTABLE_TARGET,
            f"Relation visibility changes. At most {VISIBILITY_TARGET_LIMIT} total targets.",
        ),
    ),
    "set_tags": _object(relation_id=_STRING, tags=_TAGS),
    "resolve_review": {
        "anyOf": [
            _object(
                review_id=_STRING,
                action=_enum("adjudicate"),
                note=_NOTE,
                verification_states=_array(
                    _object(
                        relation_id=_STRING,
                        verification_state=_enum(*get_args(VerificationState)),
                    ),
                    "State assignments keyed by unique relation IDs.",
                ),
                invalid_at_ts_by_relation=_array(
                    _object(relation_id=_STRING, invalid_at_ts=_INTEGER),
                    "End times in UTC epoch milliseconds keyed by unique relation IDs. Use an empty array for no time edits.",
                ),
            ),
            _object(
                review_id=_STRING,
                action=_enum("approve"),
                note=_NOTE,
                approved_invalid_at_ts={
                    "anyOf": [_INTEGER, _enum("suggested")],
                    "description": "UTC epoch milliseconds or suggested to approve the review's proposed end.",
                },
            ),
            _object(
                review_id=_STRING,
                action=_enum("convert_to_conflict"),
                note=_NOTE,
                counterpart_relation_id={
                    "type": "string",
                    "description": "Use an empty string to keep the review's recorded counterpart.",
                },
            ),
            _object(review_id=_STRING, action=_enum("dismiss", "hold"), note=_NOTE),
        ],
    },
    "merge_entities": _object(
        canonical_id=_STRING,
        alias_ids=_array(
            _STRING, "One or more aliases to merge into the canonical entity."
        ),
        canonical_name={
            "type": "string",
            "description": "Use an empty string to keep the canonical name.",
        },
    ),
    "edit_relation_times": _object(
        relation_id=_STRING,
        valid_at_ts=_TIME_EDIT,
        invalid_at_ts=_TIME_EDIT,
    ),
    "set_verification": _object(
        relation_id=_STRING,
        verification_state={
            **_enum("verified", "refuted", "auto"),
            "description": "Use auto to restore automatic verification.",
        },
    ),
}

ACT = ToolSpec(
    name="act",
    description=(
        "Apply reversible non-adjudicating edits or propose an adjudicating edit for confirmation. "
        "Use only under the current analyst instruction, with the args for the selected kind."
    ),
    parameters=_object(
        kind=_enum(*ACT_ARGUMENT_SCHEMAS),
        args={"anyOf": list(ACT_ARGUMENT_SCHEMAS.values())},
        reason=_STRING,
    ),
    kind="write",
)

LOOKUP = ToolSpec(
    name="lookup",
    description="Resolve a write target only when the analyst explicitly requests an edit. This returns handles for act, never evidence.",
    parameters=_object(
        query=_STRING, kinds=_array(_enum("entity", "relation", "review"))
    ),
    kind="read",
)

READ_TOOL_SPECS = (
    CASE_OVERVIEW,
    SEARCH,
    GET,
    LIST_RELATIONS,
    READ_EVIDENCE,
    READ_SOURCE,
    LIST_REVIEWS,
    FIND_PATH,
)
ALL_TOOL_SPECS = (*READ_TOOL_SPECS, LOOKUP, ACT)


def tool_specs_for(
    writable: bool,
    *,
    small: bool = False,
    retrieval_candidate: bool = False,
    turn_text: str = "",
) -> tuple[ToolSpec, ...]:
    reads = READ_TOOL_SPECS
    if small:
        reads = (SEARCH, GET) if retrieval_candidate else ()
        if writable:
            reads = (*reads, LOOKUP)
    if not writable:
        return reads

    parts = turn_text.split(maxsplit=1)
    for kind, args in ACT_ARGUMENT_SCHEMAS.items():
        if parts and parts[0] == f"/{kind}":
            if len(parts) == 1:
                return reads
            act = replace(
                ACT, parameters=_object(kind=_enum(kind), args=args, reason=_STRING)
            )
            return (*reads, act)
    return (*reads, ACT)
