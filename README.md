# long-term-memory (LTPM)

A headless, multi-tenant **long-term persistent memory** service for agentic
assistants, exposed over the [Model Context Protocol (MCP)](https://modelcontextprotocol.io).
It stores knowledge as a **property graph** (nodes + typed, directed edges) in
[Memgraph](https://memgraph.com), behind a thin, personality-free FastMCP proxy.

```
  Your client (OpenCode, OpenWebUI, ...)     any client, any harness
                 │  stdio:  LTPM_USER_ID + LTPM_AUTH_TOKEN
                 │  remote: Authorization: Bearer <token>
                 ▼
        ┌─────────────────────┐        ┌────────────────────┐
        │   LTPM MCP server   │───────▶│      Memgraph      │
        │   (FastMCP, Cypher) │  bolt  │  (graph database)  │
        └─────────────────────┘        └────────────────────┘
      validates identity, injects      every node & edge carries
      owner_id on every query          an owner_id (tenant scoping)
```

Every read and write is scoped to the connecting tenant, so multiple users
share one database without ever seeing each other's memory.

## How identity works

The server **holds no identity itself**. Each client's configuration supplies
two values, usually as environment variables or request headers:

| Variable          | Meaning                                            |
|-------------------|----------------------------------------------------|
| `LTPM_USER_ID`    | the tenant the client wants to act as              |
| `LTPM_AUTH_TOKEN` | a token issued for that tenant                     |

The server validates the pair against a **token store** (a JSON map
`token -> user_id`). If either value is missing, the token is unknown, or
the token does not belong to the claimed user, the server **fails closed**.
Tenant isolation is then enforced structurally: the proxy injects
`owner_id` on every write and filters it on every read.

## Quickstart

```bash
git clone https://github.com/lstav/long-term-memory.git
cd long-term-memory

python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt

# 1. Start Memgraph
docker compose up -d

# 2. Issue a token for your user
python servers/ltpm_admin.py issue alice
# -> a random token is printed (store: ~/.config/ltpm/tokens.json)

# 3. Run the MCP server (stdio transport, as a client would)
LTPM_USER_ID=alice LTPM_AUTH_TOKEN=<that-token> python -m servers.long_term_memory
```

Or from a venv with FastMCP's CLI:

```bash
LTPM_USER_ID=alice LTPM_AUTH_TOKEN=<that-token> fastmcp run servers/long_term_memory.py
```

### Register in OpenCode

```json
{
  "mcp": {
    "memory": {
      "type": "local",
      "command": ["<venv>/bin/python", "servers/long_term_memory.py"],
      "enabled": true,
      "environment": {
        "LTPM_USER_ID": "alice",
        "LTPM_AUTH_TOKEN": "<token>"
      }
    }
  }
}
```

## Remote mode (HTTP) — sharing one memory across machines

Instead of stdio, run the server as a **remote MCP endpoint** so any number
of machines (OpenCode, OpenWebUI, …) share the same memory graph over HTTP,
authenticated per request with the same token store:

```
 Client on machine A ─┐
 Client on machine B ─┼─▶  POST /memory/mcp   Authorization: Bearer <token>
 Client on machine C ─┘        │  401 gate (fail-closed, pre-MCP)
                               │  token → tenant (per request)
                               ▼
                          Memgraph (owner_id scoping)
```

Run it (repo root, venv active):

```bash
python http_server.py        # serves http://0.0.0.0:9293/memory/mcp
# or: HOST=127.0.0.1 PORT=9301 python http_server.py
```

Or mount `memory_http_server` in your own FastAPI/ASGI hub — see
[docs/REMOTE-MEMORY.md](docs/REMOTE-MEMORY.md) for both patterns.

### Register in OpenCode (remote)

Replace the `local` block above with:

```json
{
  "mcp": {
    "memory": {
      "type": "remote",
      "url": "http://127.0.0.1:9293/memory/mcp",
      "headers": { "Authorization": "Bearer <token>" },
      "oauth": false,
      "enabled": true
    }
  }
}
```

- `oauth: false` matters: without it, OpenCode attempts an OAuth login flow
  when a remote server answers 401.
- From another machine, point the `url` at that host's reachable name — e.g.
  over Tailscale: `http://<box-tailscale-name>:9293/memory/mcp`
  (WireGuard already encrypts the traffic).
- OpenWebUI: set the MCP server URL to the same endpoint and add the header
  `Authorization: Bearer <token>`.

Every request without a valid `Authorization: Bearer <token>` gets an HTTP
401 before any MCP processing. The token *is* the identity (same store as
stdio mode), so a client can never act as someone else — and all clients
using tokens for the same user see one shared graph.

## Graph viewer (browser UI)

A read-only, real-time visualization of your memory graph in the browser —
islands (connected components) you can show/hide or **collapse to a single
node**, text search, pan/zoom, node detail, and titles toggle. Optional
visualizations, all toggleable: **hub glow, live-diff pulse, island orbit
(with orbit lines), path finder, focus/ego mode, minimap, temporal
replay**, and per-edge-type filters. Search has a keyword/semantic toggle —
semantic mode embeds queries through a pluggable embeddings backend
(Ollama-native or OpenAI-compatible, configured by environment) and ranks
nodes by similarity (Chroma-backed index). Same token store as the MCP:

    python viewer_server.py        # http://0.0.0.0:9294

Sign in with any valid LTPM token; it stays in the browser (localStorage),
never in URLs. See [docs/VIEWER.md](docs/VIEWER.md) for the full option
list, endpoints, scale notes, and troubleshooting.

## Tools

| Tool             | What it does                                                        |
|------------------|---------------------------------------------------------------------|
| `create_node`    | Create a node (optional label, JSON properties) → returns node id    |
| `update_node`    | Merge properties into an existing node                                |
| `delete_node`    | Delete a node and its attached edges                                  |
| `get_node`       | Fetch one node by id                                                  |
| `create_edge`    | Create a typed, directed edge (e.g. `PART_OF`, `RELATED_TO`)         |
| `delete_edge`    | Delete typed edge(s) between two nodes (`outgoing`/`incoming`/`both`)|
| `query_nodes`    | List nodes by label and/or property equality                         |
| `get_neighbors`  | One-hop traversal from a node                                        |
| `search_nodes`   | Case-insensitive keyword search across node values                   |
| `execute_cypher` | Raw Cypher. **Must reference `$owner_id`** (auto-bound) or it is refused |

None of the tools take a user parameter — the tenant is resolved per request
(HTTP bearer token) or per process (stdio credentials), so a client cannot
act as anyone else.

## Token administration

```bash
python servers/ltpm_admin.py issue <user>    # print a new token
python servers/ltpm_admin.py revoke <token>  # remove a token
python servers/ltpm_admin.py list            # show issued tokens (masked)
```

Token store: `~/.config/ltpm/tokens.json` (mode `600`). Override the
location with `LTPM_TOKENS_FILE`.

## Testing

Requires a running Memgraph (`docker compose up -d`). Run from the repo root:

```bash
pytest tests/ -v
```

The suite:

- `test_memory_primitives.py` — node/edge CRUD, queries, search, break-glass guard
- `test_isolation.py` — cross-tenant isolation (no read/update/link across tenants)
- `test_auth.py` — token-store validation (fail-closed)
- `test_bootstrap.py` — process bootstrap from client-supplied credentials
- `test_http_tenant.py` — remote-mode bearer auth: 401 gate, header parsing,
  per-request tenant resolution, fail-closed paths (no Memgraph needed)
- `test_viewer_islands.py` — island (connected-component) computation, pure
- `test_viewer_snapshot.py` — snapshot shape, etag semantics (incl. property
  edits), owner_id stripping
- `test_viewer_api.py` — viewer HTTP API against a live server subprocess:
  401 gate, snapshot/etag contract, static index

> **Note:** `LTPM_TOKENS_FILE` is set to a temp path inside tests, so your
> real token store in `~/.config/ltpm/` is never touched by the test suite.

## Project layout

```
├── servers/
│   ├── long_term_memory.py   # the MCP server (identity, core API, tools,
│   │                         #   stdio + HTTP per-request tenant modes)
│   └── ltpm_admin.py         # token issue / revoke / list
├── http_server.py            # optional standalone HTTP host (remote mode)
├── viewer_server.py          # optional viewer host (graph UI on :9294)
├── viewer/                   # graph viewer service (API + static SPA)
├── scripts/smoke_memory.sh   # live smoke: 401 gate + round trip (self-cleans)
├── docs/REMOTE-MEMORY.md     # remote mode: mounting, client configs, ops
├── docs/VIEWER.md            # viewer: endpoints, auth, scale notes
├── tests/                    # pytest suite (integration, isolation, auth, HTTP, viewer)
├── docker-compose.yml        # Memgraph (named volume, optional host port)
└── .env.example              # configuration template
```

## Design decisions

- **Graph, not KV.** Knowledge is relational; edges carry typed, directed
  meaning (`PART_OF`, `CONTRIBUTED_BY`, …), which flat key-value or document
  stores can't express naturally.
- **Proxy injects the tenant.** Isolation is enforced in one place (the
  proxy), not by trusting each client to filter correctly.
- **Break-glass is tenant-aware.** `execute_cypher` refuses any query that
  doesn't scope on `$owner_id`, so raw Cypher can't escape the tenant.
- **No personality, no defaults.** The same server serves any harness; it
  doesn't assume who is connected.
