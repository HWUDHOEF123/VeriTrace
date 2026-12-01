"""F5 path discovery over the committed F6 snapshot. [F5][F6]"""

from collections import defaultdict, deque

from app.agent.material_reads import MaterialReads
from app.agent.tools._common import QuoteSupport, Result, Scope, error, read_snapshot
from app.agent.tools.specs import FIND_PATH

HISTORY, HYPOTHESIS, REFUTED, HIDDEN = 1, 2, 4, 8
MAX_HOPS = 6


def _synthetic(rel):
    value = rel.has_synthetic_evidence
    return int(
        value if value is not None else any(ev.synthetic for ev in rel.evidences)
    )


def _layers(adjacency, origin, destination, allowed, limit):
    depths = {origin: 0}
    queue = deque([origin])
    while queue:
        node = queue.popleft()
        depth = depths[node]
        if depth >= limit:
            break
        for neighbor, rel, required in adjacency.get(node, ()):
            if required & ~allowed or neighbor in depths:
                continue
            depths[neighbor] = depth + 1
            if neighbor == destination:
                return depths
            queue.append(neighbor)
    return depths


def find_shortest_path(
    entities,
    relations,
    from_id,
    to_id,
    at_ts,
    *,
    include_history=True,
    include_hypotheses=False,
    include_refuted=False,
    include_hidden=False,
):
    allowed = (HISTORY if include_history else 0) | (
        HYPOTHESIS if include_hypotheses else 0
    )
    allowed |= (REFUTED if include_refuted else 0) | (HIDDEN if include_hidden else 0)
    by_id = {entity.id: entity for entity in entities}
    empty = {"found": False, "entity_ids": [], "hops": []}
    if from_id == to_id:
        entity = by_id.get(from_id)
        if entity and (not entity.hidden or include_hidden):
            return {**empty, "found": True, "entity_ids": [from_id]}
        if entity:
            return {
                **empty,
                "reason": "disconnected_under_filters",
                "unlock_hint": {
                    "enable_history": False,
                    "enable_hypotheses": False,
                    "enable_hidden": True,
                    "hop_count": 0,
                },
            }
        return {**empty, "reason": "disconnected"}

    candidates = []
    adjacency = defaultdict(list)
    available = 0
    for rel in relations:
        a, b = by_id.get(rel.from_entity), by_id.get(rel.to_entity)
        if (
            not a
            or not b
            or a.id == b.id
            or (
                rel.invalid_at_ts is not None
                and rel.invalid_at_ts <= rel.display_valid_at_ts
            )
        ):
            continue
        required = HYPOTHESIS if rel.is_unsourced_hypothesis else 0
        required |= REFUTED if rel.verification_state == "refuted" else 0
        required |= HIDDEN if rel.hidden or a.hidden or b.hidden else 0
        candidates.append((rel, required))
        if rel.display_valid_at_ts > at_ts:
            continue
        required |= (
            HISTORY
            if rel.invalid_at_ts is not None and at_ts >= rel.invalid_at_ts
            else 0
        )
        available |= required
        adjacency[a.id].append((b.id, rel, required))
        adjacency[b.id].append((a.id, rel, required))

    depths = _layers(adjacency, to_id, from_id, allowed, float("inf"))
    distance = depths.get(from_id)
    if distance is not None and distance <= MAX_HOPS:
        layers, weakest = {}, {to_id: 0}
        ranks = {"verified": 0, "unverified": 1, "refuted": 2}

        def key(edge):
            _, rel, req = edge
            return (
                bool(req & HISTORY),
                rel.best_source_tier or 4,
                _synthetic(rel),
                ranks[rel.verification_state],
                rel.display_valid_at_ts,
                rel.id,
            )

        for node, depth in depths.items():
            if depth == 0:
                continue
            parallel = {}
            for edge in adjacency[node]:
                neighbor, _, required = edge
                if required & ~allowed or depths.get(neighbor) != depth - 1:
                    continue
                if neighbor not in parallel:
                    parallel[neighbor] = [edge, 1]
                else:
                    parallel[neighbor][1] += 1
                    if key(edge) < key(parallel[neighbor][0]):
                        parallel[neighbor][0] = edge
            layers[node] = parallel
            weakest[node] = min(
                max(edge[1].best_source_tier or 4, weakest[neighbor])
                for neighbor, (edge, _) in parallel.items()
            )
        threshold = weakest[from_id]
        scores, next_hop = {to_id: 0}, {}
        for node, parallel in layers.items():
            choices = []
            for neighbor, (edge, count) in parallel.items():
                _, rel, req = edge
                if neighbor not in scores or (rel.best_source_tier or 4) > threshold:
                    continue
                historical = bool(req & HISTORY)
                score = (
                    scores[neighbor]
                    + _synthetic(rel) * 49
                    + (rel.verification_state != "verified") * 7
                    + historical
                )
                choices.append((score, neighbor, rel, count, historical))
            if choices:
                score, neighbor, rel, count, historical = min(
                    choices, key=lambda x: (x[0], x[1])
                )
                scores[node] = score
                next_hop[node] = {
                    "from_entity_id": node,
                    "to_entity_id": neighbor,
                    "relation": rel,
                    "reversed": rel.from_entity != node,
                    "extra_relation_count": count - 1,
                    "is_historical": historical,
                }
        hops, node = [], from_id
        while node != to_id:
            hop = next_hop[node]
            hops.append(hop)
            node = hop["to_entity_id"]
        return {
            "found": True,
            "hops": hops,
            "entity_ids": [from_id] + [h["to_entity_id"] for h in hops],
        }

    missing = available & ~allowed

    def search(mask):
        return _layers(adjacency, to_id, from_id, mask, MAX_HOPS).get(from_id)

    relaxed = search(allowed | missing) if missing else None
    if relaxed is not None:
        combinations = [(0, 0)]
        for flag in (HISTORY, HYPOTHESIS, REFUTED, HIDDEN):
            if missing & flag:
                combinations += [
                    (mask | flag, count + 1) for mask, count in combinations
                ]
        for mask, _ in sorted(combinations[1:], key=lambda item: item[1]):
            hops = relaxed if mask == missing else search(allowed | mask)
            if hops is not None:
                hint = {
                    "enable_history": bool(mask & HISTORY),
                    "enable_hypotheses": bool(mask & HYPOTHESIS),
                }
                if mask & REFUTED:
                    hint["enable_refuted"] = True
                if mask & HIDDEN:
                    hint["enable_hidden"] = True
                hint["hop_count"] = hops
                return {
                    **empty,
                    "reason": "disconnected_under_filters",
                    "unlock_hint": hint,
                }
    if distance is not None:
        return {**empty, "reason": "no_path_within_6_hops"}

    eligible = [
        (rel, req)
        for rel, req in candidates
        if not req & ~allowed
        and (include_history or rel.invalid_at_ts is None or rel.invalid_at_ts > at_ts)
    ]
    times = sorted(
        {
            rel.display_valid_at_ts
            for rel, _ in eligible
            if rel.display_valid_at_ts > at_ts
        }
    )
    # A Python integer carries the half-open eligibility mask for every future start.
    reached = {to_id: (1 << len(times)) - 1}
    edges = []
    from bisect import bisect_left

    for rel, _ in eligible:
        start = bisect_left(times, rel.display_valid_at_ts)
        end = (
            len(times)
            if include_history or rel.invalid_at_ts is None
            else bisect_left(times, rel.invalid_at_ts)
        )
        edges.append(
            (rel.from_entity, rel.to_entity, ((1 << max(end - start, 0)) - 1) << start)
        )
    for _ in range(MAX_HOPS):
        next_reached = reached.copy()
        for a, b, mask in edges:
            next_reached[a] = next_reached.get(a, 0) | (reached.get(b, 0) & mask)
            next_reached[b] = next_reached.get(b, 0) | (reached.get(a, 0) & mask)
        reached = next_reached
    bits = reached.get(from_id, 0)
    if bits:
        return {
            **empty,
            "reason": "not_yet_connected",
            "earliest_connected_ts": times[(bits & -bits).bit_length() - 1],
        }
    return {**empty, "reason": "disconnected"}


class FindPathTool:
    spec = FIND_PATH

    async def run(self, ctx, args):
        snapshot = await read_snapshot(ctx)
        scope = Scope(snapshot, args.get("include_hidden", False))
        from_id = scope.entity_id(args.get("from_entity_id", ""))
        to_id = scope.entity_id(args.get("to_entity_id", ""))
        if from_id not in scope.entities or to_id not in scope.entities:
            return error("not_found", "找不到指定对象。")
        reference = (
            ctx.reads.as_of_ts
            if isinstance(ctx.reads, MaterialReads)
            else ctx.reference_ts
        )
        at_ts = args.get("at_ts", "reference")
        at_ts = reference if at_ts == "reference" else at_ts
        path = find_shortest_path(
            snapshot.entities,
            snapshot.relations,
            from_id,
            to_id,
            at_ts,
            include_history=args.get("include_history", True),
            include_hypotheses=args.get("include_hypotheses", False),
            include_refuted=args.get("include_refuted", False),
            include_hidden=args.get("include_hidden", False),
        )
        result = Result(
            ctx,
            snapshot.version,
            len(scope.hidden_entities) + len(scope.hidden_relations),
        )
        result.support = await QuoteSupport.load(
            ctx, scope, (hop["relation"].id for hop in path["hops"])
        )
        hops = []
        for hop in path["hops"]:
            rel = hop["relation"]
            row = scope.relation_row(rel, at_ts)
            row.update({k: v for k, v in hop.items() if k != "relation"})
            row.update(
                {
                    "relation_id": rel.id,
                    "from_entity_name": scope.entities[hop["from_entity_id"]].name,
                    "to_entity_name": scope.entities[hop["to_entity_id"]].name,
                    "stored_from_entity_id": rel.from_entity,
                    "stored_to_entity_id": rel.to_entity,
                    "has_synthetic_evidence": bool(_synthetic(rel)),
                    "is_unsourced_hypothesis": rel.is_unsourced_hypothesis,
                }
            )
            result.tag_relation_row(row, rel)
            hops.append(row)
        payload = {
            **path,
            "from_entity_id": from_id,
            "to_entity_id": to_id,
            "at_ts": at_ts,
            "hop_count": len(hops),
            "hops": hops,
            "items": hops,
        }
        name_a, name_b = scope.entities[from_id].name, scope.entities[to_id].name
        if not args.get("include_hidden", False):
            name_a = "隐藏对象" if from_id in scope.hidden_entities else name_a
            name_b = "隐藏对象" if to_id in scope.hidden_entities else name_b
        summary = (
            f"找到 {name_a} 到 {name_b} 的 {len(hops)} 跳最短路径（按证据强度优选）。"
            if path["found"]
            else f"未找到 {name_a} 到 {name_b} 的关联路径。"
        )
        finished = result.finish(summary, payload)
        finished.payload.pop("items")
        return finished
