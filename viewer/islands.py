"""Island computation for the graph viewer.

An "island" is a connected component of the memory graph. Pure and DB-free
so it is unit-testable in isolation; deterministic output (stable ids) so
the frontend gets stable colors and anchors across reloads.
"""

from __future__ import annotations

from collections import Counter


def _find(parent: dict[str, str], x: str) -> str:
    root = x
    while parent[root] != root:
        root = parent[root]
    while parent[x] != root:  # path compression
        parent[x], x = root, parent[x]
    return root


def _union(parent: dict[str, str], a: str, b: str) -> None:
    ra, rb = _find(parent, a), _find(parent, b)
    if ra != rb:
        parent[rb] = ra


def _dominant(values: list[str]) -> str:
    """Most common value; ties broken alphabetically."""
    counts = Counter(values)
    best = max(counts.values())
    return sorted(value for value, c in counts.items() if c == best)[0]


def _island_name(members: list[dict]) -> str:
    """Agent-assigned name wins over the derived dominant label.

    A member names its whole connected component via its ``island_name``
    property (non-empty string). If several members carry conflicting
    names, the majority wins (ties alphabetical) — the same rule as
    derived labels.
    """
    assigned = []
    for m in members:
        value = (m.get("properties") or {}).get("island_name")
        if isinstance(value, str) and value:
            assigned.append(value)
    if assigned:
        return _dominant(assigned)
    labels = [m["label"] for m in members if m.get("label")]
    if labels:
        return _dominant(labels)
    return "Island"


def compute_islands(nodes: list[dict], edges: list[dict]) -> tuple[list[dict], dict[str, str]]:
    """Group nodes into islands (connected components).

    Returns (islands, mapping):
      islands: [{"id": "isl-<i>", "name": str, "size": int}, ...] sorted by
               size desc then name asc; ids assigned in that order.
      mapping: node_id -> island id (every node exactly once).
    """
    ids = [node["id"] for node in nodes]
    known = set(ids)
    parent = {i: i for i in ids}

    for edge in edges:
        a, b = edge.get("source"), edge.get("target")
        if a in known and b in known and a != b:  # self-loops don't group
            _union(parent, a, b)

    groups: dict[str, list[dict]] = {}
    for node in nodes:
        groups.setdefault(_find(parent, node["id"]), []).append(node)

    islands = []
    for members in groups.values():
        name = _island_name(members)
        islands.append({"name": name, "size": len(members), "_members": [m["id"] for m in members]})

    islands.sort(key=lambda island: (-island["size"], island["name"]))
    mapping: dict[str, str] = {}
    for idx, island in enumerate(islands):
        island_id = f"isl-{idx}"
        island["id"] = island_id
        for node_id in island.pop("_members"):  # drop the internal helper key
            mapping[node_id] = island_id
    return islands, mapping
