"""FastAPI app for the LTPM graph viewer (read-only).

/api/* routes are bearer-authenticated against the SAME token store as the
MCP server (ltm.token_owner — fail-closed 401, no DB access before auth).
The SPA under viewer/static is served statically; the token lives in the
browser's localStorage, never in URLs.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import Depends, FastAPI, Header, Query
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

import servers.long_term_memory as ltm

from viewer import snapshot as snap

STATIC_DIR = Path(__file__).parent / "static"


class _Unauthorized(Exception):
    pass


def create_app() -> FastAPI:
    app = FastAPI(title="LTPM Memory Graph Viewer")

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
            current = snap.etag_for(tenant_id)
        except snap.StorageError:
            return JSONResponse(status_code=503, content={"error": "storage unavailable"})
        return {"changed": etag != current, "etag": current}

    # Registered last so /api/* routes win; html=True serves index.html at /.
    app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
    return app
