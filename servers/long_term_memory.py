"""Long-Term Persistent Memory (LTPM) Engine.

A headless MCP (Model Context Protocol) memory service backed by Memgraph.
This module deliberately has NO personality: it exposes low-level graph
primitives (nodes, edges, queries) with strict per-tenant isolation, so it
can serve any harness (OTIS/OpenCode, OpenWebUI, ...) alike.

Identity (supplied by the client, verified by the server):
    The client's configuration provides LTPM_USER_ID + LTPM_AUTH_TOKEN. The
    server validates the pair against its token store (token -> user_id) and
    fails closed on any mismatch. Every write injects ``owner_id`` and every
    read filters on it, so no harness connected here can ever see another
    tenant's memory.

Run (from the repo root, with a venv containing requirements.txt):
    LTPM_USER_ID=alice LTPM_AUTH_TOKEN=<token> python servers/long_term_memory.py
"""

import hmac
import json
import os
import re
import sys
from pathlib import Path

from dotenv import load_dotenv
from fastmcp import FastMCP
from fastmcp.server.dependencies import get_http_request
from neo4j import GraphDatabase
from neo4j.graph import Node, Relationship

load_dotenv()

MEMGRAPH_URI = os.getenv("LTPM_MEMGRAPH_URI", "bolt://localhost:7687")

_IDENTIFIER_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
DIRECTIONS = {"outgoing": "out", "incoming": "in", "both": "both"}

# Alias for the MCP wrapper layer below to call the core functions without
# accidental self-reference.
core = sys.modules[__name__]


# --------------------------------------------------------------------------
# Identity & authentication (server-held token store)
# --------------------------------------------------------------------------
#
# The server does NOT hold a default identity. Each client (OpenCode config,
# later OpenWebUI) supplies (LTPM_USER_ID, LTPM_AUTH_TOKEN). The server keeps
# a secret token->user map and enforces, fail-closed, that:
#   * the token exists, and
#   * the token's owner == the claimed user.
# authenticate() is a pure function so it can be unit-tested and later reused
# for per-connection identity (app.py / OpenWebUI).

class LTPMAuthError(RuntimeError):
    """Raised on any authentication failure. The caller must fail closed."""


def _tokens_path() -> Path:
    # Overridable so tests can point at a temp file.
    return Path(os.environ.get("LTPM_TOKENS_FILE", "~/.config/ltpm/tokens.json")).expanduser()


def _load_tokens() -> dict:
    path = _tokens_path()
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        raise LTPMAuthError(f"could not read LTPM token store at {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise LTPMAuthError("LTPM token store must be a JSON object mapping token -> user_id")
    return data


def authenticate(user_id: str, token: str) -> str:
    """Validate (user_id, token) against the server-held store.

    Returns the verified tenant user_id. Raises LTPMAuthError (fail closed)
    if credentials are missing, the token is unknown, or the token does not
    belong to the claimed user.
    """
    if not user_id or not token:
        raise LTPMAuthError("identity requires both LTPM_USER_ID and LTPM_AUTH_TOKEN")
    store = _load_tokens()
    owner = store.get(token)
    if owner is None:
        raise LTPMAuthError("unknown LTPM_AUTH_TOKEN")
    if not hmac.compare_digest(owner, user_id):
        raise LTPMAuthError("LTPM_AUTH_TOKEN does not belong to the claimed LTPM_USER_ID")
    return user_id


def bootstrap_tenant() -> str:
    """Resolve this process's tenant from the client's config environment.

    Fail-closed: requires a valid (LTPM_USER_ID, LTPM_AUTH_TOKEN) pair,
    both supplied by the connecting client's configuration. The server
    holds no default identity of its own.
    """
    user_id = os.environ.get("LTPM_USER_ID")
    token = os.environ.get("LTPM_AUTH_TOKEN")
    if not user_id or not token:
        raise LTPMAuthError(
            "identity not provided: the client configuration must set "
            "LTPM_USER_ID and LTPM_AUTH_TOKEN"
        )
    return authenticate(user_id, token)


# --------------------------------------------------------------------------
# Per-request tenant resolution (HTTP mode)
# --------------------------------------------------------------------------


def token_owner(token: str) -> str:
    """Resolve a bearer token to its owning user_id from the server-held store.

    Fail-closed: raises LTPMAuthError if the token is empty/unknown or the
    store cannot be read. The token *is* the identity — the caller cannot
    claim a different user.
    """
    if not token:
        raise LTPMAuthError("empty LTPM token")
    store = _load_tokens()
    owner = store.get(token)
    if owner is None:
        raise LTPMAuthError("unknown LTPM token")
    return owner


def bearer_token(header_value: str | None) -> str | None:
    """Extract the token from an 'Authorization: Bearer <token>' header value.

    Returns None when the header is missing or not a Bearer scheme.
    """
    if not header_value:
        return None
    scheme, _, token = header_value.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return token.strip()


def resolve_tenant_http() -> str:
    """Resolve the calling tenant from the active HTTP request.

    Reads the Authorization header of the in-flight request and validates the
    bearer token against the server-held store. Raises LTPMAuthError (which
    surfaces to the client as a failed call) on any problem — fail-closed.
    """
    request = get_http_request()
    return token_owner(bearer_token(request.headers.get("authorization")))


class LTPMTenantGate:
    """ASGI middleware: 401 unless 'Authorization: Bearer <valid token>' is set.

    Gives clients a real HTTP 401 (instead of a tool-level error) for
    missing/unknown tokens, before any MCP request is processed.
    """

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http":
            try:
                headers = {
                    k.decode("latin-1").lower(): v.decode("latin-1")
                    for k, v in scope.get("headers", [])
                }
                token_owner(bearer_token(headers.get("authorization")))
            except LTPMAuthError:
                body = b'{"error":"unauthorized"}'
                await send(
                    {
                        "type": "http.response.start",
                        "status": 401,
                        "headers": [
                            (b"content-type", b"application/json"),
                            (b"content-length", str(len(body)).encode()),
                        ],
                    }
                )
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)


# --------------------------------------------------------------------------
# Infrastructure
# --------------------------------------------------------------------------

_driver = None


def _get_driver() -> GraphDatabase:
    global _driver
    if _driver is None:
        _driver = GraphDatabase.driver(MEMGRAPH_URI)
        _driver.verify_connectivity()
    return _driver


def _run(query: str, parameters: dict | None = None) -> list:
    with _get_driver().session() as session:
        return list(session.run(query, parameters or {}))


def _require_identifier(name: str, kind: str) -> str:
    if not isinstance(name, str) or not _IDENTIFIER_RE.match(name):
        raise ValueError(
            f"Invalid {kind} {name!r}: must match ^[A-Za-z_][A-Za-z0-9_]*$ "
            f"(used to build a Cypher label/type — no other characters allowed)."
        )
    return name


def _prepare_properties(properties: dict | None) -> dict:
    """Sanitize property keys and require JSON-serializable values."""
    props = {}
    for key, value in (properties or {}).items():
        _require_identifier(key, "property key")
        try:
            json.dumps(value)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Property {key!r} is not JSON-serializable.") from exc
        props[key] = value
    return props


def _json_safe(value):
    if isinstance(value, (Node, Relationship)):
        return _element_dict(value)
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_json_safe(v) for v in value]
    if isinstance(value, dict):
        return {k: _json_safe(v) for k, v in value.items()}
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def _element_dict(element) -> dict:
    return {
        "id": element.element_id,
        "type": element.labels if isinstance(element, Node) else element.type,
        "properties": _json_safe(element._properties),
    }


def _node_dict(node: Node) -> dict:
    d = _element_dict(node)
    d["label"] = "/".join(sorted(node.labels)) or None
    return d


# --------------------------------------------------------------------------
# Core API — pure functions over one tenant's memory graph.
# Every function takes the tenant's user_id explicitly so it is testable
# without the MCP layer, and every query binds it as a parameter.
# --------------------------------------------------------------------------


def create_node(user_id: str, label: str | None = None, properties: dict | None = None) -> str:
    """Create a node in the tenant's graph. Returns its element id."""
    props = _prepare_properties(properties)
    label_sql = f":{_require_identifier(label, 'label')}" if label else ""
    records = _run(
        f"CREATE (n{label_sql}) SET n += $props, n.owner_id = $owner_id "
        f"RETURN elementId(n) AS id",
        {"props": props, "owner_id": user_id},
    )
    return records[0]["id"]


def update_node(user_id: str, node_id: str, properties: dict | None = None) -> int:
    """Merge properties into one of the tenant's nodes. Returns 1 or 0."""
    props = _prepare_properties(properties)
    records = _run(
        "MATCH (n) WHERE elementId(n) = $id AND n.owner_id = $owner_id "
        "SET n += $props RETURN count(n) AS c",
        {"id": node_id, "owner_id": user_id, "props": props},
    )
    return records[0]["c"] if records else 0


def delete_node(user_id: str, node_id: str) -> int:
    """Delete one of the tenant's nodes (and its edges). Returns 1 or 0."""
    records = _run(
        "MATCH (n) WHERE elementId(n) = $id AND n.owner_id = $owner_id "
        "DETACH DELETE n RETURN count(n) AS c",
        {"id": node_id, "owner_id": user_id},
    )
    return records[0]["c"] if records else 0


def get_node(user_id: str, node_id: str) -> dict | None:
    """Fetch one of the tenant's nodes, or None if it doesn't exist."""
    records = _run(
        "MATCH (n) WHERE elementId(n) = $id AND n.owner_id = $owner_id "
        "RETURN n",
        {"id": node_id, "owner_id": user_id},
    )
    return _node_dict(records[0]["n"]) if records else None


def create_edge(
    user_id: str,
    source_id: str,
    target_id: str,
    edge_type: str,
    properties: dict | None = None,
) -> bool:
    """Link two of the tenant's own nodes. Both endpoints must belong to it."""
    props = _prepare_properties(properties)
    etype = _require_identifier(edge_type, "edge_type")
    records = _run(
        f"MATCH (a) WHERE elementId(a) = $src AND a.owner_id = $owner_id "
        f"MATCH (b) WHERE elementId(b) = $dst AND b.owner_id = $owner_id "
        f"CREATE (a)-[r:{etype} {{owner_id: $owner_id}}]->(b) "
        f"SET r += $props RETURN count(r) AS c",
        {"src": source_id, "dst": target_id, "owner_id": user_id, "props": props},
    )
    count = records[0]["c"] if records else 0
    if count == 0:
        raise ValueError(
            "Source or target node not found — both endpoints must live in "
            "this tenant's memory graph."
        )
    return True


def delete_edge(
    user_id: str,
    source_id: str,
    target_id: str,
    edge_type: str,
    direction: str = "outgoing",
) -> int:
    """Delete typed edges between two of the tenant's nodes. Returns count."""
    etype = _require_identifier(edge_type, "edge_type")
    d = DIRECTIONS.get(direction, "out")
    pattern = {"out": "out", "in": "in", "both": "both"}[d]
    arrows = {"out": "(a)-[r:{e}]->(b)", "in": "(a)<-[r:{e}]-(b)", "both": "(a)-[r:{e}]-(b)"}[
        pattern
    ].format(e=etype)
    records = _run(
        f"MATCH {arrows} "
        f"WHERE elementId(a) = $src AND elementId(b) = $dst AND r.owner_id = $owner_id "
        f"DELETE r RETURN count(r) AS c",
        {"src": source_id, "dst": target_id, "owner_id": user_id},
    )
    return records[0]["c"] if records else 0


def query_nodes(
    user_id: str, label: str | None = None, property_filters: dict | None = None
) -> list[dict]:
    """List the tenant's nodes, optionally by label and property equality."""
    label_sql = f":{_require_identifier(label, 'label')}" if label else ""
    where = ["n.owner_id = $owner_id"]
    params: dict = {"owner_id": user_id}
    for idx, (key, value) in enumerate((property_filters or {}).items()):
        k = _require_identifier(key, "property key")
        param = f"f{idx}"
        params[param] = value
        where.append(f"n.{k} = ${param}")
    records = _run(
        f"MATCH (n{label_sql}) WHERE {' AND '.join(where)} RETURN n",
        params,
    )
    return [_node_dict(r["n"]) for r in records]


def get_neighbors(
    user_id: str,
    node_id: str,
    edge_type: str | None = None,
    direction: str = "outgoing",
) -> list[dict]:
    """One-hop traversal inside the tenant's own subgraph."""
    d = DIRECTIONS.get(direction, "out")
    pattern = {"out": "(n)-[r]->(m)", "in": "(n)<-[r]-(m)", "both": "(n)-[r]-(m)"}[d]
    if edge_type:
        _require_identifier(edge_type, "edge_type")
    type_filter = "type(r) = $etype AND " if edge_type else ""
    records = _run(
        f"MATCH (n) WHERE elementId(n) = $id AND n.owner_id = $owner_id "
        f"MATCH {pattern} "
        f"WHERE {type_filter} m.owner_id = $owner_id AND r.owner_id = $owner_id "
        f"RETURN m, type(r) AS edge_type, r AS rel",
        {"id": node_id, "owner_id": user_id, "etype": edge_type},
    )
    results = []
    for r in records:
        m = _node_dict(r["m"])
        results.append(
            {
                "id": m["id"],
                "label": m["label"],
                "properties": m["properties"],
                "edge_type": r["edge_type"],
                "edge_properties": _json_safe(r["rel"]._properties),
                "direction": d,
            }
        )
    return results


def search_nodes(user_id: str, keyword: str) -> list[dict]:
    """Case-insensitive substring search across the tenant's nodes."""
    if not keyword or not keyword.strip():
        raise ValueError("keyword must be a non-empty string.")
    kw = keyword.lower()
    records = _run(
        "MATCH (n) WHERE n.owner_id = $owner_id RETURN n", {"owner_id": user_id}
    )
    return [
        node
        for node in (_node_dict(r["n"]) for r in records)
        if kw in json.dumps(node["properties"], default=str).lower()
    ]


def execute_cypher(user_id: str, query: str, params: dict | None = None) -> list[dict]:
    """Break-glass raw Cypher. Refused unless the query references $owner_id."""
    if "$owner_id" not in query:
        raise ValueError(
            "Security: execute_cypher queries must reference $owner_id. "
            "The tenant id is bound for you — filter on it explicitly."
        )
    merged = dict(params or {})
    merged["owner_id"] = user_id
    records = _run(query, merged)
    return [{key: _json_safe(value) for key, value in record.items()} for record in records]


# --------------------------------------------------------------------------
# MCP layer — thin wrappers over the core API. The tenant is supplied per
# call by a resolve_tenant() strategy: per-request (HTTP mode, bearer token)
# or process-bound (stdio mode, env credentials).
# --------------------------------------------------------------------------


def build_server(resolve_tenant) -> FastMCP:
    """Build the MCP server.

    resolve_tenant: zero-arg callable returning the tenant user_id for the
    current request — per-request (HTTP mode) or process-bound (stdio mode).
    """
    server = FastMCP(
        name="Long-Term Persistent Memory",
        instructions=(
            "This server provides the building blocks for a long term "
            "persistent memory graph database. Use when needing to store and "
            "retrieve facts that help you be a great digital assistant. "
            "All tools are automatically scoped to the connected user — "
            "there is no user parameter to pass."
        ),
    )

    @server.tool(name="create_node")
    def tool_create_node(label: str | None = None, properties: dict | None = None) -> str:
        """Create a memory node (optional label, JSON properties). Returns the node id."""
        return core.create_node(resolve_tenant(), label, properties)

    @server.tool(name="update_node")
    def tool_update_node(node_id: str, properties: dict) -> int:
        """Merge properties into an existing node. Returns 1 on success, 0 if not found."""
        return core.update_node(resolve_tenant(), node_id, properties)

    @server.tool(name="delete_node")
    def tool_delete_node(node_id: str) -> int:
        """Delete a node and its attached edges. Returns 1 on success, 0 if not found."""
        return core.delete_node(resolve_tenant(), node_id)

    @server.tool(name="get_node")
    def tool_get_node(node_id: str) -> dict | None:
        """Get a node's label and properties by id, or null if it does not exist."""
        return core.get_node(resolve_tenant(), node_id)

    @server.tool(name="create_edge")
    def tool_create_edge(
        source_id: str, target_id: str, edge_type: str, properties: dict | None = None
    ) -> bool:
        """Create a typed, directed edge between two of your nodes (e.g. PART_OF, RELATED_TO)."""
        return core.create_edge(resolve_tenant(), source_id, target_id, edge_type, properties)

    @server.tool(name="delete_edge")
    def tool_delete_edge(
        source_id: str,
        target_id: str,
        edge_type: str,
        direction: str = "outgoing",
    ) -> int:
        """Delete typed edge(s) between two nodes. direction: outgoing, incoming, or both."""
        return core.delete_edge(resolve_tenant(), source_id, target_id, edge_type, direction)

    @server.tool(name="query_nodes")
    def tool_query_nodes(
        label: str | None = None, property_filters: dict | None = None
    ) -> list[dict]:
        """List your nodes, optionally filtered by label and property equality."""
        return core.query_nodes(resolve_tenant(), label, property_filters)

    @server.tool(name="get_neighbors")
    def tool_get_neighbors(
        node_id: str, edge_type: str | None = None, direction: str = "outgoing"
    ) -> list[dict]:
        """One-hop traversal from a node, optionally by edge type and direction."""
        return core.get_neighbors(resolve_tenant(), node_id, edge_type, direction)

    @server.tool(name="search_nodes")
    def tool_search_nodes(keyword: str) -> list[dict]:
        """Case-insensitive keyword search across the text of your nodes."""
        return core.search_nodes(resolve_tenant(), keyword)

    @server.tool(name="execute_cypher")
    def tool_execute_cypher(query: str, params: dict | None = None) -> list[dict]:
        """Advanced raw Cypher. MUST reference $owner_id in the query (auto-bound to you)."""
        return core.execute_cypher(resolve_tenant(), query, params)

    return server


# HTTP mode: per-request tenant (Authorization: Bearer token), validated
# against the server-held token store. The gate (401s) is applied where the
# http app is built — see http_server.py, or mount it in your own ASGI app.
memory_http_server = build_server(resolve_tenant_http)

# Stdio mode: process-bound tenant from the client's configuration
# (LTPM_USER_ID + LTPM_AUTH_TOKEN), validated fail-closed against the
# server-held token store. Invalid credentials -> the process refuses to
# start (eager check at import, as before).
if os.environ.get("LTPM_USER_ID") or os.environ.get("LTPM_AUTH_TOKEN"):
    _stdio_owner = bootstrap_tenant()
    memory_mcp = build_server(lambda: _stdio_owner)
else:
    memory_mcp = None


if __name__ == "__main__":
    if memory_mcp is None:
        sys.exit(
            "LTPM: identity not configured. The client config must provide "
            "LTPM_USER_ID and LTPM_AUTH_TOKEN "
            "(issue a token with: python servers/ltpm_admin.py issue <user>)."
        )
    memory_mcp.run()
