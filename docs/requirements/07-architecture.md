# 07 · Architecture

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)

> Index: [README](README.md) · Depends on: [03](03-domain-model.md), [06](06-contradiction-policy.md) · Related: [08](08-data-contract-api.md), [13](13-setup.md)

```mermaid
graph TD
    FE["React / @xyflow/react / Zustand"]
    API["FastAPI routes · access · SSE · fixture mode"]
    Intake["Intake · excerpt location · chunk worker"]
    Extract["GraphExtractor · five stock primitives"]
    Review["RelationMatcher · reviews · adjudication"]
    Store["v2_store.py · graph and receipts<br/>neo4j_store.py · case and intake metadata"]
    Snapshot["Snapshot Builder · per-revision cache"]
    Agent["Investigation agent · tools · sessions · citations"]
    Auth["Auth · SQLite accounts and sessions"]
    DB[("Neo4j Community 5.26+")]
    Providers["OpenAI-compatible LLM / vision / embeddings"]

    FE <-->|"Snapshot · REST · SSE"| API
    API --> Intake
    API --> Review
    API --> Snapshot
    API --> Agent
    API --> Auth
    API --> Store
    Intake --> Extract
    Intake --> Review
    Intake --> Store
    Review --> Store
    Snapshot --> Store
    Agent --> Snapshot
    Agent --> Review
    Agent --> Store
    Store <--> DB
    Extract -->|"Scoped Entity reads"| DB
    Extract --> Providers
    Intake --> Providers
    Review --> Providers
    Agent --> Providers
```

## Module boundaries

| Module | Responsibility |
| :--- | :--- |
| `app/graph/` | Owns the version-locked `GraphExtractor`, ontology, Graphiti-compatible LLM and embedding clients, and scoped entity-resolution read port. All `graphiti_core` imports live here. |
| `app/intake/` | Validates and stores sanitized files, normalizes text, extracts PDF text off the event loop, manages imports, image drafts, `rate_source` and deterministic chunking. Runs the per-case FIFO worker and coordinates source deletion. Locates evidence excerpts by embedding chunk sentences once and comparing against claim text. If no match clears the threshold, use the whole chunk and mark the excerpt unlocated. |
| `app/review/` | Owns `RelationMatcher`, per-pair classification and replay semantics, and Rule 1A projection. Uses VeriTrace types and the scoped store. |
| `app/v2_store.py` | Owns scoped graph Cypher and constraints, short claim and publish transactions, durable receipts, graph reads, and version and existence CAS for analyst edits, review resolution and decision undo. |
| `app/neo4j_store.py` | Stores scoped `IG_*` metadata for cases, sources, imports, image drafts and layouts. |
| `app/snapshot/` | Builds and caches the read-only effective graph per revision, including projected endpoints, valid excerpt summaries, a separate analyst record, the derived `is_unsourced_hypothesis` flag, review flags and entity overlays. Projects `sources` with runtime progress on every response, outside the cached graph projection. Omits embeddings and episode bodies from the snapshot. |
| `app/agent/` | The [F6](features/F6-investigation-agent.md) investigation agent: the single tool-calling loop, a fresh model conversation per user turn with a deterministic dossier (original text only for small cases, the quote-first dossier for large cases) and a branch digest, the tool set by case size (`lookup` and `act` only for small cases), the per-session permission modes, the 8 tools, edge-free session-tree storage (`:VT_AgentSession` / `:VT_AgentNode`), the versioned domain-agnostic system prompt, citation validation and the turn SSE. Read tools use the snapshot builder and cache at the latest committed revision. Official samples read source text through `V2FixtureRepository`. `act` calls the existing case services (relations, visibility, tags, merges, review resolution, time edits and decision undo) under their case lock and CAS, commits the node receipt in the same transaction, and never writes graph Cypher itself. Model calls go through `app/providers.py`. It replaces the retired `app/qa/`, including the fixed context assembly in `app/qa/v2_context.py`. |
| `app/api/` | Routes, case-level orchestration, access and CSRF checks, fixture handling and SSE. Publishes `graph.changed {version}` after committed graph changes. Intake also emits source progress. |
| Shared configuration and contracts | `app/config.py` owns settings and isolation. `app/providers.py` owns OpenAI-compatible provider configuration. `app/v2_schemas.py` defines the Pydantic models used by OpenAPI. Frontend types in `frontend/src/api/types.ts` and `frontend/src/api/time-edits.ts` match the contract 1:1 by hand. See [08](08-data-contract-api.md). |

## GraphExtractor

Create an unsaved, case-scoped episode from the chunk and its source reference time. Disable telemetry with `GRAPHITI_TELEMETRY_ENABLED=false` before importing Graphiti. Use the following five stock `graphiti-core==0.31.2` primitives in this order, split into two stages with the prefetch boundary between steps 2 and 3.

| Step | Stage | Primitive | Contract |
| :--- | :--- | :--- | :--- |
| 1 | `extract_raw` | `extract_nodes` | Extract raw entities using the pinned ontology and extraction instructions. |
| 2 | `extract_raw` | `extract_edges` | Extract claims using the raw extracted nodes. Materialize any omitted endpoint as a raw node. |
| 3 | `lookup` | `resolve_extracted_nodes` | Perform scoped, read-only `:Entity` resolution for all raw nodes, including materialized endpoints, manual entities and merged members. Preserve original member identities. |
| 4 | `lookup` | `resolve_edge_pointers` | Apply the combined UUID mapping to the claims and preserve original member endpoint UUIDs. |
| 5 | After matching | `extract_attributes_from_nodes` | Update in-memory entity attributes and summaries after matching, using only newly accepted relations. Exclude same-chunk duplicates and refuted or deleted inputs. |

* **`extract_raw`** depends only on the chunk text, source metadata and the case-pinned settings (brief, known aliases, case time zone and thinking level). It runs raw node and edge extraction, the per-claim metadata pass on raw endpoint names and types, and the embeddings of claims, chunk sentences and raw entity names. It reads no case graph state, so the worker may run it outside the case lock before the chunk's turn.
* **`resolve`** covers every step that depends on the current graph: scoped entity resolution (reading same-name entities and entity embeddings), deduplication, the `is_new` decision and the endpoint-signature check against resolved entity types. It runs serially when the chunk becomes current. Matching, review generation and publication follow it. It reuses the embeddings from `extract_raw`.
* A saved extraction result can reference an entity that was deleted later. On resume, discard that saved resolution and rerun `resolve` against the current graph. The chunk must not fail permanently for this reason.

Use an explicit per-claim metadata pass keyed by whitelisted input claim IDs. Validate the directed endpoint signature, explicit modality, nullable attribution, up to three grounded Chinese `auto_tags` and supplemental dates. The active metadata prompt must define all four modalities and the precedence `denied > suspected > planned > stated` ([05](05-time-and-fact-states.md#four-independent-axes)). Dates follow the source granularity rules in [05](05-time-and-fact-states.md#source-granularity-and-conversion). The model returns ISO values at the source's own granularity and code converts them. A value without an offset is local time in the case time zone. Any end must follow the effective display start. Pass the pinned case brief, known aliases, language policy and case time zone into extraction. The extractor and matcher use the same domain-independent ontology for live material and sample cases.

Metadata diagnostics are either blocking or advisory. Only blocking diagnostics remove an observation from automatic verification.

| Class | Effect | Diagnostics |
| :--- | :--- | :--- |
| Blocking | The observation is ineligible for Rule 1A. | Malformed metadata envelope or claim ID, missing or invalid modality, missing or malformed date fields, an invalid interval, and an endpoint signature that is invalid for the resolved entity types. |
| Advisory | Recorded on the observation. Eligibility is unchanged. | A Latin-only or otherwise invalid tag (dropped individually), an empty or malformed `asserted_by` (stored as null), an out-of-ontology edge name already normalized to `RELATED_TO`, and a local time without an offset that was interpreted in the case time zone. |

Unlocated excerpts remain ineligible for Rule 1A ([05](05-time-and-fact-states.md#rule-1a--auto-verification)).

The integration uses zero Graphiti monkey-patches and zero Graphiti database writes. `add_episode`, the native save paths and `bulk_utils` are outside the adapter. VeriTrace issues explicit field-level writes in `case_transaction`. Extraction output is staged in the chunk work area. Only the publish transaction makes an episode and its observations visible.

## Two short transactions and durable publication

One worker per case publishes one chunk at a time in FIFO order. Outside the case lock it may prefetch up to `INTAKE_PREFETCH_DEPTH` (default 2, `0` for strict serial processing) later chunks of the same source or the next queued source. Prefetch covers only `extract_raw` ([GraphExtractor](#graphextractor)). `resolve`, matching, review generation and publication run when the chunk becomes current. Input fingerprints and stale-plan recomputation keep reused prefetch work correct. Deleting or canceling a source discards its prefetched work ([F1](features/F1-source-intake.md#normalization-extraction-and-publication)). Give every claim and publish attempt a stable chunk identity and an attempt token. Acquire the `IG_Case` lock before checking or writing dependent resources in every case mutation.

1. **Claim.** In the first short transaction, claim the scoped `IG_Chunk` with the attempt token and read the baseline `IG_Case.version`.
2. **Compute outside the case lock.** Reuse a prefetched `extract_raw` result whose fingerprint still matches or run it now, then run `resolve`. Locate excerpts with sentence embeddings and run the 1-to-N `RelationMatcher`. Keep input fingerprints, candidate IDs and per-pair judgments in the `IG_Chunk` work area. Checkpoints are never published graph data. No model or embedding request runs under the case lock.
3. **Publish.** In the second short transaction, first look for a durable receipt for this chunk and token. Return it on same-token replay even after the case advances. Reject a mismatched or superseded attempt. Otherwise compare the baseline case version, attempt token and required target existence and revisions. On version drift, make no publication writes and recompute only the graph-dependent work that changed before retrying. On success, commit the episode, entities, relations, `source_excerpt` records, reviews, source progress, completion receipt and incremented case version together. Emit `graph.changed` after commit. A lost commit acknowledgment can therefore be retried without duplicating graph writes.

Analyst mutations, permanent deletion and intake publication share the same case lock order. Snapshot reads check the published version before and after scoped reads. On drift, retry or use a coherent revision cache that meets the current source-deletion floor. When neither is available, return `503 snapshot_busy`. A staged claim never appears in the effective graph. Agent read tools use the same consistency boundary at the latest committed revision, and permanent deletion invalidates pre-deletion data redacts stored agent quotes, results and answers that used a deleted source, and aborts running turns that used it ([F6](features/F6-investigation-agent.md#session-tree)). Clients refetch the full snapshot on `graph.changed`. SSE cursors use `{generation_id}:{seq}` with bounded subscriber queues. F3 scrubbing and F5 shortest-path BFS use only the loaded snapshot.

## Providers

- Keep `IntelGraphLLMClient` for DeepSeek compatibility. Use `OpenAIGenericClient` in `json_object` mode with a flat-JSON output instruction. Normalize at most two nested `properties` or `attributes` envelopes in structured metadata. Reject out-of-batch claim IDs and validate each field before persistence. Apply the Chinese output policy while retaining native entity names and aliases.
- Configure OpenAI-compatible LLM, vision and embedding endpoints. `LLM_MODEL` (default `deepseek-flash`) handles extraction and bounded source tiering. `LLM_PROVIDER_PROFILE` maps each `ThinkingLevel` (`off`, `low`, `medium`, `high`) to provider options. Select it per case for extraction and classification and per agent turn for F6. Default to `off`.
- The F6 agent uses OpenAI-compatible chat completions with `tools` (function calling) and plain-text answers, not `json_object`. Each user turn is a fresh conversation. Each call sets `max_tokens` from `AGENT_MAX_COMPLETION_TOKENS`. Streamed tool calls are assembled by `index`, at most 6 per response. Within a turn, the native tool messages and DeepSeek's `reasoning_content` stay in memory and are passed back in full. The forced final answer uses `tool_choice: "none"`. Reasoning text is never stored.
- Set thinking explicitly for DeepSeek. Its profile sends `extra_body={"thinking": {"type": "disabled"}}` for `off`, and `extra_body={"reasoning_effort": <level>}` for the enabled levels. The `none` profile accepts only `off` and sends no thinking parameters. Startup preflight and runtime use the same mapping.
- Use a pinned multilingual embedder with native dimension equal to `EMBEDDING_DIM`. The Bailian default is `qwen3.7-text-embedding` at 1024 dimensions. Use its OpenAI-compatible `/compatible-mode/v1` and batch at most 10 texts per request, preserving input order. Validate dimension and nonzero vectors. Re-embedding is required when changing model or dimension. Relation recall ranks scoped, structurally eligible relations with exact local cosine. It needs no global vector-index search.
- Every LLM, vision and embedding request, including those of the Graphiti extraction LLM and embedder clients, sets an explicit 60 s request timeout and at most two SDK retries, unless a shorter bound is specified, such as the 20 s source assessment in [04](04-sources-and-tiers.md). Intake classifies rate limits, timeouts, 5xx responses and connection errors as retryable and stores a reason code on failure ([08](08-data-contract-api.md#intake-reason-codes)).
- A process-wide `PROVIDER_CONCURRENCY_LIMIT` (default 8) bounds concurrent intake model requests across all cases, including assessment, extraction, embedding, matching and vision, so that several cases cannot saturate a provider. Interactive agent requests are not queued behind intake. `AGENT_MAX_ACTIVE_TURNS_PER_OWNER` bounds each account's concurrent agent turns ([10](10-non-functional.md)).
- Vision sends a request per draft via the OpenAI SDK with sanitized `image_url` parts, `json_object`, temperature 0 and thinking `off`. Validate individual image inputs before sending. If the provider identifies an invalid image in a failed batch, mark it failed and retry the others. See [04](04-sources-and-tiers.md).

## Isolation and privacy

- Use Neo4j Community 5.26+ without APOC and bind local services to `127.0.0.1`. Worktrees can share the instance. Scope all reads and writes to `Settings.group_id(case_id)` (`<namespace>__<case_id>`). Apply exact group scope before limit or ranking. Never run unscoped `clear_data()` or unscoped `DETACH DELETE`.
- Match `IG_Case.namespace` and `(namespace, owner_id)` exactly using indexes. Use indexed resource-owner lookup. Resolve linked-worktree namespaces locally and fail if the inferred namespace is ambiguous. Read secrets through settings and keep local environment files outside version control. See [13](13-setup.md).
- In live mode with `AUTH_REQUIRED=true`, `app/auth.py` stores users and sessions in `backend/data/<namespace>/auth/identity.sqlite3`. Use `SameSite=Strict` cookies, enforce `AUTH_TRUSTED_ORIGIN` CSRF checks when proxied, serve private responses with `Cache-Control: private, no-store`, and tear down session streams on logout. Ownerless legacy cases remain outside authenticated access pending a separate ownership migration.

## Run modes and Rule 3A

Run one API process per live namespace with `--workers 1`. Intake scheduling and SSE subscriptions are process-local.

| Mode | Behavior |
| :--- | :--- |
| `APP_MODE=live` | Full pipeline with optional auth. `LIVE_SAMPLE_CASE_IDS` can mount designated read-only official samples, including `scenario-a-nvidia` and `scenario-b-lk99`, with the F6 agent enabled without `act`. Access sample evidence with case-scoped routes. |
| `APP_MODE=fixture` | Serves frozen v2.1 snapshot and evidence bundles offline, with no Neo4j or model calls. Ignores `AUTH_REQUIRED`. Mutations and agent routes return `501 fixture_read_only`, and the UI hides **AI 分析**. SSE sends `hello {version, cursor: "sample:0"}` and `: ping` keepalives. Browser tests mock the agent turn SSE at the network layer. |

Rule 3A uses the same absolute-time v2.1 bundle format for both modes. Active official samples (`fixtures/nvidia/` and `fixtures/lk99/`) use the v2.1 DTOs. `fixtures/archive/` keeps the source sets and `manifest.json` of the remaining domains, including Rainy Manor, as input for generalization evaluation and seeding outside the active v2 loader. The v2 loader removes `story` mode and the legacy non-general templates.
