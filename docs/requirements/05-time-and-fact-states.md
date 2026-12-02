# 05 · Event Time & Relation States

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)

> Index: [README](README.md) · Depends on: [03](03-domain-model.md) · Used by: [06](06-contradiction-policy.md), [09](09-ui-ux.md), [F3](features/F3-timeline.md), [F5](features/F5-path-discovery.md), [F6](features/F6-investigation-agent.md)

## Absolute event time

VeriTrace uses one absolute event-time calendar. Rule 3A archives the legacy `story` mode with Rainy Manor. Knowledge-time queries remain out of scope.

- Timestamps ending in `_ts` are UTC epoch milliseconds. Display uses the case time zone. Values without an offset are local time in that zone and offset-aware timestamps preserve their instant. Period values convert as described in [Source granularity and conversion](#source-granularity-and-conversion). The source's required `reference_time` anchors relative expressions.
- `display_valid_at_ts` is the single, non-null start used by timeline, paths and the F6 agent. Use the effective `valid_at_ts` when known. For a sourced relation without an explicit start, use the earliest inferred start of its supporting excerpts and mark `valid_at_inferred`. An excerpt's inferred start is its source reference time, except for a retrospective end-only claim (below). An analyst creating an unsourced relation supplies its absolute start. Source and object deletion must preserve a valid interval for every retained relation.
- **Retrospective end-only claims.** A source can state only an end, such as “甲已于 2020 年离职” in 2024 material. Keep the end. The start still counts as not explicitly stated (`valid_at_inferred = true`, shown with `≈`). When the excerpt has no explicit start and its end is at or before its source reference time, its inferred start is the beginning of the granularity period that contains the stated end (2020-01-01 in the example). For an end with a clock time, that period is its calendar day in the case time zone, or the previous day when the end falls exactly at midnight. The granularity is known only during extraction, so extraction supplies this value with the excerpt as its inferred start for projection. Earlier evidence then moves the display start earlier under the rule above. The interval must still satisfy `invalid_at_ts > display_valid_at_ts`. When a source only states that an event or tenure occurred **before** a coarse anchor year without giving an explicit start or exact end (for example, “Prior to founding X in 1993, worked at Y”), extraction MUST NOT fabricate a full-year interval covering that anchor year; instead, clear the fabricated end, record a blocking diagnostic (`relative_before_anchor`), and retain the observation as `unverified` under Rule 1A.
- Each interval is strictly half-open `[display_valid_at_ts, invalid_at_ts)`. A null `invalid_at_ts` means an open-ended relation. A non-null end must be strictly greater than the effective display start, including when that start is inferred.
- First appearance for entities uses the earliest incident display start, a published episode reference time when no incident relation exists, and any applicable `first_seen_override_ts` on `IG_EntityOverlay`. A standalone manual entity without timed relations can remain visible outside the factual timeline span. Merges compute first appearance over their projected members.

## Source granularity and conversion

- Extraction and classification output ISO dates or times at the granularity the source states: `YYYY`, `YYYY-MM`, `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`. The model never refines an estimate to a finer granularity than the source gives.
- Code converts each value to a timestamp deterministically. A start uses the beginning of its period. For a date/month/year end, extraction and classification distinguish `end_basis`: `"effective_from"` (ceased as of that date/period) maps to the period's start, while `"through"` (or unspecified default) maps to the period's exclusive end, so “2019 年至 2021 年” ends at 2022-01-01 and the interval covers all of 2021. A value with a clock time is that instant. A value without an offset is interpreted in the case time zone.
- The `RelationMatcher` classifiers for matching and timeline proposals also take and return ISO strings in the case time zone, and code converts them. A proposed end that cannot be converted records the `malformed_proposed_end` diagnostic ([06](06-contradiction-policy.md#two-review-kinds)).
- Display shows only the date for a time that falls exactly at 00:00 in the case time zone ([09](09-ui-ux.md#creation-and-inspection)). The zh-CN relation statement keeps the source's own time expression, so the analyst can judge the real granularity.
- Limitation: a stored timestamp keeps only the converted instant, not the source granularity. The display rule and the statement's own expression carry the granularity to the analyst, but the timestamp alone cannot tell “1993 年” from “1993-01-01”. A granularity field is a backlog item ([02](02-scope.md#backlog)).

## Fallback reference starts

A source whose reference time could not be grounded uses its ingest time (`reference_time_origin: 'fallback'`, [04](04-sources-and-tiers.md)). Clients identify a relation whose display start came from such a time with existing snapshot fields only. The backend timeline summary applies the same rule.

- A relation has a **fallback reference start** when `valid_at_inferred` is true and one of its `evidences` has `reference_time_ts === display_valid_at_ts` from a source with `reference_time_origin === 'fallback'`.
- The timeline de-emphasizes these relations in density ([F3](features/F3-timeline.md)). The inspector shows **起点为导入时间** beside `≈`, and F6 agent tool results mark it the same way.
- Known limitations: when several sources support the relation, a non-fallback source with the same reference time can make the result wrong. `evidences` is a bounded summary list, so the matching excerpt can be missing. The rule never changes stored times.

An analyst can correct `valid_at_ts` and `invalid_at_ts` through `PATCH /api/v1/cases/{case_id}/relations/{relation_id}/times`. The write checks the resulting interval and target revision and records the decision. Evidence retains the original dates. Ingestion may initialize a newly created relation from valid dates. A proposal to change an existing end goes through [06](06-contradiction-policy.md).

## Four independent axes

| Axis | Fields or input | Values and meaning |
| :--- | :--- | :--- |
| Verification | `verification_state`, `verification_origin` | `VerificationState` is `unverified` (**待核实**), `verified` (**已证实**) or `refuted` (**已证伪**). `OriginKind` is `auto` or `manual`. |
| Modality | `modality` | **主张口径** qualifies the claim. `Modality` is `stated` (**陈述**), `planned` (**计划**), `denied` (**否认**) or `suspected` (**疑似**). Precedence is `denied > suspected > planned > stated`. |
| Time | `as_of_ts`, effective interval | `TemporalStatus` is `future`, `active` or `expired`, derived in the frontend. |
| Open review | `open_review_ids`, `has_open_conflict`, `has_open_timeline_proposal` | Flags from linked open `VT_ReviewItem` records. Both kinds can be open on the same relation. |

**Modality precedence.** When several qualifiers apply, use `denied > suspected > planned > stated`. Any uncertainty in the claim, such as 据传, 涉嫌, 疑似 or 可能, makes it `suspected`, including an uncertain plan. Attribution through `asserted_by` alone does not make a claim `suspected`. A `suspected` claim never auto-verifies.

A manually verified relation can still have an open conflict, and a refuted relation can still be active at the chosen date. Rule 1A checks material conflicts when deriving automatic verification. Review flags themselves leave the temporal interval and manual verification intact.

At `as_of_ts = T`:

| Temporal status | Condition |
| :--- | :--- |
| `future` | `T < display_valid_at_ts` |
| `active` | `display_valid_at_ts <= T` and (`invalid_at_ts` is null or `T < invalid_at_ts`) |
| `expired` | `invalid_at_ts` is non-null and `invalid_at_ts <= T` |

## Derived unsourced hypothesis

The backend evaluates the following predicate once per published revision for the canvas, F5 and F6:

```text
is_unsourced_hypothesis =
  origin == 'manual'
  AND analyst_record is not None
  AND evidence_count == 0
  AND verification_state == 'unverified'
  AND evidence_deleted == False
```

Show **人工猜想** when the predicate is true. A valid excerpt clears the flag even when it is T3 or unlocated and cannot independently verify the claim. `evidence_count` counts the full set of valid source excerpts. Rule 2A retentions with `evidence_deleted = true` fail the predicate regardless of their current verification state.

## Rule 1A · Auto-verification

Derive the verification state only when `verification_origin == 'auto'`. Project `verified` when all of the following hold. Otherwise project `unverified` for an automatic relation.

- No material open `conflict` review affects this relation. An open review can remain visible while every opposing member is an unsourced hypothesis or a manually refuted relation. Apply the materiality rule in [06](06-contradiction-policy.md).
- The claim modality is `stated`, `denied` or `planned`. A T1 source can verify a denial or a plan as a fully qualified claim. The UI displays the modality explicitly. A `suspected` relation never auto-verifies.
- The relation has at least one eligible T1 independent source or at least two eligible independent sources of tier T1 or T2. An independent source is a connected component of excerpts joined by shared `source_id` or shared `origin_key`, and its tier is the highest eligible tier in the component ([04](04-sources-and-tiers.md#source-reliability-and-independent-origins)). Count eligible evidence of the same claim and modality. Exclude `DERIVED_FROM`, unreviewed drafts, unlocated excerpts and observations with blocking diagnostics ([07](07-architecture.md#graphextractor)). Different modalities never cross-corroborate.

With `verification_origin == 'manual'`, the analyst's state persists through ingestion and automatic projection. A strict match attaches the excerpt to the existing relation ID, recomputes the derived flag and applies Rule 1A to automatic relations. See [06](06-contradiction-policy.md) and the creation and PATCH rules in [08](08-data-contract-api.md).

## Relation confidence

`Confidence` is `high`, `medium` or `low`. A relation's `confidence` can also be null. `confidence_origin` uses `OriginKind` (`auto` or `manual`).

- Automatic confidence derives from the best supporting source tier (`best_source_tier`). T1 maps to `high`, T2 to `medium`, and T3 to `low`. Lower `suspected` and `planned` by one level, floored at `low`.
- With zero valid source excerpts, automatic confidence is null for all three states and the UI shows **—** for null confidence. A manually pinned `verified` relation with zero excerpts also shows **人工核实 · 无信源摘录** alongside its verification state. The frontend UI presents confidence as read-only **证据强度** with its derivation basis under **来源记录** and omits manual confidence editing; the backend API retains compatibility for legacy manual confidence overrides.
- Confidence is used for display, filters, sorting, F6 agent tool results and suggestions in reviews. It triggers neither a verification change nor a write to an event-time interval.

The source's `reliability_tier` remains read-only after ingest. See [04](04-sources-and-tiers.md) and [09](09-ui-ux.md).
