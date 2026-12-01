"""Derived conflict staleness under entity merge projection [F2][F4]."""

from collections.abc import Iterable, Mapping


def conflict_topology_stale(
    endpoints: Iterable[tuple[str, str]], roots: Mapping[str, str]
) -> bool:
    projected_pairs: dict[tuple[str, str], tuple[str, str]] = {}
    for original in endpoints:
        start, end = original
        projected = roots[start], roots[end]
        prior = projected_pairs.setdefault(projected, original)
        if prior != original or (projected[0] == projected[1] and start != end):
            return True
    return False
