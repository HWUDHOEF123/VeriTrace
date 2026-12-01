/** F6 agent HTTP and SSE contract [08]. */
import type { QuotaExhaustionReason, ThinkingLevel } from './types';

export type AgentMode = 'read_only' | 'review' | 'auto_organize';
export type AgentTimeScope = 'timeline' | 'full_case';
export type AgentTurnOrigin = 'typed' | 'suggested';
export type AgentNodeKind = 'user' | 'assistant' | 'step' | 'action' | 'proposal';
export type AgentUserStatus = 'running' | 'done' | 'error' | 'canceled';
export type AgentToolName = 'case_overview' | 'search' | 'get' | 'list_relations' | 'read_evidence'
  | 'read_source' | 'list_reviews' | 'find_path' | 'lookup' | 'act';
export type AgentStepStatus = 'done' | 'error';
export type AgentActionStatus = 'applied' | 'undone';
export type AgentProposalStatus = 'pending' | 'applied' | 'dismissed' | 'stale' | 'undone';
export type AgentNodeStatus = AgentUserStatus | AgentStepStatus | AgentActionStatus | AgentProposalStatus;
export type AgentActionKind = 'create_hypothesis' | 'set_visibility' | 'set_tags';
export type AgentProposalKind = AgentActionKind | 'resolve_review' | 'merge_entities' | 'edit_relation_times' | 'set_verification';
export type AgentTurnErrorCode = 'provider_truncated' | 'provider_error' | 'turn_timeout' | 'source_deleted' | 'canceled'
  | QuotaExhaustionReason;
export type AgentCitationFlag = 'invalid' | 'refuted' | 'hypothesis' | 'unsourced' | 'synthetic' | 'changed' | 'deleted';

type JsonValue = null | boolean | number | string | JsonObject | JsonValue[];
type JsonObject = { [key: string]: JsonValue };

export type AgentDetailHint = { kind: string; id: string };

export type AgentViewHint = {
  selected_ids: string[];
  as_of_ts: number;
  window_start_ts?: number | null;
  open_detail?: AgentDetailHint | null;
};

type TurnInput = {
  time_scope?: AgentTimeScope;
  text: string;
  view: AgentViewHint;
  origin: AgentTurnOrigin;
};

export type UserPayload = TurnInput & { mode?: AgentMode; evidence_cutoff_date?: string | null };

export type AgentTurnRequest = TurnInput & {
  /** @deprecated Omit this field. New turns use time_scope. */
  evidence_cutoff_date?: never;
  parent_id: string | null;
  thinking?: ThinkingLevel;
  expected_mode?: AgentMode;
};

export type CreateAgentSessionRequest = { title?: string };
export type PatchAgentSessionRequest = CreateAgentSessionRequest & { last_leaf_id?: string | null; mode?: AgentMode };

export type AgentSessionSummary = {
  mode: AgentMode;
  id: string;
  title: string;
  updated_at_ts: number;
  turn_count: number;
};

export type AgentNodeSkeleton = {
  id: string;
  parent_id: string | null;
  kind: AgentNodeKind;
  status: AgentNodeStatus;
  stop_code?: QuotaExhaustionReason;
  question_text?: string;
  answer_preview?: string;
};

export type RelationTag = {
  tag: string;
  relation_id: string;
  relation_version: number;
};

export type SourceTag = {
  tag: string;
  source_id: string;
  evidence_id?: string;
  chunk_index?: number;
  char_range?: [number, number];
  read_version: number;
};

export type IssuedTag = RelationTag | SourceTag;

export type AgentCitationItem = {
  tag: string;
  relation_id?: string;
  source_id?: string;
  chunk_index?: number;
  flags: AgentCitationFlag[];
};

export type AgentJudgment = {
  index: number;
  text: string;
  missing_citations: boolean;
  invalid_tags: string[];
};

export type AgentCitations = {
  items: AgentCitationItem[];
  judgments: AgentJudgment[];
};

export type AgentPreviewChange = { label: string; before: string; after: string };

export type AgentPreview = {
  title: string;
  summary_zh: string;
  changes: AgentPreviewChange[];
  warnings: string[];
};

export type AssistantPayload = {
  text: string;
  citations: AgentCitations;
  next_steps: string[];
  model: string;
  thinking: ThinkingLevel;
};

export type StepPayload = {
  batch?: number;
  intent?: string;
  name: string;
  args: JsonObject;
  summary_zh: string;
  issued_tags: IssuedTag[];
};

type WritePayload = {
  args: JsonObject;
  reason: string;
};

export type ActionPayload = WritePayload & {
  kind: AgentActionKind;
  result: JsonObject;
  undo_available: boolean;
};

export type ProposalPayload = WritePayload & {
  kind: AgentProposalKind;
  preview: AgentPreview;
  decision_id?: string;
};

export type AgentUserNode = { id: string; created_at_ts: number; kind: 'user'; payload: UserPayload };
export type AgentAssistantNode = { id: string; created_at_ts: number; kind: 'assistant'; payload: AssistantPayload };
export type AgentStepNode = { id: string; created_at_ts: number; kind: 'step'; payload: StepPayload };
export type AgentActionNode = { id: string; created_at_ts: number; kind: 'action'; payload: ActionPayload };
export type AgentProposalNode = { id: string; created_at_ts: number; kind: 'proposal'; payload: ProposalPayload };

export type AgentPathNode =
  | AgentUserNode
  | AgentAssistantNode
  | AgentStepNode
  | AgentActionNode
  | AgentProposalNode;

export type AgentSession = AgentSessionSummary & {
  created_at_ts: number;
  last_leaf_id: string | null;
  prompt_version: string;
  nodes: AgentNodeSkeleton[];
  path: AgentPathNode[];
};

export type AgentSourceQuote = { text: string };
export type ConfirmProposalResponse = { decision_id: string | null; version: number };

export type ActAppliedResult = {
  applied: true;
  status: 'applied';
  node_id: string;
  summary_zh: string;
  result: JsonObject;
};
export type ActProposedResult = { applied: false; status: 'proposed'; node_id: string };
export type ActResult = ActAppliedResult | ActProposedResult;

export type AgentTurnEvent = { event: 'turn'; data: { user_node_id: string } };
export type AgentReasoningEvent = { event: 'reasoning'; data: { text: string } };
export type AgentTokenEvent = { event: 'token'; data: { text: string } };
export type AgentStepEvent = {
  event: 'step';
  data: {
    batch?: number;
    intent?: string;
    node_id: string;
    name: string;
    summary_zh: string;
    status: AgentStepStatus;
    issued_tags: IssuedTag[];
  };
};
export type AgentActionEvent = {
  event: 'action';
  data: { node_id: string; kind: AgentActionKind; summary_zh: string; undo_available: boolean };
};
export type AgentProposalEvent = {
  event: 'proposal';
  data: { node_id: string; kind: AgentProposalKind; preview: AgentPreview };
};
export type AgentCitationsEvent = { event: 'citations'; data: AgentCitations };
export type AgentDoneEvent = {
  event: 'done';
  data: { assistant_node_id: string; next_steps: string[]; steps: number; elapsed_ms: number };
};
export type AgentErrorEvent = { event: 'error'; data: { code: AgentTurnErrorCode; message: string } };

export type AgentSSEEvent =
  | AgentTurnEvent
  | AgentReasoningEvent
  | AgentTokenEvent
  | AgentStepEvent
  | AgentActionEvent
  | AgentProposalEvent
  | AgentCitationsEvent
  | AgentDoneEvent
  | AgentErrorEvent;
