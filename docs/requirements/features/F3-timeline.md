# F3 · Event-Time Timeline

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../../requirements(cn).md`](<../../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)
>
> Index: [README](../README.md) · Depends on: [05](../05-time-and-fact-states.md), [10](../10-non-functional.md)

* **Absolute event time.** Use UTC epoch milliseconds and display the case timezone. Every relation has one effective start `display_valid_at_ts`. At `as_of_ts` the interval is `[display_valid_at_ts, invalid_at_ts)` with a nullable end. Before the start it is `future`, at the start it is `active`, and at the end it becomes `expired`. Use the same start in the histogram, paths and the F6 agent. Apply event times and entity first appearance as defined in [05](../05-time-and-fact-states.md). v2 removes the legacy story calendar.
* **Docked time spine.**
  * A full-width time spine docks flush beneath the graph viewport and never overlaps it. It stays full-width in preview mode.
  * The spine is a two-state drawer toggled by `⌃`/`⌄` or `T`. It collapses automatically below 400 px canvas height.
  * The spine belongs to the workbench layout as a sibling of the canvas stage, not inside the canvas component. Canvas routing pauses while the timeline is scrubbing or playing by reading shared timeline state, never by DOM nesting or pointer capture.
  * The collapsed row holds the transport and editable **当前时刻** on the left, the mini density scrubber in the center and the chips with the drawer toggle on the right. **当前时刻** uses calendar date and time input.
  * The transport has five buttons: **跳至开头**, step back, play/pause, step forward and **跳至末尾**.
  * The mini density scrubber shares the active scale and histogram. It shows the playhead needle, active range shading and a `2 px` lifespan underline for a selected object.
  * The right-side chips are the scale toggle (**事件时间** / **正常时间**) and the **起止范围** chip, which shows `↺` **恢复全案** for custom ranges.
* **Narrow spine.**
  * As the spine narrows, first move the scale toggle and the **起止范围** chip into **更多**. The **更多** trigger keeps a marker while a range is active.
  * Next reduce the transport to play/pause with step back and step forward, keeping `Home`/`End`. Then shorten **当前时刻** to `MM-DD`.
  * The mini density scrubber stays usable at no less than 120 px. It is hidden only when the spine is narrower than 300 px.
* **Current time and refresh.**
  * On case open, restore the persisted current time for the case, clamped into the case span. Without a persisted value, start at the latest event.
  * On a refresh of the same case, a current time at the end of `activeSpan` moves to the new end. Any other current time stays where it is.
  * When the refresh added relations that start after a current time that stayed, show **N 条新关系在当前时刻之后 · 跳至末尾**. There is no separate all-time state: following the latest data means standing at the end.
* **Range.**
  * **起止范围** sets an ephemeral per-case `timelineRange`. It resets on case switch and is preserved across preview mode.
  * The range scopes the track, playback and stepping. It shows a canvas relation when its interval overlaps the range: `display_valid_at_ts <= end` and (`invalid_at_ts` is null or `invalid_at_ts > start`).
  * The popover toggle **只看范围内新增** limits relations to those whose `display_valid_at_ts` falls within `[start, end]`. Entity visibility rules are unchanged.
  * The popover anchors upward from the range chip. It offers **开始时间**, **结束时间**, presets (`+1天`, `+1周`, `+1月`, `+3月`, `+1年`, `截至当前`), **跳至开始月** in the end-date calendar, **恢复全案** and **应用范围**.
  * **应用范围** clamps an out-of-range current time into the range. The range chip is highlighted for a custom range.
* **Scale.**
  * On case open and case switch, use **事件时间** over the full case span.
  * **事件时间** blends a 70% event index with 30% linear time, compressing empty gaps and expanding dense periods. It drives histogram buckets, the mini scrubber, ticks, scrubbing, needle and lifespan alignment, and playback.
  * **正常时间** maps calendar time linearly. Switching scale never changes `activeSpan` or `as_of_ts`.
* **Stepping and playback.**
  * **跳至开头**, **上一步**, **下一步** and **跳至末尾** move only within `activeSpan`. They change neither the range nor the history filter.
  * Step buttons and `←`/`→` move to the previous or next event: a relation start or end, or an entity first appearance. `Shift+←`/`Shift+→` move by one calendar tick unit and land on its boundary.
  * Playback covers `activeSpan` in 8 s on the active scale with exact pause and resume. It stops at `activeSpan.maxTs`. Manual starts extend the slider and playback span.
* **Ticks and histogram.**
  * Choose a calendar tick from `minute | hour | day | month`: date and time for minute and hour, date for day, and year/month for month. Under **事件时间**, labels sit on calendar boundaries of the tick unit mapped through the scale.
  * Hide alternate ticks below 390 px and keep only the endpoints below 245 px.
  * When expanded, frame the histogram, slider and ticks in a subtle inset track. Show density by eligible relation start in 40 clickable non-stretched columns with `sqrt` height scaling.
  * Bucket popovers are unclipped and show the dates of the earliest and latest events in the bucket. Clicking a bucket jumps to its first event, and an empty bucket is not clickable.
  * Bucket edges, steps and clicks never land on an arbitrary clock time such as `01:25`.
  * A relation whose display start is a fallback reference start ([05](../05-time-and-fact-states.md#fallback-reference-starts)) is drawn as a de-emphasized part of its column. Its popover entry notes **起点为导入时间**.
* **Signals and milestones.**
  * A dedicated signal lane shows `SnapshotV2.timeline.milestones` by `kind`: `◆` T1, `●` conflict, `◇` timeline proposal and a small peak mark. Labels come from zh-CN i18n using `kind`, `count` and `relation_count` ([08](../08-data-contract-api.md#snapshot)).
  * Hover or focus shows the milestone label. Clicking a milestone moves the current time to its `ts`.
  * The backend computes `milestones` deterministically over non-hidden objects.
  * Density counts only non-hidden objects, also while hidden objects are drawn faded. Review and verification values belong to the current revision.
* **Selection lifespan.**
  * Selecting one entity or relation shows the `2 px` underline on the collapsed scrubber. When expanded, a lifespan bar beneath the track supports click-to-jump and is omitted with no selection.
  * A relation bar spans `[start, end)` and is labeled with the localized relation type.
  * An entity's **活跃观察期** runs from its first appearance to the latest end among its incident relations. While any incident relation is open-ended, it extends to the end of the span.
* **Footer.**
  * A single fixed-height quiet footer beneath the expanded track shows visible/total entity and relation counts on the left.
  * The right side shows, by priority, the offscreen-cursor locate action, the current-moment summary with click-to-focus, or the quiet `◆ T1` / conflict legend.
  * The summary names its counting window, for example **近 30 天 · +53 新增 · 2 冲突**.
* **Time display.**
  * Read-only times in the spine, its popovers and lifespan bars, the footer summary, path hops and the inspector follow [09 Date display](../09-ui-ux.md#creation-and-inspection). A time at exactly 00:00 in the case time zone shows only its date.
  * Date and time inputs keep hours and minutes. Inferred starts keep `≈`, and the inspector adds **起点为导入时间** beside `≈` for a fallback reference start.
* **Local computation.** Parse timestamps once per revision, throttle scrub updates with `requestAnimationFrame` and evaluate temporal/visibility state in one O(V+E) pass. Scrubbing, stepping and playback only use the in-memory snapshot. They trigger zero server calls, including when path eligibility changes. Explicit evidence inspection may issue its own request. Keep coordinates and route lanes stable.
* **Budget.** ≤ 2 ms for visibility evaluation and ≤ 18 ms p95 including rendering/paint while dragging at the reference scale.
