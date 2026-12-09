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
  matches highlighted, non-matches dimmed; click a result to pan+zoom. A
  mode toggle switches to **semantic** search (embeddings-ranked; see below).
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

## Naming islands

An island (connected component) is named automatically by its dominant node
label. The agent can override that with an explicit name: any node in the
component may carry an `island_name` property, and the viewer uses it as the
island's name everywhere (sidebar island list, collapsed supernode `Name (N)`):

    update_node(node_id, {"island_name": "The data pipeline"})

When several members of one component carry names, the majority wins (ties
alphabetical) — the same rule as derived labels. Empty string (`""`) clears
the override (the derived name takes over); since `update_node` merges and
never deletes, true removal uses `""` or `execute_cypher` with
`REMOVE n.island_name`.

## Semantic search

The search box has a two-mode toggle: **keyword** (default; instant,
client-side substring filter over name/label/properties) and **semantic**
(meaning-based ranking, computed server-side). Semantic mode embeds your
query through a pluggable embeddings backend (Ollama-native or
OpenAI-compatible) and ranks nodes by cosine similarity (top 10). Each
node's embedded document is its name + label + properties; vectors live in
a Chroma store under the Chroma dir, synced incrementally by content hash —
they survive restarts and are rebuilt automatically if the embedding model
changes.

The embedding backend is configured entirely through the environment — no
provider or local path is baked into the code. Set these in the environment
(systemd unit, shell) or in a gitignored `.env` at the repo root (loaded
automatically):

| Variable | Meaning |
|---|---|
| `LTPM_EMBED_PROVIDER` | `ollama` (default; native `/api/embed`) or `openai` (any OpenAI-compatible embeddings API) |
| `LTPM_EMBED_URL` | server base; for `openai`, include the version prefix the provider expects (e.g. `https://api.openai.com/v1`, `http://localhost:1234/v1`) |
| `LTPM_EMBED_MODEL` | embedding model name |
| `LTPM_EMBED_API_KEY` | optional bearer token (`openai` provider only) |
| `LTPM_CHROMA_DIR` | vector store directory (default `/data/text/chroma/ltpm_memory/`) |

URL and model are required; without them semantic search returns 503 while
keyword mode keeps working. The mode choice is remembered per browser;
semantic results show a similarity percentage and highlight the canvas like
keyword matches. If the embedder is unreachable you get an inline "semantic
search unavailable" note — keyword mode is unaffected.

## API

| Endpoint | Notes |
|---|---|
| `GET /api/graph` | full snapshot: nodes (+island), edges, islands; 401/503 |
| `GET /api/graph/changed?etag=` | `{"changed": bool, "etag": str}` — etag is a sha256 over the FULL canonical graph content (ids, labels, types, all properties), so property-only edits flip it too |
| `POST /api/search` | body `{"q": "..."}` → `{"results": [{"id","score","name","label"}], "count", "model"}`; semantic search (Ollama embeddings → Chroma); 401 unauth, 503 if the embedder is down |

## Options (Animation & views)

All options are checkboxes in the sidebar's **Animation & views** section;
each one persists per browser and defaults to **off** (plain behavior):

| Option | What it does |
|---|---|
| **Hub glow** | nodes glow/scale with their degree; edge thickness scales with endpoint degree — hubs light up instantly |
| **Live pulse** | new nodes pulse with an expanding ring, deleted nodes flash a fading ghost — you see memory changes as they happen (works even while the layout is paused) |
| **Island orbit** | whole islands revolve around a static center (adjacent islands counter-rotate); Pause freezes it, Reset zeroes it |
| **Orbit lines** | draws each island's orbit path (circle around the static center) independently of orbit mode |
| **Path finder** | click node A, then node B → the shortest path is highlighted (orange), everything else dims; click empty space or Esc to clear |
| **Focus mode** | double-click a node → the view collapses to its ego network (node centered, neighbors in ring 1); Esc / dbl-click background exits. (Double-click zoom is disabled in focus mode.) |
| **Minimap** | corner overview with all visible nodes + the current viewport rectangle; click/drag it to pan the main view |
| **Temporal replay** | slider + play button to scrub through recorded graph states (see below) |
| **Edge types** | collapsible list of edge types present in the graph with counts; uncheck to hide a type's edges everywhere (persists) |

Islands can also be **collapsed to a single node** with the −/+ button on
each island row (the floating bar gets a **Collapse** pill that collapses /
expands all islands); collapsed state persists per browser and the supernode
shows the island's name + node count in its detail panel.

### Temporal replay semantics

The viewer server keeps a **bounded, in-memory, per-tenant ring buffer** of
graph states (recorded whenever the content etag changes while the server is
running). Replay scrubs through those states — it is *not* durable history:
it starts empty at server start and is lost on restart. Bound it with the
`LTPM_VIEWER_HISTORY` env var (default 500 states). While replaying, live
polling continues in the background; **Live** (or turning the option off)
returns to the current graph.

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
