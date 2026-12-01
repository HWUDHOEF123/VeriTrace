# 12 · Delivery Plan & Risks

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)
>
> Index: [README](README.md) · Depends on: [02](02-scope.md), [11](11-verification.md)

## v2.1 phases

| Phase | Deliverable | Exit gate |
| :--- | :--- | :--- |
| **Phase 0** · Spec and contract freeze | Align the English requirements, Chinese reading copy, Pydantic/OpenAPI and TypeScript contracts. | Freeze `schema_version: "2.1"`, the three verification states, `analyst_record` and `is_unsourced_hypothesis`. |
| **Phase 1A** · Backend core | Store, source record projection, intake matching, materiality, mutation routes and migration. | Verify the same-ID cycle from manual hypothesis to eligible T1, through source deletion back to manual hypothesis. Gate conflict re-projection, scoped migration idempotency and Undo protection. |
| **Phase 1B** · F6 and fixtures | Update Q&A context, citation flags, fixture reads, export and `fixtures/nvidia/`. | Check relation-only citations, pinned excerpt citations, redaction and A1–A7 fixture assertions. |
| **Phase 1C** · Workbench | Update canvas, timeline, browser filters, relation and review details, local paths, Q&A controls and browser coverage. | Verify terminology, three dropdowns and the hypothesis toggle, composed rendering and F5/F6 inclusion. |
| **Phase 2** · Optional conflict check | After integrating Phase 1, add **检查冲突** and its endpoint. | Verify out-of-lock classification, CAS dedupe, read-only gating and safe retries. |
| **Phase 3** · Integration and cutover | Run offline, Neo4j and browser gates. Rehearse migration twice in an isolated namespace. Cut over the local live branch and restart `http://127.0.0.1:50930/` with launcher health and revision checks. | Confirm both sample modes, A1–A7, B1–B3, migration idempotence and the expected healthy live revision. |

The 2.1.6 [F6](features/F6-investigation-agent.md) investigation agent replaces the Q&A context and controls delivered in Phases 1B and 1C. It lands as its own slice covering backend `app/agent/`, its routes and storage, and the **AI 分析** panel. Its exit gate is the shared contract sample `fixtures/contracts/agent-turn-golden.json`, the [F6 agent cases](11-verification.md#f6--investigation-agent), at least one real chain and the six-domain human evaluation. The old `app/qa/` module and Q&A panel are removed when the agent lands.

## v2.0 to v2.1 Neo4j migration

1. Back up scoped graph data, source assets and auth state. Freeze writes for the coordinated cutover, verify the target namespace and scope every case to its exact `group_id`.
2. Classify each existing valid excerpt as `record_kind = 'source_excerpt'` from its source chain. Backfill a deterministic `analyst_record` for each native manual relation, excluding Rule 2A retentions. Preserve available analyst-authored statement, modality and reliable creation time. Represent unknown creation time as null. Keep one record per owning relation across retries.
3. Map the old `verification_state = 'hypothesis'` to `unverified` while preserving `verification_origin`, including existing `manual` pins on relations with qualifying excerpts. Remove `has_new_evidence_hint`. Recompute the derived flag and affected projections under the new rules.
4. Before any CAS Undo write, reject legacy inverses that would restore `hypothesis` or a retired field with `409 not_undoable`. Keep the audit history and allow unrelated decisions that still satisfy CAS. Set `IG_Case.schema_version` to `"2.1"` and bump affected relation and case revisions in the same scoped publication. A repeat migration of already converted data creates no duplicates and advances no revisions.
5. Verify counts, versions, excerpt pins and record ownership. Upgrade store, API, clients and active fixture/export consumers together. Update Nvidia `snapshot.json`, `evidence.json` and A7 checks. Preserve the v1 source sets, now in `fixtures/archive/`. Roll back by restoring the verified pre-cutover backup and its matching v2.0 application and fixture bundle.

## Historical v2.0 phases

The v1 milestones M0–M3 are historical. The original v2.0 phase gates used evidence from [11](11-verification.md).

| Phase | Deliverable | Exit gate |
| :--- | :--- | :--- |
| **Phase 0** · Spike and spec freeze | Isolated Graphiti and Neo4j spike, frozen glossary and contract matrix, v2 English specs and Chinese reading copy. | Five installed read-only primitives and composite identities demonstrated. Stale-plan, replay, merge/split, review Undo and Rules 1A/2A covered with reproducible witnesses. Record the exact-kernel gap separately. |
| **Phase 1** · Backend write slice | Isolated v2 namespace/schema and store, `GraphExtractor`, one-to-many `RelationMatcher`, atomic `case_transaction` publish. Keep v1 runtime and data available during development. | Production tests exercise the spike matrix for writes, partial-failure rollback, lost-ack replay, exact 5.26 Community and stale-plan recomputation. Check group isolation and profile scoped recall under a dense anchor. |
| **Phase 2** · Backend contract slice | OpenAPI and minimal v2 fixture, snapshot and read-version checks, relations/edits, merge/split, source and object delete, two review kinds and CAS Undo, pinned evidence and Q&A `[R#]`. | Type and response parity, Rule 2A previews/defaults/explicit retention, pin invalidation and snapshot consistency after edits. Verify auth/CSRF, read-only sample and scoped resource isolation. |
| **Phase 3** · Workbench slice | Switch client types, stores, timeline/BFS, canvas, inspector, ReviewQueue and Q&A to v2 together. | Playwright exercises F1–F6, all style/appearance combinations, zero-request timeline and path, same-ID evidence attachment, review actions and Undo, and versioned deletes. |
| **Phase 4** · Cleanup and release | Publish the Nvidia v2 bundle for fixture and live sample, archive Rainy Manor, remove legacy template/story paths and v1 compatibility code, back up v1 and rebuild the development namespace. | Run all four layers, A1–A7, B1–B3 and Rule 3A. Verify v1 restore and v2 startup on the intended namespace. When landing on the local live branch, restart the 50930 launcher and verify health, live mode and served revision. |

## Risks

| Risk | Mitigation |
| :--- | :--- |
| Stock Graphiti primitive contracts drift | Pin 0.31.2 and keep calls inside `GraphExtractor`. Gate any upgrade on source signature and installed-primitive tests, read-only ports, remapped/materialized endpoints and new-relation-only summaries. |
| An inference plan outlives its graph revision or attempt | Claim and publish under two short transactions and a uniform case lock order. Check version, attempt and existence before write. Recompute graph-dependent outputs outside the lock. Test lost acknowledgement with a stable receipt and stale targets with no partial write. |
| Merge collapses original member identity | Store raw UUIDs in relations and evidence. Group projected synonyms visually, preserving IDs. Test alias-chain splits and late ingest on a merged member, plus stale Undo after split. |
| Local cosine grows expensive under a dense Neo4j anchor | Start with exact directed endpoints and scoped structural recall. Profile candidate counts and query plans on 5.26 and representative scale. Measure DB hits and time before increasing candidate bounds or adding an index. |
| Deletion leaves stale references or invalid Undo | Preview and CAS-check impact, expire source pins and active streams, reconcile reviews and graphs atomically, and make filesystem cleanup retryable. Test explicit conversion, default cascade, pure manual survival and foreign-group protection. |
| Provider and language variance | Pin prompts and provider settings, record claim diagnostics and replay pair labels, and use deterministic gates plus real Chinese live cases. Verify dates at case-local boundaries, qualified modality, and embedding batch/dimension limits. |
| v1 cutover loses case data or ownership | Create a verified backup of the scoped Neo4j data, source assets, identity SQLite database and effective configuration. Keep an executable v1 rollback and its archived bundles. Stage v2 in a separate namespace, verify restored ownership and health, switch only after acceptance, and roll back by restoring the v1 launcher and namespace if the switch fails. |
| Synthetic content is mistaken for public record | Preserve provenance through evidence, path details and F6 agent answers. Keep synthetic labels and aliases in the v2 sample. |
