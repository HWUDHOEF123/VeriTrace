# 03 · Domain Model

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)

> Index: [README](README.md) · Depends on: [01](01-overview.md) · Related: [04](04-sources-and-tiers.md), [05](05-time-and-fact-states.md), [06](06-contradiction-policy.md)

## Core objects

VeriTrace owns all durable graph writes. `GraphExtractor` uses the Graphiti-compatible entity read shape for resolution.

| Label | Meaning |
| :--- | :--- |
| `:VT_Relation` | A directed, citable claim with a stable `id`, original member endpoints, `relation_type`, `predicate` and `origin` (`RelationOrigin` is `extracted` or `manual`). A change in verification state preserves identity. The relation owns `hidden`, `tags_override` and its other analyst field overrides. |
| `:VT_Evidence` | A `SourceRecord` with required `record_kind` of `source_excerpt` or `analyst_record`. A source excerpt is an immutable observation from an ingested source. An analyst record preserves the analyst's input. Permanent deletion may remove either kind. |
| `:VT_ReviewItem` | An open or historical `conflict` or `timeline_proposal` with role-typed participants. See [06](06-contradiction-policy.md). |
| `:Entity` | Extracted or analyst-created, keyed by stable `uuid`. The Graphiti-compatible shape includes `name`, `group_id`, `created_at`, `summary`, `name_embedding` and core ontology labels. VeriTrace metadata includes `vt_origin` and `vt_manual_notes`. |
| `:Episodic` | Published episode for a source chunk, named `{source_id}:{chunk_index}` and anchored to the source's `reference_time`. |
| `:IG_Case` | Case identity, owner, time zone, brief and thinking settings. Stores indexed `namespace` and `(namespace, owner_id)`, monotonic `version`, `schema_version="2.1"` and `source_deletion_version`. |
| `:IG_Source`, `:IG_Chunk` | Source metadata and normalized text references, and per-chunk offsets, claim/attempt, replay audit and durable commit receipt. See [04](04-sources-and-tiers.md) and [F1](features/F1-source-intake.md). |
| `:IG_Import`, `:IG_ImportItem`, `:IG_ImageDraft` | Batch manifest, per-item intake progress and image transcriptions awaiting confirmation. |
| `:IG_Decision` | Audit of analyst actions. A reversible action records before/after fields and target revisions. An optional internal `origin_json` records F6 agent provenance and is projected into `DecisionRecord.inputs`. Permanent deletion is recorded as an irreversible decision and can invalidate dependent undo entries. |
| `:VT_AgentSession`, `:VT_AgentNode` | [F6](features/F6-investigation-agent.md#session-tree) agent session trees: a session per account with its `last_leaf_id`, and its `user`, `assistant`, `step`, `action` and `proposal` nodes. Edge-free: nodes link only by `session_id`, `turn_id`, `parent_id` and `seq` properties. Unique by `(group_id, id)`, indexed on `(group_id, owner_id)` and `(group_id, session_id)`, and filtered by `owner_id`. Outside `SnapshotV2`. They do not advance the case revision. Case deletion removes them. |
| `:IG_EntityOverlay`, `:IG_Layout` | Entity display overrides (`display_name`, `hidden`, `first_seen_override_ts`) stay on the overlay, keyed by entity identity. Layout stores positions separately, including positions for merged members. |

In authenticated live mode, per-namespace SQLite stores accounts and sessions. Neo4j stores the case's `owner_id`. See [07](07-architecture.md).

## Relationships and identities

| Pattern | Rule |
| :--- | :--- |
| `(:VT_Relation)-[:FROM]->(:Entity)` and `(:VT_Relation)-[:TO]->(:Entity)` | Store the directed original member UUIDs. |
| `(:VT_Evidence)-[:SUPPORTS]->(:VT_Relation)` | Each source record has exactly one same-case owning relation. A relation can have multiple `source_excerpt` records and at most one `analyst_record`. |
| `(:VT_Evidence)-[:FROM_SOURCE]->(:IG_Source)` | Only `source_excerpt` records have this link. Each excerpt links to its real same-case source. |
| `(:VT_Relation)-[:DERIVED_FROM]->(:VT_Relation \| :IG_Source)` | Records manual reasoning lineage. Excluded from Rule 1A corroboration. |
| `(:Entity)-[:VT_MERGED_INTO]->(:Entity)` | At most one active parent per member. Links stay within one group, are acyclic, and store `merge_id` and `created_at_ts`. |
| `(:Episodic)-[:MENTIONS]->(:Entity)` | Records which original members the chunk mentions. |
| `(:VT_ReviewItem)-[:CONFLICT_MEMBER]->(:VT_Relation)` | Identifies members of a `conflict`. |
| `(:VT_ReviewItem)-[:TARGET]->(:VT_Relation)` | Identifies the existing relation that a `timeline_proposal` proposes to end. |
| `(:VT_ReviewItem)-[:TRIGGER_RELATION]->(:VT_Relation)` | Identifies a triggering relation. A proposal has exactly one trigger role. |
| `(:VT_ReviewItem)-[:TRIGGER_EVIDENCE]->(:VT_Evidence)` | Identifies a triggering `source_excerpt` on the target relation when that excerpt proposes its end. Mutually exclusive with `TRIGGER_RELATION`. |

Scope every node and query to `group_id = Settings.group_id(case_id)` (`<namespace>__<case_id>`). Never run unscoped `clear_data()` or unscoped `DETACH DELETE`.

On Neo4j Community 5.26+, create composite `UNIQUE (group_id, id)` constraints on `:VT_Relation`, `:VT_Evidence`, `:VT_ReviewItem` and `:IG_Chunk`. Create `UNIQUE (group_id, name)` on `:Episodic`. Uniqueness constraints permit missing properties. The application write boundary must reject a missing, null or blank `group_id`, `id` or episode `name` before issuing Cypher. Each required identity component must be a string.

## Source records

- `source_excerpt` preserves `group_id`, `id`, `source_id`, `origin_key`, chunk and episode references, original member endpoint UUIDs, excerpt and offsets, raw extracted text, modality, attribution, automatic tags, claim time and original dates. Excerpt counts and projections use only valid records with a real source chain. A valid unlocated excerpt is still traceable to the chunk.
- `analyst_record` is created atomically with a native manual relation. It stores `id`, `record_kind`, the submitted `statement` and `modality`, `created_at_ts` and an optional `note`, in addition to its scoped identity and owner. A migrated record may have unknown creation time. Its only outgoing binding is `SUPPORTS`. Source fields such as `source_id`, `origin_key`, `reliability_tier`, `chunk` and `located` are absent. It contributes no independent source for Rule 1A.

## Field ownership and precedence

1. **Original records.** Source excerpts preserve what the source yielded. Relation edits leave excerpts and the original analyst record intact.
2. **Manual overrides.** An explicit analyst override takes precedence for its field. Relation overrides stay on `:VT_Relation`. An empty `tags_override` clears displayed tags. A reset restores the automatic value where a reset is supported. Review, time, merge and split decisions record the fields they touch. Manual edits in relation details also record reversible `IG_Decision` entries: manual verification or refutation (including a reset to automatic verification), statement edits and tag edits. Source and object deletions record irreversible decisions for the audit trail only.
3. **Deterministic projection.** For fields without overrides, derive effective values from surviving evidence and the current reviews. Apply Rule 1A, derive confidence independently, select display tags and calculate `evidence_count`, `independent_origin_count` and `best_source_tier` from the same published revision. Relation tags support search and display. Matching, time bounds and corroboration use their own inputs. See [05](05-time-and-fact-states.md).

The snapshot exposes projected `from_entity` and `to_entity` and the original `raw_from_entity` and `raw_to_entity`, along with excerpt summaries, a nullable analyst record, `is_unsourced_hypothesis`, lineage and independent review flags. Its DTO is defined in [08](08-data-contract-api.md).

## Ontology

The six `EntityType` values are `Person`, `Organization`, `Location`, `Object`, `Event` and `Concept`. They are shared across domains. If no core label is available, display the entity as `Concept` with `未分类`. If several apply, the first in this order wins.

The `relation_type` values shared across use cases provide the 11 canvas categories. Extraction validates each claim's directed endpoint signature. `predicate` describes the claim more specifically than its visual category.

| Category | Meaning |
| :--- | :--- |
| `AFFILIATED_WITH` | Role or membership |
| `SOCIAL_TIE` | Family, personal or business relationship |
| `LOCATED_AT` | Whereabouts |
| `PARTICIPATED_IN` | Participation in an event |
| `OCCURRED_AT` | Location of an event |
| `OWNS` | Ownership or possession |
| `TRANSFERRED` | Movement of money or goods |
| `COMMUNICATED_WITH` | Contact between parties |
| `CAUSED` | Causal relationship |
| `INVESTIGATES` | Investigation of a party |
| `RELATED_TO` | Fallback for other grounded relations |

The `general` extraction configuration covers every domain. Pin extraction configuration, case brief, known aliases and case time zone for the job. The metadata pass preserves explicit `modality`, nullable `asserted_by` and up to three grounded Chinese `auto_tags`. Rule 3A removes the legacy non-general template registry from the active v2 loader.

## Merge projection and selective split

- A merge links same-type entities in the same case. A batch attaches each selected noncanonical root to the chosen root in one case revision and records one reversible decision. Each new link has its own split ID. Existing member trees stay attached to their roots. The read path follows active parents, collects aliases and member display metadata, and uses the root's overlay and layout. It preserves each original member's UUID, overlay and saved position.
- Relations and observations always retain original member endpoint UUIDs. The snapshot and F5 paths project the active roots. `SAME_RELATION` may attach new evidence only when the original endpoint identities are compatible. Synonymous relations with distinct original members may group visually under merged roots and keep independent relation IDs.
- Selective split detaches the chosen member and its subtree. Relations and evidence stay attached to their original endpoints and retain their IDs. Undo verifies current topology and target revisions before restoring all links changed by the decision and any changed root display name. Missing members, later dependent changes and cycles block restoration.

## Permanent deletion

Source deletion and graph object deletion are case-scoped, previewed and atomic. Rule 2A defines what survives source deletion in [04](04-sources-and-tiers.md). Deleting graph objects cascades to incident relations, their source records, and reviews whose required roles disappear. Preview expands a selected merged group to its members. Object deletion preserves the source documents and their published episodes, and removes mentions of deleted entities. The publish transaction updates the case revision, records an irreversible deletion decision and blocks undo entries whose targets or required provenance were removed.

## Retired v1 schema

The v2 loader uses the preceding topology. Retired v1 forms are `:RELATES_TO` (Graphiti fact relationship), `:IG_FactSupport`, `:IG_Conflict`, `:IG_ConflictClaim`, `:IG_UnconfirmedClosure`, `:IG_PolicyDecision`, `:IG_ManualFact`, `:IG_Hypothesis`, `:IG_FactTagOverlay`, `:IG_FactVisibilityOverlay` and `:IG_Merge`. Their v2 replacements are the unified relation, evidence and review records, relation-owned overrides, `:IG_Decision` and `[:VT_MERGED_INTO]`.
