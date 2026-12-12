/* LTPM Memory Graph viewer — vanilla JS + d3 (vendored), canvas renderer.
 * Read-only: data comes from /api/graph; writes happen via the MCP server.
 */
"use strict";

const TOKEN_KEY = "ltpm.viewer.token";
const POLL_MS = 2500;
const POLL_DOWN_MS = 5000;
const NODE_R = 8;
const TITLES_MIN_ZOOM = 0.5;
const ARROW_MIN_ZOOM = 0.6;
const REHEAT_TICK_CAP = 300;   // scale knob: cap reheat on big graphs
const BIG_GRAPH = 2000;       // ...when visible node count exceeds this
const ROTATION_SPEED = 0.12;  // rad/s — slow per-island spin (own axis)
const RING_GAP = 60;          // px between BFS-depth rings inside an island
const RING_STRENGTH = 0.3;    // pull toward the ring radius (tuning knob)
const ORBIT_SPEED = 0.06;     // rad/s — island orbit mode (slower than spin)
const PULSE_MS = 1200;        // live-diff pulse/ghost lifetime
const OPT_NAMES = ["glow", "pulse", "orbit", "lines", "path", "focus", "minimap", "replay"];

// Canvas colors per theme (CSS vars can't be read from canvas, so they live
// here; the DOM uses the matching CSS variables in style.css).
const THEMES = {
  light: { edge: "rgba(100,110,124,0.75)", arrow: "rgba(100,110,124,0.9)",
           nodeStroke: "#ffffff", title: "#2b3036", selection: "#1f2328" },
  dark:  { edge: "rgba(168,178,190,0.8)",  arrow: "rgba(168,178,190,0.95)",
           nodeStroke: "#14171b", title: "#dfe4e9", selection: "#f2f5f8" },
};

function palette() { return THEMES[state.dark ? "dark" : "light"]; }

const state = {
  token: localStorage.getItem(TOKEN_KEY),
  tenant: null,
  nodes: new Map(),     // id -> sim node
  edges: [],            // {source, target, type, properties}
  islands: new Map(),   // island id -> {id, name, size}
  islandOrder: [],      // stable island ids (server order)
  islandIdx: new Map(), // island id -> index (for colors)
  hiddenIslands: new Set(),
  titlesOn: true,
  selectedId: null,
  search: "",
  searchMode: localStorage.getItem("ltpm.viewer.searchmode") === "semantic" ? "semantic" : "keyword",
  transform: d3.zoomIdentity,
  dark: (localStorage.getItem("ltpm.viewer.dark") ??
         (window.matchMedia("(prefers-color-scheme: dark)").matches ? "1" : "0")) === "1",
  layoutRunning: localStorage.getItem("ltpm.viewer.layout") !== "0",
  lastEtag: null,
  hiddenNodes: new Set(),
  sidebarOpen: localStorage.getItem("ltpm.viewer.sidebar") === "1",
  barOptsOpen: localStorage.getItem("ltpm.viewer.baropts") !== "0",
  depthOf: new Map(),   // node id -> BFS depth from its island's hub
  anchors: new Map(),   // island id -> {x, y}
  collapsedIslands: new Set(JSON.parse(localStorage.getItem("ltpm.viewer.collapsed") || "[]")),
  supernodes: new Map(),        // island id -> synthetic cluster node
  orbitCenter: { x: 0, y: 0 }, // static orbit point: mean of the anchors
  opts: Object.fromEntries(OPT_NAMES.map((n) => [n, localStorage.getItem("ltpm.viewer.opt." + n) === "1"])),
  hiddenEdgeTypes: new Set(JSON.parse(localStorage.getItem("ltpm.viewer.hidedgetypes") || "[]")),
  degreeOf: new Map(),        // node id -> incident edge count
  pulses: new Map(),          // node id -> start time (live pulse)
  ghosts: [],                 // {x, y, color, t0} (removed-node fade)
  pathEnds: [],               // path-finder endpoints (0..2 ids)
  pathNodes: new Set(),
  pathEdges: new Set(),       // "minId|maxId" keys
  focusId: null,
  focusDepth: new Map(),      // node id -> 0 (ego) / 1 (neighbor)
  replay: { on: false, states: [], idx: -1, playing: false, cache: new Map() },
};

let matchSet = null;     // Set of matching node ids; null = no active search
let sim = null;
let zoomBehavior = null;
let canvas = null, ctx = null, width = 0, height = 0, dpr = 1;
let tickCap = 0, tickCount = 0;
let searchTimer = null, pollTimer = null, booted = false, down = false;
let semSeq = 0, semanticResults = [], semanticError = "", semanticPending = false;
let rotPhase = 0, orbitPhase = 0, animLast = 0, animRAF = null;
let followSelected = false, zoomTransitioning = false;
let miniView = null; // {cx, cy, k} world->minimap mapping

// Each island spins slowly around its own axis (its anchor): adjacent
// islands counter-rotate (gear-like). Pure display transform — simulation
// coordinates stay unrotated, so hit-tests/zoom/fit apply displayXY().
function islandDir(islandId) {
  const i = state.islandIdx.get(islandId) ?? 0;
  return i % 2 === 0 ? 1 : -1;
}

function displayXY(n) {
  let x = n.x - n.anchorX, y = n.y - n.anchorY;
  const th = rotPhase * islandDir(n.island);
  if (th !== 0) {
    const c = Math.cos(th), s = Math.sin(th);
    const rx = x * c - y * s, ry = x * s + y * c;
    x = rx; y = ry;
  }
  if (state.opts.orbit) {
    // orbit mode: the island's whole position revolves around the static
    // orbit center (mean of the island anchors — fixed per snapshot)
    const ph = orbitPhase * islandDir(n.island);
    const c = Math.cos(ph), s = Math.sin(ph);
    const ax = n.anchorX + x - state.orbitCenter.x;
    const ay = n.anchorY + y - state.orbitCenter.y;
    return {
      x: state.orbitCenter.x + ax * c - ay * s,
      y: state.orbitCenter.y + ax * s + ay * c,
    };
  }
  return { x: n.anchorX + x, y: n.anchorY + y };
}

function animFrame(now) {
  animRAF = null;
  const moving = state.layoutRunning;
  if (moving) {
    if (animLast) {
      const dt = Math.min(0.1, (now - animLast) / 1000);
      rotPhase += ROTATION_SPEED * dt;
      if (state.opts.orbit) orbitPhase += ORBIT_SPEED * dt;
    }
    animLast = now;
  } else {
    animLast = 0;
  }
  const effectsActive = pruneEffects(now);
  followCenter(); // no-op unless following and the node moved (epsilon-guarded)
  render();
  if (moving || effectsActive) animRAF = requestAnimationFrame(animFrame);
}

function ensureAnimLoop() {
  if (animRAF === null && (state.layoutRunning || state.pulses.size || state.ghosts.length)) {
    animLast = 0;
    animRAF = requestAnimationFrame(animFrame);
  }
}

// drop expired pulse/ghost entries; true while any remain
function pruneEffects(now) {
  for (const [id, t0] of state.pulses) if (now - t0 > PULSE_MS) state.pulses.delete(id);
  if (state.ghosts.length) state.ghosts = state.ghosts.filter((g) => now - g.t0 <= PULSE_MS);
  return state.pulses.size > 0 || state.ghosts.length > 0;
}

// ----------------------------------------------------------------- helpers

function el(tag, attrs, text) {
  const node = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== null && text !== undefined) node.textContent = text;
  return node;
}

function colorFor(islandId) {
  const i = state.islandIdx.get(islandId);
  if (i === undefined) return "hsl(0, 62%, 52%)";
  return `hsl(${(i * 137.508) % 360}, 62%, 52%)`;
}

function titleOf(n) { return n.name || n.label || n.id; }

function nodeShown(n) {
  return !state.hiddenIslands.has(n.island) && !state.hiddenNodes.has(n.id) &&
    !state.collapsedIslands.has(n.island);
}

function nodeRadius(n) {
  return n.supernode ? NODE_R + Math.min(14, 2 + Math.sqrt(n.supSize || 1) * 3) : NODE_R;
}

function visibleNodes() {
  if (state.focusId) {
    // focus mode drills into the real graph — collapse doesn't apply
    return [...state.nodes.values()].filter((n) => state.focusDepth.has(n.id));
  }
  const real = [...state.nodes.values()].filter(nodeShown);
  const sup = [...state.supernodes.values()].filter((s) => !state.hiddenIslands.has(s.island));
  return real.concat(sup);
}

function visibleEdges() {
  return state.edges.filter((e) => {
    if (state.hiddenEdgeTypes.has(e.type)) return false;
    if (state.focusId) return state.focusDepth.has(e.source) && state.focusDepth.has(e.target);
    const s = state.nodes.get(e.source), t = state.nodes.get(e.target);
    if (!s || !t) return false;
    if (state.collapsedIslands.has(s.island)) return false; // collapsed = one node, internal edges hidden
    return nodeShown(s) && nodeShown(t);
  });
}

function renderEdgeTypeList() {
  const counts = new Map();
  for (const e of state.edges) counts.set(e.type, (counts.get(e.type) || 0) + 1);
  const types = [...counts.keys()].sort();
  for (const boxId of ["edge-type-list", "bar-types"]) {
    const box = document.getElementById(boxId);
    if (!box) continue;
    box.innerHTML = "";
    for (const type of types) {
      const row = el("label", { class: "checkrow" });
      const cb = el("input", { type: "checkbox" });
      cb.checked = !state.hiddenEdgeTypes.has(type);
      cb.addEventListener("change", () => {
        if (cb.checked) state.hiddenEdgeTypes.delete(type);
        else state.hiddenEdgeTypes.add(type);
        localStorage.setItem("ltpm.viewer.hidedgetypes", JSON.stringify([...state.hiddenEdgeTypes]));
        updateSim(state.layoutRunning);
        render();
      });
      row.append(cb);
      row.append(el("span", {}, `${type} \u00d7${counts.get(type)}`));
      box.append(row);
    }
  }
}

async function api(path) {
  const res = await fetch(path, { headers: { Authorization: `Bearer ${state.token}` } });
  if (res.status === 401) { failLogin("invalid token"); throw new Error("unauthorized"); }
  if (!res.ok) throw new Error(`http ${res.status}`);
  return res.json();
}

function failLogin(message) {
  state.token = null;
  localStorage.removeItem(TOKEN_KEY);
  if (pollTimer) clearTimeout(pollTimer);
  document.getElementById("app").style.display = "none";
  document.getElementById("login").style.display = "flex";
  if (message) document.getElementById("login-error").textContent = message;
}

// ------------------------------------------------------------------- login

function bindLogin() {
  document.getElementById("login-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const token = document.getElementById("login-token").value.trim();
    if (!token) return;
    state.token = token;
    try {
      const snap = await api("/api/graph");
      localStorage.setItem(TOKEN_KEY, token);
      enterApp(snap);
    } catch {
      failLogin("invalid token");
    }
  });
  document.getElementById("signout").addEventListener("click", () => {
    localStorage.removeItem(TOKEN_KEY);
    location.reload();
  });
}

function enterApp(snap) {
  applySnapshot(snap);
  if (state.opts.replay) startReplay();
  document.getElementById("login").style.display = "none";
  document.getElementById("app").style.display = "flex";
  document.getElementById("auth-tenant").textContent = state.tenant;
  resizeCanvas();
  fitView();
  setStatus("updated " + new Date().toLocaleTimeString());
  if (!booted) { booted = true; startPolling(); }
}

// --------------------------------------------------------------- snapshot

function anchorsFor(islandIds) {
  // Expanding phyllotaxis spiral — deterministic, so every reload lays out
  // the same way (UX-critical) and islands get non-overlapping domains.
  const out = new Map();
  islandIds.forEach((id, i) => {
    const angle = i * 2.399963223995;
    const r = 240 * Math.sqrt(i + 1);
    out.set(id, { x: r * Math.cos(angle), y: r * Math.sin(angle) });
  });
  return out;
}

// --- island ring structure -------------------------------------------------
// Each island is structured in concentric rings by BFS depth from its hub
// (the highest-degree node): hub at the island anchor, direct neighbors on
// ring 1, and so on. Hub-and-spoke islands then get clean radial edges
// instead of nodes sitting on each other's connections. d3.forceRadial's
// center is a constant per instance (verified against the vendored bundle),
// so per-island centers need this small custom force instead.

// node id -> BFS depth from its island's hub (hub = max degree, ties -> id)
function islandStructure(nodes, edges) {
  const adj = new Map();
  const byIsland = new Map();
  for (const n of nodes) {
    adj.set(n.id, new Set());
    if (!byIsland.has(n.island)) byIsland.set(n.island, []);
    byIsland.get(n.island).push(n);
  }
  for (const e of edges) {
    const s = adj.get(e.source), t = adj.get(e.target);
    if (s && t && e.source !== e.target) { s.add(e.target); t.add(e.source); }
  }
  const depth = new Map();
  for (const members of byIsland.values()) {
    let hub = members[0];
    for (const n of members) {
      if (adj.get(n.id).size > adj.get(hub.id).size ||
          (adj.get(n.id).size === adj.get(hub.id).size && String(n.id) < String(hub.id))) {
        hub = n;
      }
    }
    depth.set(hub.id, 0);
    const queue = [hub.id];
    while (queue.length) {
      const cur = queue.shift();
      for (const nb of adj.get(cur)) {
        if (!depth.has(nb)) { depth.set(nb, depth.get(cur) + 1); queue.push(nb); }
      }
    }
  }
  return depth;
}

// Deterministic default placement: every island's nodes evenly spaced on
// rings of radius depth*RING_GAP around the island anchor (order: by id,
// stable across reloads). Used for initial placement AND Reset.
function ringPositions() {
  const rings = new Map(); // "island|depth" -> [node]
  for (const n of state.nodes.values()) {
    const d = state.depthOf.get(n.id) ?? 0;
    const key = n.island + "|" + d;
    if (!rings.has(key)) rings.set(key, []);
    rings.get(key).push(n);
  }
  const out = new Map();
  for (const members of rings.values()) {
    members.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    members.forEach((n, j) => {
      const d = state.depthOf.get(n.id) ?? 0;
      const R = d * RING_GAP;
      const angle = members.length > 1 ? (2 * Math.PI * j) / members.length : 0;
      const a = state.anchors.get(n.island) || { x: 0, y: 0 };
      out.set(n.id, { x: a.x + R * Math.cos(angle), y: a.y + R * Math.sin(angle) });
    });
  }
  return out;
}

// Custom force: pulls each node toward its target ring radius (BFS depth *
// RING_GAP) around ITS island's anchor. Same math as d3.forceRadial but
// with per-node centers.
function forceRings() {
  let nodes = [];
  function force(alpha) {
    for (let i = 0; i < nodes.length; ++i) {
      const n = nodes[i];
      const depth = state.focusId
        ? (state.focusDepth.get(n.id) ?? 0)
        : (state.depthOf.get(n.id) ?? 0);
      const target = depth * RING_GAP;
      const a = state.anchors.get(n.island) || { x: 0, y: 0 };
      const dx = n.x - a.x, dy = n.y - a.y;
      const r = Math.sqrt(dx * dx + dy * dy) || 1e-6;
      const k = ((target - r) * RING_STRENGTH * alpha) / r;
      n.vx += dx * k;
      n.vy += dy * k;
    }
  }
  force.initialize = function (_) { nodes = _; };
  return force;
}

function applySnapshot(snap) {
  state.tenant = snap.tenant;
  const anchors = anchorsFor(snap.islands.map((i) => i.id));
  const prev = state.nodes;
  const nodes = snap.nodes.map((n) => {
    const a = anchors.get(n.island) || { x: 0, y: 0 };
    return {
      id: n.id, label: n.label, name: n.name, properties: n.properties, island: n.island,
      anchorX: a.x, anchorY: a.y,
      x: NaN, y: NaN,
      vx: 0, vy: 0,
    };
  });
  state.nodes = new Map(nodes.map((n) => [n.id, n]));
  state.edges = snap.edges.filter((e) => state.nodes.has(e.source) && state.nodes.has(e.target));
  state.anchors = anchors;
  state.depthOf = islandStructure(nodes, state.edges);
  state.degreeOf = new Map();
  for (const e of state.edges) {
    state.degreeOf.set(e.source, (state.degreeOf.get(e.source) || 0) + 1);
    state.degreeOf.set(e.target, (state.degreeOf.get(e.target) || 0) + 1);
  }
  // existing nodes keep their positions; new nodes get the ring default
  const spots = ringPositions();
  for (const n of state.nodes.values()) {
    const p = prev.get(n.id);
    if (p) { n.x = p.x; n.y = p.y; n.vx = p.vx; n.vy = p.vy; }
    else { const s = spots.get(n.id); n.x = s.x; n.y = s.y; }
  }
  state.islands = new Map(snap.islands.map((i) => [i.id, i]));
  state.islandOrder = snap.islands.map((i) => i.id);
  state.islandIdx = new Map(state.islandOrder.map((id, i) => [id, i]));
  // static orbit center: mean of the island anchors (stable per snapshot)
  let ox = 0, oy = 0;
  for (const a of anchors.values()) { ox += a.x; oy += a.y; }
  state.orbitCenter = anchors.size
    ? { x: ox / anchors.size, y: oy / anchors.size }
    : { x: 0, y: 0 };
  syncSupernodes();
  if (state.selectedId && !state.nodes.has(state.selectedId)) {
    state.selectedId = null;
    hideDetail();
  }
  // live-diff pulse / ghosts (opt-in; after islandIdx is fresh so colors resolve)
  if (state.opts.pulse) {
    const now = performance.now();
    for (const [id, old] of prev) {
      if (!state.nodes.has(id)) {
        state.ghosts.push({ x: old.x, y: old.y, color: colorFor(old.island), t0: now });
      }
    }
    for (const id of state.nodes.keys()) {
      if (!prev.has(id)) state.pulses.set(id, now);
    }
    ensureAnimLoop();
  }
  renderIslandList();
  renderNodeList();
  renderEdgeTypeList();
  updateEmpty();
  updateSim(state.layoutRunning);
  render();
  document.getElementById("tenant-name").textContent =
    `tenant: ${state.tenant} · ${state.nodes.size} nodes · ${state.edges.length} edges`;
}

function updateEmpty() {
  const box = document.getElementById("empty");
  if (state.nodes.size === 0) {
    box.textContent = `No memory yet for ${state.tenant}.`;
    box.style.display = "flex";
  } else {
    box.style.display = "none";
  }
}

// --------------------------------------------------------------------- sim

function updateSim(reheat) {
  const nodes = visibleNodes();
  const edges = visibleEdges();
  if (!sim) {
    sim = d3.forceSimulation()
      .force("charge", d3.forceManyBody().strength(-180))
      .force("collide", d3.forceCollide(14))
      .force("rings", forceRings())
      .on("tick", () => {
        render();
        if (tickCap > 0 && ++tickCount >= tickCap) sim.stop();
      });
  }
  tickCap = nodes.length > BIG_GRAPH ? REHEAT_TICK_CAP : 0;
  tickCount = 0;
  sim.nodes(nodes);
  // d3.forceLink MUTATES the link objects: it replaces each link's
  // source/target strings with references to the node objects. Pass copies,
  // or state.edges would permanently hold object refs and every string-id
  // lookup (renderer, detail panel) would silently fail.
  sim.force("link", d3.forceLink(edges.map((e) => ({ ...e }))).id((d) => d.id).distance(60));
  sim.force("x", d3.forceX((d) => d.anchorX).strength(0.14));
  sim.force("y", d3.forceY((d) => d.anchorY).strength(0.14));
  if (reheat) sim.alpha(0.5).restart();   // false = update config, no animation
}

// ------------------------------------------------------------------ render

function resizeCanvas() {
  const rect = document.querySelector(".canvas-wrap").getBoundingClientRect();
  width = Math.max(1, rect.width);
  height = Math.max(1, rect.height);
  dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  render();
}

function render() {
  if (!ctx) return;
  const t = state.transform;
  const pal = palette();
  const pathActive = state.pathNodes.size > 0;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(t.k * dpr, 0, 0, t.k * dpr, t.x * dpr, t.y * dpr);

  // orbit paths: one circle per island around the static orbit center
  // (the "Orbit lines" option shows them independently of orbit mode),
  // plus a small dot marking the center itself
  if (state.opts.lines || state.opts.orbit) {
    const C = state.orbitCenter;
    if (state.opts.lines) {
      ctx.lineWidth = 1 / t.k;
      for (const [islId, a] of state.anchors) {
        ctx.globalAlpha = 0.2;
        ctx.strokeStyle = colorFor(islId);
        ctx.beginPath();
        ctx.arc(C.x, C.y, Math.hypot(a.x - C.x, a.y - C.y), 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 0.55;
    ctx.fillStyle = pal.title;
    ctx.beginPath();
    ctx.arc(C.x, C.y, 2.5 / t.k, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  for (const e of visibleEdges()) {
    const a = state.nodes.get(e.source), b = state.nodes.get(e.target);
    if (!a || !b) continue;
    const pa = displayXY(a), pb = displayXY(b);
    const dx = pb.x - pa.x, dy = pb.y - pa.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    const x2 = pb.x - ux * NODE_R, y2 = pb.y - uy * NODE_R;
    const onPath = pathActive && state.pathEdges.has(edgeKey(a.id, b.id));
    const dim = pathActive ? !onPath : (matchSet && !(matchSet.has(a.id) && matchSet.has(b.id)));
    ctx.globalAlpha = dim ? 0.25 : 1;
    ctx.strokeStyle = onPath ? "#d97706" : pal.edge;
    const degSum = state.opts.glow
      ? (state.degreeOf.get(a.id) || 0) + (state.degreeOf.get(b.id) || 0)
      : 0;
    ctx.lineWidth = ((state.opts.glow ? 1.25 + Math.min(2.5, degSum * 0.15) : 1.5) + (onPath ? 1.5 : 0)) / t.k;
    ctx.beginPath();
    ctx.moveTo(pa.x, pa.y);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    if (t.k >= ARROW_MIN_ZOOM) {
      const size = 6 / t.k;
      const ang = Math.atan2(dy, dx);
      ctx.fillStyle = pal.arrow;
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - size * Math.cos(ang - 0.42), y2 - size * Math.sin(ang - 0.42));
      ctx.lineTo(x2 - size * Math.cos(ang + 0.42), y2 - size * Math.sin(ang + 0.42));
      ctx.closePath();
      ctx.fill();
    }
  }

  for (const n of visibleNodes()) {
    const p = displayXY(n);
    const dim = pathActive ? !state.pathNodes.has(n.id) : (matchSet && !matchSet.has(n.id));
    ctx.globalAlpha = dim ? 0.25 : 1;
    if (state.opts.glow) {
      const deg = state.degreeOf.get(n.id) || 0;
      if (deg > 0) {
        ctx.globalAlpha = (dim ? 0.25 : 1) * 0.16;
        ctx.beginPath();
        ctx.arc(p.x, p.y, NODE_R + Math.min(16, 2 + deg * 1.5), 0, Math.PI * 2);
        ctx.fillStyle = colorFor(n.island);
        ctx.fill();
        ctx.globalAlpha = dim ? 0.25 : 1;
      }
    }
    const radius = nodeRadius(n);
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = colorFor(n.island);
    ctx.fill();
    ctx.lineWidth = 1.5 / t.k;
    ctx.strokeStyle = pal.nodeStroke;
    ctx.stroke();
    if (n.id === state.selectedId) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, radius + 4, 0, Math.PI * 2);
      ctx.lineWidth = 2 / t.k;
      ctx.strokeStyle = pal.selection;
      ctx.stroke();
    }
    if (state.titlesOn && t.k >= TITLES_MIN_ZOOM) {
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = pal.title;
      ctx.fillText(titleOf(n), p.x, p.y + radius + 4);
    }
  }
  // live-diff effects (opt-in)
  if (state.opts.pulse && (state.pulses.size || state.ghosts.length)) {
    const now = performance.now();
    for (const [id, t0] of state.pulses) {
      const n = state.nodes.get(id);
      if (!n) continue;
      const age = (now - t0) / PULSE_MS;
      const p = displayXY(n);
      ctx.globalAlpha = Math.max(0, 1 - age) * 0.8;
      ctx.beginPath();
      ctx.arc(p.x, p.y, NODE_R + age * 26, 0, Math.PI * 2);
      ctx.strokeStyle = colorFor(n.island);
      ctx.lineWidth = 2 / t.k;
      ctx.stroke();
    }
    for (const g of state.ghosts) {
      const age = (now - g.t0) / PULSE_MS;
      ctx.globalAlpha = Math.max(0, 1 - age) * 0.6;
      ctx.beginPath();
      ctx.arc(g.x, g.y, NODE_R * (1 + age), 0, Math.PI * 2);
      ctx.fillStyle = g.color;
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
  drawMinimap();
}

// -------------------------------------------------------------------- zoom

function bindZoom() {
  zoomBehavior = d3.zoom()
    .scaleExtent([0.1, 8])
    .on("zoom", (ev) => {
      // follow camera: user drag/touch cancels follow; wheel and programmatic
      // transforms (sourceEvent null) never do
      if (followSelected && ev.sourceEvent && ev.sourceEvent.type !== "wheel") followSelected = false;
      state.transform = ev.transform;
      render();
    });
  d3.select(canvas).call(zoomBehavior);
  d3.select(canvas).on("dblclick.zoom", null); // dbl-click is reserved for focus mode
}

function applyTransform(t) {
  d3.select(canvas).call(zoomBehavior.transform, t);
}

function fitView() {
  const nodes = visibleNodes();
  if (!nodes.length || !zoomBehavior) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const p = displayXY(n);
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const pad = 60;
  const k = Math.min(width / (maxX - minX + pad * 2), height / (maxY - minY + pad * 2), 2);
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  applyTransform(d3.zoomIdentity.translate(width / 2 - k * cx, height / 2 - k * cy).scale(k));
}

// Follow camera: keep the selected node centered (translate only — the user's
// zoom level is preserved). Drag-panning cancels; wheel never does. Tracking
// runs every animation frame while the selected node moves — no rounding gate:
// integer-pixel stepping read as visible jiggle at zoom.
function followCenter() {
  if (!followSelected || !state.selectedId) return;
  const n = state.nodes.get(state.selectedId);
  if (!n) return;
  const p = displayXY(n);
  const k = state.transform.k;
  applyTransform(d3.zoomIdentity.translate(width / 2 - k * p.x, height / 2 - k * p.y).scale(k));
}

function zoomToNode(id) {
  const n = state.nodes.get(id);
  if (!n) return;
  const p = displayXY(n);
  const k = 1.4;
  zoomTransitioning = true;
  d3.select(canvas).transition().duration(300)
    .on("end interrupt", () => {
      zoomTransitioning = false;
      if (followSelected) followCenter(); // acquisition snap, deferred past the transition
    })
    .call(zoomBehavior.transform,
          d3.zoomIdentity.translate(width / 2 - k * p.x, height / 2 - k * p.y).scale(k));
  selectNode(id);
}

// --------------------------------------------------------------- selection

function selectNode(id) {
  state.selectedId = id;
  followSelected = true;
  if (!zoomTransitioning) followCenter();
  renderDetail();
  render();
}

function deselect() {
  if (state.selectedId === null) return;
  state.selectedId = null;
  followSelected = false;
  hideDetail();
  render();
}

function hideDetail() {
  document.getElementById("detail").style.display = "none";
}

function propRow(key, value) {
  const row = el("div", { class: "prop-row" });
  row.append(el("span", { class: "prop-key" }, key));
  if (value instanceof HTMLElement) row.append(value);
  else row.append(el("span", { class: "prop-val" }, value));
  return row;
}

function renderDetail() {
  const n = state.nodes.get(state.selectedId);
  if (!n) return;
  const panel = document.getElementById("detail");
  panel.style.display = "block";
  panel.innerHTML = "";

  const head = el("div", { class: "detail-head" });
  head.append(el("span", { class: "chip", style: `background:${colorFor(n.island)}` }));
  head.append(el("h2", {}, titleOf(n)));
  const close = el("button", { class: "detail-close", "aria-label": "close" }, "×");
  close.addEventListener("click", deselect);
  head.append(close);
  panel.append(head);

  const ident = el("div", { class: "detail-section" });
  ident.append(el("h3", {}, "Identity"));
  const idBtn = el("button", { class: "id-copy", title: "copy id" }, n.id);
  idBtn.addEventListener("click", () => { if (navigator.clipboard) navigator.clipboard.writeText(n.id); });
  ident.append(propRow("label", n.label || "—"));
  ident.append(propRow("name", n.name || "—"));
  ident.append(propRow("id", idBtn));
  ident.append(propRow("island", n.island));
  panel.append(ident);

  const props = el("div", { class: "detail-section" });
  props.append(el("h3", {}, "Properties"));
  const keys = Object.keys(n.properties).sort();
  if (!keys.length) props.append(el("p", { class: "muted" }, "no properties"));
  for (const k of keys) {
    const v = n.properties[k];
    if (v === null || v === undefined) props.append(propRow(k, "—"));
    else if (typeof v === "object") {
      const row = el("div", { class: "prop-row" });
      row.append(el("span", { class: "prop-key" }, k));
      const det = el("details");
      det.append(el("pre", {}, JSON.stringify(v, null, 2)));
      row.append(det);
      props.append(row);
    } else props.append(propRow(k, String(v)));
  }
  panel.append(props);

  const conn = el("div", { class: "detail-section" });
  conn.append(el("h3", {}, "Connections"));
  const rows = [];
  for (const e of state.edges) {
    if (e.source === n.id) rows.push({ dir: "→", other: e.target, type: e.type });
    else if (e.target === n.id) rows.push({ dir: "←", other: e.source, type: e.type });
  }
  if (!rows.length) conn.append(el("p", { class: "muted" }, "no connections"));
  for (const r of rows) {
    const other = state.nodes.get(r.other);
    const row = el("div", { class: "conn-row" });
    row.append(el("span", { class: "conn-arrow" }, r.dir));
    row.append(el("span", { class: "conn-type" }, r.type));
    row.append(el("span", { class: "conn-name" }, other ? titleOf(other) : r.other));
    row.addEventListener("click", () => zoomToNode(r.other));
    conn.append(row);
  }
  panel.append(conn);
}

// ---------------------------------------------------------------- controls

// Display naming: an island with exactly one Project node is named after it;
// otherwise the dominant non-satellite label (Error nodes never name an
// island — they hang off entities, they don't define them).
function islandDisplayName(isl) {
  const members = [...state.nodes.values()].filter((n) => n.island === isl.id);
  const projects = members.filter((n) => n.label === "Project");
  if (projects.length === 1) return projects[0].name || projects[0].label;
  const counts = {};
  for (const n of members) {
    if (n.label && n.label !== "Error") counts[n.label] = (counts[n.label] || 0) + 1;
  }
  const best = Math.max(0, ...Object.values(counts));
  if (best > 0) return Object.keys(counts).filter((k) => counts[k] === best).sort()[0];
  return isl.name;
}

// Collapsed islands are represented by one synthetic node each. Keeps
// state.supernodes in sync with state.collapsedIslands — called from both
// applySnapshot and the collapse toggles (a toggle must create the
// supernode immediately, not wait for the next graph change).
function syncSupernodes() {
  for (const supId of [...state.supernodes.keys()]) {
    if (!state.islands.has(supId) || !state.collapsedIslands.has(supId)) {
      state.supernodes.delete(supId);
    }
  }
  for (const [islId, isl] of state.islands) {
    if (!state.collapsedIslands.has(islId)) continue;
    const a = state.anchors.get(islId) || { x: 0, y: 0 };
    let sup = state.supernodes.get(islId);
    if (!sup) {
      sup = {
        id: "collapsed:" + islId, island: islId, label: null, name: "",
        properties: {}, supernode: true, supSize: 0,
        anchorX: a.x, anchorY: a.y, x: a.x, y: a.y, vx: 0, vy: 0,
      };
      state.supernodes.set(islId, sup);
    }
    sup.name = `${isl.name} (${isl.size})`;
    sup.supSize = isl.size;
    sup.properties = { nodes: isl.size, collapsed: true };
    sup.anchorX = a.x;
    sup.anchorY = a.y;
  }
}

function persistCollapsed() {
  localStorage.setItem("ltpm.viewer.collapsed", JSON.stringify([...state.collapsedIslands]));
}

// A selected node from a now-collapsed island is no longer visible
function deselectIfCollapsed() {
  const sel = state.selectedId ? state.nodes.get(state.selectedId) : null;
  if (sel && state.collapsedIslands.has(sel.island)) {
    state.selectedId = null;
    hideDetail();
  }
}

function toggleCollapsed(islId) {
  if (state.collapsedIslands.has(islId)) state.collapsedIslands.delete(islId);
  else state.collapsedIslands.add(islId);
  persistCollapsed();
  syncSupernodes();
  deselectIfCollapsed();
  renderIslandList();
  updateSim(state.layoutRunning);
  render();
}

function collapseAll() {
  const all = state.islandOrder.length > 0 &&
    state.islandOrder.every((id) => state.collapsedIslands.has(id));
  state.collapsedIslands = all ? new Set() : new Set(state.islandOrder);
  persistCollapsed();
  syncSupernodes();
  deselectIfCollapsed();
  renderIslandList();
  updateSim(state.layoutRunning);
  render();
}

function renderIslandList() {
  const list = document.getElementById("island-list");
  list.innerHTML = "";
  state.islandOrder.forEach((id, idx) => {
    const isl = state.islands.get(id);
    const row = el("label", { class: "island-row" });
    const cb = el("input", { type: "checkbox" });
    cb.checked = !state.hiddenIslands.has(id);
    cb.addEventListener("change", () => {
      if (cb.checked) state.hiddenIslands.delete(id);
      else {
        state.hiddenIslands.add(id);
        const sel = state.nodes.get(state.selectedId);
        if (sel && sel.island === id) deselect();
      }
      updateSim(state.layoutRunning);
    });
    const name = islandDisplayName(isl) === "Island" ? `Island #${idx + 1}` : islandDisplayName(isl);
    row.append(cb);
    row.append(el("span", { class: "chip", style: `background:${colorFor(id)}` }));
    row.append(el("span", { class: "island-name" }, name));
    row.append(el("span", { class: "island-size" }, String(isl.size)));
    const colBtn = el("button", {
      class: "linklike collapse-btn",
      title: state.collapsedIslands.has(id) ? "expand island" : "collapse island to one node",
    }, state.collapsedIslands.has(id) ? "+" : "\u2212");
    colBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      toggleCollapsed(id);
    });
    row.append(colBtn);
    list.append(row);
  });
  const collapsePill = document.getElementById("pill-collapse");
  if (collapsePill) {
    const all = state.islandOrder.length > 0 &&
      state.islandOrder.every((id) => state.collapsedIslands.has(id));
    collapsePill.classList.toggle("active", all);
    collapsePill.textContent = all ? "Expand" : "Collapse";
    collapsePill.title = all ? "expand all islands" : "collapse all islands to one node each";
  }
}

function setDark(on) {
  state.dark = on;
  localStorage.setItem("ltpm.viewer.dark", on ? "1" : "0");
  document.body.classList.toggle("dark", on);
  render();
}

function setLayoutRunning(on) {
  state.layoutRunning = on;
  localStorage.setItem("ltpm.viewer.layout", on ? "1" : "0");
  document.getElementById("layout-toggle").textContent = on ? "⏸ Pause" : "▶ Resume";
  document.getElementById("layout-f").textContent = on ? "⏸" : "▶";
  if (on) {
    updateSim(true);
  } else {
    if (sim) sim.stop();
  }
  ensureAnimLoop();
  if (!on) render();
}

function setTitles(on) {
  state.titlesOn = on;
  document.getElementById("titles").checked = on;
  render();
}

// The floating bar's option pills are a collapsible group (⋯ toggle),
// persisted per browser. display:contents keeps the pills as direct flex
// items of the bar while open; display:none tucks the whole group away.
function setBarOpts(open) {
  state.barOptsOpen = open;
  localStorage.setItem("ltpm.viewer.baropts", open ? "1" : "0");
  const box = document.getElementById("bar-opts");
  if (box) box.style.display = open ? "contents" : "none";
  const btn = document.getElementById("bar-opts-toggle");
  if (btn) btn.classList.toggle("active", open);
}

function setOpt(name, on) {
  state.opts[name] = on;
  localStorage.setItem("ltpm.viewer.opt." + name, on ? "1" : "0");
  const cb = document.getElementById("opt-" + name);
  if (cb) cb.checked = on;
  const pill = document.getElementById("pill-" + name);
  if (pill) pill.classList.toggle("active", on);
  if (name === "replay") {
    const bar = document.getElementById("bar-replay");
    if (bar) bar.style.display = on ? "flex" : "none";
  }
  if (name === "focus" && !on && typeof clearFocus === "function") clearFocus();
  if (name === "path" && !on && typeof clearPath === "function") clearPath();
  if (name === "pulse" && !on) { state.pulses.clear(); state.ghosts = []; }
  if (name === "replay" && typeof (on ? startReplay : stopReplay) === "function") on ? startReplay() : stopReplay();
  ensureAnimLoop();
  render();
}

// ---- path finder (idea 4) ----
function edgeKey(a, b) { return a < b ? a + "|" + b : b + "|" + a; }

function bfsPath(startId, endId) {
  const adj = new Map();
  for (const e of visibleEdges()) {
    if (!adj.has(e.source)) adj.set(e.source, []);
    if (!adj.has(e.target)) adj.set(e.target, []);
    adj.get(e.source).push(e.target);
    adj.get(e.target).push(e.source);
  }
  const prev = new Map([[startId, null]]);
  const q = [startId];
  while (q.length) {
    const cur = q.shift();
    if (cur === endId) break;
    for (const nb of adj.get(cur) || []) {
      if (!prev.has(nb)) { prev.set(nb, cur); q.push(nb); }
    }
  }
  if (!prev.has(endId)) return null;
  const path = [];
  let cur = endId;
  while (cur) { path.push(cur); cur = prev.get(cur); }
  return path.reverse();
}

function clearPath() {
  state.pathEnds = [];
  state.pathNodes = new Set();
  state.pathEdges = new Set();
}

function setPathEnd(id) {
  if (state.pathEnds.length === 0 || state.pathEnds.length === 2) {
    state.pathEnds = [id];
    state.pathNodes = new Set();
    state.pathEdges = new Set();
    setStatus("path: pick the second node");
    return;
  }
  state.pathEnds = [state.pathEnds[0], id];
  const path = bfsPath(state.pathEnds[0], state.pathEnds[1]);
  if (path) {
    state.pathNodes = new Set(path);
    state.pathEdges = new Set();
    for (let i = 0; i < path.length - 1; i++) {
      state.pathEdges.add(edgeKey(path[i], path[i + 1]));
    }
    setStatus(`path: ${titleOf(state.nodes.get(state.pathEnds[0]))} \u2192 ${titleOf(state.nodes.get(state.pathEnds[1]))} \u00b7 ${path.length - 1} hop(s)`);
  } else {
    state.pathNodes = new Set();
    state.pathEdges = new Set();
    setStatus("no path between those nodes");
  }
}

// ---- focus / ego mode (idea 5) ----
function focusOn(id) {
  state.focusDepth = new Map();
  state.focusId = id;
  state.focusDepth.set(id, 0);
  for (const e of state.edges) {
    if (e.source === id) state.focusDepth.set(e.target, 1);
    if (e.target === id) state.focusDepth.set(e.source, 1);
  }
  setStatus(`focus: ${titleOf(state.nodes.get(id))} + ${state.focusDepth.size - 1} neighbor(s) \u2014 Esc to exit`);
  updateSim(state.layoutRunning);
  render();
}

function clearFocus() {
  if (!state.focusId) return;
  state.focusId = null;
  state.focusDepth = new Map();
  setStatus("updated " + new Date().toLocaleTimeString());
  updateSim(state.layoutRunning);
  render();
}

// ---- minimap navigation (idea 7) ----
function centerOnWorld(wx, wy) {
  if (!zoomBehavior) return;
  const t = state.transform;
  applyTransform(d3.zoomIdentity.translate(width / 2 - t.k * wx, height / 2 - t.k * wy).scale(t.k));
}

function drawMinimap() {
  const mc = document.getElementById("minimap");
  if (!mc) return;
  if (!state.opts.minimap) { mc.style.display = "none"; miniView = null; return; }
  mc.style.display = "block";
  const mctx = mc.getContext("2d");
  const W = mc.width, H = mc.height;
  mctx.setTransform(1, 0, 0, 1, 0, 0);
  mctx.clearRect(0, 0, W, H);
  const nodes = visibleNodes();
  if (!nodes.length) { miniView = null; return; }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const p = displayXY(n);
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const pad = 40;
  const k = Math.min(W / (maxX - minX + pad * 2), H / (maxY - minY + pad * 2));
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  miniView = { cx, cy, k };
  const toMini = (x, y) => ({ x: W / 2 + (x - cx) * k, y: H / 2 + (y - cy) * k });
  mctx.globalAlpha = 0.9;
  for (const n of nodes) {
    const p = toMini(displayXY(n).x, displayXY(n).y);
    mctx.beginPath();
    mctx.arc(p.x, p.y, 1.6, 0, Math.PI * 2);
    mctx.fillStyle = colorFor(n.island);
    mctx.fill();
  }
  const t = state.transform;
  const m1 = toMini((0 - t.x) / t.k, (0 - t.y) / t.k);
  const m2 = toMini((width - t.x) / t.k, (height - t.y) / t.k);
  mctx.globalAlpha = 1;
  mctx.strokeStyle = "#2f6feb";
  mctx.lineWidth = 1;
  mctx.strokeRect(Math.min(m1.x, m2.x), Math.min(m1.y, m2.y),
                  Math.abs(m2.x - m1.x), Math.abs(m2.y - m1.y));
}

// Reset: snap every node back to its default deterministic position (golden
// spiral around its island anchor), zero the rotation phase, and re-settle —
// whether the animation is paused or running.
function resetLayout() {
  const spots = ringPositions();
  for (const n of state.nodes.values()) {
    const s = spots.get(n.id);
    if (s) { n.x = s.x; n.y = s.y; }
    n.vx = 0;
    n.vy = 0;
  }
  rotPhase = 0;
  orbitPhase = 0;
  tickCount = 0;
  if (state.layoutRunning && sim) sim.alpha(0.5).restart();
  render();
}

function renderNodeList() {
  const list = document.getElementById("node-list");
  list.innerHTML = "";
  const nodes = [...state.nodes.values()].sort((a, b) =>
    titleOf(a).localeCompare(titleOf(b), undefined, { sensitivity: "base" }));
  for (const n of nodes) {
    const hidden = state.hiddenNodes.has(n.id);
    const row = el("div", { class: "node-row" + (hidden ? " dim" : "") });
    const cb = el("input", { type: "checkbox" });
    cb.checked = !hidden;
    cb.addEventListener("change", () => {
      if (cb.checked) state.hiddenNodes.delete(n.id);
      else {
        state.hiddenNodes.add(n.id);
        if (state.selectedId === n.id) deselect();
      }
      row.classList.toggle("dim", state.hiddenNodes.has(n.id));
      updateSim(state.layoutRunning);
      render();
    });
    row.append(cb);
    const name = el("span", { class: "node-name" }, titleOf(n));
    name.title = `${n.label || "unlabeled"} · ${n.id}`;
    name.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      zoomToNode(n.id);
    });
    row.append(name);
    row.append(el("span", { class: "node-label" }, n.label || "—"));
    list.append(row);
  }
}

function setSidebar(open) {
  state.sidebarOpen = open;
  localStorage.setItem("ltpm.viewer.sidebar", open ? "1" : "0");
  document.body.classList.toggle("sidebar-collapsed", !open);
}

function bindControls() {
  document.getElementById("isl-all").addEventListener("click", () => {
    state.hiddenIslands.clear();
    renderIslandList();
    updateSim(state.layoutRunning);
    fitView();
  });
  document.getElementById("isl-none").addEventListener("click", () => {
    state.hiddenIslands = new Set(state.islandOrder);
    deselect();
    renderIslandList();
    updateSim(state.layoutRunning);
    updateEmpty();
  });
  document.getElementById("fit").addEventListener("click", () => fitView());

  document.getElementById("layout-toggle").addEventListener("click", () => {
    setLayoutRunning(!state.layoutRunning);
  });
  document.getElementById("layout-toggle").textContent =
    state.layoutRunning ? "⏸ Pause" : "▶ Resume";

  const dark = document.getElementById("dark");
  dark.checked = state.dark;
  dark.addEventListener("change", (ev) => setDark(ev.target.checked));

  const search = document.getElementById("search");
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = search.value.trim();
      if (state.searchMode === "semantic") semanticSearch(state.search);
      else { computeMatches(); renderResults(); render(); }
    }, state.searchMode === "semantic" ? 450 : 200);
  });

  document.getElementById("mode-kw").addEventListener("click", () => setSearchMode("keyword"));
  document.getElementById("mode-sem").addEventListener("click", () => setSearchMode("semantic"));
  setSearchMode(state.searchMode, true);

  document.getElementById("titles").addEventListener("change", (ev) => setTitles(ev.target.checked));

  document.getElementById("sidebar-hide").addEventListener("click", () => setSidebar(false));
  document.getElementById("sidebar-show").addEventListener("click", () => setSidebar(true));

  document.getElementById("reset").addEventListener("click", resetLayout);
  document.getElementById("reset-f").addEventListener("click", resetLayout);

  for (const name of OPT_NAMES) {
    const cb = document.getElementById("opt-" + name);
    cb.checked = state.opts[name];
    cb.addEventListener("change", () => setOpt(name, cb.checked));
    const pill = document.getElementById("pill-" + name);
    if (pill) {
      pill.classList.toggle("active", state.opts[name]);
      pill.addEventListener("click", () => setOpt(name, !state.opts[name]));
    }
  }

  // replay controls: the sidebar and the floating bar share these handlers
  const onScrub = (ev) => onReplayScrub(Number(ev.target.value));
  for (const id of ["replay-slider", "bar-slider"]) {
    document.getElementById(id).addEventListener("input", onScrub);
  }
  for (const id of ["replay-play", "bar-play"]) {
    document.getElementById(id).addEventListener("click", onReplayPlayToggle);
  }
  for (const id of ["replay-live", "bar-live"]) {
    document.getElementById(id).addEventListener("click", onReplayGoLive);
  }

  // edge-types popup in the floating bar
  const typesPill = document.getElementById("pill-types");
  const typesBox = document.getElementById("bar-types");
  typesPill.addEventListener("click", () => {
    const show = typesBox.style.display === "none";
    typesBox.style.display = show ? "flex" : "none";
    typesPill.classList.toggle("active", show);
    if (show) renderEdgeTypeList();
  });

  // Floating quick-controls (visible only while the panel is hidden)
  document.getElementById("fit-f").addEventListener("click", () => fitView());
  document.getElementById("layout-f").addEventListener("click", () => setLayoutRunning(!state.layoutRunning));
  document.getElementById("titles-f").addEventListener("click", () => setTitles(!state.titlesOn));
  document.getElementById("dark-f").addEventListener("click", () => setDark(!state.dark));
  document.getElementById("bar-opts-toggle").addEventListener("click", () => setBarOpts(!state.barOptsOpen));
  document.getElementById("pill-collapse").addEventListener("click", collapseAll);

  const nodeList = document.getElementById("node-list");
  const nodesToggle = document.getElementById("nodes-toggle");
  nodesToggle.addEventListener("click", () => {
    const shown = nodeList.style.display !== "none";
    nodeList.style.display = shown ? "none" : "flex";
    nodesToggle.textContent = shown ? "Show" : "Hide";
  });
}

function setSearchMode(mode, initial = false) {
  if (!initial && state.searchMode === mode) return;
  state.searchMode = mode;
  localStorage.setItem("ltpm.viewer.searchmode", mode);
  document.getElementById("mode-kw").classList.toggle("active", mode === "keyword");
  document.getElementById("mode-sem").classList.toggle("active", mode === "semantic");
  document.getElementById("search").placeholder =
    mode === "semantic" ? "describe what you mean…" : "name, label, property…";
  if (initial) return;
  clearTimeout(searchTimer);
  state.search = document.getElementById("search").value.trim();
  if (!state.search) { matchSet = null; semanticResults = []; semanticError = ""; renderResults(); render(); return; }
  if (mode === "semantic") semanticSearch(state.search);
  else { computeMatches(); renderResults(); render(); }
}

async function semanticSearch(q) {
  const seq = ++semSeq;
  semanticError = "";
  semanticResults = [];
  semanticPending = Boolean(q);
  renderResults();
  if (!q) { matchSet = null; render(); return; }
  try {
    const res = await fetch("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ q }),
    });
    if (seq !== semSeq) return;
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (seq !== semSeq) return;
    semanticResults = data.results || [];
    semanticPending = false;
    matchSet = new Set(semanticResults.map((r) => r.id));
  } catch (err) {
    if (seq !== semSeq) return;
    semanticResults = [];
    semanticPending = false;
    matchSet = null;
    semanticError = "semantic search unavailable";
  }
  renderResults();
  render();
}

function computeMatches() {
  if (!state.search) { matchSet = null; return; }
  const q = state.search.toLowerCase();
  matchSet = new Set();
  for (const n of state.nodes.values()) {
    const parts = [n.name, n.label];
    for (const v of Object.values(n.properties)) {
      parts.push(typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));
    }
    if (parts.join(" ").toLowerCase().includes(q)) matchSet.add(n.id);
  }
}

function renderResults() {
  const box = document.getElementById("search-results");
  box.innerHTML = "";
  if (!state.search) return;
  if (state.searchMode === "semantic") {
    if (semanticPending) {
      box.append(el("div", { class: "result-row muted" }, "embedding…"));
      return;
    }
    for (const r of semanticResults) {
      const n = state.nodes.get(r.id);
      const text = n ? `${titleOf(n)} — ${n.label || "unlabeled"}` : `${r.name || r.id}`;
      const row = el("div", { class: "result-row" }, `${text} · ${(r.score * 100).toFixed(0)}%`);
      row.addEventListener("click", () => { if (state.nodes.has(r.id)) zoomToNode(r.id); });
      box.append(row);
    }
    if (!semanticResults.length) box.append(el("div", { class: "result-row muted" }, semanticError || "no matches"));
    return;
  }
  const matches = [...state.nodes.values()].filter((n) => matchSet && matchSet.has(n.id)).slice(0, 50);
  for (const n of matches) {
    const row = el("div", { class: "result-row" }, `${titleOf(n)} — ${n.label || "unlabeled"}`);
    row.addEventListener("click", () => zoomToNode(n.id));
    box.append(row);
  }
  if (!matches.length) box.append(el("div", { class: "result-row muted" }, "no matches"));
}

// ------------------------------------------------------------------ status

function setStatus(text) {
  document.getElementById("status").textContent = text;
}

function showReconnecting(show) {
  document.getElementById("reconnecting").style.display = show ? "block" : "none";
}

// ---- temporal replay (idea 2) ----
function syncReplaySliders(value) {
  for (const id of ["replay-slider", "bar-slider"]) {
    const s = document.getElementById(id);
    if (s) s.value = String(value);
  }
}

function updateReplayLabel() {
  const st = state.replay.states[state.replay.idx];
  document.getElementById("replay-label").textContent =
    state.replay.states.length
      ? `${state.replay.idx + 1}/${state.replay.states.length} \u00b7 ${(st?.t || "").slice(11, 19)}`
      : "no history yet";
}

function onReplayScrub(value) {
  state.replay.idx = value;
  state.replay.playing = false;
  document.getElementById("replay-play").textContent = "\u25b6";
  document.getElementById("bar-play").textContent = "\u25b6";
  syncReplaySliders(value);
  updateReplayLabel();
  showReplayState(value);
}

function onReplayPlayToggle() {
  state.replay.playing = !state.replay.playing;
  const label = state.replay.playing ? "\u23f8" : "\u25b6";
  document.getElementById("replay-play").textContent = label;
  document.getElementById("bar-play").textContent = label;
  if (state.replay.playing) playReplay();
}

function onReplayGoLive() {
  state.replay.playing = false;
  stopReplay();
}

async function refreshReplayMeta() {
  const body = await api("/api/history");
  state.replay.states = body.states;
  const max = String(Math.max(0, body.states.length - 1));
  for (const id of ["replay-slider", "bar-slider"]) {
    const s = document.getElementById(id);
    if (s) s.max = max;
  }
  if (state.replay.idx < 0 && body.states.length) state.replay.idx = body.states.length - 1;
  if (state.replay.idx > Number(max)) state.replay.idx = Number(max);
  syncReplaySliders(state.replay.idx);
  updateReplayLabel();
}

async function showReplayState(i) {
  if (i < 0) return;
  if (!state.replay.cache.has(i)) {
    const res = await fetch(`/api/history/state?i=${i}`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (!res.ok) return;
    state.replay.cache.set(i, await res.json());
  }
  applySnapshot(state.replay.cache.get(i));
}

function startReplay() {
  if (state.replay.on) return;
  state.replay.on = true;
  state.replay.idx = -1;
  document.getElementById("replay-controls").style.display = "flex";
  const bar = document.getElementById("bar-replay");
  if (bar) bar.style.display = "flex";
  const pill = document.getElementById("pill-replay");
  if (pill) pill.classList.add("active");
  const cb = document.getElementById("opt-replay");
  if (cb) cb.checked = true;
  refreshReplayMeta()
    .then(() => showReplayState(state.replay.idx))
    .catch(() => {});
}

function stopReplay() {
  state.replay.on = false;
  state.replay.playing = false;
  for (const id of ["replay-play", "bar-play"]) {
    const play = document.getElementById(id);
    if (play) play.textContent = "\u25b6";
  }
  const box = document.getElementById("replay-controls");
  if (box) box.style.display = "none";
  const bar = document.getElementById("bar-replay");
  if (bar) bar.style.display = "none";
  const cb = document.getElementById("opt-replay");
  if (cb) cb.checked = false;
  const pill = document.getElementById("pill-replay");
  if (pill) pill.classList.remove("active");
  // resume the live view immediately
  api("/api/graph").then(applySnapshot).catch(() => {});
}

function playReplay() {
  if (!state.replay.playing) return;
  const max = Number(document.getElementById("replay-slider").max);
  if (state.replay.idx >= max) state.replay.idx = -1;
  state.replay.idx += 1;
  if (state.replay.idx > max) state.replay.idx = max;
  syncReplaySliders(state.replay.idx);
  updateReplayLabel();
  showReplayState(state.replay.idx).then(() => {
    if (state.replay.playing) setTimeout(playReplay, 1000);
  });
}

// -------------------------------------------------------------------- poll

async function pollOnce() {
  try {
    // Send the etag we last saw — otherwise the server always answers
    // changed:true and we refetch the whole graph (and reheat the layout)
    // on every poll.
    const qs = state.lastEtag ? `?etag=${encodeURIComponent(state.lastEtag)}` : "";
    const res = await api(`/api/graph/changed${qs}`);
    state.lastEtag = res.etag;
    down = false;
    showReconnecting(false);
    if (state.replay.on) {
      // history keeps growing server-side; the view shows replayed states
      refreshReplayMeta().catch(() => {});
      setStatus("replaying");
      return;
    }
    if (res.changed) applySnapshot(await api("/api/graph"));
    setStatus("updated " + new Date().toLocaleTimeString());
  } catch (e) {
    if (e.message === "unauthorized") return;   // login card is up; stop polling
    down = true;
    showReconnecting(true);
  }
}

function startPolling() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    await pollOnce();
    if (state.token) startPolling();
  }, down ? POLL_DOWN_MS : POLL_MS);
}

// -------------------------------------------------------------------- canvas

function nodeAtPointer(ev) {
  const rect = canvas.getBoundingClientRect();
  const t = state.transform;
  const wx = (ev.clientX - rect.left - t.x) / t.k;
  const wy = (ev.clientY - rect.top - t.y) / t.k;
  let best = null, bestD = Infinity;
  for (const n of visibleNodes()) {
    const p = displayXY(n);
    const threshold = Math.max(10 / t.k, nodeRadius(n));
    const d = Math.hypot(p.x - wx, p.y - wy);
    if (d <= threshold && d < bestD) { best = n; bestD = d; }
  }
  return best;
}

function bindCanvas() {
  canvas.addEventListener("click", (ev) => {
    const best = nodeAtPointer(ev);
    if (best) {
      selectNode(best.id);
      if (state.opts.path) setPathEnd(best.id);
    } else {
      deselect();
      if (state.opts.path && state.pathEnds.length) clearPath();
    }
  });
  canvas.addEventListener("dblclick", (ev) => {
    if (!state.opts.focus) return;
    const hit = nodeAtPointer(ev);
    if (hit) focusOn(hit.id);
    else clearFocus();
  });
}

// --------------------------------------------------------------------- init

function init() {
  document.body.classList.toggle("dark", state.dark);
  document.body.classList.toggle("sidebar-collapsed", !state.sidebarOpen);
  setBarOpts(state.barOptsOpen);
  canvas = document.getElementById("graph");
  ctx = canvas.getContext("2d");
  bindZoom();
  bindCanvas();
  bindControls();
  bindLogin();
  window.addEventListener("resize", resizeCanvas);
  ensureAnimLoop();
  // The canvas CSS box changes whenever the detail panel opens/closes (flex
  // reflow). Without this, the backing store goes stale: the browser
  // stretches it, circle hit-tests drift, and clicks "miss" nodes (panel
  // hides instead of switching). ResizeObserver covers panel toggles and
  // window resize alike.
  new ResizeObserver(() => resizeCanvas()).observe(document.querySelector(".canvas-wrap"));
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (state.focusId) clearFocus();
    else if (state.pathEnds.length) clearPath();
  });
  // minimap navigation (idea 7)
  const mc = document.getElementById("minimap");
  const miniToWorld = (ev) => {
    if (!miniView) return null;
    const rect = mc.getBoundingClientRect();
    return {
      x: (ev.clientX - rect.left - mc.width / 2) / miniView.k + miniView.cx,
      y: (ev.clientY - rect.top - mc.height / 2) / miniView.k + miniView.cy,
    };
  };
  let miniDrag = false;
  mc.addEventListener("pointerdown", (ev) => {
    miniDrag = true;
    const w = miniToWorld(ev);
    if (w) centerOnWorld(w.x, w.y);
  });
  mc.addEventListener("pointermove", (ev) => {
    if (!miniDrag) return;
    const w = miniToWorld(ev);
    if (w) centerOnWorld(w.x, w.y);
  });
  window.addEventListener("pointerup", () => { miniDrag = false; });
  if (state.token) {
    api("/api/graph")
      .then(enterApp)
      .catch((e) => failLogin(e.message === "unauthorized" ? "invalid token" : "could not reach the server"));
  } else {
    document.getElementById("login").style.display = "flex";
  }
}

init();
