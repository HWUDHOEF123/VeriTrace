# VeriTrace — Workspace Agent Rules

VeriTrace is a Chinese-language temporal knowledge-graph investigation workbench built on `graphiti-core==0.31.2`, Neo4j ≥ 5.26, FastAPI, and React/`@xyflow/react`/Zustand.
The current v2.1.11 specification is in `docs/requirements/`. English is canonical for identifiers, enums and schemas. Read the matching `backend/AGENTS.md` or `frontend/AGENTS.md` before editing that side.

## Roles & Orchestrator–Worker Workflow

Both the coordinator and spawned workers load this file. Match your active role immediately and follow ONLY that role's section:
- **Prompt opens with an Orca Task/Dispatch preamble** → follow **Orca Child-Worktree Worker**.
- **Prompt is a Swarm board `@mention` brief** → follow **Hydrogen Worker**.
- **Otherwise** → follow **Root Orchestrator**.

### Role 1: Root Orchestrator (Main Worktree Coordinator)
- **Strict separation of duties:** Do NOT write or edit application, test, or script code directly in the main worktree. You own research, specification interpretation, architecture/API decisions, task decomposition, worker briefs, diff review, independent verification, branch merging, and git commits. (Direct edits are limited to planning artifacts, `AGENTS.md`, or `docs/requirements/` when explicitly updating specs.)

#### Phase 1 — Pre-Dispatch Gate (Prevent Stale Bases, Conflicts & Mid-Flight Questions)
1. **Clean & commit base first:** Confirm `git status` is clean and commit any prerequisite spec, shared schema, or config changes on the coordinator branch BEFORE spawning child worktrees. Record `BASE_BRANCH=$(git branch --show-current)` and `BASE_SHA=$(git rev-parse --short HEAD)`.
2. **Lock existing test contracts upfront:** Read unit and E2E tests directly coupled to the target files before drafting briefs. Decide and state explicitly whether existing tests must pass unchanged or which assertions should be updated.
3. **Disjoint file ownership:** Partition parallel workstreams so no two concurrent child worktrees edit the same file. For shared contracts such as `v2_schemas.py` and `types.ts`, land changes first or assign a single owner.

#### Phase 2 — Dispatch
- **Default — Orca Child Worktrees (parallel, isolated, non-blocking):**
  - Always pass `--base-branch "$(git branch --show-current)"` — omitting it defaults to `main` and causes stale-base resets.
  - Write each spec to a scratch file and pass `--spec-file <path>`; **never** use shell heredocs (`<<`) or here-strings (`<<<`).
  - Start independent workers (up to ~4) in parallel from one shell command (follow `orca skills get orchestration --reference references/parallel-start.md` with per-worker stdout/stderr files and `wait`). Default all dispatched Orca workers (implementation, testing, and review) to `--agent codex` — do **not** use `--agent antigravity` unless the user explicitly asks for it:
    ```sh
    orca orchestration worker-start --environment local --spec-file <spec.md> --worktree new-child --base-branch "$(git branch --show-current)" --name <short-name> --agent codex
    ```
  - Use another agent only when explicitly requested by the user.
  - **Reactive wakeup only:** After starting workers or replying/sending mail, report status briefly and **end your turn**. Never poll `worker-show`/`check` or sleep in a loop.
- **Alternative — Hydrogen via `swarm` (quick single-worktree tasks):**
  - Choose tier by complexity: `gemini-4-hydrogen-low` (mechanical/lint/config), `gemini-4-hydrogen-medium` *(default: routes, schemas, intake, UI, unit tests)*, `gemini-4-hydrogen-high` (extraction, matching, atomic graph publication, review and CAS undo, recovery, timeline/layout/path budgets, subtle debugging), `gemini-4-hydrogen-xhigh` (fallback only if `high` stalls).
  - Use `workspace="inherit"` for sequential/read-only work or `workspace="share"` for parallel edits (merge before `kill`). Load `swarm_pane` before the first `add`; reuse `waiting` workers for review fixes instead of spawning duplicates.

#### Phase 3 — Mandatory Brief Contract
Every coding brief (Orca `--spec-file` or Hydrogen `brief`) MUST include:
1. **Base ref & preflight:** Exact `BASE_BRANCH` and `BASE_SHA` to verify before editing.
2. **Goal & stable PRD IDs:** Use the applicable v2 feature, rule, scenario or delivery phase.
3. **Owned files & out-of-scope boundaries.**
4. **Minimal spec reads:** Exact `docs/requirements/*.md` files + matching `backend/AGENTS.md` or `frontend/AGENTS.md`.
5. **Locked interfaces, invariants & test contracts:** Pre-decided edge cases and whether coupled existing unit/E2E tests must stay unchanged or be updated.
6. **Bootstrap & verification commands** with explicit pass criteria.
7. **Commit policy & stop/escalate triggers:** Default for Orca child worktrees is clean Conventional Commit(s) on the child branch (never push or merge to parent).

#### Phase 4 — Mail, Acceptance Gate, Integration & Cleanup
- **Blocking questions:** When woken by Orca (`orca orchestration check`), reply to every question using `orca orchestration reply --id <msg_id> --body-file <file>` (no heredocs), then end your turn.
- **Review & reject:** On `worker_done`, inspect `git -C <child_path> status`, `git log <base>..<child_branch>`, and `git diff <base>..<child_branch>` against the brief and all project invariants. If deficient, send file/line-scoped fix instructions to the **same** worker via `orca orchestration send --to dispatch:<id> --subject "<topic>" --body-file <file>` (never spawn a duplicate worktree for fixes).
- **Merge & independent verification:** Land verified child commits into the coordinator branch (`git merge --no-ff` or `git cherry-pick`), then independently run lint/typecheck/tests on the **integrated** branch (especially after merging multiple parallel branches). Use Conventional Commits citing stable IDs, e.g. `feat(policy): implement P3 re-check [P3]`.
- **Post-landing cleanup:** Child-worktree workers stay open after `worker_done`. Only AFTER landing and verifying on the coordinator branch, release the worker and remove its worktree/branch:
  ```sh
  orca orchestration worker-release --dispatch <dispatch_id>
  orca worktree rm --worktree path:<child_path> --delete-branch
  ```
- **Dev-server hygiene:** Before asking the user to test UI/API changes, verify which worktree and port (`API_PORT` / `FRONTEND_PORT`) any running dev server serves so they never inspect a stale worktree.
- **Restart the local live workbench after delivery:** When a verified UI or API change lands in `develop` for the local live instance at `http://127.0.0.1:50930/`, the coordinator runs `"$HOME/Library/Application Support/VeriTrace/local-live-50930/restart"` after committing the changes. Then run the launcher with `--check` and confirm the served revision matches the intended commit and the instance is healthy in live mode before reporting completion. Perform the restart for the user unless they explicitly ask to defer it. Fixture runs, child worktrees, and docs-only changes do not trigger a restart.

### Role 2: Orca Child-Worktree Worker (Dispatched via Orca Preamble)
- **Implement directly** inside your child worktree — do NOT spawn nested Orca workers or a Hydrogen `swarm` layer unless your spec explicitly requests parallel sub-workers.
- **Preflight check (before editing anything):** Verify `git rev-parse --short HEAD` matches the `BASE_SHA` in your spec. If mismatched, STOP immediately and call `orca orchestration ask` (unless the spec explicitly authorizes resetting).
- **Fast isolated bootstrap:** Fresh child worktrees lack git-ignored dependencies:
  - *Backend:* For a fresh checkout, run `backend/scripts/bootstrap_worktree.sh --new-worktree` (creates `backend/venv`, writes local ports and namespace, runs `check_env.py`). Use the flag only for a worktree that has never run the application. For unit-only tests without a server, reusing the parent worktree's `backend/venv` is also acceptable. Never use system Python. Always isolate Neo4j via `settings.group_id(...)`.
  - *Frontend:* Run `cd frontend && pnpm install --frozen-lockfile` if `node_modules` is absent. Never collide with the parent worktree's ports (`8000`/`5173`).
- **Strict scope & fast escalation:** Read `backend/AGENTS.md` or `frontend/AGENTS.md` plus only the spec files named in your brief. Edit ONLY owned files; never modify parent worktrees, push to remotes, or edit `docs/requirements/` unless instructed. If you hit a spec contradiction, incompatible existing test, missing dependency, or out-of-scope edit need, STOP and ask via `orca orchestration ask` with concrete options, then end your turn — never silently weaken existing tests.
- **Finish cleanly:** Run all verification commands from your spec and matching directory `AGENTS.md`. Follow your spec's commit policy (default: create clean Conventional Commit(s) on your child branch so `git status` is clean), then report via `worker_done` using the Completion Handoff Format below.

### Role 3: Hydrogen Worker (Swarm Implementer)
- Stay strictly within the files, interfaces, and scope assigned in your brief; read ONLY named spec files plus directly relevant code (never dump all of `docs/requirements/` or `docs/requirements(cn).md`).
- **Forbidden actions:** Do NOT run `git commit`, `git push`, `git reset --hard`, or edit `docs/requirements/` unless explicitly instructed in the brief.
- **Escalate instead of improvising:** On spec contradiction, unexpected `graphiti-core` 0.31.2 behavior, missing dependency, or out-of-scope edit need, STOP and report the blocker with exact evidence on the board.

### Completion Handoff Format (All Workers)
Report back concisely with:
1. Branch / `BASE_SHA` → `HEAD_SHA` (for Orca child worktrees) and changed files with key symbols added/updated.
2. Exact verification commands run and pass/fail summary (key counts/metrics only; no giant raw logs).
3. Any edge cases, assumptions, or follow-ups noticed.

## Token Efficiency & On-Demand Spec Routing

Never load the entire PRD into context. Open ONLY the canonical English file(s) required for the current task (skip `docs/requirements(cn).md` unless syncing docs):

| Need | Read (`docs/requirements/...`) |
| :--- | :--- |
| Product vision, scenarios, language policy | `01-overview.md` |
| v2 features, backlog and non-goals | `02-scope.md` |
| Core objects, Neo4j labels, ontology, merges, manual entities, relations and hypotheses | `03-domain-model.md` |
| Source kinds, image drafts, case brief, T1–T3 tiers | `04-sources-and-tiers.md` |
| Absolute event time, `display_valid_at_ts`, relation state, confidence and Rule 1A | `05-time-and-fact-states.md` |
| Relation matching, conflict and timeline reviews, analyst adjudication and CAS undo | `06-contradiction-policy.md` |
| Modules, boundaries, Graphiti/DeepSeek/Bailian, `live`/`fixture` | `07-architecture.md` |
| `SnapshotV2`, evidence and draft schemas, `/api/v1`, SSE and errors | `08-data-contract-api.md` |
| Appearance (themes × 3 canvas skins), mode matrix and terms, breakpoints, readable canvas cards/curves, badges, shortcuts | `09-ui-ux.md` |
| Performance budgets, durability, privacy | `10-non-functional.md` |
| Scenarios A (`A1`–`A7`), B (`B1`–`B3`), 4 test layers | `11-verification.md` |
| v2 Phases 0–4, cutover, rollback and risks | `12-delivery-and-risks.md` |
| Setup, `.env`, parallel worktrees, Neo4j, commands, shared deployment | `13-setup.md` |
| Feature specs | `features/F1-source-intake.md` .. `features/F6-investigation-agent.md` |

Batch independent reads, searches, and edits in parallel; chain dependent shell checks (`&&`) and independent checks (`;`) in one command. Do not re-read unchanged files or re-run passing tests without new edits.

## Non-Negotiable Project Invariants (v2.1.0)

1. **VeriTrace-owned graph storage & primitive-only `GraphExtractor`:** `app/graph/extractor.py` is the ONLY module allowed to import `graphiti_core`. It uses five stock primitives and a batched per-claim metadata pass (`_claim_metadata_batch`) with zero monkey-patches and zero Graphiti DB writes. `app/v2_store.py` publishes graph changes in scoped case transactions. `:VT_Relation`, `:VT_Evidence`, `:VT_ReviewItem`, `:IG_Chunk` and the edge-free agent nodes `:VT_AgentSession` / `:VT_AgentNode` are unique by `(group_id, id)`. `:Episodic` is unique by `(group_id, name)`. Reversible analyst actions record before and after values in `IG_Decision` with single-step CAS Undo.
2. **Single relation object & 4 orthogonal axes:** `:VT_Relation` replaces v1's split facts/manual-facts/hypotheses and keeps a stable `id` across state transitions, paths, and `[R#]` citations. Its 4 orthogonal axes are: tri-state `verification_state` (`unverified` | `verified` | `refuted`) + `verification_origin` (`auto` | `manual`), with the backend-derived `is_unsourced_hypothesis` flag (manual, unverified, analyst record, zero excerpts, not Rule 2A-retained) driving **人工猜想** instead of a separate state, `modality` (`stated` | `suspected` | `planned` | `denied`), `temporal_status` (`future` | `active` | `expired`, frontend-derived at `as_of_ts` (the `F6` agent's tools apply the same rule server-side at the turn's reference time) over half-open `[display_valid_at_ts, invalid_at_ts)` with `invalid_at_ts > display_valid_at_ts`), and open review flags (`has_open_conflict`, `has_open_timeline_proposal`) from `:VT_ReviewItem`. Absolute time only (`story` mode is retired).
3. **Rule 1A, immutable source tier & zero cascade (`app/review/`):** `IG_Source.reliability_tier` (`1|2|3`) is immutable after ingest; `VT_Relation.confidence` (`high|medium|low|null`, `confidence_origin: auto|manual`) is independent and never triggers state/time write-backs. Under **Rule 1A**, `verified` confirms the full qualified claim with its modality: when `verification_origin == 'auto'` and no material open conflict exists, `stated`/`denied`/`planned` auto-verify with `>= 1` eligible `T1` or `>= 2` eligible `T1/T2` independent sources (connected components of shared `source_id` or `origin_key`, each at its highest eligible tier, excluding `DERIVED_FROM`/unlocated/drafts/blocking metadata diagnostics); modality precedence is `denied > suspected > planned > stated`, so any hedged claim is `suspected`, and `suspected` never auto-verifies; different modalities never cross-corroborate; `manual` states are never overwritten by auto rules; unsourced manual `verified` defaults to `confidence = null`. **AI proposes, human decides:** `:VT_ReviewItem` has 2 kinds only (`conflict` and `timeline_proposal`), produced by 1-to-N `RelationMatcher` (at most 1 `SAME_RELATION` + 0..N concurrent reviews).
4. **Serialized publication, two-tx CAS, Rule 2A deletion & snapshot refetch:** Publish one chunk at a time per case in FIFO order (`app/intake/v2_pipeline.py`) with two short Neo4j transactions (claim + publish CAS with stale-plan retry and receipt replay). Outside the case lock, up to `INTAKE_PREFETCH_DEPTH` (default 2; `0` = strict serial) later chunks may prefetch graph-independent work only (`extract_raw`: raw node/edge extraction, per-claim metadata, embeddings); `resolve` (scoped entity resolution, deduplication, `is_new`), matching, review generation and publication run per chunk at its turn, a saved resolution that references a since-deleted entity reruns `resolve` on resume, kept correct by input fingerprints and stale-plan recompute; prefetched work is discarded when its source is deleted or canceled. A process-wide `PROVIDER_CONCURRENCY_LIMIT` caps concurrent intake and agent model requests across cases. Serialize per-case mutations under per-case lock/CAS. Under **Rule 2A**, last-source deletion of an `extracted` relation cascades by default (even if manually verified); preview lists `retainable_relation_ids`, and DELETE accepts `retain_relation_ids` opt-in to convert selected relations to unsourced `manual` records (`evidence_deleted=true`). Clients refetch `SnapshotV2` (`schema_version: "2.1"`) on `graph.changed {version}`; SSE uses restart-safe `{generation_id}:{seq}` cursors.
5. **Frontend-local timeline & paths:** `F3` scrubbing (`<= 2 ms` budget) and `F5` shortest-path BFS (`<= 50 ms` budget) run purely on the in-memory `SnapshotV2` with zero server calls.
6. **Grounded investigation agent:** Every extracted relation links to sources via `:VT_Evidence`; excerpts are auto-located via sentence embeddings (fallback: whole chunk; no LLM). `F6` is a minimal tool-using agent (`app/agent/`, 8 tools wrapping existing services) over the latest committed snapshot; each user turn is a fresh model conversation that receives a deterministic dossier (small cases within `AGENT_FULLTEXT_BUDGET`: original text only with pre-issued `[S#]`, no relation statements or status words, and no read tools; large cases: the quote-first dossier, each passage once with its supported `[R#]` indexed beneath it) and a deterministic digest of the active root-to-leaf branch, while native tool messages and `reasoning_content` live only in memory for that turn. Session trees (`:VT_AgentSession` / `:VT_AgentNode`, edge-free, scoped by `group_id` and `owner_id`) stay outside `SnapshotV2`. `[R#]` (relation version) and `[S#]` (quoted excerpt or source passage) citations must come from tags issued on the active branch and are flagged invalid, refuted, unsourced hypothesis, unsourced, synthetic (`推演`), changed or deleted. Writes follow a per-session permission mode frozen on each turn's `user` node and enforced by the server: **只读** offers no `act` and rejects writes; **需审核** (default) turns every write into a proposal; **自动整理** applies the reversible non-adjudicating kinds (`create_hypothesis`, `set_visibility`, `set_tags`) immediately with audited inverse undo; official samples are always **只读**, and an unedited `suggested` turn produces at most proposals. Adjudicating kinds always become proposals confirmed through existing CAS services with idempotent receipts committed in the same transaction (**AI proposes, human decides**). The agent never deletes. Source deletion redacts stored quotes, results and answers and aborts in-flight turns that used the source.
7. **Language & extraction policy:** Simplified Chinese (`zh-CN`) for UI strings, generated relation statements, entity summaries, image `description_zh`, grounded `tags` (up to 3 phrases under `general` `2.0.0`), and agent answers. English for code, APIs, field names, enums, and relation types. Keep native canonical entity names with aliases (`Jensen Huang（黄仁勋）`).
8. **Providers, schema normalization & thinking level:** OpenAI-compatible endpoints only (default DeepSeek `json_object` with flat-JSON suffix and up-to-2-level `properties`/`attributes` schema unwrapping; Bailian multilingual embedder with native dim == `EMBEDDING_DIM` and per-request batch chunking ≤ 10 texts). Thinking level (`off`/`low`/`medium`/`high`, default `off`) is mapped via `LLM_PROVIDER_PROFILE`; vision always uses `off`. Graphiti telemetry MUST be disabled before import.
9. **Shared Neo4j isolation, auth, Rule 3A & privacy:** Parallel worktrees share one local Neo4j instance. Bind API/Neo4j to `127.0.0.1`; never commit `.env` or `.env.local`; store an explicit indexed `namespace` and `(namespace, owner_id)` on `IG_Case` and always scope Cypher by `Settings.group_id(case_id)` (`<namespace>__<case_id>`); **NEVER** call unscoped `clear_data()` or unscoped `MATCH (n) DETACH DELETE n`. Under **Rule 3A**, `fixtures/nvidia/` (`scenario-a-nvidia`) and `fixtures/lk99/` (`scenario-b-lk99`) are the active v2.1 absolute-time official samples serving both `APP_MODE=fixture` and `APP_MODE=live` (`LIVE_SAMPLE_CASE_IDS`), while `fixtures/archive/` keeps the remaining domains' source sets and `manifest.json` (including Rainy Manor) as generalization-evaluation and seed input outside the v2 loader.
10. **No demo overfitting (Generalization-first rule):** Core pipeline extraction, modality classification, temporal handling, review matching, and snapshot logic MUST remain strictly domain-agnostic across all 6 applicability areas (`README.md#适用场景`). Never hardcode Nvidia or Rainy Manor keywords, prompts, or special-case branches in application code.

## Cross-Cutting Quality Standards

- **Single source of truth for API contracts:** Backend Pydantic models / OpenAPI schema define all request, response, snapshot, and SSE payloads (`08-data-contract-api.md`); frontend types (`frontend/src/api/types.ts` and `frontend/src/api/time-edits.ts`) are hand-maintained to match them 1:1.
- **Stable IDs:** Cite applicable `F1`–`F6`, Rules 1A–3A, `A1`–`A7`, `B1`–`B3` or Phases 0–4 in tests, commits and non-obvious comments. The v1 IDs `P1`–`P6` and `M0`–`M3` identify historical policy and milestones.
- **Spec sync:** Never silently deviate from `docs/requirements/`. When the Orchestrator updates any requirement file, update `docs/requirements(cn).md` in the same change.
