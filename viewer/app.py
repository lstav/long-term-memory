"""FastAPI app for the LTPM graph viewer (read-only).

/api/* routes are bearer-authenticated against the SAME token store as the
MCP server (ltm.token_owner — fail-closed 401, no DB access before auth).
The SPA under viewer/static is served statically; the token lives in the
browser's localStorage, never in URLs.
"""

from __future__ import annotations

import os
import threading
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

from fastapi import Depends, FastAPI, Header, Query
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

import servers.long_term_memory as ltm

from viewer import search as vsearch
from viewer import snapshot as snap

STATIC_DIR = Path(__file__).parent / "static"

# Temporal replay: bounded per-tenant ring buffer of recent graph states.
# In-memory only — history accumulates from server start; override the bound
# with LTPM_VIEWER_HISTORY (default 500).
HISTORY_MAX = int(os.environ.get("LTPM_VIEWER_HISTORY", "500"))
_history: dict[str, deque] = {}
_last_etag: dict[str, str] = {}

# Semantic search: one SearchIndex per tenant, built lazily behind a lock.
_indexes: dict[str, vsearch.SearchIndex] = {}
_indexes_lock = threading.Lock()


def _index_for(tenant_id: str) -> vsearch.SearchIndex:
    with _indexes_lock:
        if tenant_id not in _indexes:
            _indexes[tenant_id] = vsearch.SearchIndex(tenant_id)
        return _indexes[tenant_id]


def _warmup_embedder() -> None:
    """Best-effort: pay the embedding cold-load cost once, off the request path."""
    try:
        vsearch.make_embedder().embed(["warmup"])
    except Exception:  # noqa: BLE001 — warmup is best-effort
        pass


class _Unauthorized(Exception):
    pass


def create_app() -> FastAPI:
    app = FastAPI(title="LTPM Memory Graph Viewer")
    threading.Thread(target=_warmup_embedder, daemon=True).start()

    @app.middleware("http")
    async def no_cache(request, call_next):
        # Force revalidation (ETag/Last-Modified -> 304) so browsers never
        # serve a stale app.js/style.css during development.
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-cache"
        return response

    @app.exception_handler(_Unauthorized)
    async def _unauthorized_handler(request, exc):  # noqa: ARG001
        return JSONResponse(status_code=401, content={"error": "unauthorized"})

    def tenant(authorization: str | None = Header(default=None)) -> str:
        try:
            return ltm.token_owner(ltm.bearer_token(authorization))
        except ltm.LTPMAuthError as exc:
            raise _Unauthorized() from exc

    @app.get("/api/graph")
    def get_graph(tenant_id: str = Depends(tenant)):
        try:
            return snap.build_snapshot(tenant_id)
        except snap.StorageError:
            return JSONResponse(status_code=503, content={"error": "storage unavailable"})

    @app.get("/api/graph/changed")
    def get_changed(
        etag: str | None = Query(default=None),
        tenant_id: str = Depends(tenant),
    ):
        try:
            nodes, edges = snap.fetch_graph(tenant_id)
            current = snap.compute_etag(nodes, edges)
        except snap.StorageError:
            return JSONResponse(status_code=503, content={"error": "storage unavailable"})
        if _last_etag.get(tenant_id) != current:
            _last_etag[tenant_id] = current
            h = _history.setdefault(tenant_id, deque(maxlen=HISTORY_MAX))
            h.append({
                "t": datetime.now(timezone.utc).isoformat(),
                "snap": snap.build_snapshot(tenant_id, nodes, edges),
            })
        return {"changed": etag != current, "etag": current}

    @app.get("/api/history")
    def get_history(tenant_id: str = Depends(tenant)):
        h = _history.get(tenant_id)
        states = [] if h is None else [
            {"i": i, "t": entry["t"], "nodes": len(entry["snap"]["nodes"]),
             "edges": len(entry["snap"]["edges"])}
            for i, entry in enumerate(h)
        ]
        return {"states": states}

    @app.get("/api/history/state")
    def get_history_state(i: int = Query(...), tenant_id: str = Depends(tenant)):
        h = _history.get(tenant_id)
        if h is None or i < 0 or i >= len(h):
            return JSONResponse(status_code=404, content={"error": "no such history state"})
        return h[i]["snap"]

    @app.post("/api/search")
    def post_search(body: dict | None = None, tenant_id: str = Depends(tenant)):
        query = str((body or {}).get("q") or "").strip()
        model = vsearch.configured_model()
        if not query:
            return {"results": [], "count": 0, "model": model}
        try:
            nodes, edges = snap.fetch_graph(tenant_id)
            etag = snap.compute_etag(nodes, edges)
            index = _index_for(tenant_id)
            index.ensure_synced(nodes, etag)
            hits = index.search(query)
        except (snap.StorageError, vsearch.EmbedUnavailable):
            return JSONResponse(status_code=503, content={"error": "semantic search unavailable"})
        by_id = {node["id"]: node for node in nodes}
        results = [
            {
                "id": hit["id"],
                "score": round(hit["score"], 4),
                "name": by_id.get(hit["id"], {}).get("name"),
                "label": by_id.get(hit["id"], {}).get("label"),
            }
            for hit in hits
        ]
        return {"results": results, "count": len(results), "model": model}

    # Registered last so /api/* routes win; html=True serves index.html at /.
    app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
    return app
