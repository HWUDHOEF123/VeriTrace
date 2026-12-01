"""F6 wire contracts and persisted payloads [08]."""

from datetime import date
from typing import Annotated, Literal

from pydantic import MISSING, AfterValidator, Field, JsonValue, StringConstraints

from app.api.sse import format_sse_frame
from app.provider_metering import QuotaReason
from app.v2_schemas import ThinkingLevel, _WireModel

# Match the retired QA input limit without depending on its implementation.
MAX_AGENT_TEXT_CHARS = 4000
MAX_ANSWER_PREVIEW_CHARS = 80

AgentMode = Literal["read_only", "review", "auto_organize"]
AgentTimeScope = Literal["timeline", "full_case"]
AgentTurnOrigin = Literal["typed", "suggested"]
AgentNodeKind = Literal["user", "assistant", "step", "action", "proposal"]
AgentUserStatus = Literal["running", "done", "error", "canceled"]
AgentStepStatus = Literal["done", "error"]
AgentActionStatus = Literal["applied", "undone"]
AgentProposalStatus = Literal["pending", "applied", "dismissed", "stale", "undone"]
AgentNodeStatus = Literal[
    "running",
    "done",
    "error",
    "canceled",
    "pending",
    "applied",
    "dismissed",
    "stale",
    "undone",
]
AgentTurnErrorCode = Literal[
    "provider_truncated",
    "provider_error",
    "turn_timeout",
    "source_deleted",
    "canceled",
    QuotaReason,
]
AgentCitationFlag = Literal[
    "invalid", "refuted", "hypothesis", "unsourced", "synthetic", "changed", "deleted"
]
AgentReadToolName = Literal[
    "case_overview",
    "search",
    "get",
    "list_relations",
    "read_evidence",
    "read_source",
    "list_reviews",
    "find_path",
]
AgentToolName = AgentReadToolName | Literal["lookup", "act"]
AgentActionKind = Literal["create_hypothesis", "set_visibility", "set_tags"]
AgentProposalKind = (
    AgentActionKind
    | Literal[
        "resolve_review", "merge_entities", "edit_relation_times", "set_verification"
    ]
)

_QuestionText = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=MAX_AGENT_TEXT_CHARS
    ),
]
_NextSteps = Annotated[list[str], Field(max_length=3)]
_RelationTagName = Annotated[str, Field(pattern=r"^R[0-9]+$")]
_SourceTagName = Annotated[str, Field(pattern=r"^S[0-9]+$")]
_QuoteText = Annotated[str, Field(max_length=600)]
_JsonObject = dict[str, JsonValue]
_CutoffDate = Annotated[
    str,
    StringConstraints(pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"),
    AfterValidator(lambda value: date.fromisoformat(value).isoformat()),
    Field(json_schema_extra={"format": "date"}),
]


class AgentDetailHint(_WireModel):
    kind: str
    id: str


class AgentViewHint(_WireModel):
    selected_ids: list[str] = Field(max_length=20)
    as_of_ts: int = Field(ge=-(2**63), lt=2**63)
    window_start_ts: int | None | MISSING = Field(
        default=MISSING, ge=-(2**63), lt=2**63
    )
    open_detail: AgentDetailHint | None | MISSING = MISSING


class _TurnInput(_WireModel):
    text: _QuestionText
    view: AgentViewHint
    origin: AgentTurnOrigin
    time_scope: AgentTimeScope | MISSING = MISSING


class UserPayload(_TurnInput):
    mode: AgentMode = "review"
    evidence_cutoff_date: _CutoffDate | None | MISSING = MISSING


class AgentTurnRequest(_TurnInput):
    evidence_cutoff_date: JsonValue | MISSING = Field(
        default=MISSING, json_schema_extra={"deprecated": True}
    )
    parent_id: str | None
    thinking: ThinkingLevel | MISSING = MISSING
    expected_mode: AgentMode | MISSING = MISSING


class CreateAgentSessionRequest(_WireModel):
    title: str | MISSING = Field(default=MISSING, max_length=200)


class PatchAgentSessionRequest(CreateAgentSessionRequest):
    mode: AgentMode | MISSING = MISSING
    last_leaf_id: str | None | MISSING = MISSING


class AgentSessionSummary(_WireModel):
    mode: AgentMode = "review"
    id: str
    title: str
    updated_at_ts: int
    turn_count: int = Field(ge=0)


class AgentNodeSkeleton(_WireModel):
    id: str
    parent_id: str | None
    kind: AgentNodeKind
    status: AgentNodeStatus
    stop_code: QuotaReason | MISSING = MISSING
    question_text: str | MISSING = MISSING
    answer_preview: (
        Annotated[str, Field(max_length=MAX_ANSWER_PREVIEW_CHARS)] | MISSING
    ) = MISSING


class RelationTag(_WireModel):
    tag: _RelationTagName
    relation_id: str
    relation_version: int


class SourceTag(_WireModel):
    tag: _SourceTagName
    source_id: str
    evidence_id: str | MISSING = MISSING
    chunk_index: int | MISSING = MISSING
    char_range: tuple[int, int] | MISSING = MISSING
    read_version: int


IssuedTag = RelationTag | SourceTag


class AgentCitationItem(_WireModel):
    tag: str
    relation_id: str | MISSING = MISSING
    source_id: str | MISSING = MISSING
    chunk_index: int | MISSING = MISSING
    flags: list[AgentCitationFlag]


class AgentJudgment(_WireModel):
    index: int = Field(ge=0)
    text: str
    missing_citations: bool
    invalid_tags: list[str]


class AgentCitations(_WireModel):
    items: list[AgentCitationItem]
    judgments: list[AgentJudgment]


class AgentPreviewChange(_WireModel):
    label: str
    before: str
    after: str


class AgentPreview(_WireModel):
    title: str
    summary_zh: str
    changes: list[AgentPreviewChange]
    warnings: list[str]


class AssistantPayload(_WireModel):
    text: str
    citations: AgentCitations
    next_steps: _NextSteps
    model: str
    thinking: ThinkingLevel


class StepPayload(_WireModel):
    batch: int | MISSING = MISSING
    intent: str | MISSING = MISSING
    name: str
    args: _JsonObject
    summary_zh: str
    issued_tags: list[IssuedTag]


class _WritePayload(_WireModel):
    args: _JsonObject
    reason: str


class ActionPayload(_WritePayload):
    kind: AgentActionKind
    result: _JsonObject
    undo_available: bool


class ProposalPayload(_WritePayload):
    kind: AgentProposalKind
    preview: AgentPreview
    decision_id: str | MISSING = MISSING


class _PathNode(_WireModel):
    id: str
    created_at_ts: int


class AgentUserNode(_PathNode):
    kind: Literal["user"] = "user"
    payload: UserPayload


class AgentAssistantNode(_PathNode):
    kind: Literal["assistant"] = "assistant"
    payload: AssistantPayload


class AgentStepNode(_PathNode):
    kind: Literal["step"] = "step"
    payload: StepPayload


class AgentActionNode(_PathNode):
    kind: Literal["action"] = "action"
    payload: ActionPayload


class AgentProposalNode(_PathNode):
    kind: Literal["proposal"] = "proposal"
    payload: ProposalPayload


AgentPathNode = Annotated[
    AgentUserNode
    | AgentAssistantNode
    | AgentStepNode
    | AgentActionNode
    | AgentProposalNode,
    Field(discriminator="kind"),
]


class AgentSession(AgentSessionSummary):
    created_at_ts: int
    last_leaf_id: str | None
    prompt_version: str
    nodes: list[AgentNodeSkeleton]
    path: list[AgentPathNode]


class AgentSourceQuote(_WireModel):
    text: _QuoteText


class AgentSourceQuoteFullRange(_WireModel):
    text: str


class ConfirmProposalResponse(_WireModel):
    decision_id: str | None
    version: int


class ActAppliedResult(_WireModel):
    applied: Literal[True] = True
    status: Literal["applied"] = "applied"
    node_id: str
    summary_zh: str
    result: _JsonObject


class ActProposedResult(_WireModel):
    applied: Literal[False] = False
    status: Literal["proposed"] = "proposed"
    node_id: str


ActResult = Annotated[
    ActAppliedResult | ActProposedResult, Field(discriminator="status")
]


class AgentTurnData(_WireModel):
    user_node_id: str


class AgentTextData(_WireModel):
    text: str


class AgentStepData(_WireModel):
    batch: int | MISSING = MISSING
    intent: str | MISSING = MISSING
    node_id: str
    name: str
    summary_zh: str
    status: AgentStepStatus
    issued_tags: list[IssuedTag]


class AgentActionData(_WireModel):
    node_id: str
    kind: AgentActionKind
    summary_zh: str
    undo_available: bool


class AgentProposalData(_WireModel):
    node_id: str
    kind: AgentProposalKind
    preview: AgentPreview


class AgentDoneData(_WireModel):
    assistant_node_id: str
    next_steps: _NextSteps
    steps: int = Field(ge=0)
    elapsed_ms: int = Field(ge=0)


class AgentErrorData(_WireModel):
    code: AgentTurnErrorCode
    message: str


class AgentTurnEvent(_WireModel):
    event: Literal["turn"] = "turn"
    data: AgentTurnData


class AgentReasoningEvent(_WireModel):
    event: Literal["reasoning"] = "reasoning"
    data: AgentTextData


class AgentTokenEvent(_WireModel):
    event: Literal["token"] = "token"
    data: AgentTextData


class AgentStepEvent(_WireModel):
    event: Literal["step"] = "step"
    data: AgentStepData


class AgentActionEvent(_WireModel):
    event: Literal["action"] = "action"
    data: AgentActionData


class AgentProposalEvent(_WireModel):
    event: Literal["proposal"] = "proposal"
    data: AgentProposalData


class AgentCitationsEvent(_WireModel):
    event: Literal["citations"] = "citations"
    data: AgentCitations


class AgentDoneEvent(_WireModel):
    event: Literal["done"] = "done"
    data: AgentDoneData


class AgentErrorEvent(_WireModel):
    event: Literal["error"] = "error"
    data: AgentErrorData


AgentSSEEvent = Annotated[
    AgentTurnEvent
    | AgentReasoningEvent
    | AgentTokenEvent
    | AgentStepEvent
    | AgentActionEvent
    | AgentProposalEvent
    | AgentCitationsEvent
    | AgentDoneEvent
    | AgentErrorEvent,
    Field(discriminator="event"),
]


def encode_agent_event(frame: AgentSSEEvent) -> str:
    return format_sse_frame(event=frame.event, data=frame.data.model_dump_json())


# internal


class StepPayloadInternal(StepPayload):
    result_json: _JsonObject
    quotes: dict[_SourceTagName, _QuoteText]


class ActionPayloadInternal(_WritePayload):
    kind: AgentActionKind
    result: _JsonObject
    inverse: _JsonObject | None


class ProposalExpectedVersions(_WireModel):
    relations: dict[str, int]
    entities: dict[str, int]
    reviews: dict[str, int]


class ProposalPayloadInternal(ProposalPayload):
    expected_versions: ProposalExpectedVersions
    inverse: _JsonObject | MISSING = MISSING


class _StoredFields(_WireModel):
    id: str
    session_id: str
    turn_id: str
    parent_id: str | None
    seq: int = Field(ge=0)
    created_at_ts: int
    case_version: int
    source_ids: list[str]


class StoredUserNode(_StoredFields):
    kind: Literal["user"] = "user"
    status: AgentUserStatus
    stop_code: QuotaReason | MISSING = MISSING
    payload: UserPayload


class AssistantPayloadInternal(AssistantPayload):
    # Some legacy answers lack a body.
    text: str = ""


class StoredAssistantNode(_StoredFields):
    kind: Literal["assistant"] = "assistant"
    status: Literal["done"]
    payload: AssistantPayloadInternal


class StoredStepNode(_StoredFields):
    kind: Literal["step"] = "step"
    status: AgentStepStatus
    payload: StepPayloadInternal


class StoredActionNode(_StoredFields):
    kind: Literal["action"] = "action"
    status: AgentActionStatus
    payload: ActionPayloadInternal


class StoredProposalNode(_StoredFields):
    kind: Literal["proposal"] = "proposal"
    status: AgentProposalStatus
    payload: ProposalPayloadInternal


AgentStoredNode = Annotated[
    StoredUserNode
    | StoredAssistantNode
    | StoredStepNode
    | StoredActionNode
    | StoredProposalNode,
    Field(discriminator="kind"),
]
