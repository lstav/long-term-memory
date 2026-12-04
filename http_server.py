"""Standalone HTTP host for the LTPM memory MCP (remote mode).

Serves the memory server at /memory/mcp with bearer-token auth:
every request must send  Authorization: Bearer <token>  (missing/unknown
token -> HTTP 401, fail-closed, before any MCP processing).

Run (from the repo root):
    python http_server.py                      # 0.0.0.0:9293
    HOST=127.0.0.1 PORT=9301 python http_server.py

Or mount memory_http_server in your own ASGI/FastAPI app instead — see
docs/REMOTE-MEMORY.md.
"""

import os

import uvicorn
from contextlib import asynccontextmanager

from fastapi import FastAPI
from starlette.middleware import Middleware

from servers.long_term_memory import LTPMTenantGate, memory_http_server


memory_app = memory_http_server.http_app(middleware=[Middleware(LTPMTenantGate)])


@asynccontextmanager
async def lifespan(app):
    async with memory_app.lifespan(app):
        yield


app = FastAPI(title="LTPM Remote Memory", lifespan=lifespan)

app.mount("/memory", memory_app)


if __name__ == "__main__":
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", 9293))
    uvicorn.run("http_server:app", host=host, port=port)
