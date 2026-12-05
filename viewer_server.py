"""Entrypoint for the LTPM graph viewer (read-only browser UI).

Run (from the repo root, venv with requirements.txt activated):
    python viewer_server.py                     # 0.0.0.0:9294
    HOST=127.0.0.1 PORT=9295 python viewer_server.py
"""

import os

import uvicorn

from viewer.app import create_app

app = create_app()


if __name__ == "__main__":
    uvicorn.run(
        "viewer_server:app",
        host=os.environ.get("HOST", "0.0.0.0"),
        port=int(os.environ.get("PORT", 9294)),
    )
