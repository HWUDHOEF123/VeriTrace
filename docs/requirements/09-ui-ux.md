# 09 · UI/UX (zh-CN)

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../requirements(cn).md`](<../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)
>
> Index: [README](README.md) · Depends on: [05](05-time-and-fact-states.md) · Used by: [F2](features/F2-graph-canvas.md)–[F6](features/F6-investigation-agent.md)

## Appearance

Appearance is a per-account browser preference, not case data. The **外观** section inside **案件设置** uses segmented controls. Changes apply immediately, including in preview.

* **主题** (`themeMode: 'light' | 'dark' | 'system'`) offers **浅色** (default), **深色** and **跟随系统**. The theme alone colors the shell: top bar, sidebars, inspector and popovers. Apply the last theme before first paint to avoid a flash.
* **画布底纹** is a canvas skin stored as `WorkbenchStyle`. A skin changes only the canvas background, grid (dots, lines or none), grid color and spacing, node corner radius, shadow and background, and the canvas frame. Components contain no style branches.
* Every skin and theme keeps the same data, categories and interactions. Dark `temporal_graph` uses canvas `#0B0F19` and grid `#1E293B`. [Design previews](../../README.md#界面预览)

| `WorkbenchStyle` | Label |
| :--- | :--- |
| `temporal_graph` | 网格点 |
| `document_canvas` | 纸面 |
| `investigation_board` | 软木板 |

The enum values stay unchanged so persisted preferences remain valid. Workspace presets with different panel layouts are backlog items ([02](02-scope.md)).

## Layout

`AuthGate` opens sign-in/registration when `app_mode === 'live' && auth_required === true`. The registration form always shows an optional **邀请码** field; the server decides whether a code is required and its `invite_required` or `registration_closed` reason is shown in zh-CN. In limited registration a valid optional code grants unlimited model usage. The account menu shows both remaining allowances or unlimited status and accepts later redemption. Quota errors name the affected model; users may resume interrupted imports after upgrading. The searchable directory at `/`, `/cases`, or `/cases/` separates **我的案件** (or **全部案件**) from **官方示例**. Each entry at `/cases/{case_id}` opens its own snapshot and event stream. Direct links and browser history are supported. The create dialog takes a name, an optional multi-line **案件指引** and a time zone from `Asia/Shanghai`, `Asia/Tokyo`, `Europe/London`, `America/New_York`, and `UTC`. It selects the browser's zone when listed, otherwise `Asia/Shanghai`, including for `Asia/Taipei`. Permanent case deletion requires confirmation and leaves **待完成删除** in the directory if retry is required. Each directory row shows `N 个信源 · M 待复核 · 更新于 …` from `CaseSummary` ([08](08-data-contract-api.md)), omitting the update time when `updated_at_ts` is null.

| Region | Content |
| :--- | :--- |
| Top bar | Directory, case switcher, inline rename, mode badge ([Modes and terms](#modes-and-terms)), connection status, **导入托盘** while intake items are in progress or need action ([Intake tray](#intake-tray)), **待复核** count button, **预览** / **退出预览**, **案件设置**, account menu when authenticated (**修改密码**, the running `version` and `build` from `HealthResponse`, **退出登录**). |
| Left panel | Collapsible, resizable `WorkbenchSidebar` with **信源**, **实体** and **关系**. Sources group by kind, with title and compact T1/T2/T3 badge (green/yellow/red), plus import items and image drafts. Entities group by type, showing the display name. Relation rows show the directed endpoints on one line with a thin inline arrow. The selected arrow shares the canvas category color. Hover and accessible labels provide verification, with details in the inspector. Keyboard focus reveals truncated endpoint names. Where space allows, duplicate rows show the start date. The full timestamp remains accessible. Unmapped types use **其他类型**. Search also matches statements, tags and aliases. Large cases use a virtualized list that keeps every entry scrollable. Search shows the total match count, highlights matched fragments and lists entities, then relations, then sources. Arrow keys move between results and Enter opens the active one. When only **全部范围** has matches, offer a one-click switch with the count. |
| Canvas | Infinite React Flow viewport with a bottom toolbar anchored neatly above the docked time spine for **手型平移** / **框选多选**, upward-floating **+ 添加** (**信源** / **实体** / **关系**), selection actions, **筛选**, **排版**, fit and zoom. **隐藏/恢复**, **合并**, **路径**, **冲突** and **删除** retain their positions in editable cases. A disabled action uses a muted foreground and gives a reason on hover and keyboard focus, including in icon-only mode. **删除** opens the versioned impact preview. In narrow layouts **更多** absorbs secondary actions, with **筛选** and **排版** in the toolbar where available. The selection group offers **问 AI**, focus and clear selection where applicable. In writable cases the canvas toolbar **+ 添加 → 信源** opens a new source import. The empty canvas and top bar do not repeat this action. The first view moves only the camera: it frames the connected component of the highest-degree visible entity at zoom ≥ 0.6 with a minimap and **显示 N/M · 适配全部** ([F2](features/F2-graph-canvas.md)). |
| Right tool dock & rail | A single resizable right-edge dock paired with a slim `40 px` IDE-style vertical tool rail hosting two mutually exclusive tool windows — **详情** (`FileText` icon) and **AI 分析** (`Sparkles` icon, hidden in fixture mode and preview). Only one tool window is open at a time (or both collapsed to the rail). **详情** hosts case/object cards, evidence, path inspection, the review stepper opened by **待复核**, and writable inline actions with 30-step case-local back/forward. **AI 分析** hosts the [F6](features/F6-investigation-agent.md) investigation agent: server-stored session trees, a step bar per turn, Markdown answers with citation chips, action lines, proposal cards and **下一步** buttons. `useSidebarWidths` keeps a default width per active tool: **详情** keeps `min(360, 26%)`, and **AI 分析** defaults to 420 px with a minimum of 320 px and a maximum of 50% of the viewport, both within the existing canvas minimum-width budget. Clicking a citation `[R#]` or `[S#]` opens **详情** with **← 返回 AI 分析**, which restores the branch, draft and scroll position. |
| Timeline | Full-width docked bottom **time spine** (`TimelineSpine`) flush beneath the canvas viewport (never overlapping graph nodes) with a two-state expand/collapse drawer (`⌃`/`⌄` or `T`, auto-collapsing below 400 px canvas height). The workbench layout hosts it as a sibling of the canvas stage, and canvas routing pauses during scrubbing or playback by reading shared timeline state rather than DOM nesting. The compact single-row spine holds the 5-button in-window transport (**跳至开头** / step back / scale-matched play / step forward / **跳至末尾**), editable **当前时刻**, interactive mini density sparkline scrubber (with playhead needle, range shading, and `2 px` selected-object lifespan underline), one-click **事件时间** / **正常时间** scale toggle (defaulting to full-span **事件时间**), and **起止范围** range popover chip (showing relations whose interval overlaps the range, with the **只看范围内新增** toggle, duration presets, end-calendar quick jump, and conditional `↺` reset). On narrow spines the scale toggle and range chip move into **更多** first, and the mini scrubber stays at least 120 px wide until the spine is narrower than 300 px. Expanding reveals the 3-layer non-stretched histogram with hover popover, the milestone signal lane, conditional selected-object lifespan bar, and quiet footer with visible/total counters and a current-moment summary that names its counting window. See [F3](features/F3-timeline.md). |

* **待复核** in the top bar is the single primary review entry. Clicking it opens the review queue in **详情** and focuses the first open item. The **详情** header carries no separate review badge. The right rail's review dot remains a status indicator only.
* In preview the top bar keeps only the case name, mode badge, **案件设置** (appearance only) and **退出预览**.

**预览** opens the current graph as a full-width read-only canvas in the same case. The top bar uses `Presentation` for entry and `Shrink` for **退出预览**. Hide both sidebars, their rails and resize separators, and the canvas toolbar. Keep pointer and touch pan and zoom, the current layout and filters, and the full-width docked time spine at the bottom. On entry, fit the visible graph once inside the viewport above the time spine using the existing canvas camera. Open object details and evidence in the working view after exiting. Restore the camera, time and playback, and the prior sidebar widths, open states and inspection context. In the working view, both sidebars support pointer and keyboard resize on their separators. UI strings live in `i18n/zh-CN` with English keys.

### Optional first-use guide

The **新手指引** switch in the case directory defaults on for each account in the browser. Start the guide on each case visit until the user turns it off in the directory. One non-modal tip introduces each area in order: **添加信源**, **浏览对象**, **操作画布**, **筛选与排版**, **事件时间轴**, **详情与提问**. Skip the import step in read-only cases and omit AI wording when unavailable. Preview has no guide. Users can advance without performing actions or use the real add menu immediately. Finishing, dismissing or starting an import closes only the current visit's guide. Only the directory switch changes this preference.

### Narrow viewports

* At 1280 px and wider, panels keep their default behavior.
* Below 1280 px, the right tool window starts collapsed.
* Below 1024 px, the left sidebar becomes an overlay drawer that takes no canvas width. `Esc` or an outside click closes it.
* A manual expand or collapse overrides these defaults. Persist that panel geometry per account ([10](10-non-functional.md)).
* The time spine degrades its own collapsed row by width as defined in [F3](features/F3-timeline.md): secondary chips into **更多**, then a reduced transport, then a short date. The mini density scrubber remains usable down to a 300 px spine.

### Intake tray

* The import preview and per-item decisions stay in the **+ 添加 → 信源** dialog. After submission, the dialog can close and uploads continue in the background.
* The top-bar **导入托盘** appears only while upload or ingestion is in progress or an item needs action. Its trigger counts **上传中**, **处理中**, **已入图** and **需处理**.
* The popover shows upload and ingestion progress and lists items that need action, such as failed, partial, awaiting review or files to reselect, each with one primary action: **重试**, **复核** or **重新选择**.
* Leaving or reloading the page with unsent uploads asks for confirmation.
* The tray is available only where source intake is ([Modes and terms](#modes-and-terms)) and is hidden in preview.

## Canvas encoding

Node cards show the full display name with its category glyph and appearance color. Width grows with the name up to 216 canvas pixels, then wraps. Below zoom 0.35, retain glyphs and reveal the full name on hover, keyboard focus or selection. Entity details show canonical name, aliases, classification and **未分类** when applicable.

| Entity type | Glyph | Color family |
| :--- | :--- | :--- |
| `Person` | Person | Cyan |
| `Organization` | Building | Purple |
| `Location` | Map pin | Blue |
| `Object` | Package | Pink |
| `Event` | Calendar | Gold |
| `Concept` | Light bulb | Slate |

The relation appearance composes all four channels in every skin and theme.

| Channel | Input | Rendering |
| :--- | :--- | :--- |
| Color | `relation_type` | Stroke and arrow use the category color, matched to the object-browser swatch. The 10 specific categories have their own colors. `RELATED_TO` (**一般关联**) and **其他类型** use a neutral gray that stays distinguishable from the canvas background in every skin and theme. |
| Stroke and width | `verification_state`, `is_unsourced_hypothesis` | `verified` solid 2 px, `unverified` solid 1.25 px (dashed at the same width when `is_unsourced_hypothesis` is true), `refuted` dotted 1 px. The dashed and dotted patterns stay distinguishable. |
| Opacity | Event time | `active` uses normal opacity. `expired` uses 0.35 stroke and arrow opacity when history is visible. `future` is excluded at the selected time. |
| Outer glow | `has_open_conflict` | Independent red outer glow, with a 1.6 s pulse or a static glow under reduced motion. Remains recognizable on faded and dotted links. Emphasis never merges several conflict edges into a continuous color band. |

For example, an expired refuted relation with an open conflict uses its category color, dotted width, historic opacity, and conflict glow together. A timeline proposal shows a separate review marker in details and the queue. `modality` appears explicitly in the details and does not replace any channel. Under **已隐藏对象：淡化**, hidden entities and relations, and the incident relations of a hidden entity, use an existing opacity token clearly below the `expired` historic opacity and show no name labels or captions. In all three canvas skins and both appearances, faded objects meet 3:1 non-text contrast against the canvas background where possible and always remain distinguishable from it. Hidden objects unlocked for a path use an eye-slash marker. Selection and path highlighting preserve the base color, verification stroke and conflict glow. Path focus dims other objects to 15%.

Draw boundary-attached directed links with straight segments and rounded bends, consistent side-port ordering, separate parallel/reverse-direction lanes and external self-loops. At most one contextual caption appears on hover, keyboard focus or unique selection. Use the localized relation type for the caption and show dates and `≈` in the inspector. Caption and card scale together. Keep names, captions, badges and glow distinguishable in both appearances and preserve a textual equivalent for review and verification states.

## Creation and inspection

* **+ 添加 → 关系** opens one form, prefilled from two eligible selected entities when available. Set directed endpoints, category, predicate, statement, modality, verification state, start, optional end, and optional tags or lineage. Use calendar/time input in the case timezone. Offer **待核实**, **已证实** and **已证伪**. Default to **待核实** with the explanation **有符合规则的信源后可自动核实**. Confirm once to publish the new relation. The F6 agent creates unsourced hypotheses through its own reversible `create_hypothesis` action instead of this form ([F6](features/F6-investigation-agent.md#writes-act)). See [F2](features/F2-graph-canvas.md).
* **`RelationDetailView`.** Show endpoints and original member context, statement, **主张口径** (**陈述** / **计划** / **否认** / **疑似**), attribution, dates, inferred marker and review links. **来源记录** displays read-only **证据强度** (derived from supporting evidence tier and modality, with a plain-language derivation reason, or **历史人工设定** for legacy manual overrides) at the top, followed by **信源摘录** with source tier and full pinned excerpt loading, plus **调查员记录** when present. The detail is read-only. In editable cases, **编辑** opens the relation edit dialog for statement, tags, effective time, **固定当前状态** and **恢复自动核实** (for both extracted and manual relations); the dialog does not expose confidence editing. Show **人工猜想** when `is_unsourced_hypothesis` is true. Show **人工核实 · 无信源摘录** alongside the verification state for a manually pinned `verified` relation without excerpts and **原信源已删 · 需补证** for a retained relation with zero excerpts. Show each member of a visually grouped edge in the inspector. Show **可能重复** with links to the relations in `possible_duplicate_of` when it is nonempty. After the dialog commits manual verification, statement or tag edits, the detail offers Undo through their `patch_relation` decision.
* **`SourceDetailView`.** Show the category icon and label in the header, with **编辑信源** in writable cases. The edit dialog enables the display title and shows intake attributes in muted, disabled fields. Details show **信源等级** (**T1 权威** / **T2 具名** / **T3 待考**) and its basis, attribution, reference time, notes, image/transcription provenance, relative import path and pending progress. A warning card lists intake warnings, such as image-only PDF pages with their page numbers. A failed or partial source shows an error card with zh-CN copy for its reason and **继续摄入** as the primary action, or item retry for a batch item. A `queued` source that has not started offers **取消排队**. Writable sources offer **以修正后的元数据重新导入**, which opens the intake form prefilled with the original metadata. Expose import receipt/resume and previewed **删除信源** where writable. The versioned delete preview lists any manual verifications at risk of cascading and offers unchecked **保留为无来源人工记录** choices. Each selection change refreshes the preview counts.
* **`ReviewQueue` and `ReviewDetailView`.** **待复核** counts open **主张冲突** and **结束时间提议**, including hidden targets and non-material conflicts. Conflicts compare member statements and evidence, show suggestions, and offer eligible adjudication, dismissal and hold actions. Timeline proposals show target, role-specific trigger, proposed end and eligibility to approve, convert, dismiss or hold. The writable review detail offers **处理说明（选填）**. Resolved/dismissed entries remain in history. Each reversible decision can be undone in the item that owns it. History marks each entry **可撤销** or **不可撤销** with the zh-CN reason for the server's `DecisionRecord.undo` state. Review selection highlights eligible links without moving the time and offers an explicit jump/reveal action. See [F4](features/F4-contradiction-review.md).
* **Case Overview.** Pair **已隐藏对象** (restore item or all in writable cases) and **已合并实体** (group by root, with per-member **拆分复原**). Open off-canvas objects without changing the canvas view. Secondary sections across all inspector contextual views (including **复核**, **已隐藏对象**, **已合并实体**, and the bottom read-only **近期操作**) use unified collapsible disclosure headers (open by default, except **支撑证据摘录** which starts collapsed). Reversible edits have an in-place Undo on the owning object or summary card.
* **Date display.** Show times in the case time zone. A time that is exactly 00:00 in the case time zone shows only its date. Other times also show hours and minutes. The rule applies to every read-only time, including timeline popovers, lifespan bars, the timeline footer, path hops and the inspector. Date and time inputs keep hours and minutes. Inferred starts keep the `≈` marker, with **起点为导入时间** for a fallback reference start ([05](05-time-and-fact-states.md#fallback-reference-starts)). The zh-CN relation statement keeps the source's own time expression for judging its real granularity ([05](05-time-and-fact-states.md#source-granularity-and-conversion)).
* **Inline editing.** Case and entity names use the same pencil editor in **详情**. Enter or blur saves a valid value, Escape cancels, and the original entity name remains visible with a reset when overridden. Editable entity appearance time and relation dates use CAS against the captured baseline. Snapshot drift keeps the draft and offers **刷新最新时间**. Expose **确认此推算起点**, restore automatic entity time, and **持续中** where applicable. Preview affected intervals and ask for confirmation of a multi-object edit. Use in-place Undo for eligible time decisions.
* **Browser scope.** Entity and relation lists default to **当前可见**. **全部范围** searches the full snapshot with hidden markers and opens details in place. Visible rows also focus the graph. Under **已隐藏对象：淡化**, **当前可见** includes time-eligible hidden objects drawn faded, with a hidden marker. Under **不显示** it excludes them. Restore them from the toolbar, object details, warning banner or case summary.

* **Toolbar filters.** **筛选** beside **排版** opens a scrollable popover above the toolbar. It shows visible and total counts, a reset action and the three common controls. The rest are under **更多条件**. A toolbar badge counts active filter groups and remains readable in icon-only mode. Escape closes the popover and restores focus to the trigger.

* **LeftPanel relation controls.** Place **当前可见** and **全部范围** with their counts in the first row. Use four segmented buttons on the second row for **类型** (default), **口径**, **核实** and **冲突复核**. **冲突复核** groups relations under **主张冲突**, **结束时间提议** or **无待复核**; a relation can appear in both open-review groups. Type headers use a color key that matches the canvas and an end-aligned count. Keep labelled keyboard controls and visible focus. These controls affect the relation browser only. Canvas settings, the F5 path controls and the F6 agent apply independently.

## Case settings and interaction

* **案件设置** includes appearance preferences, the read-only case timezone and the thinking defaults **信息抽取**, **矛盾分类**, **问答默认思考等级**, each **关闭 / 低 / 中 / 高**. Vision stays at **关闭**. New jobs pin the new defaults. Hide level selectors if the provider exposes no levels. On writable cases, show the configured model IDs in two rows labeled **LLM Model** and **Embedding Model**.
* **编辑案件** in case **详情** stages the case name, brief, and alias rules in one draft and saves all edits with one **保存** button. The timezone, template/version, and mode are read-only. A stale revision retains the draft for review against saved values.
* **AI 分析** needs no prior selection. Its header holds the session title with a history dropdown, **新会话** and the **会话树** popover, where confirming a question prepares a rewrite and confirming a final answer prepares a follow-up. The input continues on the current reading position, or on the answer chosen with **从这里追问**, shown as the anchor chip “接续：〈原问题首行〉 ×”. It shows the view hint as removable chips above it, and the per-turn thinking level and the keyboard-operable mode selector (**只读** / **需审核** / **自动整理**) beside it. A **下一步** button fills the input for editing. While a turn runs, a status line shows the latest action or **正在分析**. The step bar is collapsed after completion, and the panel shows no reasoning. On read-only samples the mode is fixed at **只读** and no write-related element appears. See [F6](features/F6-investigation-agent.md#panel-ui).
* **排版** offers **相连实体集中排列**, **围绕选中实体排列**, **按关系方向横向排列**, **按实体类型排列**, **按时间先后排列** (full-width chronological banner tile) and **紧凑排列**, with one-step **撤销排版**. Official live samples keep node drags, temporary layout and Undo in the page. Reopening restores default anchors. Pending persistent saves may guard against leaving the page.
* Text meets WCAG AA. Provide keyboard access to actions, including layout through the menu, and respect reduced motion for the timeline, entry transitions and conflict glow. See [Keyboard shortcuts](#keyboard-shortcuts).

## Modes and terms

The workbench resolves one mode per case view. `live` is an owned case under `APP_MODE=live`. `live_sample` is a live case with `is_sample` or `read_only`. `fixture` is any case under `APP_MODE=fixture`. `preview` overrides the underlying mode while active.

| Capability | `live` | `live_sample` | `fixture` | `preview` |
| :--- | :--- | :--- | :--- | :--- |
| Writes | Yes | No | No | No |
| **AI 分析** | Yes | Yes | No | No |
| Agent writes (`act`, action lines, proposal cards), per session mode | Yes | No | No | No |
| Source intake | Yes | No | No | No |
| **案件设置** | Editable | Case fields read-only | Case fields read-only | Appearance only |
| **外观** | Yes | Yes | Yes | Yes |
| Local layout draft | Persisted | Official samples (`is_sample`) only: node drags and layout stay page-local, reset on reopening. Other read-only cases: No | No | No |
| Shortcuts | All | All | All except `Q` | `?`, `Esc`, `T`, time spine slider keys |

User-visible terms are fixed. The mode badge and every message use these labels. UI copy never shows the English word “Fixture”.

| Mode | Label |
| :--- | :--- |
| `live` | No badge (writable) |
| `live_sample` | 官方示例 · 只读 |
| `fixture` | 离线演示 · 只读 |
| `preview` | 预览中 |

## Keyboard shortcuts

Letter shortcuts ignore text inputs, IME composition and modifier combinations. An open dialog suppresses canvas shortcuts. Button tooltips include the matching shortcut.

| Key | Scope | Action | Modes |
| :--- | :--- | :--- | :--- |
| `?` | Workbench | Open the shortcut help overlay. `Esc` closes it and restores focus. | All |
| `Esc` | Global | Close a menu, cancel the active drag or layout, or clear selection, in that order. | All |
| `Cmd/Ctrl+K` | Workbench, directory | Open object search or directory search. | All except `preview` |
| `P` | Canvas | Find a path with exactly two entities selected. | All except `preview` |
| `Q` | Canvas | Open **AI 分析** and focus its input. A current selection appears as view hint chips. No selection is required. | `live`, `live_sample` |
| `T` | Workbench | Toggle the docked time spine drawer. | All |
| `H` / `V` | Canvas | Switch to pan or box-select. | All except `preview` |
| Space (hold) | Focused canvas | Pan temporarily. | All except `preview` |
| Arrows, `Home` / `End` | Sidebar separator | Resize, or move to a bound. | All except `preview` |
| `←` / `→`, `Shift+←` / `Shift+→`, `Home` / `End` | Focused time spine slider | Step to the previous or next event, move by one calendar tick unit, or jump to the start or end of `activeSpan`. | All |
