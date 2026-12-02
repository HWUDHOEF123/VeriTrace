# F5 · Path Discovery

> **Version 2.1.11 · Current specification** · Chinese reading copy: [`../../requirements(cn).md`](<../../requirements(cn).md>) (keep in sync; these English files are canonical for identifiers)
>
> Index: [README](../README.md) · Depends on: [05](../05-time-and-fact-states.md), [08](../08-data-contract-api.md), [10](../10-non-functional.md)

* **Open a path.** Select two entities and choose **最短路径**, press `P`, or open **查找关联路径** from an entity's **详情**. `PathDetailView` stays in **详情** with both endpoints and **交换起点与终点**. In all modes the canvas shows **关联路径 · N 跳** or the no-path result and offers **退出路径**.
* **Local graph.** Compute the path from the selected time and the current `Relation[]`. Build undirected adjacency over projected endpoints, omit projected self-loops, and retain original directions and IDs for inspection. Apply the same result to the canvas, browser and details. Changing endpoints, filters, time or graph revision triggers local recomputation with zero server calls.
* **Eligibility.** Exclude `future` relations. Allow `expired` relations by default with **历史** and a **包含历史** toggle. Exclude `verification_state: 'refuted'` and `is_unsourced_hypothesis: true` by default. **包含已证伪** and **包含人工猜想** (`include_hypotheses`) independently opt in. Use the same predicate when testing relaxed paths and suggesting filter changes. Apply the canvas entity-type filter to both endpoints. Persistently hidden relations and relations incident to a hidden entity require the separate **包含已隐藏** control, independent of the canvas **已隐藏对象** display setting. Other canvas filters leave path eligibility unchanged.
* **Shortest path.** BFS returns a path with the fewest hops, up to six. First reduce the eligible parallel relations between two projected entities to one: prefer `active` over `expired`, then better `best_source_tier` (null lowest), then no synthetic evidence, then `verified` over `unverified` over `refuted`, then earlier `display_valid_at_ts`, then stable relation ID. Show **另有 N 条** for the alternatives. Among equal-length paths, prefer evidence strength, comparing in order:
  1. the tier of the weakest hop, stronger first (null lowest);
  2. fewer **推演** hops (`has_synthetic_evidence`);
  3. more `verified` hops;
  4. more `active` hops at the selected time;
  5. the stable entity ID sequence from start to end.

  Evaluate this order over the BFS layer graph in O(V+E). A reverse traversal displays the stored direction with a reverse-traversal indicator.
* **Path inspection.** Highlight the path and dim other elements to 15%. Temporarily reveal eligible path elements hidden by canvas filters, including hidden objects explicitly unlocked for the path. The path details state **按证据强度优选** and the time the path was computed for, as **截至 {当前时刻}**. Each hop shows names, relation statement and status, dates under the [09 Date display](../09-ui-ux.md#creation-and-inspection) rule (`≈` if inferred), confidence and the primary evidence summary from the snapshot. Show **人工猜想** for the derived flag and **推演** for synthetic provenance. Opening the relation from a hop may load its full evidence through the pinned evidence route. Back returns to the path.
* **No path.** Distinguish **6 跳内未找到关联路径** (connected beyond the hop limit), **两个实体当前无连通路径**, and **当前过滤条件下起终点不连通**. When filters are the barrier, test allowed toggle combinations and offer a minimal change with the resulting hop count. Hidden-object unlock is explicit and temporary. It never changes persisted visibility.
* **Budget.** ≤ 50 ms at the reference scale, including filtering, BFS and the evidence-strength tie-break.
* **F6 agent.** The [F6](F6-investigation-agent.md#tools) agent exposes a backend `find_path` tool implementing the exact same BFS, eligibility, evidence-strength tie-break, and `unlock_hint` rules, verified against shared frontend/backend test vectors in `fixtures/contracts/path-vectors.json`.
