# 04 · Sources & Reliability Tiers

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)

> Index: [README](README.md) · Depends on: [03-domain-model](03-domain-model.md) · Implemented by: [F1](features/F1-source-intake.md)

## Source kinds

| Kind | Input | Processing |
| :--- | :--- | :--- |
| `document` | Pasted text, `.txt`, `.md`, `.markdown`, `.docx` (OOXML Word), `.pdf` with a text layer, or a fetched `http(s)` web URL (`POST /cases/{id}/sources/url`) | Extract text (OOXML paragraphs/tables for `.docx`, text layer for `.pdf`, `trafilatura` for SSRF-guarded URLs), normalize, chunk ([F1](features/F1-source-intake.md)), ingest |
| `image` | 1–10 images (photos, screenshots, scanned pages, clue cards) via an **image draft** (below) | Confirmed text is ingested like a document |
| `note` | Text typed or pasted into the manual entry form | Ingested like a document |

A PDF with no text layer is rejected with zh-CN guidance to import its pages as images (`pdf_no_text_layer`). A mixed PDF ingests its text pages and records the source warning `pdf_image_only_pages` with the page numbers, shown in source details. Browser-side conversion of image-only pages is a backlog item ([02](02-scope.md#backlog)).

Every Source has:

* `reference_time`: the source's own absolute date or time, which anchors relative time expressions in `GraphExtractor`. It is optional at intake: when omitted, the pre-chunk metadata assessment (combined with `rate_source`) infers it from the source text, title/filename, image `detected_dates`, or client-supplied `exif_capture_time` hint (requiring verbatim grounding in the sampled input) and falls back to the ingest timestamp when no grounded date is found. Provider unavailability never triggers this fallback ([Source reliability](#source-reliability-and-independent-origins)). `reference_time_origin` records `'pending' | 'manual' | 'automatic' | 'fallback'` and `reference_time_reason` records the grounding or fallback note.
* `title`: optional for pasted `note` intake; when omitted, a concise fallback title is assigned and refined during pre-chunk metadata assessment.
* `source_type`: compatibility metadata. The new intake form omits it. The API retains a supplied value and otherwise stores the source kind.
* An optional `speaker`.
* Compatibility flags `speculative` and `synthetic` remain available for existing records and API clients. The desktop intake form uses their default values. Synthetic test-scenario material is described in [11](11-verification.md).

## Image drafts

1. **Select.** The browser file picker accepts `.png`, `.jpg`, `.jpeg`, and `.webp` (server-side MIME/magic-byte validation also accepts `.gif` / `image/gif`). The browser reads the EXIF capture time only as a suggestion for `reference_time`, because it often has no time-zone offset and may differ from the document date.
2. **Sanitize.** The browser makes one sanitized copy per image: EXIF (including GPS) stripped, long edge ≤ 2048 px, PNG re-encoded as `image/png` and all other formats (including WebP) re-encoded as `image/jpeg` at quality `0.92`, ≤ 1.5 MiB per sanitized image (a PNG above the cap falls back to `image/jpeg` at quality `0.92`, then `0.85`, then a 1600 px long edge, until it fits), and ≤ 10 MiB per image group/draft in total. **Original bytes never leave the browser.** The sanitized copy is what is stored as evidence and what is sent to the vision model.
3. **Upload.** Uploading creates an `IG_ImageDraft` and validates magic bytes/MIME. The server also rejects any image that still carries metadata (JPEG Exif/XMP, PNG `eXIf`/`tEXt`/`iTXt`/`zTXt`, GIF comments) with `422 invalid_state` and `reason: "image_not_sanitized"`. Standalone `POST /cases/{id}/image-drafts` enforces ≤ 10 images and ≤ 10 MiB per image / per draft total, while browser sanitization and batch `PUT /cases/{id}/source-imports/{import_id}/items/{item_id}/files` enforce ≤ 1.5 MiB per sanitized image and ≤ 10 MiB per image group (within ≤ 20 MiB per document and ≤ 200 MiB per import manifest). Unconfirmed drafts expire after 24 h. A periodic server cleanup removes expired drafts and their image files and sends `draft.progress {status: "expired"}`.
4. **Transcribe.** One vision request covers the whole draft. Each image gets:
   * `original_text`: verbatim, in the original language;
   * `description_zh`: a visual description in Chinese;
   * `detected_dates`: calendar dates found in the image, optionally with a time. Bare clock times such as "21:00" are not dates.

   Only the images that failed are retried. The provider rejects the whole request when any image is invalid, so each image is validated before sending. If the request still fails on one image, that image is marked failed and the rest are re-sent without it ([07](07-architecture.md)).
5. **Optional review.** The analyst can select review before import and edit `reviewed_text`. The editor is prefilled with `machine_text`, the full text the machine path would ingest, including `description_zh` and detected dates. Edits are stored separately from the model output, and nothing is re-recognized after an edit.
6. **Confirm.**
   * **Manual confirmation** (`POST /image-drafts/{id}/confirm`): succeeds either when `reviewed_text` has been saved or when `skip_review: true` is sent (which records an `image_draft_skip_review` decision with `actor: "analyst"`).
   * **Batch import auto-confirmation**: when `review: false` and all images transcribe with zero errors, the import service confirms the draft automatically and records `image_draft_skip_review` with `actor: "policy"` (`inputs.automatic: true`). If any image fails transcription, the draft remains in `awaiting_review` (and the import item enters `partial`) so the analyst can review or retry instead of auto-confirming.

In the evidence view, the image sits next to its transcription, which is labelled *机器转写* (or *人工修订* if edited).

Grouped multi-page image imports also detect duplicates in the same case by their ordered sanitized bytes, even when the generated draft and page IDs differ.

## Case brief (案件指引)

The case brief stores free-text guidance such as `重点关注资金流向` or `“老王”指王建国`.

* It is versioned. Each ingestion job pins the brief version in effect when it starts.
* It is appended to the extraction instructions (explicitly marked) and placed after the F6 agent's system prompt as analyst background data (up to 4,000 characters, never cited), per [F6](features/F6-investigation-agent.md).
* It is never ingested into the graph and never cited.

## Source reliability and independent origins

**信源等级** (`ReliabilityTier = 1 | 2 | 3`) is stored as `IG_Source.reliability_tier`. T1 (`权威`) is the strongest tier, T2 (`具名`) has attributable provenance, and T3 (`待考`) needs further verification.

- The analyst can supply any tier at intake. For an unspecified tier, `rate_source` makes a bounded assessment on `LLM_MODEL` before the first chunk, using metadata, up to 1,600 text characters and the pinned classification thinking level (`temperature: 0`, `max_tokens: 256`, 20 s timeout). Automatic assignment is capped at T2 or T3. T2 requires a verbatim attribution line and a named author, publisher or speaker verified against the sampled lines or URL host. Unclear attribution, or a model response that is unusable or fails the attribution checks, yields T3 (`fallback`). Provider unavailability (rate limit, timeout, 5xx or connection error) assigns no fallback: tier and reference time stay `pending`, the job fails with `assessment_unavailable`, and resume repeats the assessment.
- Finalize `reliability_tier` at ingest and reuse the stored tier on resume. The source detail view displays it read-only. The v2 API has no post-ingest tier edit or tier-driven cascade. The UI labels the tier **信源等级** with the options **T1 权威**, **T2 具名** and **T3 待考**.
- `origin_key` identifies the underlying independent origin of a `source_excerpt`. Reprints, mirrors or different chunks derived from the same origin count once toward Rule 1A, even when their source IDs differ. Eligibility and modality still apply to each observation. Exact duplicate checks at intake and independence checks at corroboration serve separate purposes.
- **Independent sources for Rule 1A.** Excerpts that share a `source_id` or an `origin_key` belong to the same independent source, transitively. Rule 1A counts these connected components. Several excerpts from one source count once, even when their `asserted_by` values differ. Several sources that share one `origin_key`, such as outlets reprinting one press release, also count once. A component's tier is the highest eligible tier among its excerpts. `DERIVED_FROM` lineage, unlocated excerpts and unreviewed drafts contribute nothing ([05](05-time-and-fact-states.md#rule-1a--auto-verification)).
- Identical normalized content is detected during intake. Standalone source creation or image confirmation returns `409 duplicate_source` with `existing_source_id`. Batch file submission returns `200` with item status `duplicate` and a link to the existing source. Grouped image duplicates use ordered sanitized bytes.
- `speaker` and per-claim `asserted_by` preserve attribution. A quoted claim's provenance is recorded even when the source's intake tier is fixed. `confidence` is a separate per-relation assessment with its own `confidence_origin` and manual override. See [05](05-time-and-fact-states.md).

## Replacing a source with corrected metadata

Reference time and tier stay read-only after ingest. **以修正后的元数据重新导入** replaces a source instead of editing it ([F1](features/F1-source-intake.md)).

* The new source reuses the stored original file, text or sanitized images and confirmed text, with the original metadata as editable defaults.
* It skips the duplicate check against the replaced source only, inherits its `origin_key`, and records `replaces_source_id`.
* The old source then goes through the normal Rule 2A preview, where the analyst chooses the relations to retain.

## Rule 2A · Permanent deletion of the last source

Use `POST /api/v1/cases/{case_id}/sources/{source_id}/delete-preview` before `DELETE /api/v1/cases/{case_id}/sources/{source_id}`. Deletion is busy only while the target source is active (`queued` or `extracting`) or one of its chunks is processing. Batch runs of other sources do not block it, and their concurrent publication recomputes a stale plan through the two-transaction CAS. A queued source that has not started uses cancellation, which runs the same transaction. Preview shows relations that lose their last source and explicitly identifies extracted relations with `verification_state: 'verified'` and `verification_origin: 'manual'` among them.

| Relation after removal of the source evidence | Result |
| :--- | :--- |
| `extracted` with surviving evidence | Keep the relation and its ID. Derive the evidence-dependent fields from the survivors. |
| `extracted` with no source evidence left | Cascade deletion by default, including manually verified extracted relations. |
| Manually verified `extracted` with no source evidence left, individually selected in `retain_relation_ids` | Convert the same ID to an unsourced `manual` relation. Preserve analyst-authored fields and minimal identity, clear source-derived statement, tags and embedding, and set `evidence_deleted = true`. |
| Native `manual` relation | Keep the relation, its analyst record and its manual fields or overrides, including start, modality, statement, tags and attribution. Remove the deleted source's excerpts. `evidence_deleted` stays false. |
| Previously retained `manual` relation | Keep the relation and its original `evidence_deleted = true` flag when adding or removing excerpts. |

A retained relation shows **原信源已删 · 需补证** only while `evidence_count == 0`. It remains outside **人工猜想**, even after a later change to `unverified`. A native manual relation that loses all its excerpts can qualify again as **人工猜想** if it is `unverified`.

The delete transaction checks the preview against current case state and validates retention IDs. It removes the source's evidence and episodes, cleans up reviews with missing required participants or triggers, and commits the revision, deletion audit and source-deletion floor together. Recompute automatic projections and the materiality of affected open conflicts from the surviving excerpts. Preserve pinned verification and confidence on surviving relations. See [03](03-domain-model.md), [06](06-contradiction-policy.md) and [F1](features/F1-source-intake.md).
