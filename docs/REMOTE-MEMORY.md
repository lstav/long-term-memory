# Remote mode (memory MCP over HTTP)

The memory server can run as a **remote MCP endpoint** instead of (or in
addition to) stdio. Every machine that connects shares the same memory
graph per tenant, with per-user auth via bearer tokens.

## Endpoint

- Local:   `http://127.0.0.1:9293/memory/mcp`
- Remote:  `http://<host>:9293/memory/mcp` — e.g. over Tailscale
  (`http://<box-tailscale-name>:9293/memory/mcp`, WireGuard-encrypted)

Every request must send:  `Authorization: Bearer <token>`
Missing/unknown token → HTTP 401 (fail-closed; no graph access).

## Run it

Option A — standalone host:

    python http_server.py            # mounts /memory/mcp on 0.0.0.0:9293

Option B — mount into an existing ASGI/FastAPI app (e.g. a hub that already
serves other MCP servers):

    from starlette.middleware import Middleware
    from servers.long_term_memory import LTPMTenantGate, memory_http_server

    memory_app = memory_http_server.http_app(middleware=[Middleware(LTPMTenantGate)])
    # add memory_app to your lifespan, then:
    app.mount("/memory", memory_app)

## Tokens

Server-held store: `~/.config/ltpm/tokens.json` (token → user). Manage from
the repo root:

    python servers/ltpm_admin.py issue <user_id>   # prints a new token
    python servers/ltpm_admin.py revoke <token>
    python servers/ltpm_admin.py list

The token IS the identity: a client cannot claim a user other than the token's
owner. One token per client; all clients with tokens for the same user share
that user's graph.

## Client configs

OpenCode — `opencode.json`:

    "memory": {
      "type": "remote",
      "url": "http://127.0.0.1:9293/memory/mcp",   # or http://<host>:9293/memory/mcp off-box
      "headers": { "Authorization": "Bearer <token>" },
      "oauth": false,
      "enabled": true
    }

`"oauth": false` matters: OpenCode would otherwise try an OAuth login flow on 401.

OpenWebUI: MCP server URL `http://<host>:9293/memory/mcp`,
header `Authorization: Bearer <token>`.

Any MCP client that supports custom HTTP headers works the same way.

## Tests & smoke

    python -m pytest tests/ -v         # unit + integration (Memgraph must be up)
    bash scripts/smoke_memory.sh       # live: 401 gate + create/get/delete
                                       # round-trip; issues a throwaway test
                                       # token and self-cleans

## Stdio mode (unchanged)

Still supported alongside remote mode:

    LTPM_USER_ID=alice LTPM_AUTH_TOKEN=<token> python servers/long_term_memory.py

## Security notes

- 401 gate (ASGI middleware) + in-tool token validation (defense in depth);
  token store file is 0600.
- No public exposure: keep it on Tailscale/LAN/private network; the host
  binds 0.0.0.0 by default (change with `HOST=127.0.0.1`).
- Core API unchanged: every query still binds `owner_id` as a Cypher
  parameter, so tenants can never see each other's nodes.
