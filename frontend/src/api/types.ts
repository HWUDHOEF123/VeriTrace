/**
 * VeriTrace v2.1 wire types. Keep these in sync with backend/app/v2_schemas.py,
 * backend/app/api/v2_routes.py and docs/requirements/08-data-contract-api.md.
 * All timestamps are UTC epoch milliseconds (*_ts).
 */
export type { DecisionResult, PatchRelationTimesRequest } from './time-edits';

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';
export type EntityType = 'Person' | 'Organization' | 'Location' | 'Object' | 'Event' | 'Concept';
export type VerificationState = 'unverified' | 'verified' | 'refuted';
export type OriginKind = 'auto' | 'manual';
export type RelationOrigin = 'extracted' | 'manual';
export type Modality = 'stated' | 'suspected' | 'planned' | 'denied';
export type Confidence = 'high' | 'medium' | 'low';
export type TemporalStatus = 'future' | 'active' | 'expired'; // derived in the frontend
export type ReviewKind = 'conflict' | 'timeline_proposal';
export type ReviewStatus = 'open' | 'resolved' | 'dismissed';
export type ReliabilityTier = 1 | 2 | 3;
export type SourceRecordKind = 'source_excerpt' | 'analyst_record';

export type ThinkingSettings = {
  extraction: ThinkingLevel;
  classification: ThinkingLevel;
  qa_default: ThinkingLevel;
};

export type CaseInfo = {
  id: string;
  name: string;
  template: 'general';
  template_version: string;
  timezone: string;
  settings: { thinking: ThinkingSettings; known_aliases: string[][] };
  read_only: boolean;
  is_sample: boolean;
  deletion_pending: boolean;
};

export type CaseSummary = CaseInfo & {
  source_count: number;
  open_review_count: number;
  updated_at_ts: number | null;
};

export interface TimelineMilestone {
  ts: number;
  kind: 'peak' | 't1' | 'conflict' | 'timeline_proposal';
  count: number;
  relation_count: number;
  relation_ids: string[];
  source_ids: string[];
}

export interface TimelineSummary {
  min_ts: number | null;
  max_ts: number | null;
  milestones: TimelineMilestone[];
}

export type Snapshot = {
  schema_version: '2.1';
  case: CaseInfo;
  version: number;
  entities: Entity[];
  relations: Relation[];
  reviews: ReviewItem[];
  sources: Source[];
  layout: LayoutState;
  timeline?: TimelineSummary;
};

export type MergedMemberRef = {
  id: string; name: string; type: EntityType; merge_id: string;
};

export type Entity = {
  id: string;
  name: string;
  display_name: string | null;
  type: EntityType;
  subtype?: string;
  unclassified: boolean;
  aliases: string[];
  merged_ids: string[];
  merged_members: MergedMemberRef[];
  summary: string;
  first_seen_ts: number;
  first_seen_override_ts: number | null;
  origin: 'graphiti' | 'manual' | 'manual_linked';
  manual_notes: string | null;
  manual_created_at_ts: number | null;
  manual_metadata: { name: string; type: EntityType; aliases: string[]; notes: string | null } | null;
  hidden: boolean;
};

export type DerivedFromRef = { kind: 'relation' | 'source'; id: string };

export type Relation = {
  id: string;
  from_entity: string;
  to_entity: string;
  raw_from_entity: string;
  raw_to_entity: string;
  relation_type: string;
  predicate: string;
  statement: string | null;
  modality: Modality;
  asserted_by: string | null;
  tags: string[];
  valid_at_ts: number | null;
  valid_at_inferred: boolean;
  display_valid_at_ts: number;
  invalid_at_ts: number | null;
  verification_state: VerificationState;
  verification_origin: OriginKind;
  confidence: Confidence | null;
  confidence_origin: OriginKind;
  origin: RelationOrigin;
  evidence_deleted: boolean;
  evidence_count: number;
  has_synthetic_evidence: boolean;
  independent_origin_count: number;
  best_source_tier: ReliabilityTier | null;
  evidences: EvidenceSummary[];
  analyst_record: AnalystRecord | null;
  is_unsourced_hypothesis: boolean;
  derived_from: DerivedFromRef[];
  possible_duplicate_of: string[];
  open_review_ids: string[];
  has_open_conflict: boolean;
  has_open_timeline_proposal: boolean;
  hidden: boolean;
  version: number;
};

export type ReviewItem = {
  id: string;
  kind: ReviewKind;
  status: ReviewStatus;
  reason: string;
  resolution_note: string | null;
  created_at_ts: number;
  updated_at_ts: number;
  resolved_at_ts: number | null;
  version: number;
  conflict_relation_ids: string[];
  target_relation_id: string | null;
  trigger_relation_id: string | null;
  trigger_evidence_id: string | null;
  proposed_invalid_at_ts: number | null;
  suggested_winner_id: string | null;
  stale: boolean;
  stale_reason: string | null;
};

export type SourceStatus =
  | 'queued' | 'extracting' | 'committed' | 'partial' | 'failed';

export type SourceWarning = { reason: string; pages?: number[] };

export type SourceStage =
  | 'queued' | 'assessing_metadata' | 'extracting_graph'
  | 'embedding' | 'matching_conflicts' | 'publishing';

export type ReferenceTimeOrigin = 'pending' | 'manual' | 'automatic' | 'fallback';

export type Source = {
  id: string;
  kind: 'document' | 'image' | 'note';
  title: string;
  source_type: string;
  readonly reliability_tier: ReliabilityTier;
  tier_origin?: 'pending' | 'manual' | 'automatic' | 'fallback';
  tier_reason?: string;
  speaker?: string;
  synthetic: boolean;
  reference_time_ts: number;
  reference_time_origin?: ReferenceTimeOrigin;
  reference_time_reason?: string;
  url?: string;
  notes?: string;
  status: SourceStatus;
  stage: SourceStage | null;
  current_chunk: number;
  chunk_count: number;
  error?: string;
  warnings?: SourceWarning[];
  replaces_source_id?: string;
  image_ids?: string[];
};

export type Tier = ReliabilityTier;
export type TierOrigin = NonNullable<Source['tier_origin']>;
export type SourceKind = Source['kind'];

export type SourceContentChunk = {
  index: number;
  char_start: number;
  char_end: number;
  text: string;
};

export type SourceContentResponse = {
  source_id: string;
  title: string;
  kind: SourceKind;
  text: string;
  chunks: SourceContentChunk[];
};

export type WorkbenchStyle = 'temporal_graph' | 'document_canvas' | 'investigation_board';

export type ErrorCode =
  | 'unauthorized'
  | 'not_found'
  | 'duplicate_source'
  | 'stale_version'
  | 'invalid_state'
  | 'internal_error'
  | 'not_undoable'
  | 'fixture_read_only'
  | 'snapshot_busy'
  // Synthesized by the client only.
  | 'network_error'
  | 'unknown';

export interface AuthUser {
  id: string;
  username: string;
}

export interface AuthSession {
  user: AuthUser | null;
}

export interface AuthQuota {
  unlimited: boolean;
  deepseek_remaining: number | null;
  embedding_remaining: number | null;
}

export type QuotaExhaustionReason = 'deepseek_quota_exhausted' | 'embedding_quota_exhausted';

export interface RedeemQuotaRequest {
  invite_code: string;
}

export interface Credentials {
  username: string;
  password: string;
}

export interface RegisterRequest extends Credentials {
  invite_code?: string | null;
}

export interface ChangePasswordRequest {
  current_password: string;
  new_password: string;
}

export interface RenameCaseRequest {
  name: string;
}

export interface LayoutPosition {
  x: number;
  y: number;
}

export interface LayoutState {
  version: number;
  positions: Record<string, LayoutPosition>;
}

export interface CaseLayoutState extends LayoutState {
  undo_decision_id: string | null;
}

export type LayoutOperation = 'anchor' | 'move' | 'align' | 'distribute' | 'relayout';

export interface ManualEntityInput {
  name: string;
  type: EntityType;
  aliases?: string[];
  notes?: string | null;
}

export function getEntityDisplayName(
  entity: Pick<Entity, 'name' | 'display_name'>,
): string {
  return entity.display_name?.trim() || entity.name;
}

export type SnapshotResult =
  | { notModified: false; snapshot: Snapshot; etag: string | null }
  | { notModified: true; etag: string | null };

export interface ChunkSpan {
  index: number;
  start: number;
  end: number;
}

export type EvidenceSummary = {
  id: string;
  record_kind: 'source_excerpt';
  source_id: string;
  origin_key: string;
  episode_id: string;
  chunk_index: number;
  reliability_tier: ReliabilityTier;
  reference_time_ts: number;
  title: string;
  excerpt: string;
  located: 'auto' | 'none';
  image_id?: string;
  transcription_origin?: 'machine' | 'reviewed';
  synthetic: boolean;
};

export type EvidenceDetail = EvidenceSummary & {
  raw_from_entity: string;
  raw_to_entity: string;
  statement: string;
  modality: Modality;
  asserted_by: string | null;
  auto_tags: string[];
  valid_at_ts: number | null;
  invalid_at_ts: number | null;
  chunk: ChunkSpan;
};

export type RelationEvidenceResponse = { relation_id: string; evidences: EvidenceDetail[] };
export type RelationEvidenceBatchRequest = { relation_ids: string[] };
export type RelationEvidenceBatch = { version: number; relations: RelationEvidenceResponse[] };

export type AnalystRecord = {
  id: string;
  record_kind: 'analyst_record';
  statement: string;
  modality: Modality;
  note: string | null;
  created_at_ts: number | null;
};

export type ImageDraft = {
  id: string;
  status: 'transcribing' | 'awaiting_review' | 'failed' | 'expired';
  expires_at_ts: number;
  images: { image_id: string; original_text: string; description_zh: string;
            detected_dates: string[]; error?: string }[];
  machine_text: string;
  reviewed_text?: string;
  review_version?: string;
  confirmed_source_id?: string;
};

export type SourceImportItem = {
  id: string;
  kind: 'document' | 'image';
  paths: string[];
  title: string;
  reference_time_ts: number | null;
  exif_capture_time: string | null;
  notes: string | null;
  reliability_tier: ReliabilityTier | null;
  speaker: string | null;
  review: boolean;
  status: 'awaiting_upload' | 'transcribing' | 'awaiting_review' | 'queued'
        | 'processing' | 'committed' | 'duplicate' | 'failed' | 'partial';
  source_id: string | null;
  draft_id: string | null;
  error: string | null;
};

export type SourceImport = { id: string; name: string; created_at_ts: number; items: SourceImportItem[] };
export type HealthResponse = {
  status: 'ok';
  app_mode: 'live' | 'fixture';
  auth_required: boolean;
  readonly version?: string;
  readonly build?: string;
};
export type ProviderLLMInfo = {
  model: string;
  embedding_model?: string | null;
  thinking_levels: ThinkingLevel[];
  recipient_hosts: string[];
};
export type CaseBrief = { version: number; text: string; updated_at_ts: number };
export type VersionResponse = { version: number };
export type TemplateConfig = {
  id: 'general'; version: string; name: string; description: string;
  default_granularity: 'minute' | 'hour' | 'day' | 'month';
  default_timezone: string;
  entity_subtypes: Record<string, string>;
  edge_type_map: { source: EntityType; target: EntityType; relations: string[] }[];
  tiers: { tier: ReliabilityTier; label: string; description: string }[];
  source_types: { id: string; label: string; default_tier: ReliabilityTier; description: string }[];
  extraction_instructions: string;
};
export type DecisionUndo = {
  eligible: boolean;
  reason: 'already_undone' | 'irreversible' | 'target_changed' | 'target_missing' | 'legacy_incompatible' | null;
};
export type UndoDecisionRequest = { version?: number };
export type DecisionRecord = {
  id: string; case_id: string; object_type: string; object_id: string;
  action: string; actor: 'policy' | 'analyst';
  inputs: Record<string, unknown>;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  note: string | null;
  caused_by_decision_id: string | null;
  undone: boolean;
  undone_by_decision_id: string | null;
  created_at_ts: number;
  undo: DecisionUndo;
};

export type HealthInfo = HealthResponse;
export type DraftStatus = ImageDraft['status'];

export type CreateRelationRequest = {
  version: number; // case revision, checked with endpoint and lineage existence
  from_entity: string;
  to_entity: string;
  auto_complete?: boolean;
  relation_type?: string;
  predicate?: string;
  statement: string;
  modality?: Modality;
  note?: string | null;
  asserted_by?: string | null;
  tags?: string[];
  valid_at_ts?: number;
  fallback_valid_at_ts?: number | null;
  invalid_at_ts?: number | null;
  verification_state?: VerificationState;
  confidence?: Confidence | null;
  derived_from?: DerivedFromRef[];
};

export type PatchRelationRequest = {
  version: number; // expected Relation.version
  statement?: string;
  tags?: string[];
  verification_state?: VerificationState | null; // null clears the manual override
  confidence?: Confidence | null; // null clears the manual override
};

export type RelationPatchBody = PatchRelationRequest;

export type CheckRelationConflictsRequest = { version: number };
export type CheckRelationConflictsResponse = {
  relation_id: string;
  version: number;
  created_review_ids: string[];
  existing_review_ids: string[];
};

export type ConflictCreateRequest = { version: number; conflict_relation_ids: string[]; reason: string };
export type ReviewResolveRequest = {
  version: number; // expected ReviewItem.version
  note?: string | null;
  expected_target_versions?: Record<string, number>;
} & (
  | {
      action: 'adjudicate';
      verification_states: Record<string, VerificationState>;
      invalid_at_ts_by_relation?: Record<string, number>;
    }
  | { action: 'approve'; approved_invalid_at_ts?: number } // defaults to proposed_invalid_at_ts; required if proposed_invalid_at_ts is null or needs correction
  | { action: 'convert_to_conflict'; counterpart_relation_id?: string }
  | { action: 'dismiss' | 'hold' }
);

export type SourceDeletionPreview = {
  version: number | null;
  can_delete: boolean;
  blocked_reason: 'source_busy' | 'unsafe_source_deletion' | null;
  deleted_relation_ids: string[];
  retained_relation_ids: string[];
  retainable_relation_ids: string[];
  deleted_entity_ids: string[];
  affected_review_ids: string[];
  affected_merge_ids: string[];
};

export type SourceDeletionRequest = { retain_relation_ids?: string[] };
export type SourceDeletePreviewRequest = { retain_relation_ids?: string[] };
export type PatchSourceTitleRequest = { version: number; title: string };
export type ObjectDeleteTargets = { entity_ids?: string[]; relation_ids?: string[] };
export type ObjectDeletionPreview = {
  version: number | null;
  can_delete: boolean;
  blocked_reason: string | null;
  deleted_entity_ids: string[];
  deleted_relation_ids: string[];
  affected_review_ids: string[];
  affected_merge_ids: string[];
  target_versions: Record<string, number>;
};

export interface ObjectDeletionRequest extends ObjectDeleteTargets {
  expected_target_versions: Record<string, number>;
  version?: number;
}

export interface CreatedObject extends VersionResponse {
  id: string;
}

export interface CreateCaseRequest {
  name: string;
  timezone?: string;
  brief?: string;
  known_aliases?: string[][];
}

export interface PatchCaseRequest {
  version: number;
  name?: string;
  known_aliases?: string[][];
  brief?: { text: string; expected_version: number };
}

export interface PatchCaseResponse extends VersionResponse {
  brief?: CaseBrief;
}

export type UpdateCaseSettingsRequest =
  | { version?: never; thinking: ThinkingSettings; known_aliases?: never }
  | { version: number; thinking?: ThinkingSettings; known_aliases?: string[][] };

export interface CreateSourceImportItem {
  id: string;
  kind: 'document' | 'image';
  paths: string[];
  title: string;
  reference_time_ts?: number | null;
  exif_capture_time?: string | null;
  notes?: string | null;
  reliability_tier?: ReliabilityTier | null;
  speaker?: string | null;
  review?: boolean;
}

export interface CreateSourceImportRequest {
  name: string;
  items: CreateSourceImportItem[];
}

export interface UpdateManualEntityRequest extends ManualEntityInput {
  version: number;
}

export interface ErrorResponse {
  code: ErrorCode | string;
  message: string;
  details?: Record<string, unknown>;
}

export interface VisibilityTarget {
  id: string;
  hidden: boolean;
}

export interface UpdateVisibilityRequest {
  version: number;
  entities?: VisibilityTarget[];
  relations?: VisibilityTarget[];
}

export interface CreateSourceResponse {
  source_id: string;
}

export type ReimportSourceRequest = {
  title?: string;
  reference_time_ts?: number | null;
  reliability_tier?: ReliabilityTier | null;
  speaker?: string | null;
  url?: string | null;
  notes?: string | null;
};

export type ReimportSourceResponse = { source_id: string; replaces_source_id: string };

export interface UpdateBriefRequest {
  text: string;
  expected_version?: number;
}

interface SourceMetadata {
  source_type?: string | null;
  reference_time_ts?: number | null;
  exif_capture_time?: string | null;
  reliability_tier?: ReliabilityTier | null;
  speaker?: string | null;
  synthetic?: boolean;
  url?: string | null;
  notes?: string | null;
}

export interface CreateSourceRequest extends SourceMetadata {
  kind: 'document' | 'note';
  title?: string | null;
  text: string;
}

export interface CreateUrlSourceRequest {
  url: string;
  title?: string | null;
  reference_time_ts?: number | null;
  reliability_tier?: ReliabilityTier | null;
  speaker?: string | null;
  notes?: string | null;
}

export interface CreateDocumentSourceRequest extends SourceMetadata {
  kind: 'document';
  title?: string | null;
  file: File;
}

export interface CreateImageDraftResponse {
  draft_id: string;
}

export interface UpdateImageDraftRequest {
  reviewed_text: string;
  expected_review_version?: string | null;
}

export interface ConfirmImageDraftRequest extends SourceMetadata {
  title: string;
  skip_review?: boolean;
  expected_review_version?: string | null;
}

export type CreateMergeRequest = {
  canonical_id: string;
  canonical_name?: string;
  version: number;
} & (
  | { alias_id: string; alias_ids?: never }
  | { alias_id?: never; alias_ids: string[] }
);

export interface PatchEntityOverlayRequest {
  version: number;
  display_name?: string | null;
  first_seen_override_ts?: number | null;
}

export interface SplitMergeRequest {
  version: number;
}

export interface UpdateLayoutRequest {
  positions: Record<string, LayoutPosition>;
  layout_version: number;
}

export interface PatchLayoutRequest extends UpdateLayoutRequest {
  snapshot_version: number;
  operation: LayoutOperation;
}

export interface UndoLayoutRequest {
  layout_version: number;
  decision_id: string;
}

// ---------------------------------------------------------------------------
// SSE event payload schemas
// ---------------------------------------------------------------------------

export interface SSEHelloPayload {
  version: number;
  cursor: string;
}

export interface SSESourceProgressPayload {
  source_id: string;
  status: SourceStatus;
  stage: SourceStage | null;
  current_chunk: number;
  chunk_count: number;
  error: string | null;
  reliability_tier?: ReliabilityTier | null;
  tier_origin?: TierOrigin | null;
  tier_reason?: string | null;
  title?: string | null;
  reference_time_ts?: number | null;
  reference_time_origin?: ReferenceTimeOrigin | null;
  reference_time_reason?: string | null;
}

export interface SSEGraphChangedPayload {
  version: number;
}

export interface SSELayoutChangedPayload {
  layout_version: number;
}

export interface SSEDraftProgressPayload {
  draft_id: string;
  status: DraftStatus;
}

export type SSEResyncReason =
  | 'generation_mismatch'
  | 'invalid_cursor'
  | 'buffer_empty'
  | 'buffer_evicted'
  | 'queue_overflow'
  | 'layout_changed';

export interface SSEResyncPayload {
  version: number;
  reason: SSEResyncReason;
}

export type SSECaseDeletedPayload = Record<string, never>;
export type SSECaseDeletionPendingPayload = Record<string, never>;

export type CaseSSEEvent =
  | { id?: string; event: 'hello'; data: SSEHelloPayload }
  | { id?: string; event: 'source.progress'; data: SSESourceProgressPayload }
  | { id?: string; event: 'graph.changed'; data: SSEGraphChangedPayload }
  | { id?: string; event: 'layout.changed'; data: SSELayoutChangedPayload }
  | { id?: string; event: 'draft.progress'; data: SSEDraftProgressPayload }
  | { id?: string; event: 'case.brief_updated'; data: CaseBrief }
  | { id?: string; event: 'case.deleted'; data: SSECaseDeletedPayload }
  | { id?: string; event: 'case.deletion_pending'; data: SSECaseDeletionPendingPayload }
  | { id?: string; event: 'resync'; data: SSEResyncPayload };

export interface CaseEventStreamHandlers {
  onEvent: (event: CaseSSEEvent) => void;
  onError?: (error: unknown) => void;
  onConnect?: () => void;
  onTerminal?: (code: 'not_found' | 'unauthorized') => void;
}

export interface CitationFocus {
  relation_id: string;
  evidence_id: string | null;
  source_id: string | null;
}
