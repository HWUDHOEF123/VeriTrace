# 08 · Data Contract & API

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)
>
> Index: [README](README.md) · Depends on: [03](03-domain-model.md), [05](05-time-and-fact-states.md), [06](06-contradiction-policy.md)

Backend Pydantic models and OpenAPI define the wire format. The hand-maintained frontend types match them 1:1. Timestamps (`*_ts`) use UTC epoch milliseconds. Object IDs are nonblank case-scoped strings. Generated statements, entity summaries, `auto_tags`, and image `description_zh` use zh-CN. Canonical names, attribution, and verbatim excerpts preserve their original language.

## Snapshot

```ts
type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';
type EntityType = 'Person' | 'Organization' | 'Location' | 'Object' | 'Event' | 'Concept';
type VerificationState = 'unverified' | 'verified' | 'refuted';
type OriginKind = 'auto' | 'manual';
type RelationOrigin = 'extracted' | 'manual';
type Modality = 'stated' | 'suspected' | 'planned' | 'denied';
type Confidence = 'high' | 'medium' | 'low';
type TemporalStatus = 'future' | 'active' | 'expired'; // derived in the frontend
type ReviewKind = 'conflict' | 'timeline_proposal';
type ReviewStatus = 'open' | 'resolved' | 'dismissed';
type ReliabilityTier = 1 | 2 | 3;

type ThinkingSettings = {
  extraction: ThinkingLevel;
  classification: ThinkingLevel;
  qa_default: ThinkingLevel;
};

type CaseInfo = {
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

// Returned only by GET /cases. SnapshotV2.case stays CaseInfo.
type CaseSummary = CaseInfo & {
  source_count: number;
  open_review_count: number;
  updated_at_ts: number | null;
};

// Changed in 2.1.5: the free-text `label` is replaced by `relation_count`. The frontend renders labels through zh-CN i18n.
type TimelineMilestone = {
  ts: number; // latest event in the bucket, capped at max_ts
  kind: 'peak' | 't1' | 'conflict' | 'timeline_proposal';
  count: number; // >= 1: open conflicts, open timeline proposals, T1 sources, or relation starts for 'peak'
  relation_count: number; // >= 0: eligible relation starts in the bucket; equals count for 'peak'
  relation_ids: string[]; // up to 8, sorted
  source_ids: string[]; // up to 8 T1 source IDs, sorted
};

type TimelineSummary = {
  min_ts: number | null;
  max_ts: number | null;
  // Up to 12 milestones ranked by (-priority, -count, -ts) and returned in ascending ts order.
  milestones: TimelineMilestone[];
};

type SnapshotV2 = {
  schema_version: '2.1';
  case: CaseInfo;
  version: number;
  entities: Entity[];
  relations: Relation[];
  reviews: ReviewItem[];
  sources: Source[];
  layout: { version: number; positions: Record<string, { x: number; y: number }> };
  // Always emitted by v2.1 API responses; frontend accepts omitted values on older cached/fixture payloads.
  timeline: TimelineSummary;
};

type MergedMemberRef = {
  id: string; name: string; type: EntityType; merge_id: string;
};

type Entity = {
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

type DerivedFromRef = { kind: 'relation' | 'source'; id: string };

type AnalystRecord = {
  id: string;
  record_kind: 'analyst_record';
  statement: string;
  modality: Modality;
  note: string | null;
  created_at_ts: number | null; // null only when a migrated record has no reliable timestamp
};

type Relation = {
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
  derived_from: DerivedFromRef[];
  possible_duplicate_of: string[]; // new in 2.1.3; empty unless matching found several SAME_RELATION candidates
  open_review_ids: string[];
  has_open_conflict: boolean;
  has_open_timeline_proposal: boolean;
  analyst_record: AnalystRecord | null;
  is_unsourced_hypothesis: boolean;
  hidden: boolean;
  version: number;
};

type ReviewItem = {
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

// Persisted status. Readers map the retired values 'parsing' and 'applying_policy' to 'extracting'.
type SourceStatus = 'queued' | 'extracting' | 'committed' | 'partial' | 'failed';

// New in 2.1.2. `reason` is an intake reason code; `pages` are 1-based PDF page numbers.
type SourceWarning = { reason: string; pages?: number[] };

type Source = {
  id: string;
  kind: 'document' | 'image' | 'note';
  title: string;
  source_type: string;
  reliability_tier: ReliabilityTier;
  tier_origin?: 'pending' | 'manual' | 'automatic' | 'fallback';
  tier_reason?: string;
  speaker?: string;
  synthetic: boolean;
  reference_time_ts: number;
  reference_time_origin?: 'pending' | 'manual' | 'automatic' | 'fallback';
  reference_time_reason?: string;
  url?: string;
  notes?: string;
  status: SourceStatus;
  stage?: 'queued' | 'assessing_metadata' | 'extracting_graph' | 'embedding' | 'matching_conflicts' | 'publishing' | null;
  current_chunk: number;
  chunk_count: number;
  error?: string; // intake reason code
  warnings?: SourceWarning[]; // new in 2.1.2, omitted when empty
  replaces_source_id?: string; // new in 2.1.2, set on a source created by reimport
  image_ids?: string[];
};
```

* `CaseInfo` represents a calendar-time case using the shared extraction configuration. The three thinking levels default to `off`. Name groups in `known_aliases` put the canonical name first. The case timezone controls input and display.
* `timeline` is computed deterministically over non-hidden entities and relations and non-failed sources. `min_ts`/`max_ts` span relation starts and ends, entity first appearances and source reference times.
* Milestones group relation starts and T1 source reference times into case-zone buckets of a day (span over three days), an hour (over two hours) or a minute. A bucket's `kind` is the first that applies of `conflict`, `timeline_proposal`, `t1`, and `peak` (at least two starts and above the median bucket). The frontend labels a milestone from `kind`, `count` and `relation_count`, for example **3 条关系 · 1 冲突** or **事件高峰 · 5 条关系** ([F3](features/F3-timeline.md)).
* `CaseSummary` adds directory activity to `CaseInfo`. `source_count` counts every source record of the case in any stage, including queued and failed sources, but not image drafts. `open_review_count` counts open review items of both kinds (the **待复核** count). `updated_at_ts` is the latest of the case's creation, a published graph revision, a source creation or deletion, and a case settings, name or brief change, or null when unknown. Fixture mode computes these fields from the sample bundle.
* `sources` is projected from the current source state on every response, including runtime `status`, `stage` and chunk counters. It is not cached with the graph projection, and snapshot validators reflect it. Clients treat snapshot sources as authoritative. A `source.progress` event overrides a source only when its cursor `seq` is later than the snapshot request start. `GET /cases/{case_id}/sources` remains for recovery, such as after `snapshot_busy`.
* `Source.error` carries only a reason code from [Intake reason codes](#intake-reason-codes). English details are logged and never sent. `warnings` lists non-fatal intake findings such as `pdf_image_only_pages`, which source details display.
* `from_entity` and `to_entity` are the current projected roots. `raw_from_entity` and `raw_to_entity` preserve member identity across merge, split, and hidden-object reveals. Visual grouping leaves each `Relation.id` addressable.
* The effective interval is `[display_valid_at_ts, invalid_at_ts)`. If present, the end is strictly greater than the display start. The display start is required even for a retained unsourced relation. `statement` can be null after deletion removes the source-derived statement of a retained record. The UI displays a missing-evidence label and keeps the relation editable.
* `evidence_count` counts all current valid `source_excerpt` records. `evidences` contains their bounded summaries with the primary excerpt first. The evidence endpoint returns the full excerpt list at the same pin. `has_synthetic_evidence` is true when any current valid excerpt, not only a bounded summary, comes from a `synthetic` source. `independent_origin_count` counts Rule 1A-eligible independent sources, which are connected components of excerpts sharing `source_id` or `origin_key` ([04](04-sources-and-tiers.md#source-reliability-and-independent-origins)), and `best_source_tier` summarizes attached sources, or is null when there are no excerpts.
* `possible_duplicate_of` lists the existing relation IDs that matching found as more than one plausible `SAME_RELATION` candidate when it created this relation ([06](06-contradiction-policy.md#extraction-and-candidate-recall)). The snapshot lists only relations that still exist. Relation details show **可能重复** with links to them. It is not a review item.
* `analyst_record` is the relation's nullable original analyst entry (at most one). It supplies no excerpt, source tier or independent origin. `is_unsourced_hypothesis` is the backend boolean defined in [05](05-time-and-fact-states.md). A retained relation with `evidence_deleted: true` and `evidence_count: 0` shows **原信源已删 · 需补证** and has `is_unsourced_hypothesis: false`.
* For a `conflict`, `conflict_relation_ids` has at least two distinct IDs, the target/trigger/end fields are null, and a non-null `suggested_winner_id` is a member. For a `timeline_proposal`, there is one target and exactly one trigger, `conflict_relation_ids` is empty, `suggested_winner_id` is null, and `proposed_invalid_at_ts` is either a candidate end or null when awaiting analyst input. A stale item carries a reason. The review queue derives from this list, including open items on hidden relations.
* An omitted source tier at intake is assessed and pinned before first extraction. Final `reliability_tier` is immutable. Source badges and relation confidence remain independent.
* Rule 1A projects automatic verification only for `verification_origin: 'auto'` without a material open conflict. The full qualified `stated`, `denied` or `planned` claim needs at least one eligible T1 independent source or at least two eligible T1/T2 independent sources, counted as `source_id`/`origin_key` connected components. Other modalities, unreviewed drafts, lineage, unlocated excerpts and blocking metadata diagnostics supply no corroboration. `suspected` cannot auto-verify, and a manual state remains authoritative.
* Default confidence uses the highest available tier (T1 high, T2 medium, T3 low), reduced one level for `suspected` or `planned` with a floor of low. With zero valid excerpts, automatic confidence is null in every verification state. A manually verified relation with no excerpts shows **人工核实 · 无信源摘录**. A confidence edit has no effect on verification, reviews or dates.

## Evidence and auxiliary DTOs

```ts
type EvidenceSummary = {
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

type EvidenceDetail = EvidenceSummary & {
  raw_from_entity: string;
  raw_to_entity: string;
  statement: string;
  modality: Modality;
  asserted_by: string | null;
  auto_tags: string[];
  valid_at_ts: number | null;
  invalid_at_ts: number | null;
  chunk: { index: number; start: number; end: number };
};

type RelationEvidence = { relation_id: string; evidences: EvidenceDetail[] };
// New in 2.1.11. 1–200 relation IDs; the response lists them in request order at one revision.
type RelationEvidenceBatchRequest = { relation_ids: string[] };
type RelationEvidenceBatch = { version: number; relations: RelationEvidence[] };

// 'uploading' is retired and read as 'transcribing'. 'expired' is new in 2.1.2.
type DraftStatus = 'transcribing' | 'awaiting_review' | 'failed' | 'expired';

type ImageDraft = {
  id: string;
  status: DraftStatus;
  expires_at_ts: number;
  images: { image_id: string; original_text: string; description_zh: string;
            detected_dates: string[]; error?: string /* intake reason code */ }[];
  machine_text: string; // new in 2.1.2: full text the machine path ingests, including description_zh and detected dates
  reviewed_text?: string;
  review_version?: string;
  confirmed_source_id?: string;
};

type SourceImportItem = {
  id: string;
  kind: 'document' | 'image';
  paths: string[];
  title: string;
  reference_time_ts: number | null;
  exif_capture_time?: string | null;
  notes: string | null;
  reliability_tier: ReliabilityTier | null;
  speaker: string | null;
  review: boolean;
  status: 'awaiting_upload' | 'transcribing' | 'awaiting_review' | 'queued'
        | 'processing' | 'committed' | 'duplicate' | 'failed' | 'partial';
  source_id: string | null;
  draft_id: string | null;
  error: string | null; // intake reason code
};

type SourceImport = { id: string; name: string; created_at_ts: number; items: SourceImportItem[] };
// `version` (semantic version) and `build` (git short SHA or 'unknown') are optional and read-only, new in 2.1.11.
type HealthResponse = { status: 'ok'; app_mode: 'live' | 'fixture'; auth_required: boolean; version?: string; build?: string };
type ProviderLLMInfo = { model: string; embedding_model?: string | null; thinking_levels: ThinkingLevel[]; recipient_hosts: string[] };
type CaseBrief = { version: number; text: string; updated_at_ts: number };
type VersionResponse = { version: number };
type TemplateConfig = {
  id: 'general'; version: string; name: string; description: string;
  default_granularity: 'minute' | 'hour' | 'day' | 'month';
  default_timezone: string;
  entity_subtypes: Record<string, string>;
  edge_type_map: { source: EntityType; target: EntityType; relations: string[] }[];
  tiers: { tier: ReliabilityTier; label: string; description: string }[];
  source_types: { id: string; label: string; default_tier: ReliabilityTier; description: string }[];
  extraction_instructions: string;
};
type DecisionRecord = {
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
  undo: DecisionUndo; // new in 2.1.3
};
// New in 2.1.3. Computed by the server at the current revision.
type DecisionUndo = {
  eligible: boolean;
  reason: 'already_undone' | 'irreversible' | 'target_changed' | 'target_missing' | 'legacy_incompatible' | null; // null when eligible
};
type UndoDecisionRequest = { version?: number }; // optional since 2.1.3, informational only and not compared
```

* `action` values include the review actions `adjudicate`, `approve`, `convert_to_conflict`, `dismiss` and `hold`, as well as `patch_relation` (new in 2.1.3), `patch_relation_times`, `merge_entities`, `split_entity_member`, `delete_source`, `delete_objects` (new in 2.1.3), `rename_source`, `image_draft_skip_review` and `undo:<action>` for inverses. `patch_relation` is reversible. `delete_source`, `delete_objects`, `rename_source`, `image_draft_skip_review` and inverses are irreversible audit records.
* `undo` tells clients whether `POST …/decisions/{decision_id}/undo` can currently succeed. `irreversible` covers audit-only records. `target_changed` means an audited target's revision differs from its post-action revision. `target_missing` covers deleted targets and deletion-invalidated provenance. `legacy_incompatible` marks an inverse that would restore a retired value or field. Clients render this state with zh-CN copy for its reason and never infer eligibility themselves. Undo still revalidates under the case lock.
* `inputs` stays a free-form dictionary. For a decision caused by an [F6](features/F6-investigation-agent.md) agent write, `:IG_Decision` stores the internal optional property `origin_json {proposed_by: "agent", agent_session_id, agent_node_id}`, and reads project these keys into `inputs`. The contract is unchanged and `actor` remains `analyst`.

An unconfirmed draft past `expires_at_ts` reads as `expired` until the periodic cleanup removes it and its image files and sends `draft.progress {status: "expired"}`. Reads after cleanup return `404 not_found`, and edits or confirmation of an expired draft return `409 invalid_state` with `reason: "draft_expired"`. The review editor prefills `machine_text`.

`EvidenceSummary` and `EvidenceDetail` represent valid `source_excerpt` records and always carry `record_kind: 'source_excerpt'`. `source_id` is required and non-null. `AnalystRecord` is serialized separately on the relation.

Excerpt offsets are in normalized source text. `located: 'none'` means the detail falls back to the whole chunk, with a bounded excerpt in the summary. An unlocated observation is traceable but ineligible for Rule 1A. `derived_from` has no evidence count and supplies no observation. Manual overrides change the projected relation and leave observations immutable.

## Mutation and deletion contracts

```ts
type CreateRelationRequest = {
  version: number; // case revision, checked with endpoint and lineage existence
  from_entity: string;
  to_entity: string;
  auto_complete?: boolean; // when true, omitted relation_type/predicate/modality/valid_at_ts/tags are inferred via lightweight LLM before persisting
  relation_type?: string; // required when auto_complete is false
  predicate?: string; // required when auto_complete is false
  statement: string;
  modality?: Modality; // required when auto_complete is false
  note?: string | null;
  asserted_by?: string | null;
  tags?: string[];
  valid_at_ts?: number; // required when auto_complete is false
  fallback_valid_at_ts?: number | null; // used when auto_complete is true and no date is found in statement
  invalid_at_ts?: number | null;
  verification_state?: VerificationState; // defaults to 'unverified'
  confidence?: Confidence | null;
  derived_from?: DerivedFromRef[];
};

type PatchRelationRequest = {
  version: number; // expected Relation.version
  statement?: string;
  tags?: string[];
  verification_state?: VerificationState | null; // null clears the manual override
  confidence?: Confidence | null; // null clears the manual override
};

type PatchRelationTimesRequest = {
  version: number; // expected Relation.version
  valid_at_ts?: number | null; // null clears the start override
  invalid_at_ts?: number | null; // null explicitly sets an open end
};

type ConflictCreateRequest = { version: number; conflict_relation_ids: string[]; reason: string };
type ReviewResolveRequest = {
  version: number; // expected ReviewItem.version
  note?: string | null;
  expected_target_versions?: Record<string, number>;
} & (
  | { action: 'adjudicate'; verification_states: Record<string, VerificationState>; invalid_at_ts_by_relation?: Record<string, number> }
  | { action: 'approve'; approved_invalid_at_ts?: number } // defaults to proposed_invalid_at_ts; required if proposed_invalid_at_ts is null or needs correction
  | { action: 'convert_to_conflict'; counterpart_relation_id?: string }
  | { action: 'dismiss' | 'hold' }
);

type SourceDeletionPreview = {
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

type SourceDeletePreviewRequest = { retain_relation_ids?: string[] }; // new in 2.1.2
type SourceDeleteRequest = { retain_relation_ids?: string[] };

// New in 2.1.2. Omitted fields copy the original source's value.
// Null reference_time_ts or reliability_tier requests automatic assessment.
type ReimportSourceRequest = {
  title?: string;
  reference_time_ts?: number | null;
  reliability_tier?: ReliabilityTier | null;
  speaker?: string | null;
  url?: string | null;
  notes?: string | null;
};
type ReimportSourceResponse = { source_id: string; replaces_source_id: string };
type ObjectDeleteTargets = { entity_ids?: string[]; relation_ids?: string[] };
type ObjectDeletionPreview = {
  version: number | null;
  can_delete: boolean;
  blocked_reason: string | null; // 'source_busy' only when entity targets are included and a chunk is processing
  deleted_entity_ids: string[];
  deleted_relation_ids: string[];
  affected_review_ids: string[];
  affected_merge_ids: string[];
  target_versions: Record<string, number>; // new in 2.1.3: current revision of every ID in deleted_entity_ids and deleted_relation_ids
};
type ObjectDeleteRequest = ObjectDeleteTargets & {
  expected_target_versions: Record<string, number>; // new in 2.1.3, copied from the preview's target_versions
  version?: number; // optional since 2.1.3, informational only and not compared
};
```

Creation validates the case revision, distinct same-case endpoints, interval and lineage under the case lock. A short local transaction creates the relation with `origin: 'manual'` and its `analyst_record`, preserving the selected original member IDs. Creation performs no model calls. Omitted or explicit `unverified` uses `verification_origin: 'auto'`. Explicit `verified` or `refuted` uses `verification_origin: 'manual'`.

On PATCH, any explicit verification state pins that state with `verification_origin: 'manual'`. Omission preserves the current setting. `verification_state: null` sets `verification_origin: 'auto'` and projects Rule 1A immediately for either relation origin. A PATCH that changes the verification setting, statement or tags records one reversible `patch_relation` decision with before/after values and the relation's post-action revision. A no-op PATCH records nothing.

An empty `tags` array explicitly clears the displayed tags. Analyst tags allow up to eight normalized strings of 1–24 characters without control or surrogate characters. Resetting confidence recomputes its default independently. Rule 1A and the null automatic confidence rule apply regardless of edit order.

Time edits validate the effective interval in the case transaction. A user can confirm an inferred start by sending that timestamp. Clearing the start override restores the supported inferred start or an existing base start. Edits retain relation identity and are audited for CAS Undo. Incompatible review proposals become stale. Review resolution checks the item's version, role links, target versions, and effective dates against the plan recorded for the review. `hold` keeps the item open, `dismiss` closes it without directly editing relation fields, and `approve` applies `approved_invalid_at_ts ?? proposed_invalid_at_ts` after verifying the concrete end is strictly greater than `display_valid_at_ts`. `adjudicate` applies analyst verification states to the selected conflict members and may optionally supply `invalid_at_ts_by_relation` for a proper subset of verified members (each strictly greater than that relation's `display_valid_at_ts`) to end superseded intervals and mark incompatible open timeline proposals stale in the same audited transaction. `convert_to_conflict` closes the proposal and opens a conflict between the target and its triggering relation. A proposal with only an evidence trigger requires a distinct same-case `counterpart_relation_id`. An action must suit the kind and current targets. See [F4](features/F4-contradiction-review.md).

For Rule 2A, `retainable_relation_ids` lists manually pinned `verified` extracted relations losing their last valid source excerpt. Those IDs also appear in the default delete set. A confirmation carries the preview revision as `expected_version` and may opt in with `retain_relation_ids` in the DELETE JSON body. A preview request may carry the same `retain_relation_ids` and then returns the impact plan after that retention. The client re-requests the preview whenever the selection changes. An ineligible ID in a preview returns `422 invalid_state`. Validate every opt-in against the recomputed set under the case lock before mutating. Return `409 stale_version` for a changed case and `422 invalid_state` for an ineligible opt-in at the same revision. Permanent object deletion accepts at least one target and expands a selected merged root to its active members. Relations can be deleted at any time. Entity deletion is busy only while a chunk of the case is `processing`. The delete CAS compares the recomputed delete sets with `expected_target_versions` and checks each target's existence and revision instead of the case revision, so unrelated publications during a batch import do not cause `409`. A changed set, missing target or changed revision returns `409 stale_version` with `reason: "target_revision_changed"` and requires a fresh preview. Its result keeps raw sources and episodes and records an irreversible `delete_objects` decision. Both delete previews support counts and samples derived from their ID sets. See [F1](features/F1-source-intake.md) and [F2](features/F2-graph-canvas.md).

## Endpoints (prefix `/api/v1`)

Live requests use HTTP-only cookie sessions when `AUTH_REQUIRED=true`. The service checks the namespace, case owner and every referenced resource against that case, including on reads, SSE and undo. Unknown and inaccessible resources return `404 not_found`. On a protected server, auth responses set `Cache-Control: no-store`. Other protected API and OpenAPI/docs responses set `Cache-Control: private, no-store`. For proxied live mutations, set `AUTH_TRUSTED_ORIGIN` to the same-origin HTTPS endpoint. A request whose `Host` is not on the allowlist in [10](10-non-functional.md#privacy-variance-and-accessibility) returns 400.

`LIVE_SAMPLE_CASE_IDS` defaults to `scenario-a-nvidia,scenario-b-lk99`. These cases allow case-scoped reads and the F6 agent's sessions and turns for any signed-in account and return `501 fixture_read_only` on graph mutation. Agent sessions on a sample use `Settings.group_id(sample_case_id)`, are isolated per account and leave the sample graph unchanged. `APP_MODE=fixture` serves the v2 bundles without auth or the agent. Bare source and draft IDs on the live server resolve against owned live storage. Use the case-scoped resource lists and relation evidence routes for sample reads.

| Method and path | Request and response |
| :--- | :--- |
| `GET /health` | Public `HealthResponse`. The optional `version` and `build` identify the running build; the account menu shows them. |
| `GET /auth/session` | `{user: {id, username} \| null}`. |
| `GET /auth/quota` · `POST /auth/quota/redeem` | Signed-in user only. Redeem accepts `{invite_code}`. Both return `{unlimited: boolean, deepseek_remaining: integer|null, embedding_remaining: integer|null}`; null means unlimited. Invalid upgrade code: 403 invalid_state, reason `invalid_upgrade_code`. Model admission: 429 invalid_state, reason `deepseek_quota_exhausted` or `embedding_quota_exhausted`. |
| `POST /auth/register` · `POST /auth/login` | `{username, password}` → session cookie and `{user: {id, username}}` (201/200). Registration follows `AUTH_REGISTRATION` ([10](10-non-functional.md#privacy-variance-and-accessibility)). Under `invite` the body also carries `invite_code`, and a missing or different code returns `403 invalid_state` with `reason: "invite_required"` and counts toward login throttling. Under `closed` registration returns `403 invalid_state` with `reason: "registration_closed"`. |
| `POST /auth/logout` | Revoke session, clear cookie, return 204. |
| `POST /auth/password` | New in 2.1.11. Requires a session and a trusted Origin. `{current_password, new_password}` → 204. A wrong current password returns `401 invalid_state` and counts toward login throttling. The current session stays valid and the account's other sessions are revoked. Account deletion is not offered. |
| `GET /templates` | `TemplateConfig[]` containing only the shared `general` extraction configuration. There is no template selection in case creation. |
| `GET /providers/llm` | `ProviderLLMInfo`. Empty `thinking_levels` hides the selectors. |
| `GET /cases` · `GET /cases/{case_id}` | `CaseSummary[]` / `CaseInfo`. |
| `POST /cases` | `{name, timezone?, brief?, known_aliases?}` → 201 `CaseInfo`. Timezone defaults to UTC. The optional initial brief (up to 4,000 Unicode code points) is saved in the case creation transaction. The workbench reuses the optional `Idempotency-Key` when retrying the same submission. Within one namespace and account, replay returns the existing case without overwriting edits. A changed payload with the same key returns 409 `idempotency_conflict`; replay during pending deletion returns 409 `case_deletion_pending`. Permanent deletion removes the key with the case. |
| `PATCH /cases/{case_id}` | `{version, name?, known_aliases?, brief?: {text, expected_version}}` → `{version, brief?}`. Provide at least one editable field. Omitted fields keep their values. An empty alias list or brief text clears that field. Including a name or alias list checks the case revision, and changing either increments it once. Including a brief checks its independent revision and returns the persisted brief. Changes and audits commit together. Emit `graph.changed` after a name or alias change and `case.brief_updated` after a brief change. Stale edits return `409 stale_version` under the `details` convention in [Errors](#errors). The legacy `{name}` request returns `VersionResponse`. Names are trimmed to 1–120 characters. |
| `DELETE /cases/{case_id}` | Permanently erase the case in scope, abort its running agent turns and delete its agent sessions. Returns 204. Active intake/transcription returns `409 invalid_state` with `reason: "case_busy"`. If cleanup fails after the deletion marker commits, including when agent teardown exceeds five seconds, return `500 invalid_state` with `reason: "case_deletion_pending"`. The directory retains a retryable entry with `deletion_pending: true`. |
| `PUT /cases/{case_id}/settings` | `{thinking: ThinkingSettings}` → `VersionResponse`. Pins apply to submissions started afterwards. |
| `PATCH /cases/{case_id}/settings` | `{version, known_aliases?, thinking?}` → `VersionResponse`. Omission preserves the field and an empty array clears name groups. |
| `GET /cases/{case_id}/brief` · `PUT /cases/{case_id}/brief` | Read, or replace with `{text, expected_version?}` → `CaseBrief`. A supplied `expected_version` must match the current brief version, otherwise `409 stale_version`. Replacing increments the brief version, writes an audit, and emits `case.brief_updated` without changing the graph revision. |
| `GET /cases/{case_id}/snapshot` | `SnapshotV2`, optional `?version=` pin. Supports ETag/If-None-Match (weak comparison, lists and `*`). |
| `GET /cases/{case_id}/events` | Case lifecycle and revision SSE. Accepts `Last-Event-ID` or `?last_event_id=`. |
| `POST /cases/{case_id}/relations` | `CreateRelationRequest` → 201 `{id, version}`. |
| `PATCH /cases/{case_id}/relations/{relation_id}` | `PatchRelationRequest` → `{version, decision_id}` (new in 2.1.3; decision ID null for no change). |
| `PATCH /cases/{case_id}/relations/{relation_id}/times` | `PatchRelationTimesRequest` → `{version, decision_id}` (decision ID null for no change). |
| `GET /cases/{case_id}/relations/{relation_id}/evidence` | `RelationEvidence`, optional `?snapshot_version=`. Omit to pin the current published revision. Return `evidences: []` for a known relation without valid excerpts, 404 for unknown IDs, and `409 stale_version` for unreadable pins. |
| `POST /cases/{case_id}/relations/evidence-batch` | New in 2.1.11, read-only. `RelationEvidenceBatchRequest` (`{relation_ids}`, 1–200 IDs, duplicates collapse) → `RelationEvidenceBatch` (`{version, relations}`): each relation's full excerpt list at the current published revision, in request order and in the single-relation route's shape. An unknown or foreign ID returns `404 not_found` for the whole request, and more than 200 IDs return `422 invalid_state`. Access matches the single-relation route, including read-only samples and fixture mode. Source details use it to list the relations a source supports, and entity **支撑证据** uses it to complete excerpts, instead of one request per relation. The snapshot shape is unchanged. |
| `POST /cases/{case_id}/relations/{relation_id}/check-conflicts` | Phase 2 **检查冲突**. `CheckRelationConflictsRequest` (`{version}`) → `CheckRelationConflictsResponse` (`{relation_id, version, created_review_ids, existing_review_ids}`). Classify outside the case lock and write transaction without assigning a tier to unsourced input. CAS-check the case and assessed relation versions before publishing and deduplicate equivalent open automatic conflicts. A no-op returns the current revision. Return `409 stale_version` on drift and `501 fixture_read_only` in fixture or read-only sample cases. See [06](06-contradiction-policy.md). |
| `POST /cases/{case_id}/reviews/conflicts` | `ConflictCreateRequest` → 201 `{id, version}`. Validate at least two distinct, current case relations. |
| `POST /cases/{case_id}/reviews/{review_id}/resolve` | `ReviewResolveRequest` → `{version, decision_id}`. Trim the optional note and record omitted, null or blank notes as null. `409 stale_version` on a stale mutation plan. |
| `GET /cases/{case_id}/decisions` | `DecisionRecord[]`, optional `object_type`, `object_id` and `action` filters. `include_layout` defaults to `true`. The workbench history passes `false` to exclude layout records alongside any other filters. Each record carries server-computed `undo` eligibility. |
| `POST /cases/{case_id}/decisions/{decision_id}/undo` | Optional `UndoDecisionRequest` → `VersionResponse`. Undo one eligible decision with CAS on its audited targets only. The case revision is not compared. A changed target returns `409 stale_version` with `reason: "target_revision_changed"`. See [F4](features/F4-contradiction-review.md). |
| `POST /cases/{case_id}/sources` · `GET /cases/{case_id}/sources` | Submit a document or note (multipart or JSON) → 202 `{source_id}`, or list `Source[]`. Intake accepts an `Idempotency-Key`, title, content/file, reference time and optional source metadata including `reliability_tier`, `source_type`, speaker, URL, notes and `synthetic`. Documents have a 20 MiB streaming cap. A JSON body is limited to 1 MiB before parsing. |
| `GET /sources/{source_id}` · `POST /sources/{source_id}/resume` | Read `Source`, or retry a failed or partial ingestion → 202 `{source_id}`. Interrupted sources resume automatically at startup. Resume repeats a metadata assessment that failed with `assessment_unavailable`. |
| `GET /cases/{case_id}/sources/{source_id}/content` | Read the normalized full text and ordered chunks of a case source (`SourceContentResponse`: `{source_id, title, kind, text, chunks: [{index, char_start, char_end, text}]}`) for in-app source reading across live cases, official samples, and `APP_MODE=fixture`. Scoped by `case_id` and `owner_id`. |
| `PATCH /cases/{case_id}/sources/{source_id}/title` | `PatchSourceTitleRequest` (`{version, title}`, trimmed title of 1–255 characters) → `VersionResponse`. Check the case revision and persist only the display-title override. A change is audited and publishes `graph.changed`. A same-title request at the current revision is a no-op. Source and evidence reads project the display title. |
| `POST /cases/{case_id}/sources/{source_id}/delete-preview` | Optional `SourceDeletePreviewRequest` → `SourceDeletionPreview` for the current revision, after any requested retention. A preview with no stable publication may report a null version. `blocked_reason: "source_busy"` applies only while the target source is `queued` or `extracting` or one of its chunks is processing. |
| `DELETE /cases/{case_id}/sources/{source_id}` | `SourceDeleteRequest` optionally carries explicit retention. With `?expected_version=` from the confirmed preview, deletes and reconciles atomically → `VersionResponse`. A retry of a committed deletion is safe. Active ingestion of the target source or unsafe recovery returns `409 invalid_state`. Other sources' ingestion does not block it. |
| `POST /cases/{case_id}/sources/{source_id}/cancel` | New in 2.1.2. No body → `VersionResponse`. Cancels a `queued` source with no chunk claimed for publication through the Rule 2A deletion transaction, discards prefetched work, publishes a revision and emits `graph.changed`. A retry of a committed cancellation is safe. A source that has started returns `409 invalid_state` with `reason: "source_started"`. A canceled import item reports `failed` with `source_canceled`. |
| `POST /cases/{case_id}/sources/{source_id}/reimport` | New in 2.1.2. `ReimportSourceRequest` and optional `Idempotency-Key` → 202 `ReimportSourceResponse`. Creates a new source from the stored original file, text or confirmed images and records `replaces_source_id`. It skips the duplicate check against the replaced source only and inherits its `origin_key`. The old source is unchanged until the analyst confirms its Rule 2A deletion. Stored original content that is missing returns `409 invalid_state` with `reason: "source_content_unavailable"`. An active original returns `409 invalid_state` with `reason: "source_busy"`. Read-only cases return `501 fixture_read_only`. |
| `POST /cases/{case_id}/sources/url` | `{url, title?, reference_time_ts?, reliability_tier?, speaker?, notes?}` and optional `Idempotency-Key` → 202 `{source_id}`. SSRF-guarded fetch and `trafilatura` main-text extraction; returns `422 invalid_state` when the page cannot be read or yields no usable text. |
| `POST /cases/{case_id}/source-imports` | Manifest `{name, items}` (body limited to 512 KiB before parsing) and `Idempotency-Key` → 201 `SourceImport`. Each item specifies kind, paths, title, `reference_time_ts`, optional notes, `reliability_tier`, speaker and `review`. |
| `GET /cases/{case_id}/source-imports` · `GET /cases/{case_id}/source-imports/{import_id}` | List `SourceImport[]` or read one `SourceImport`. |
| `PUT /cases/{case_id}/source-imports/{import_id}/items/{item_id}/files` | Repeated multipart `files` → `SourceImportItem`. Per-image cap 1.5 MiB sanitized, per image group 10 files / 10 MiB, per document 20 MiB, per manifest 100 files / 200 MiB. Retry reuses completion. Duplicate content returns the existing ID and `status: "duplicate"`. |
| `POST /cases/{case_id}/source-imports/{import_id}/items/{item_id}/retry` | Retry one existing draft or source job → `SourceImportItem`. |
| `POST /cases/{case_id}/image-drafts` · `GET /cases/{case_id}/image-drafts` | Sanitized image upload (up to 10 images / 10 MiB per draft) → 202 `{draft_id}`, or list unexpired `ImageDraft[]`. An image that still carries metadata returns `422 invalid_state` with `reason: "image_not_sanitized"`, as do batch item uploads. |
| `POST /cases/{case_id}/image-drafts/{draft_id}/retry` | Retry transcription for failed or missing images of an unexpired, unconfirmed standalone draft in a writable case. Returns the updated `ImageDraft`. Batch drafts use the import item retry route. Retrying preserves successful pages and saved analyst text. |
| `GET /image-drafts/{draft_id}` · `PUT /image-drafts/{draft_id}` | Read draft or save `{reviewed_text, expected_review_version?}` → `ImageDraft`. |
| `POST /image-drafts/{draft_id}/confirm` | Source metadata, optional `skip_review` and `expected_review_version`, optional `Idempotency-Key` → 202 `{source_id}`. A stale edit/confirm returns `409 invalid_state` with `reason: "image_draft_changed"` before source creation. |
| `GET /cases/{case_id}/images/{image_id}` | Sanitized evidence image within case scope. |
| `PUT /cases/{case_id}/manual-entities/{entity_id}` · `PATCH /cases/{case_id}/manual-entities/{entity_id}` | Create by client UUID with `{name, type, aliases?, notes?}`, or update those fields with `version` → `VersionResponse`. Identical create retries are safe. An active merge locks type. |
| `PATCH /cases/{case_id}/entities/{entity_id}/overlay` | `{version, display_name?, first_seen_override_ts?}` → `VersionResponse`. Blank/null display name clears the rename. Null time restores the automatic value. Validate any derived interval impact before publishing. Visibility changes use `PATCH /visibility` only. |
| `PATCH /cases/{case_id}/visibility` | `{version, entities?, relations?}` → `VersionResponse`. Each list contains up to 200 `{id, hidden}` entries. At least one target is required. Identical duplicates collapse and conflicting duplicates fail validation. |
| `POST /cases/{case_id}/merges` | `{alias_ids, canonical_id, canonical_name?, version}` → `VersionResponse`. The plural form accepts distinct current roots of one type in the same case, with at least one alias and no canonical ID in `alias_ids`. The legacy `alias_id` form remains accepted. Use exactly one alias field. The batch commits at one revision with one graph event. Batch decisions expose `canonical_id`, `alias_ids` and corresponding per-link `merge_ids` in `inputs`. |
| `POST /cases/{case_id}/merges/{merge_id}/split` | `{version}` → `VersionResponse`. Detach the selected member and preserve raw endpoint identities and relation IDs. |
| `POST /cases/{case_id}/objects/delete-preview` | `ObjectDeleteTargets` → `ObjectDeletionPreview` with `target_versions`. |
| `POST /cases/{case_id}/objects/delete` | `ObjectDeleteRequest` → `VersionResponse`. Under the case lock, block entity deletion only while a chunk is `processing` (`409 invalid_state`, `reason: "source_busy"`), then apply the target CAS before deleting and reconciling. |
| `GET /cases/{case_id}/layout` | `{version, positions, undo_decision_id}` where the version is the layout version and the decision ID is nullable. |
| `PUT /cases/{case_id}/layout` | `{positions, layout_version}` → `VersionResponse` (layout revision). Validate finite coordinates and merge updates into retained anchors. |
| `PATCH /cases/{case_id}/layout` | `{layout_version, snapshot_version, positions, operation}` → current layout state. `operation` is `anchor`, `move`, `align`, `distribute`, or `relayout`. Every operation checks the layout-version CAS and entity existence. Only `relayout`, `align` and `distribute` also require `snapshot_version` to match the case revision, so `move` and `anchor` never return 409 because the graph advanced. |
| `POST /cases/{case_id}/layout/undo` | `{layout_version, decision_id}` → layout state after the latest eligible operation is undone. |
| `GET /cases/{case_id}/agent/sessions` | The account's agent sessions as `AgentSessionSummary[]`. |
| `POST /cases/{case_id}/agent/sessions` | `{title?}` → new session. An empty title becomes the first 24 characters of the first question. |
| `GET /cases/{case_id}/agent/sessions/{session_id}` | Optional `?leaf=`. Returns the session with its `mode` preference, the skeleton of every node (ID, parent, `kind`, status, optional `stop_code` on a failed user turn for `deepseek_quota_exhausted` or `embedding_quota_exhausted`, question text and optional `answer_preview` for completed answers, projected from the authorized redacted body with whitespace collapsed and trimmed, up to 80 Unicode code points) and the UI payload of the requested path, where each path node also carries its stored `created_at_ts`. Never returns `result_json` or `inverse`. |
| `PATCH /cases/{case_id}/agent/sessions/{session_id}` | `{title?, last_leaf_id?, mode?}`. `last_leaf_id` records the last completed position. The reading position stays in the client. A `mode` change takes effect from the next turn. On a read-only sample, a `mode` other than `read_only` returns `501 fixture_read_only`. |
| `DELETE /cases/{case_id}/agent/sessions/{session_id}` | Delete the session and all its nodes. |
| `GET /cases/{case_id}/agent/nodes/{node_id}/quote/{tag}` | Returns `{text}` for the issuing step's `S#`. The default preview is capped at 600 characters. With `?full_range=true`, returns the exact original passage if the bound chunk and character range can be verified, or 404 if unavailable. A redacted quote returns placeholder text. |
| `POST /cases/{case_id}/agent/sessions/{session_id}/turns` | `AgentTurnRequest` → turn SSE ([Agent turn stream](#agent-turn-stream)). A running turn in the session returns `409 invalid_state` with `reason: "turn_running"`. An account already running `AGENT_MAX_ACTIVE_TURNS_PER_OWNER` turns returns `409 invalid_state` with `reason: "agent_busy"`. The server freezes the session's effective mode on the new `user` node. |
| `POST /cases/{case_id}/agent/proposals/{node_id}/confirm` | Execute the proposal through its existing service after checking the recorded object versions under the case lock → `{decision_id, version}`. `decision_id` is null for a confirmed proposal downgraded from `create_hypothesis` or `set_visibility`. A repeated call returns the same receipt. A changed target returns `409 stale_version` and marks the proposal `stale`. Confirm and dismiss are mutually exclusive. |
| `POST /cases/{case_id}/agent/proposals/{node_id}/dismiss` | Dismiss a `pending` proposal. |
| `POST /cases/{case_id}/agent/actions/{node_id}/undo` | Undo an applied action, or a confirmed proposal downgraded from `create_hypothesis` or `set_visibility`, → `VersionResponse`. Failure returns `409 not_undoable` with `details.reason`, such as `target_changed` or `has_dependents`. |

Graph mutations return the published case revision unless the route specifies a different version. Changed graph rows have their own versions. A no-op returns the current case revision.

Agent routes follow [F6](features/F6-investigation-agent.md). Every session and node route checks ownership of the case and the session, and filters by `owner_id`, so two users' sessions on the same sample are invisible to each other. Session and node writes neither advance the case revision nor emit `graph.changed`. Writes the agent applies or the analyst confirms go through the existing services, commit their node receipt in the same transaction, and publish revisions and `graph.changed` as usual. On read-only samples and in fixture mode, proposal confirmation and action undo return `501 fixture_read_only`. In `APP_MODE=fixture` every agent route returns `501 fixture_read_only`.

```ts
type AgentViewHint = {
  selected_ids: string[]; // at most 20
  as_of_ts: number;
  window_start_ts?: number | null;
  open_detail?: { kind: string; id: string } | null;
};
type AgentTurnRequest = {
  expected_mode?: AgentMode; // Workbench sends the permission shown at submit. Older clients may omit it.
  time_scope?: 'timeline' | 'full_case';
  parent_id: string | null; // a completed final-answer node, the parent of a question being rewritten, or null for the root
  text: string;
  view: AgentViewHint;
  origin: 'typed' | 'suggested'; // 'suggested': an unedited 下一步 suggestion, which downgrades applied kinds to proposals
  thinking?: ThinkingLevel; // defaults to settings.thinking.qa_default
};
type AgentMode = 'read_only' | 'review' | 'auto_organize'; // 只读 (new session default) / 需审核 / 自动整理; a missing stored value reads as 'review'
type AgentSessionSummary = { id: string; title: string; updated_at_ts: number; turn_count: number; mode: AgentMode };
type AgentNodeKind = 'user' | 'assistant' | 'step' | 'action' | 'proposal';
type AgentProposalStatus = 'pending' | 'applied' | 'dismissed' | 'stale' | 'undone';
type AgentPreview = { title: string; summary_zh: string; changes: { label: string; before: string; after: string }[]; warnings: string[] };
type AgentTurnErrorCode = 'provider_truncated' | 'provider_error' | 'turn_timeout' | 'source_deleted' | 'canceled' | 'deepseek_quota_exhausted' | 'embedding_quota_exhausted';
```

If `expected_mode` differs from the effective session mode in the admission transaction, return `409 invalid_state` with `reason: "session_mode_changed"` before creating a user node, calling the provider or applying a write. The workbench refreshes the mode, preserves the draft and waits for explicit submission.

### Agent turn stream

The `turns` response is SSE (`text/event-stream`, UTF-8) with JSON frames. Idle streams send heartbeat comments every 15 s. A connected client receives exactly one terminal event, `done` or `error`. Aborting the request stops the turn and aborts the upstream model call. Committed actions stay readable through the session nodes after a disconnect.

| Event | Payload |
| :--- | :--- |
| `turn` | `{user_node_id}` |
| `reasoning` | `{text}`, only with thinking enabled. Not stored. Kept for protocol compatibility; the panel does not display it. |
| `token` | `{text}`. The client buffers from a `## 下一步` heading on and does not display it. |
| `step` | `{node_id, name, summary_zh, status, issued_tags, batch?, intent?}`. `intent` is the model's public intent sentence for the batch, sent with the batch's first step. |
| `action` | `{node_id, kind, summary_zh, undo_available}` |
| `proposal` | `{node_id, kind, preview: AgentPreview}` |
| `citations` | `{items: [{tag, relation_id?, source_id?, chunk_index?, flags[]}], judgments: []}`. `judgments` is always an empty array and stays for compatibility. |
| `done` | `{assistant_node_id, next_steps, steps, elapsed_ms}` |
| `error` | `{code: AgentTurnErrorCode, message}` |

### Removed v1 routes

The following are removal entries, relative to `/api/v1`.

* `/cases/{case_id}/hypotheses` and `/cases/{case_id}/manual-facts` and their per-ID routes. Use the unified relations routes.
* `/cases/{case_id}/conflicts`, `/conflicts/{conflict_id}/adjudicate`, `/closures`, and `/facts/{fact_id}/closure`. Use the review routes.
* `POST /cases/{case_id}/evidence`, `PUT /cases/{case_id}/facts/{fact_id}/tags`, and `POST /cases/{case_id}/time-edits`. Per-relation evidence, tags and dates use the relation routes. Entity date overrides use the entity overlay.
* `PATCH /sources/{source_id}` and `PATCH /cases/{case_id}/sources/{source_id}/tier`. Source reliability is read-only after intake.
* `GET /cases/{case_id}/sources/{source_id}/deletion-preview`, `POST /cases/{case_id}/deletions/preview`, and `POST /cases/{case_id}/deletions`. Use the source and object delete routes.
* `POST /decisions/{decision_id}/undo`. Undo now requires a case in the path.

### Errors

The JSON envelope is `{code, message, details?}`. `message` is English for logs only. OpenAPI declares FastAPI/Pydantic validation errors as `422 invalid_state` in this envelope.

| Code | HTTP and meaning |
| :--- | :--- |
| `not_found` | 404, inaccessible or missing case/target. |
| `unauthorized` | 401, protected operation without an active session. |
| `duplicate_source` | 409, duplicate content with `details.existing_source_id`. |
| `stale_version` | 409, stale mutation plan, unreadable/revoked snapshot pin, or an agent proposal whose recorded target versions changed. |
| `invalid_state` | 409 for busy/state conflicts and stale draft edits (a second turn in a session uses `reason: "turn_running"` and a turn over the account limit `reason: "agent_busy"`), 422 for validation, 401 for invalid credentials, 403 for untrusted Origin or refused registration (`reason: "invite_required"` or `"registration_closed"`), 413 for oversized bodies (`details: {reason: "request_too_large", max_bytes}` for JSON intake bodies), 429 for auth limits. |
| `internal_error` | 500, unexpected server failure. |
| `not_undoable` | 409, ineligible, already undone, deletion-invalidated or incompatible legacy decision. A target revision mismatch on an otherwise eligible decision returns `stale_version`. Undo of an applied agent action returns `not_undoable` with `details.reason` `target_changed` or `has_dependents`. |
| `fixture_read_only` | 501, mutation of a read-only fixture/official sample, agent proposal confirmation or action undo on a read-only sample, or any agent route in fixture mode. |
| `snapshot_busy` | 503, bounded consistency retries exhausted. |

* **Validation details.** A 422 validation error returns `details.errors: [{loc: (string | number)[], type: string}]` without English messages. The client uses `loc` to mark the affected fields.
* **`stale_version` details.** Use `details: {reason: string, version?: number, layout_version?: number, brief_version?: number}`. `reason` is a stable English identifier. `version`, `layout_version` and `brief_version` give the current graph, layout or brief revision where known. After the automatic refresh, the client shows an info toast meaning “数据已被更新，已为你载入最新版本，请确认后重试”.
* **Client display.** The client maps every code, and `reason` where defined, to zh-CN copy and never displays the server `message`. An unknown code uses generic zh-CN copy.
* **`network_error`.** The client synthesizes this code for transport failures, such as an unreachable server or a gateway 5xx without a JSON envelope. The server never sends it.

### Intake reason codes

`Source.error`, `ImageDraftEntry.error`, `SourceImportItem.error`, `SourceWarning.reason` and `details.reason` of intake `invalid_state` errors use these stable codes. The client maps each one to zh-CN copy and shows **处理失败，可重试** for an unknown code.

| Group | Codes |
| :--- | :--- |
| Image files | `empty_image`, `image_too_large`, `invalid_image_magic`, `image_not_sanitized` (new) |
| Documents and text | `empty_document`, `document_too_large`, `unsupported_document_type`, `document_mime_mismatch`, `binary_text_rejected`, `unsupported_encoding` (replaces `invalid_utf8`; clients map both), `empty_text`, `exceeds_max_chars`, `source_too_long`, `missing_reference_time` |
| PDF | `invalid_pdf_magic`, `empty_pdf`, `invalid_pdf`, `encrypted_pdf`, `pdf_too_many_pages`, `pdf_no_text_layer`, `pdf_garbled_text`; warning `pdf_image_only_pages` (new) |
| Web URL | `invalid_url`, `blocked_url`, `url_fetch_failed`, `unsupported_url_content`, `url_extract_empty` |
| Import manifests | `missing_idempotency_key`, `manifest_changed`, `payload_changed`, `item_too_large`, `import_too_large`, `upload_failed`, `request_too_large` (new), `source_canceled` (new) |
| Drafts and vision | `image_draft_changed`, `draft_expired`, `transcription_failed`, `vision_not_configured` (new), `vision_image_rejected` (new), `vision_image_omitted` (new), `vision_empty_result` (new) |
| Jobs and providers | `deepseek_quota_exhausted`, `embedding_quota_exhausted`, `interrupted_by_restart` (new), `assessment_unavailable` (new), `provider_rate_limited` (new), `provider_timeout` (new), `provider_unavailable` (new), `ingestion_failed` (new, unclassified chunk failure) |
| Busy and state | `source_busy`, `case_busy`, `unsafe_source_deletion`, `source_started` (new), `source_content_unavailable` (new) |

For URL intake, an upstream HTTP 403 returns `422 invalid_state` with `details.reason = "url_fetch_failed"` and numeric `details.upstream_status = 403`. The form displays the refusal. Deployments may configure both `WEB_FETCH_DOH_URL` (HTTPS with a certificate-valid IP literal) and `WEB_FETCH_FAKE_IP_CIDRS` (the deployment's synthetic address pools). Both default to empty. Only a hostname whose nonempty system DNS answers all belong to the configured pools triggers an independent A/AAAA lookup. The fetcher validates all resulting addresses and pins connections on every hop within the existing download deadline.

## Case event stream

* Live frames carry restart-safe `id: {generation_id}:{seq}` cursors. Sample and fixture streams use `sample:0`.
* Emit `graph.changed` only after the revision commits. Clear the replay buffer and close the case stream after deletion.
* With `?layout_events=true` send `layout.changed {layout_version}`. Otherwise use `resync {version, reason: "layout_changed"}` at the same cursor. Snapshot validators include the layout revision. Evidence pins use the graph revision.
* Keep the last 500 events and bounded per-subscriber queues. A failed resume sends `resync` with the latest known graph version, including on overflow. Idle streams send heartbeat comments every 15 s.

| Event | Payload | Notes |
| :--- | :--- | :--- |
| `hello` | `{version, cursor}` | Sent on connect in every mode. `cursor` is the current `{generation_id}:{seq}` in live mode and `"sample:0"` for samples and fixtures. |
| `resync` | `{version, reason}` | `reason` is `generation_mismatch`, `invalid_cursor`, `buffer_empty`, `buffer_evicted` or `queue_overflow` for a failed resume, or `layout_changed` for a legacy layout notice. |
| `graph.changed` | `{version}` | The committed graph revision. |
| `source.progress` | `{source_id, status, stage?, current_chunk, chunk_count, error?, reliability_tier?, tier_origin?, tier_reason?, title?, reference_time_ts?, reference_time_origin?, reference_time_reason?}` | Assessed metadata appears once it commits. `error` is an intake reason code. |
| `draft.progress` | `{draft_id, status}` | `status` is a `DraftStatus`. Cleanup of an expired draft sends `expired`. |
| `case.brief_updated` | `{version, text, updated_at_ts}` | The brief version, independent of the graph revision. |
| `layout.changed` | `{layout_version}` | Only with `?layout_events=true`. |
| `case.deleted` | `{}` | Terminal frame. |
| `case.deletion_pending` | `{}` | Terminal frame after cleanup fails with a committed deletion marker. Close the open case and refresh the directory so the owner can retry deletion. |

* The client coalesces `graph.changed` and refetches the entire latest snapshot, discarding older responses. First live `hello` refreshes sources, drafts, import receipts and the brief. On `resync` also refresh every in-progress item. Adopting a newer graph revision refreshes decisions, guarding against late reads. Apply brief updates by brief version, refresh layout-only changes without losing optimistic moves, and remove the case from local state on `case.deleted`.
* After a tab stays hidden for more than 60 s, the client closes its event stream. When the tab becomes visible again, it reconnects with its cursor, or performs a full refresh when the server answers with `resync`.
* The client stops reconnecting on `404` or `401`. A 404 means the case was deleted. A 401 hands control to sign-in.
* SSE uses CR, LF, or CRLF line delimiters and preserves Unicode line and paragraph separators inside JSON.
