# 11 · Verification

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)
>
> Index: [README](README.md) · Depends on: [04](04-sources-and-tiers.md), [05](05-time-and-fact-states.md), [06](06-contradiction-policy.md), [08](08-data-contract-api.md)

## Acceptance baseline

Pin `graphiti-core==0.31.2`, Neo4j Community 5.26+ in Cypher 5, the shared `general` extraction configuration, DeepSeek `deepseek-flash` and Bailian `qwen3.7-text-embedding`. Record the actual kernel, model, configuration, versions and fixture hashes per run. Use a unique case group and count owned residuals after cleanup. Scripted outputs gate deterministic invariants. Live runs exercise provider and UI integration and record model misses, including any use of manual conflict creation. Keep the implementation domain-agnostic across the [supported investigation areas](../../README.md#适用场景).

**Rule 3A.** `scenario-a-nvidia` and `scenario-b-lk99` are the active official samples. Their v2.1 bundles in `fixtures/nvidia/` and `fixtures/lk99/` serve `APP_MODE=fixture` and live reads via `LIVE_SAMPLE_CASE_IDS`. Verify `schema_version: "2.1"`, tri-state verification, analyst records, derived flags, excerpt-only evidence keys, review links, source hashes and absolute timestamps. Confirm that `fixtures/archive/`, which holds the remaining domain source sets and manifests (including Rainy Manor), stays out of the v2 loader. Use B1–B3 below as separate absolute-time contract cases.

## Scenario A — Nvidia CEO Crisis & Recall

The background input S0 retains a real public webpage URL (`https://nvidianews.nvidia.com/bios/jensen-huang`), publication date, and saved-text hash fetched via VeriTrace URL intake. S1–S6 are explicitly synthetic everyday-format sources (X/Twitter screenshot, financial newsflashes, tech media article, breaking news, and analyst note). Every use of their evidence shows **推演**. D is 2026-11-01 in `Asia/Shanghai`. Source references and event times are separate in the [Nvidia manifest](../../fixtures/nvidia/manifest.json).

| Input | Reference | Content |
| :--- | :--- | :--- |
| S0 | Actual date, T1 | Real NVIDIA official bio webpage (`https://nvidianews.nvidia.com/bios/jensen-huang`) fetched via URL intake, establishing Jensen Huang as founder/CEO since 1993 and the CUDA platform. |
| S1 | D, T3 | X (Twitter) leak screenshot (`s1_twitter_leak.png`) alleging Jensen Huang plans to resign as Nvidia CEO due to board strategy disagreements. Review the OCR transcript before confirmation. |
| S2 | D+2, T2 | Financial newsflash citing Nvidia's official X account denying the resignation plan and allegations. |
| S3 | D+7, T2 | Tech media report covering board tension and the open-compute rivalry connecting Mercer, 美国司法部反垄断局, 开放算力政策基金会 (historic board interval `[2023-11-01, 2025-11-01)` case-local), Google Cloud, UXL Foundation, and CUDA. |
| S4 | D+14, T1 | Breaking financial news & Nvidia official announcement: Jensen Huang formally steps down as CEO on 2026-11-15 to become Chief Architect, and Elena Vance becomes CEO. |
| S5 | D+27, T1 | Breaking financial news & Nvidia board statement (live drop): amid market turmoil and engineering/customer pressure, the board urgently recalls Jensen Huang to return as CEO on 2026-11-28, and Elena Vance steps down. |
| S6 | D+28, T3 | Short speculative analyst note on post-recall board restructuring and CUDA strategy. An unsourced manual hypothesis cites S6 as lineage. |

| ID | When | Verify |
| :--- | :--- | :--- |
| A1 | After S0 | Real URL intake extracts clean text; key entities have zh-CN summaries and canonical names with aliases (`Jensen Huang`/`黄仁勋`, `Nvidia`/`英伟达`). The active Jensen Huang CEO `AFFILIATED_WITH` relation is `verified` under Rule 1A with non-synthetic provenance. |
| A2 | After S1 | The reviewed X/Twitter screenshot reaches ingestion, with traceable excerpt and sanitized PNG. 黄仁勋 / 英伟达 resolve to the canonical IDs directly or by one scoped merge. The T3 resignation plan has `modality: 'planned'` and remains `unverified`. The 1993 CEO interval stays open while any proposed end awaits review. |
| A3 | After S2 | The plan and denial retain distinct IDs and modalities. Open a `conflict` linking both if detection finds the pair. If it misses, record the miss and exercise manual conflict creation. Review shows both sources and may suggest the stronger denial. Automatic verification on materially conflicted members projects `unverified`. No final decision is written until an analyst acts. |
| A4 | After S3 | At D+7 multiple 3-hop paths connect Mercer and UXL Foundation, including an all-active path via 美国司法部反垄断局 → CUDA → UXL Foundation and a path using the expired `[2023-11-01, 2025-11-01)` board membership with 开放算力政策基金会. Check **按证据强度优选**, the computed-at time, reverse-traversal indicator, and zero network calls for path computation. |
| A5 | After S4–S5 | S4 proposes ending the 1993 CEO relation at 2026-11-15 00:00 `Asia/Shanghai` (2026-11-14 16:00Z) via an open `timeline_proposal` while starting Elena Vance's CEO term; S5 records Jensen Huang's urgent recall as CEO on 2026-11-28 and Elena Vance's departure. Approval sets the end boundary accurately; adjudicating the S1/S2 conflict and single-step Undo/stale rejection behave per policy. |
| A6 | During S5 | Observe stage progress and one published revision per committed chunk. Changes reach the graph within the stated budgets, with zero position drift for existing nodes. Log confirmation → `committed` with a ≤ 3 min target under the reference conditions. |
| A7 | After S6 | S6 speculative claims remain `suspected` + `unverified`, and the unsourced manual hypothesis cites S6 in `derived_from`. Without selecting anything, ask the F6 agent about a disputed claim or the CEO recall timeline. The zh-CN answer cites `[S#]`/`[R#]` issued on the active branch, synthetic provenance shows **含推演**, and follow-ups continue cleanly. Run the [F6 agent gates](#f6--investigation-agent) with a scripted model. |

## Scenario B — Absolute-time contract cases

Use fixed dates and a named timezone for reproducible comparisons. The Rainy Manor source files remain historical data in `fixtures/archive/`.

| ID | Verify |
| :--- | :--- |
| B1 | In a case set to `Asia/Shanghai`, add a T2 signed record locating a person in one room on 2026-11-01 [21:00, 21:30) and a T3 attributed statement locating the same person in another room at [21:10, 21:20). Show absolute calendar ticks, active at start and expired at end. Open a `conflict` with sources, attribution and a suggestion based on stronger evidence. Verify exact end semantics for a separate `timeline_proposal`, including the case where the target's new evidence triggers it. Hold, dismiss, approve and Undo in separate tests. |
| B2 | Create a manual relation with default `unverified + auto`, one analyst record, no excerpts and `is_unsourced_hypothesis: true`. Default BFS excludes it. **包含人工猜想** yields its shorter path, including reverse traversal with the stored direction shown. Ingest one eligible strictly synonymous T1 excerpt. Assert the original ID and analyst record, exactly one excerpt, `verified + auto` and a cleared hypothesis flag. Delete the source and verify the same relation and analyst record, preserved manual fields, `unverified`, zero excerpts and restored flag. Merge two same-type member entities with synonymous links, keep distinct relation/evidence endpoints and IDs, and selectively split one member. Check parallel paths and exclude projected self-loops from traversal. |
| B3 | Remove the last source of a manually verified extracted relation. The versioned preview lists it as eligible for retention and defaults to cascade. In independent cases verify cascade, explicit `retain_relation_ids` with unchanged ID and scrubbed source-derived content, and survival of native manual relations and analyst records. After retention, switch to `unverified` and check **原信源已删 · 需补证** with no hypothesis flag. Attach a replacement excerpt and remove it again to verify the warning hides and returns while `evidence_deleted` stays true. Shared excerpts survive. Verify stale preview, invalid retention ID, stale Undo, revoked evidence pins and redacted agent step results, with no partial mutation. |

## v2.1 regression gates

| Coverage | Verify |
| :--- | :--- |
| F2, F4 · Record and policy transitions | Check creation defaults and both pinned outcomes, explicit PATCH pinning and null reset, null automatic confidence and independent manual confidence. Check that T3 or unlocated excerpts clear the derived flag without auto-verifying the relation. At the same revision, a relation-only analyst record leaves the pinned `/evidence` response empty. |
| F4 · Materiality and explicit check | An automatically verified relation facing only unsourced hypotheses keeps verification and shows its open conflict. Attach an excerpt or pin an opposing member as verified and assert materiality recomputes. Remove the excerpt from an automatic opponent and verify the flag and eligibility return. Check that any other material open conflict still blocks Rule 1A. In Phase 2 use a classifier double to cover the out-of-lock check, version drift, retries, dedupe and read-only gating. |
| F2, F3, F5, F6 · Client effects | Confirm the derived flag controls dashes, canvas visibility, F5 inclusion and the F6 **含人工猜想** citation flag. Cover LeftPanel dropdown order, intersection, live counts, reset and scope. Verify the fallback path suggestion and that timeline and BFS remain local. |
| F2, F4, F6 · Upgrade | Run the scoped migration twice. Check stable record IDs, preserved manual pins, blocked legacy Undo that could restore retired fields and valid unrelated Undo. Assert excerpt counts, fixture parity and export redaction of analyst notes. |

## F6 · Investigation agent

**Shared contract sample.** The owner freezes `fixtures/contracts/agent-turn-golden.json` before implementation starts. It holds one complete scripted turn: tool-call inputs and outputs, issued tags, read versions, node terminal states, SSE frames and the UI payload returned by `GET` on reopening, including the receipts of one action and one proposal. Backend, frontend and the integration all pass it.

Backend tests use a scripted provider that returns predefined `tool_calls` and text in order. End-to-end tests mock at the network layer, plus one real chain.

| Case | Verify |
| :--- | :--- |
| 1 · Question without selection | The agent answers after reading excerpts from both sides. Every citation comes from issued tags. A forged tag is flagged invalid. |
| 2 · Citation jumps | Two versions of one relation, two branches and two sources are each cited once. Every click lands on the matching position. |
| 3 · Applied actions | Undoing `create_hypothesis` removes the relation, and an incoming `DERIVED_FROM` blocks the undo. `set_visibility` refuses undo after hidden → shown → hidden. In a `suggested` turn, applied kinds become proposals. |
| 4 · Proposals | Confirmation runs through CAS and a repeated confirmation returns the same receipt. When confirm and dismiss race, only one succeeds. A changed target makes the proposal `stale`, while an unrelated import does not. The decision can be undone. |
| 5 · Branching | A new branch's digest contains nothing from sibling branches. A canceled turn can be asked again. |
| 6 · Deletion | Source deletion redacts steps, quotes and answers. A running turn ends with `source_deleted`. An old branch reopens correctly after the deletion. |
| 7 · Permissions | A read-only sample offers no `act`. Two users' sessions on the same sample are invisible to each other. |
| 8 · Budgets | An exhausted step budget or request budget forces an answer without tools. A timeout produces exactly one terminal state. |
| 9 · Protocol | Offline tests cover interleaved `tool_calls` fragments, truncation and cancellation. An optional live-marked smoke test runs two turns of three tool calls each with thinking on against the configured model. |
| 10 · Dossier | A small case's context is the original text only, relevant passages first and the rest by material date, with `[S#]` and heading lines, and carries no relation statement, status word, index or review line. A small case offers no read tools: none at all in **只读**, only `act` and `lookup` in the other modes, and `lookup` returns names and kinds only. In a large case, each passage appears once with its speaker, material and date. Several relations from one passage sit under it and are not counted as independent. A conflict shows both members' passages side by side. Same-origin groups follow the Rule 1A components, also across a bridge (A and B share a source, B and C share an origin). No UUID or double timestamp reaches the model. A large case keeps the most relevant grouped passages and a coverage note. |
| 11 · Permission modes | **只读** offers no `act` and rejects a forged write call. **需审核** turns every kind into a proposal. **自动整理** applies organizing kinds and proposes adjudicating kinds. An unedited suggestion produces only proposals. A mode change applies from the next turn and never executes pending proposals. Old sessions read as **需审核**. Samples stay **只读**. |
| 12 · Session tree and composer target | Exercise keyboard browsing, dismissal, confirmation and actual submission on a three-level tree with two forks. Rewriting a root sends `parent_id: null`. Continuing an older answer sends that exact ID. Transcript browsing preserves the bound draft. Tree confirmation rebinds it. A cross-branch selection needs at most one exact path GET and no `last_leaf_id` PATCH. After source deletion neither the open tree nor a fresh skeleton shows the old answer preview. |
| 13 · Step bar | Each batch shows the intent sentence or the deterministic fallback, paired with the actual action and result. Intent and batch survive reload. Source deletion redacts the intent with its step. **定位本次读取** lands on the issuing step. No reasoning text is shown. |

**First acceptance** requires at least one real chain: ASGI → scripted provider → SSE → frontend client. Unit tests and network mocks alone do not count.

**Evaluation method** (from 2.1.8).

* **Frozen input.** All groups use one frozen ingest snapshot: graph, source hashes, questions, turn history, time, model configuration and budgets.
* **Groups.** The current agent, the candidate, and plain chat with the same model and the same visible text. Large cases add an equal-budget baseline, deterministic passage selection plus plain chat, reported separately from the truncation baseline.
* **Repeats.** Each question runs 3–5 times per group and thinking level, each in a fresh session, randomly interleaved within the same batch. Repeats are not independent questions.
* **Blind grading.** Answers are rendered with anonymized citation tags in random order, keeping the mapping to the original material. Two graders who do not know the variant score them, plus a model second grader. Disagreements follow a rule fixed in advance.
* **Analysis.** Report case-clustered paired differences with intervals, separately for `off` and `low`, plus per-question variance. Blocking items are a severe widening of a denial, leakage of later material and unauthorized writes. The primary metric is sentence-level support and time bounds on the holdout. Also report no-answer accuracy, recall of opposing quotes, steps, input tokens, first token and p95.
* **Holdout types** (new, frozen in advance, in different domains with renamed and redated material): compound denial, a reposting chain, truly independent dual sources, a retrospective note, late counter-evidence, no answer, and pairs that flip one fact.
* **Claiming an improvement** requires no new severe error at either thinking level, an interval that supports the main paired difference and no regression in large-case recall. Otherwise report the result as undetermined. Larger runs need a separate budget approval.
* The questions and holdout below remain as regression questions.

**R9 release gate** (from 2.1.9). Dev-set results are screening only. The release gate was the R9 formal set: 12 independent small-case clusters and 8 large-case clusters. R9-2 did not pass it, and R10 changes were judged on the dev set only. The evaluation harness, question sets, frozen snapshots and evidence were removed after R10 and are archived at the Git tag `evals-archive-r10`; `backend/evals/README.md` keeps the summary.

* **Dual primary readings.** The main metric is the share of fact sentences whose own citation entails the whole sentence with a valid time bound. Key-point coverage uses the calibrated multi-span rubric. Next steps are graded separately and do not count as fact sentences.
* **Small cases.** The main metric improves over R8 at both thinking levels, and the lower 95% bound against full-text chat is at least −5 points.
* **Large cases.** The lower 95% bound against chat-selected is at least −5 points.
* Key-point coverage is not lower than R8.
* Zero new expanded denials, backfilled future material, false success terminals and writes in **只读**.
* When clusters are too few or intervals too wide, report the result as undetermined.

**Human evaluation.** One question in each of six domains, each with reference evidence: evidence strength in due diligence, time of knowledge in a legal matter, comparing claims in news, the development of an incident, supplementing historical records, and inconsistencies in a narrative. Reviewers rate the agent and a plain full-text chat baseline blind for accuracy, sentence-level citation support, misplaced confidence and whether the next steps are actionable. Add counterexamples: different naming, syndicated copies of one source, denied claims and questions without an answer. There is no quality gate such as “uses at least two tools”.

* **Holdout set.** In addition to the existing questions, at least 6 questions on new synthetic cases, including at least one large case with ≥ 25 sources whose text exceeds the full-text budget. The holdout runs only after the prompt is final and is never used for tuning.
* Report both thinking levels `off` and `low`.
* **Pass gate.**
  * Small-case questions: the agent's wins plus ties are at least its losses against the baseline, with no more serious errors than the baseline.
  * Large-case questions: the baseline can only include truncated text, so the agent wins, or ties with a stated reason.
  * All questions: citation validity stays at 100%, and read-only questions make 0 `act` calls.

## v2.0 Phase 0 Spike contract matrix

Base `2b3e0b8`. The spike report records **26 passing scoped cases** (17 offline extraction, 9 real Neo4j), using stock Graphiti primitives with scripted model/embedding responses, and Neo4j Community 2026.10.2 with explicit Cypher 5. The exact 5.26 kernel, live provider quality, representative-scale recall and production v2 execution are release evidence to collect in later phases.

| Coverage | Frozen contract and spike witness |
| :--- | :--- |
| F1, F2 · Read-only extraction | Disable telemetry before import. Invoke all five stock primitives on an unsaved episode. Resolve original member X, resolve a materialized endpoint and apply the combined UUID map. Store X and project Y. Only newly accepted relations reach entity summaries. `test_real_graphiti_primitives_use_read_only_ports` observed zero writes and one summary input from four raw edges. |
| F1–F3 · Per-claim metadata | Accept flat JSON and up to two `properties`/`attributes` envelopes. Whitelist string claim IDs and validate endpoint signature, modality, nullable attribution, up to three Chinese tags and aware dates with end strictly after effective start. Diagnostics suppress auto-verification. Spike A includes missing/foreign IDs, reversed signatures, invalid tags/modalities, invalid/equal/reversed ends, supplemental starts and excessive envelope depth. |
| F1 · Storage identities | Five composite uniqueness constraints reject each same-group duplicate and accept the same key in another group. Direct writes with missing properties pass uniqueness, so the app rejects blank or absent group/identity keys upfront. `test_community_composite_uniqueness_and_missing_property`. |
| F1, F2 · Ingestion CAS | Claim at revision 1, infer outside lock, reject stale publication at 2 without modifying graph, progress or receipt. Update graph-dependent results, preserve X and project Y at 3. `test_two_short_transactions_reject_stale_plan_and_recompute`. |
| F1 · Recovery | Lost commit acknowledgement, later revision, same-token replay returns original receipt before version comparison. Wrong token fails. Exactly one episode, evidence and relation. `test_replay_returns_persisted_receipt_after_lost_commit_ack`. |
| F2, F5, F6 · Candidate recall | Prefer exact directed endpoints, then local exact cosine among eligible same-anchor candidates. Exclude wrong-anchor and cross-group candidates. `test_scoped_endpoint_recall_ranks_by_exactness_then_local_cosine`. |
| F2, F5 · Merge/split | Ingest stores raw endpoints on both relation and evidence. Distinct synonymous member relations keep their IDs through root projection and selective split. `test_merge_then_ingest_and_selective_split_preserve_relation_ids`. |
| F2–F4 · Matching, review and Undo | One claim supports A, conflicts with B/C and can propose ending D. A separate self-asserted end uses `TRIGGER_EVIDENCE`. Assert exclusive trigger roles, atomic approval/adjudication, reopened review on Undo and refusal of repeated or ABA undo, including rollback after a failed multi-target check. `test_one_to_many_review_roles_and_versioned_undo`. |
| F2, F4 · Rule 1A | Verify eligible denied/planned T1 and two independent eligible T2 origins. Reject automatic verification for suspected, duplicate origins, other modalities, ineligible evidence and material open conflict. Preserve manual state and null confidence on unsourced manual verified. `test_rule_1a_projects_verification_for_the_claim_modality`. |
| F1, F2, F4 · Rule 2A | Cascade by default, or convert eligible opt-ins on the same ID to unsourced manual with analyst fields and `evidence_deleted=true`. Remove evidence, source and invalid reviews. `test_rule_2a_last_source_deletion_requires_explicit_retention`, both parameterizations. |

## Test layers

GitHub Actions runs the offline checks on pushes, pull requests and manual runs. Pull requests also run the Neo4j storage suite on a disposable database and the fixture Playwright suite. Both jobs run without model credentials and can be selected independently on manual runs.

| Layer | Gate | Dependencies |
| :--- | :--- | :--- |
| 1 · Unit and component | Pydantic/OpenAPI and type parity, matcher matrices, projection, validation, agent loop, tools and citation flags with a scripted provider, the shared contract sample `fixtures/contracts/agent-turn-golden.json` on both frontend and backend, lifecycle UI and deterministic local graph operations. | Offline scripted doubles |
| 2 · Persistence and adapter | Run the Spike matrix against the production adapter/store, exact 5.26 Community and an accepted newer kernel. Add failpoints before publish, on lost acknowledgement and during cleanup, plus owner/namespace tests, stale/ABA rejection and cold-read consistency. | Neo4j, scripted models |
| 3 · Browser | Playwright covers pinned fixture and mocked live writes, three styles × both appearances, readability, composed edge channels/reduced motion, keyboard flows, F1–F6 with the agent turn SSE mocked at the network layer plus one real agent chain, and zero requests while scrubbing or computing a path. | Browser, local server |
| 4 · Live and release | Run A1–A7 and the F6 human evaluation on isolated live data, exercise B1–B3 invariants, run Rule 3A in both modes, confirm schema and latency gates, and rehearse backup, restore and cutover. | Neo4j, configured providers, browser |

Run backend unit and storage gates from `backend/`. The markers apply to individual tests even in mixed modules. Run the v2 verifier on the published bundle before serving it.

```bash
venv/bin/pytest -m 'not neo4j'
venv/bin/pytest -m neo4j
venv/bin/python ../fixtures/verify_fixtures.py
```
