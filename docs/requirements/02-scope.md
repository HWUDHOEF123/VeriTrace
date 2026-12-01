# 02 · Scope

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)

> Index: [README](README.md) · Depends on: [01-overview](01-overview.md)

## v2.1 features

| ID | Feature | Acceptance summary | Spec |
| :--- | :--- | :--- | :--- |
| F1 | Document, image and note intake, unified/folder imports, case brief, permanent source deletion | Chunks commit with durable receipts and resume without republishing completed chunks. Source `reliability_tier` is read-only after ingest. Delete preview and explicit `retain_relation_ids` implement Rule 2A. | [F1](features/F1-source-intake.md) |
| F2 | Canvas, anchored layout, filters, search, manual entities and relations, inline rename, merge and selective split | New sources keep existing nodes anchored. The canvas retains focus and relation layout previews, searchable and editable relation tags, and the relation-type object browser. A single `Relation` model serves extracted and manual claims with three verification states. Source records distinguish excerpts from analyst input. The canvas and browser use the backend's derived **人工猜想** flag. Relation `confidence` has its own override control. Merges project display endpoints while preserving stable relation IDs and original member UUIDs. | [F2](features/F2-graph-canvas.md) |
| F3 | Absolute event-time timeline and inspector time edits | Scrubbing uses the loaded snapshot. All relations share one display start and a strict half-open interval. Analysts can correct relation times and entity first-seen overrides. | [F3](features/F3-timeline.md) |
| F4 | Review and adjudication | `ReviewItem` has two kinds, `conflict` (**主张冲突**) and `timeline_proposal` (**结束时间提议**). Automatic conflicts whose opposing members are all unsourced hypotheses or manually refuted relations stay open for review without blocking automatic verification. Analysts adjudicate or dismiss reviews and can undo an eligible decision with a single compare-and-set (CAS) operation. | [F4](features/F4-contradiction-review.md) |
| F5 | Path discovery | A deterministic shortest path at the selected time is computed locally. Every hop opens the corresponding relation and its source records. Unsourced hypotheses require explicit inclusion. | [F5](features/F5-path-discovery.md) |
| F6 | Investigation agent (**AI 分析**) | A minimal tool-using agent answers questions without a required selection, using 9 tools (including deterministic `find_path`) that wrap existing services over the latest committed snapshot. Each turn is a fresh model conversation with a digest of the active branch. A streamed Chinese answer cites version-bound `[R#]` relations and quoted `[S#]` excerpts or passages issued on the active branch. Citations are flagged invalid, refuted, unsourced hypothesis, unsourced, synthetic, changed or deleted. An explicit scope toggle selects **全案分析** (default at the latest event) or **时间切面** (auto-enabled when scrubbing backward). A per-session permission mode (**只读** by default, **需审核**, **自动整理**) bounds writes: in **自动整理** reversible organizing writes apply immediately with undo, and adjudicating writes always become proposals that the analyst confirms. The first turn input is the original text only for a small case, with no read tools, and a quote-first dossier for a large case. Session trees are stored per case and account. | [F6](features/F6-investigation-agent.md) |

The case directory is searchable and shows source count, open reviews and last update per case. Each case has its own URL, title and read-only preview. In authenticated live mode, accounts open their own cases and designated read-only official samples. Official samples can use the F6 agent without writes. Fixture mode serves the same v2 sample bundle format offline and keeps writes and the agent disabled. See [07](07-architecture.md).

## Backlog

- Knowledge-time queries, such as what the analyst knew on a particular date.
- Per-claim credibility assessments for reported speech and a dedicated duplicate-entity review queue.
- Stateful fixture mutations and dossier export.
- Browser-side conversion of scanned or image-only PDF pages to image drafts with pdf.js, keeping original bytes in the browser.
- Ego-network views, k-shortest paths and server-side path search.
- Switching between up to three alternative equal-length paths in path details ([F5](features/F5-path-discovery.md)).
- Repeated-run statistical evaluation.
- A time granularity field for relation and evidence dates, so the UI can distinguish “1993 年” from “1993-01-01” ([05](05-time-and-fact-states.md#source-granularity-and-conversion)).
- Workspace presets (**工作区预设**) with mode-specific panel layouts, separate from the canvas skins in [09](09-ui-ux.md#appearance).
- F6 agent extensions ([F6](features/F6-investigation-agent.md)): web search and proposals to import web pages, `check_conflicts`, `split_member` and `edit_relation` as agent actions, history compaction nodes, sub-agents, a tool set converged to 3 read tools and 1 write tool (`search`, `get`, `read_source`, `act`) sharing the dossier projection and decided by a 2×2 ablation (phase 2), a strict material cutoff view that filters every input to material dated up to a chosen day (phase 3), deletion performed by the agent, cross-case sessions, and an HTTP endpoint for source context (R7 G1).

## Non-goals

- Case sharing, roles, live collaboration and automated web collection. Local services bind to `127.0.0.1`.
- Automatic conflict resolution, automatic changes to an existing relation's end date, and post-ingest source-tier edits.
- A separate data model for hypotheses, or a tier-change cascade between relations.
- Synthetic `story` calendars and legacy non-general templates. Rule 3A keeps the historical Rainy Manor sources in `fixtures/archive/`.
- Canvas skins beyond [09](09-ui-ux.md) and cases above approximately 2,000 relations.
