"""Rebuild the session ledger from immutable step bindings [F6]."""

from collections.abc import Sequence
from hashlib import sha256

from pydantic import MISSING

from app.agent.schemas import AgentStoredNode, IssuedTag, RelationTag, SourceTag

EXACT_QUOTE_DIGESTS = "_exact_quote_sha256"


def quote_digest(text: str) -> str:
    return sha256(text.encode()).hexdigest()


def issued_tags(nodes: list[AgentStoredNode]) -> dict[str, IssuedTag]:
    return {
        binding.tag: binding
        for node in nodes
        if node.kind == "step"
        for binding in node.payload.issued_tags
    }


class SessionLedger:
    def __init__(
        self, nodes: list[AgentStoredNode], path: Sequence[AgentStoredNode] = ()
    ) -> None:
        tags = issued_tags(nodes)
        self._tags = {
            binding.model_dump_json(exclude={"tag"}): binding.tag
            for binding in tags.values()
        }
        self._source_bindings = {}
        for node in path:
            if node.kind != "step" or node.status != "done":
                continue
            step = node.payload
            full_chunk = (
                step.name == "read_source" and step.args == {} and not step.result_json
            )
            for binding in step.issued_tags:
                if isinstance(binding, SourceTag):
                    self._remember(
                        binding, step.quotes.get(binding.tag, ""), full_chunk
                    )
        self._next = {
            prefix: 1
            + max(
                (int(tag[1:]) for tag in tags if tag.startswith(prefix)),
                default=0,
            )
            for prefix in ("R", "S")
        }

    def _issue(self, binding: IssuedTag) -> str:
        key = binding.model_dump_json(exclude={"tag"})
        if key not in self._tags:
            prefix = binding.tag[0]
            self._tags[key] = f"{prefix}{self._next[prefix]}"
            self._next[prefix] += 1
        return self._tags[key]

    def issue_relation(self, relation_id: str, version: int) -> str:
        return self._issue(
            RelationTag(tag="R0", relation_id=relation_id, relation_version=version)
        )

    def issue_source(
        self,
        source_id: str,
        *,
        evidence_id: str | None = None,
        chunk_index: int | None = None,
        char_range: tuple[int, int] | None = None,
        version: int,
        quote: str = "",
        full_chunk: bool = False,
    ) -> str:
        binding = SourceTag(
            tag="S0",
            source_id=source_id,
            evidence_id=evidence_id if evidence_id is not None else MISSING,
            chunk_index=chunk_index if chunk_index is not None else MISSING,
            char_range=char_range if char_range is not None else MISSING,
            read_version=version,
        )
        tag = self._issue(binding)
        self._remember(binding.model_copy(update={"tag": tag}), quote, full_chunk)
        return tag

    def _remember(self, binding: SourceTag, quote: str, full_chunk: bool) -> None:
        if not quote or binding.char_range is MISSING or binding.chunk_index is MISSING:
            return
        full_chunk = full_chunk and binding.char_range == (0, len(quote))
        by_tag = self._source_bindings.setdefault(binding.read_version, {})
        prior = by_tag.get(binding.tag)
        if prior is None or full_chunk or len(quote) > len(prior[1]):
            by_tag[binding.tag] = (binding, quote, full_chunk)

    def source_bindings(self, version: int) -> tuple[tuple[SourceTag, str, bool], ...]:
        return tuple(self._source_bindings.get(version, {}).values())
