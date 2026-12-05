# Graph viewer (browser UI)

Read-only, real-time visualization of a tenant's memory graph.

## Run it

    python viewer_server.py            # http://0.0.0.0:9294
    HOST=127.0.0.1 PORT=9295 python viewer_server.py   # local-only

From another machine, point a browser at `http://<host>:9294` (Tailscale
works like it does for the MCP endpoint).

## Sign in

Paste your LTPM token (the same store the MCP uses — issue one with
`python servers/ltpm_admin.py issue <you>`). It is validated server-side,
kept in the browser's localStorage, and never appears in URLs or server logs.
`Sign out` clears it. A revoked token bounces you back to the login card on
the next poll.

## What you get

- **Islands** — connected components of your graph, each laid out in its own
  bounded domain (per-island anchor gravity + d3-force), toggleable
  show/hide, stable colors and positions across reloads.
- **Search** — case-insensitive over node name, label, and property values;
  matches highlighted, non-matches dimmed; click a result to pan+zoom.
- **Node detail** — click a node: label, name, element id (copyable), all
  properties (nested JSON collapsible), and incident edges (click to jump).
- **Titles** — toggle per-node labels (`name` property, fallback to label).
- **Pan/zoom** — drag to pan, wheel to zoom (canvas renderer, not DOM).
- **Layout control** — `Pause`/`Resume` button freezes or re-runs the force
  layout (your choice is remembered per browser).
- **Reset** — `↺ Reset` snaps every node back to its default deterministic
  layout (golden-spiral placement around each island anchor) and zeroes the
  island rotation; works whether the animation is paused or running.
- **Fit** — button zooms out to fit all visible islands (also applied after
  the `All` toggle).
- **Dark mode** — theme toggle; defaults to your system preference, choice
  is remembered.
- **Real-time** — the browser polls a stateless etag every 2.5s; a payload
  is fetched only when the graph actually changed. While the server/DB is
  down you get a `reconnecting…` banner and it auto-recovers.

## API

| Endpoint | Notes |
|---|---|
| `GET /api/graph` | full snapshot: nodes (+island), edges, islands; 401/503 |
| `GET /api/graph/changed?etag=` | `{"changed": bool, "etag": str}` — etag is a sha256 over the FULL canonical graph content (ids, labels, types, all properties), so property-only edits flip it too |

## Scale notes & tuning knobs

| Layer | Mechanism | Comfortable to |
|---|---|---|
| Transport | etag = 2 aggregate reads; payload only on change | 10k+ nodes |
| Rendering | canvas, transform-only pan/zoom | 10k+ |
| Layout | d3-force Barnes-Hut; tick cap on reheat > 2k visible nodes | ~5k |
| Search | client-side over in-memory snapshot | 10k+ |

Knobs (in `viewer/static/app.js`, top constants): `BIG_GRAPH` /
`REHEAT_TICK_CAP` (layout reheat on big graphs), the `0.14` island gravity
strength in `updateSim()` (island tightness), and `RING_GAP` /
`RING_STRENGTH` (intra-island ring structure — each island is laid out in
BFS-depth rings around its hub so edges radiate cleanly instead of cutting
through nodes).

## Troubleshooting

- **401 loop** — token revoked elsewhere or wrong store; sign in again.
- **503 / reconnecting…** — Memgraph or the viewer host is down; the UI
  keeps polling and recovers automatically.
- **Stale view** — hard-refresh; the etag model never caches on the server.
