# 01 · Overview

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)

> Index: [README](README.md) · Depends on: —

## Product

**VeriTrace** is an investigation workbench for Chinese-speaking analysts. It turns fragmented, time-sensitive and contradictory material into a navigable, source-grounded case graph. Neo4j stores the graph that VeriTrace owns. A read-only `GraphExtractor` uses pinned Graphiti primitives to extract claims and resolve entities.

**Core loop.** Ingest sources and inspect the resulting relations at an absolute event time. Review conflicts and proposed end dates, trace connections across sources, and ask questions whose answers cite relations and their evidence.

## Problem

1. **Facts change and sources disagree.** A static graph can lose history or show incompatible claims as concurrent truths. Analysts need to distinguish an actual change, such as a CEO stepping down, from a disagreement, such as a leak and a subsequent denial.
2. **Connections span documents.** Vector retrieval alone may miss chains such as `Advisor → Foundation → Vendor → Consortium` when each hop comes from a different source.
3. **AI answers need provenance.** Analysts need to open the source behind a cited claim and see what the source actually says.

## Approach

- **One relation model.** Extracted and manual claims both use `VT_Relation`. `VT_Evidence` stores source excerpts and original analyst records. Manual reasoning links remain separately identifiable. A relation keeps its ID as excerpts arrive and its verification or derived **人工猜想** flag changes.
- **Four independent axes.** Verification records how the relation was assessed and whether the assessment is automatic or manual. Modality describes the qualified claim, including a denial or a plan. Temporal status describes where the relation sits at the selected event time. Open conflict and timeline proposal flags record outstanding review. See [05](05-time-and-fact-states.md).
- **Targeted review.** The `RelationMatcher` compares each incoming claim against scoped candidates. It can attach evidence to one relation and create several reviews. Analysts can open a conflict themselves, adjudicate it or approve an end-date proposal, and undo an eligible decision. See [06](06-contradiction-policy.md).
- **Local graph navigation and grounded answers.** Timeline and shortest-path queries run on the loaded snapshot. The F6 investigation agent answers with `[R#]`/`[S#]` citations from its tool results and traces them to relations, evidence and sources. See [F3](features/F3-timeline.md), [F5](features/F5-path-discovery.md) and [F6](features/F6-investigation-agent.md).

## Target scenarios

The extraction, matching, temporal and snapshot rules apply uniformly across all six areas. Sample cases exercise the shared pipeline. Dates use the absolute calendar. Under Rule 3A, active official samples (`fixtures/nvidia/` and `fixtures/lk99/`) use v2.1 absolute-time bundles, and Rainy Manor's sources join the remaining domain source sets in `fixtures/archive/`, outside the v2 loader.

| Scenario | Typical sources | Time scale | What matters most |
| :--- | :--- | :--- | :--- |
| Corporate / financial intelligence | Filings, regulators' notices, news, leaks | Days–years | Source authority and transitions |
| Legal & compliance audit | Contracts, ledgers, court records, memos, testimony | Days–years | Timelines, conflicts in testimony and fraud evidence |
| Investigative journalism & OSINT | Official bulletins, telemetry, imagery, cross-reports, social posts | Hours–days | Reversals, attribution and network tracing |
| Security forensics & incident RCA (DFIR / RCA) | Audit logs, binary telemetry, threat intelligence, chat | Minutes–days | Causal chains and testing hypotheses |
| Academic research & historical investigation | Primary archives, peer-reviewed works, memoirs | Days–years | Priority disputes and disagreements across periods |
| Criminal cases, murder-mystery games & fiction | Forensic reports, clue cards, testimony, dialogue | Minutes–hours | Alibis and comparisons of testimony with physical evidence |

## Language policy

| Layer | Language |
| :--- | :--- |
| UI strings, generated relation statements, entity summaries, image `description_zh`, grounded `auto_tags` (up to three phrases), and F6 agent answers | Simplified Chinese (`zh-CN`) |
| Verbatim source text, original-language transcription and source titles | As supplied |
| Code, APIs, field names, enums and relation types | English |
| Entity canonical names | Native or most authoritative form, with aliases in other languages. For example, the UI can show `Jensen Huang（黄仁勋）`. |
| Dates and times | UTC epoch milliseconds in the API. Display uses the case time zone. The API default is UTC. The case creation dialog offers five time zones and defaults to the browser's zone when listed, otherwise `Asia/Shanghai`. |
