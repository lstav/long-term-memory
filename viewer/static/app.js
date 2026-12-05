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
  transform: d3.zoomIdentity,
  dark: (localStorage.getItem("ltpm.viewer.dark") ??
         (window.matchMedia("(prefers-color-scheme: dark)").matches ? "1" : "0")) === "1",
  layoutRunning: localStorage.getItem("ltpm.viewer.layout") !== "0",
  lastEtag: null,
  hiddenNodes: new Set(),
  sidebarOpen: localStorage.getItem("ltpm.viewer.sidebar") === "1",
  depthOf: new Map(),   // node id -> BFS depth from its island's hub
  anchors: new Map(),   // island id -> {x, y}
};

let matchSet = null;     // Set of matching node ids; null = no active search
let sim = null;
let zoomBehavior = null;
let canvas = null, ctx = null, width = 0, height = 0, dpr = 1;
let tickCap = 0, tickCount = 0;
let searchTimer = null, pollTimer = null, booted = false, down = false;
let rotPhase = 0, rotLast = 0, rotRAF = null;

// Each island spins slowly around its own axis (its anchor): adjacent
// islands counter-rotate (gear-like). Pure display transform — simulation
// coordinates stay unrotated, so hit-tests/zoom/fit apply displayXY().
function islandDir(islandId) {
  const i = state.islandIdx.get(islandId) ?? 0;
  return i % 2 === 0 ? 1 : -1;
}

function displayXY(n) {
  const th = rotPhase * islandDir(n.island);
  if (th === 0) return { x: n.x, y: n.y };
  const dx = n.x - n.anchorX, dy = n.y - n.anchorY;
  const cos = Math.cos(th), sin = Math.sin(th);
  return { x: n.anchorX + dx * cos - dy * sin, y: n.anchorY + dx * sin + dy * cos };
}

function rotationFrame(now) {
  rotRAF = null;
  if (!state.layoutRunning) return;
  if (rotLast) rotPhase += ROTATION_SPEED * Math.min(0.1, (now - rotLast) / 1000);
  rotLast = now;
  render();
  rotRAF = requestAnimationFrame(rotationFrame);
}

function startRotationLoop() {
  if (rotRAF === null && state.layoutRunning) {
    rotLast = 0;
    rotRAF = requestAnimationFrame(rotationFrame);
  }
}

function stopRotationLoop() {
  if (rotRAF !== null) cancelAnimationFrame(rotRAF);
  rotRAF = null;
  rotLast = 0;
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
  return !state.hiddenIslands.has(n.island) && !state.hiddenNodes.has(n.id);
}

function visibleNodes() {
  return [...state.nodes.values()].filter(nodeShown);
}

function visibleEdges() {
  return state.edges.filter((e) => {
    const s = state.nodes.get(e.source), t = state.nodes.get(e.target);
    return s && t && nodeShown(s) && nodeShown(t);
  });
}

// --------------------------------------------------------------------- api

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
      const target = (state.depthOf.get(n.id) ?? 0) * RING_GAP;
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
  if (state.selectedId && !state.nodes.has(state.selectedId)) {
    state.selectedId = null;
    hideDetail();
  }
  renderIslandList();
  renderNodeList();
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
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(t.k * dpr, 0, 0, t.k * dpr, t.x * dpr, t.y * dpr);

  for (const e of visibleEdges()) {
    const a = state.nodes.get(e.source), b = state.nodes.get(e.target);
    if (!a || !b) continue;
    const pa = displayXY(a), pb = displayXY(b);
    const dx = pb.x - pa.x, dy = pb.y - pa.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    const x2 = pb.x - ux * NODE_R, y2 = pb.y - uy * NODE_R;
    const dim = matchSet && !(matchSet.has(a.id) && matchSet.has(b.id));
    ctx.globalAlpha = dim ? 0.25 : 1;
    ctx.strokeStyle = pal.edge;
    ctx.lineWidth = 1.5 / t.k;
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
    const dim = matchSet && !matchSet.has(n.id);
    ctx.globalAlpha = dim ? 0.25 : 1;
    ctx.beginPath();
    ctx.arc(p.x, p.y, NODE_R, 0, Math.PI * 2);
    ctx.fillStyle = colorFor(n.island);
    ctx.fill();
    ctx.lineWidth = 1.5 / t.k;
    ctx.strokeStyle = pal.nodeStroke;
    ctx.stroke();
    if (n.id === state.selectedId) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, NODE_R + 4, 0, Math.PI * 2);
      ctx.lineWidth = 2 / t.k;
      ctx.strokeStyle = pal.selection;
      ctx.stroke();
    }
    if (state.titlesOn && t.k >= TITLES_MIN_ZOOM) {
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = pal.title;
      ctx.fillText(titleOf(n), p.x, p.y + NODE_R + 4);
    }
  }
  ctx.globalAlpha = 1;
}

// -------------------------------------------------------------------- zoom

function bindZoom() {
  zoomBehavior = d3.zoom()
    .scaleExtent([0.1, 8])
    .on("zoom", (ev) => { state.transform = ev.transform; render(); });
  d3.select(canvas).call(zoomBehavior);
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

function zoomToNode(id) {
  const n = state.nodes.get(id);
  if (!n) return;
  const p = displayXY(n);
  const k = 1.4;
  d3.select(canvas).transition().duration(300)
    .call(zoomBehavior.transform,
          d3.zoomIdentity.translate(width / 2 - k * p.x, height / 2 - k * p.y).scale(k));
  selectNode(id);
}

// --------------------------------------------------------------- selection

function selectNode(id) {
  state.selectedId = id;
  renderDetail();
  render();
}

function deselect() {
  if (state.selectedId === null) return;
  state.selectedId = null;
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
    list.append(row);
  });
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
    startRotationLoop();
  } else {
    if (sim) sim.stop();
    stopRotationLoop();
    render();
  }
}

function setTitles(on) {
  state.titlesOn = on;
  document.getElementById("titles").checked = on;
  render();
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
      computeMatches();
      renderResults();
      render();
    }, 200);
  });

  document.getElementById("titles").addEventListener("change", (ev) => setTitles(ev.target.checked));

  document.getElementById("sidebar-hide").addEventListener("click", () => setSidebar(false));
  document.getElementById("sidebar-show").addEventListener("click", () => setSidebar(true));

  document.getElementById("reset").addEventListener("click", resetLayout);
  document.getElementById("reset-f").addEventListener("click", resetLayout);

  // Floating quick-controls (visible only while the panel is hidden)
  document.getElementById("fit-f").addEventListener("click", () => fitView());
  document.getElementById("layout-f").addEventListener("click", () => setLayoutRunning(!state.layoutRunning));
  document.getElementById("titles-f").addEventListener("click", () => setTitles(!state.titlesOn));
  document.getElementById("dark-f").addEventListener("click", () => setDark(!state.dark));

  const nodeList = document.getElementById("node-list");
  const nodesToggle = document.getElementById("nodes-toggle");
  nodesToggle.addEventListener("click", () => {
    const shown = nodeList.style.display !== "none";
    nodeList.style.display = shown ? "none" : "flex";
    nodesToggle.textContent = shown ? "Show" : "Hide";
  });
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

function bindCanvas() {
  canvas.addEventListener("click", (ev) => {
    const rect = canvas.getBoundingClientRect();
    const t = state.transform;
    const wx = (ev.clientX - rect.left - t.x) / t.k;
    const wy = (ev.clientY - rect.top - t.y) / t.k;
    const threshold = Math.max(10 / t.k, NODE_R);
    let best = null, bestD = Infinity;
    for (const n of visibleNodes()) {
      const p = displayXY(n);
      const d = Math.hypot(p.x - wx, p.y - wy);
      if (d <= threshold && d < bestD) { best = n; bestD = d; }
    }
    if (best) selectNode(best.id);
    else deselect();
  });
}

// --------------------------------------------------------------------- init

function init() {
  document.body.classList.toggle("dark", state.dark);
  document.body.classList.toggle("sidebar-collapsed", !state.sidebarOpen);
  canvas = document.getElementById("graph");
  ctx = canvas.getContext("2d");
  bindZoom();
  bindCanvas();
  bindControls();
  bindLogin();
  window.addEventListener("resize", resizeCanvas);
  if (state.layoutRunning) startRotationLoop();
  // The canvas CSS box changes whenever the detail panel opens/closes (flex
  // reflow). Without this, the backing store goes stale: the browser
  // stretches it, circle hit-tests drift, and clicks "miss" nodes (panel
  // hides instead of switching). ResizeObserver covers panel toggles and
  // window resize alike.
  new ResizeObserver(() => resizeCanvas()).observe(document.querySelector(".canvas-wrap"));
  if (state.token) {
    api("/api/graph")
      .then(enterApp)
      .catch((e) => failLogin(e.message === "unauthorized" ? "invalid token" : "could not reach the server"));
  } else {
    document.getElementById("login").style.display = "flex";
  }
}

init();
