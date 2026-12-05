"""Server-side graph snapshot + etag for the viewer API.

Read-only: reuses the core module's driver/executor (``ltm._run``) and always
binds the tenant id as a Cypher parameter (core-API invariant).
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone

import servers.long_term_memory as ltm

from viewer.islands import compute_islands

_NODE_QUERY = (
    "MATCH (n) WHERE n.owner_id = $owner_id "
    "RETURN elementId(n) AS id, labels(n) AS labels, properties(n) AS props"
)
_EDGE_QUERY = (
    "MATCH (a)-[r]->(b) "
    "WHERE a.owner_id = $owner_id AND b.owner_id = $owner_id AND r.owner_id = $owner_id "
    "RETURN elementId(a) AS source, elementId(r) AS edge_id, "
    "elementId(b) AS target, type(r) AS type, properties(r) AS props"
)


class StorageError(RuntimeError):
    """The graph backend is unreachable (surfaces as HTTP 503)."""


def _label_from(labels) -> str | None:
    # Same convention as the core API's _node_dict().
    return "/".join(sorted(labels)) or None


def _strip_owner(properties: dict) -> dict:
    return {k: v for k, v in (properties or {}).items() if k != "owner_id"}


def _canon(value) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode()


def fetch_graph(user_id: str) -> tuple[list[dict], list[dict]]:
    """Fetch the tenant's nodes and edges as plain dicts (internal form).

    Raises StorageError when the backend is unreachable.
    """
    try:
        node_rows = ltm._run(_NODE_QUERY, {"owner_id": user_id})
        edge_rows = ltm._run(_EDGE_QUERY, {"owner_id": user_id})
    except Exception as exc:  # driver errors, timeouts, connection refused...
        raise StorageError(str(exc)) from exc

    nodes = []
    for row in node_rows:
        props = _strip_owner(row["props"])
        name = props.get("name")
        nodes.append(
            {
                "id": row["id"],
                "label": _label_from(row["labels"]),
                "name": name if isinstance(name, str) else None,
                "properties": props,
            }
        )
    edges = [
        {
            "source": row["source"],
            "edge_id": row["edge_id"],
            "target": row["target"],
            "type": row["type"],
            "properties": _strip_owner(row["props"]),
        }
        for row in edge_rows
    ]
    return nodes, edges


def compute_etag(nodes: list[dict], edges: list[dict]) -> str:
    """sha256 over the full canonical content (ids, labels, types, ALL properties).

    A property-only edit therefore changes the etag — a pure id-set hash
    would miss it, which the spec forbids.
    """
    digest = hashlib.sha256()
    for node in sorted(nodes, key=lambda n: n["id"]):
        digest.update(_canon([node["id"], node["label"], node["properties"]]))
        digest.update(b"\x00")
    for edge in sorted(edges, key=lambda e: (e.get("edge_id") or "", e["source"], e["target"])):
        digest.update(
            _canon(
                [
                    edge["source"],
                    edge.get("edge_id"),
                    edge["target"],
                    edge["type"],
                    edge["properties"],
                ]
            )
        )
        digest.update(b"\x00")
    return digest.hexdigest()


def etag_for(user_id: str) -> str:
    """Current etag for a tenant's full graph content."""
    return compute_etag(*fetch_graph(user_id))


def build_snapshot(user_id: str, nodes: list[dict] | None = None,
                   edges: list[dict] | None = None) -> dict:
    """The public /api/graph payload (see spec API contract).

    nodes/edges may be supplied pre-fetched (e.g. by the history recorder)
    to avoid a second round trip.
    """
    if nodes is None or edges is None:
        nodes, edges = fetch_graph(user_id)
    islands, mapping = compute_islands(nodes, edges)
    for node in nodes:
        node["island"] = mapping[node["id"]]
    public_edges = [
        {
            "source": e["source"],
            "target": e["target"],
            "type": e["type"],
            "properties": e["properties"],
        }
        for e in edges
    ]
    return {
        "tenant": user_id,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "nodes": nodes,
        "edges": public_edges,
        "islands": islands,
    }
