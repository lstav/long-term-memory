"""HTTP tests for the viewer service — runs a live viewer_server.py subprocess
(uses `requests`; the venv has no httpx, so no starlette TestClient).

Self-cleaning: temp token store, test tenant nodes deleted after each test.
"""

import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest
import requests

import servers.long_term_memory as ltm
import viewer.search as vsearch  # noqa: F401 — importing loads the repo .env (dotenv)

REPO_ROOT = Path(__file__).resolve().parent.parent
TENANT = "test_viewer"
TOKEN = "viewer_api_test_token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture()
def api(tmp_path):
    store = tmp_path / "tokens.json"
    store.write_text(json.dumps({TOKEN: TENANT}))
    port = _free_port()
    env = dict(os.environ)
    env["LTPM_TOKENS_FILE"] = str(store)
    env["HOST"] = "127.0.0.1"
    env["PORT"] = str(port)
    env["LTPM_CHROMA_DIR"] = str(tmp_path / "chroma")
    proc = subprocess.Popen(
        [sys.executable, "viewer_server.py"],
        cwd=REPO_ROOT,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    base = f"http://127.0.0.1:{port}"
    deadline = time.time() + 30
    up = False
    while time.time() < deadline:
        if proc.poll() is not None:
            raise AssertionError("viewer_server.py exited before serving")
        try:
            requests.get(base + "/api/graph/changed", headers=AUTH, timeout=1)
            up = True
            break
        except requests.RequestException:
            time.sleep(0.2)
    assert up, "viewer_server.py did not come up"
    yield base
    proc.terminate()
    proc.wait(timeout=10)


@pytest.fixture(autouse=True)
def _clean_tenant():
    yield
    for node in ltm.query_nodes(TENANT):
        ltm.delete_node(TENANT, node["id"])


def test_401_without_token(api):
    r = requests.get(api + "/api/graph")
    assert r.status_code == 401
    assert r.json() == {"error": "unauthorized"}


def test_401_bogus_token(api):
    r = requests.get(api + "/api/graph", headers={"Authorization": "Bearer nope"})
    assert r.status_code == 401
    assert r.json() == {"error": "unauthorized"}


def test_snapshot_shape_and_owner_id_stripped(api):
    nid = ltm.create_node(TENANT, "Widget", {"name": "gadget", "secret": 1})
    body = requests.get(api + "/api/graph", headers=AUTH).json()
    assert set(body) == {"tenant", "generated_at", "nodes", "edges", "islands"}
    assert body["tenant"] == TENANT
    node = next(n for n in body["nodes"] if n["id"] == nid)
    assert node["label"] == "Widget"
    assert node["name"] == "gadget"
    assert node["properties"]["secret"] == 1
    assert "owner_id" not in node["properties"]
    assert node["island"] in {i["id"] for i in body["islands"]}


def test_etag_stable_then_changes_on_write(api):
    r1 = requests.get(api + "/api/graph/changed", headers=AUTH).json()
    assert set(r1) == {"changed", "etag"}
    assert r1["changed"] is True  # first poll: no prior etag

    r2 = requests.get(api + "/api/graph/changed", params={"etag": r1["etag"]}, headers=AUTH).json()
    assert r2["changed"] is False

    ltm.create_node(TENANT, "Widget", {"name": "trigger"})
    r3 = requests.get(api + "/api/graph/changed", params={"etag": r1["etag"]}, headers=AUTH).json()
    assert r3["changed"] is True


def test_property_only_edit_flips_etag(api):
    nid = ltm.create_node(TENANT, "Widget", {"name": "prop-edit", "v": 1})
    base_etag = requests.get(api + "/api/graph/changed", headers=AUTH).json()["etag"]
    same = requests.get(api + "/api/graph/changed", params={"etag": base_etag}, headers=AUTH).json()
    assert same["changed"] is False
    ltm.update_node(TENANT, nid, {"v": 2})
    flipped = requests.get(api + "/api/graph/changed", params={"etag": base_etag}, headers=AUTH).json()
    assert flipped["changed"] is True


def test_edge_and_island_naming(api):
    a = ltm.create_node(TENANT, "Widget", {"name": "a"})
    b = ltm.create_node(TENANT, "Gadget", {"name": "b"})
    ltm.create_edge(TENANT, a, b, "USES")
    body = requests.get(api + "/api/graph", headers=AUTH).json()
    edge = next(e for e in body["edges"] if e["source"] == a and e["target"] == b)
    assert edge["type"] == "USES"
    assert "owner_id" not in edge["properties"]
    isl2 = next(i for i in body["islands"] if i["size"] == 2)
    assert isl2["name"] == "Gadget"  # label tie -> alphabetical


def test_island_name_property_names_the_island(api):
    a = ltm.create_node(TENANT, "Widget", {"name": "a"})
    b = ltm.create_node(TENANT, "Gadget", {"name": "b"})
    ltm.create_edge(TENANT, a, b, "USES")
    ltm.update_node(TENANT, a, {"island_name": "The test stack"})
    body = requests.get(api + "/api/graph", headers=AUTH).json()
    isl = next(i for i in body["islands"] if i["size"] == 2)
    assert isl["name"] == "The test stack"


def _embedder_configured() -> bool:
    # importing viewer.search loads the repo .env (gitignored) via python-dotenv
    return bool(os.environ.get("LTPM_EMBED_URL", "").strip()) and bool(
        os.environ.get("LTPM_EMBED_MODEL", "").strip())


requires_embedder = pytest.mark.skipif(
    not _embedder_configured(), reason="embedding backend not configured")


def test_search_requires_auth(api):
    r = requests.post(api + "/api/search", json={"q": "anything"})
    assert r.status_code == 401
    assert r.json() == {"error": "unauthorized"}


def test_search_empty_query(api):
    r = requests.post(api + "/api/search", json={"q": "   "}, headers=AUTH)
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"results", "count", "model"}
    assert body["results"] == [] and body["count"] == 0


@requires_embedder
def test_search_semantic_roundtrip(api):
    a = ltm.create_node(TENANT, "Device", {"name": "DGX Spark", "facts": "GB10 Grace Blackwell superchip"})
    ltm.create_node(TENANT, "Recipe", {"name": "Banana bread", "steps": "mix, bake, serve"})
    r = requests.post(api + "/api/search", json={"q": "superchip hardware machine"}, headers=AUTH)
    assert r.status_code == 200
    body = r.json()
    assert body["count"] > 0
    top = body["results"][0]
    assert top["id"] == a
    assert 0.0 <= top["score"] <= 1.0
    assert set(top) == {"id", "score", "name", "label"}


def test_index_html_served(api):
    r = requests.get(api + "/")
    assert r.status_code == 200
    assert "text/html" in r.headers["content-type"]
    assert "login" in r.text.lower()


def test_history_requires_auth(api):
    assert requests.get(api + "/api/history").status_code == 401
    assert requests.get(api + "/api/history/state?i=0").status_code == 401


def test_history_records_changes_and_serves_states(api):
    # first poll records the initial (empty) state
    r0 = requests.get(api + "/api/graph/changed", headers=AUTH).json()
    assert r0["changed"] is True
    ltm.create_node(TENANT, "Widget", {"name": "h1"})
    r1 = requests.get(api + "/api/graph/changed", params={"etag": r0["etag"]}, headers=AUTH).json()
    assert r1["changed"] is True
    meta = requests.get(api + "/api/history", headers=AUTH).json()["states"]
    assert len(meta) >= 2
    assert meta[-1]["nodes"] == meta[-2]["nodes"] + 1
    i = meta[-1]["i"]
    body = requests.get(api + "/api/history/state", params={"i": i}, headers=AUTH).json()
    assert set(body) == {"tenant", "generated_at", "nodes", "edges", "islands"}
    assert len(body["nodes"]) == meta[-1]["nodes"]
    # a no-change poll adds nothing
    n_before = len(requests.get(api + "/api/history", headers=AUTH).json()["states"])
    requests.get(api + "/api/graph/changed", params={"etag": r1["etag"]}, headers=AUTH)
    n_after = len(requests.get(api + "/api/history", headers=AUTH).json()["states"])
    assert n_after == n_before
    # out-of-range index is a 404
    assert requests.get(api + "/api/history/state", params={"i": 99999}, headers=AUTH).status_code == 404
