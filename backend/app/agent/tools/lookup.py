"""Turn-local write handles for small cases [F6]."""

from dataclasses import replace

from app.agent.calls import Call
from app.agent.tools._common import (
    NO_RESULTS,
    Result,
    Scope,
    error,
    read_snapshot,
    review_members,
)
from app.agent.tools.search import _Query
from app.agent.tools.specs import LOOKUP

_ID_KIND = {
    "from_entity": "entity",
    "to_entity": "entity",
    "canonical_id": "entity",
    "alias_ids": "entity",
    "relation_id": "relation",
    "counterpart_relation_id": "relation",
    "review_id": "review",
}


class _Objects(dict):
    def __init__(self, handles):
        super().__init__()
        self.handles = handles

    def clear(self):
        super().clear()
        self.handles.clear()


class LookupTool:
    spec = LOOKUP

    def __init__(self):
        self.handles = {}
        self.objects = _Objects(self.handles)

    async def run(self, ctx, args):
        query = _Query(args["query"])
        if not query.terms:
            return error("invalid_arguments", "请输入要查找的对象名称。")
        scope = Scope(await read_snapshot(ctx), False)
        result = Result(ctx, scope.snapshot.version)
        kinds = args.get("kinds") or ("entity", "relation", "review")
        hits = []

        def match(kind, key, hidden, name, *aliases):
            rank = query.rank(name, *aliases, exact=True)
            if rank is not None:
                if key in hidden:
                    result.excluded += 1
                else:
                    hits.append((rank, kind, key, name))

        def endpoints(rel):
            return tuple(
                entity.display_name or entity.name
                for key in (rel.from_entity, rel.to_entity)
                if (entity := scope.entities.get(key)) is not None
            )

        if "entity" in kinds:
            for e in scope.entities.values():
                match(
                    "entity",
                    e.id,
                    scope.hidden_entities,
                    e.display_name or e.name,
                    e.name,
                    *e.aliases,
                    *(m.name for m in e.merged_members),
                )
        if "relation" in kinds:
            for rel in scope.relations.values():
                names = endpoints(rel)
                detail = rel.predicate.strip() or rel.relation_type.strip()
                match(
                    "relation",
                    rel.id,
                    scope.hidden_relations,
                    " → ".join(names) + (f"（{detail}）" if detail else ""),
                    *names,
                    rel.predicate,
                    rel.relation_type,
                    (rel.statement or "")[:80],
                    rel.analyst_record.statement[:80] if rel.analyst_record else "",
                )
        if "review" in kinds:
            for review in scope.reviews.values():
                names = dict.fromkeys(
                    name
                    for key in review_members(review)
                    if key in scope.relations
                    for name in endpoints(scope.relations[key])
                )
                label = "冲突复核" if review.kind == "conflict" else "时间提议"
                match(
                    "review",
                    review.id,
                    scope.hidden_reviews,
                    f"{label}（{'、'.join(names)}）",
                    label,
                    *names,
                )

        items = []
        for _, kind, key, name in sorted(hits)[:10]:
            target = kind, key
            handle = self.handles.get(target, f"@{kind}/{len(self.handles) + 1}")
            item = {"handle": handle, "kind": kind, "name": name}
            if result.fits({"items": [*items, item]}):
                self.handles[target] = handle
                self.objects[handle] = key
                items.append(item)
        summary = f"找到 {len(items)} 个修改对象。" if items else NO_RESULTS
        return result.finish(summary, {"items": items})

    def resolve(self, call: Call) -> Call:
        # Substitute identifiers only; user-authored statements, tags and reasons stay literal.
        def resolve_ids(value, field, parent=""):
            if isinstance(value, list):
                return [resolve_ids(v, field, parent) for v in value]
            if isinstance(value, dict):
                return {k: resolve_ids(v, k, field) for k, v in value.items()}
            kind = _ID_KIND.get(field)
            if field == "id":
                kind = {"entities": "entity", "relations": "relation"}.get(parent)
            if kind and value.startswith(("@entity/", "@relation/", "@review/")):
                if not value.startswith(f"@{kind}/") or value not in self.objects:
                    raise ValueError("Unknown or mismatched write handle")
                return self.objects[value]
            return value

        try:
            args = resolve_ids(call.args["args"], "")
        except ValueError:
            return replace(
                call, error=error("invalid_arguments", "请先查找对应种类的修改对象。")
            )
        return replace(call, args=call.args | {"args": args})
