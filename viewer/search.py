"""Semantic search for the graph viewer: embeddings -> Chroma store.

The embedding backend is pluggable and configured entirely through the
environment (nothing provider-specific is baked in):

  LTPM_EMBED_PROVIDER  "ollama" (default, native /api/embed) or "openai"
                        (any OpenAI-compatible embeddings API)
  LTPM_EMBED_URL        server base URL (required)
  LTPM_EMBED_MODEL      embedding model name (required)
  LTPM_EMBED_API_KEY    optional bearer token (openai provider)

Set them in the environment (systemd unit, shell) or in a gitignored .env
at the repo root (loaded automatically via python-dotenv).

The index is a derived artifact: the graph DB stays the source of truth for
node text. Vectors are L2-normalized on write; chromadb 1.5.x returns
squared-L2 distances for unit vectors, so cosine similarity = 1 - d/2
(clamped). The embedding model is recorded in a sidecar marker file inside
the Chroma dir; if the configured model changes, the collection is dropped
(vectors from different models are not comparable).

Chroma collection names must be 3-512 chars of [a-zA-Z0-9._-] starting and
ending alphanumeric, so tenant names are sanitized (collection_name()).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
from collections import OrderedDict
from pathlib import Path

os.environ.setdefault("ANONYMIZED_TELEMETRY", "False")

import chromadb
import requests

try:  # local, gitignored .env at the repo root — real env vars still win
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent.parent / ".env")
except ImportError:
    pass

DEFAULT_CHROMA_DIR = "/data/text/chroma/ltpm_memory"
TOP_K = 10
QUERY_CACHE_SIZE = 64
EMBED_BATCH = 64


class EmbedUnavailable(Exception):
    """The embedding backend is unconfigured, unreachable, or misbehaving."""


def configured_model() -> str:
    return os.environ.get("LTPM_EMBED_MODEL", "").strip()


def collection_name(tenant: str) -> str:
    """Chroma-valid collection name for a tenant (see module docstring)."""
    safe = re.sub(r"[^a-zA-Z0-9._-]", "-", tenant).strip("-._") or "default"
    return f"ltpm-{safe}"


def node_document(node: dict) -> str:
    """Deterministic embed-text for one node: name + label + sorted properties."""
    parts = []
    name = node.get("name")
    if isinstance(name, str) and name:
        parts.append(name)
    label = node.get("label")
    if label:
        parts.append(str(label))
    props = node.get("properties") or {}
    for key in sorted(props):
        value = props[key]
        text = value if isinstance(value, str) else json.dumps(value, sort_keys=True, default=str)
        parts.append(f"{key}: {text}")
    return "\n".join(parts)


def content_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def l2_normalize(vec: list[float]) -> list[float]:
    total = math.sqrt(sum(x * x for x in vec))
    if total == 0:
        return list(vec)
    return [x / total for x in vec]


def cosine_from_l2(distance: float) -> float:
    """Chroma 1.5.x returns squared-L2 distances for unit vectors: d = 2-2cos."""
    return max(-1.0, min(1.0, 1.0 - distance / 2.0))


def _post_json(url: str, payload: dict, headers: dict, timeout: float) -> dict:
    try:
        resp = requests.post(url, json=payload, headers=headers, timeout=timeout)
        resp.raise_for_status()
        return resp.json()
    except (requests.RequestException, ValueError) as exc:
        raise EmbedUnavailable(str(exc)) from exc


def _embed_batched(texts: list[str], post) -> list[list[float]]:
    """post(chunk) -> raw vectors; shared batching, length check, normalization."""
    out: list[list[float]] = []
    for i in range(0, len(texts), EMBED_BATCH):
        chunk = texts[i:i + EMBED_BATCH]
        vectors = post(chunk)
        if len(vectors) != len(chunk):
            raise EmbedUnavailable("embedding backend returned the wrong number of vectors")
        out.extend(l2_normalize(vec) for vec in vectors)
    return out


class OllamaEmbedder:
    """Ollama-native embeddings: POST {url}/api/embed."""

    def __init__(self, model: str | None = None, url: str | None = None,
                 timeout: float = 120.0):
        self.model = (model if model is not None else os.environ.get("LTPM_EMBED_MODEL", "")).strip()
        self.url = (url if url is not None else os.environ.get("LTPM_EMBED_URL", "")).strip().rstrip("/")
        self.timeout = timeout

    def embed(self, texts: list[str]) -> list[list[float]]:
        if not self.url or not self.model:
            raise EmbedUnavailable(
                "set LTPM_EMBED_URL and LTPM_EMBED_MODEL (see docs/VIEWER.md)")
        return _embed_batched(
            texts,
            lambda chunk: _post_json(
                f"{self.url}/api/embed", {"model": self.model, "input": chunk}, {}, self.timeout,
            )["embeddings"],
        )


class OpenAIEmbedder:
    """OpenAI-compatible embeddings: POST {url}/embeddings (Bearer optional).

    LTPM_EMBED_URL is the API root including the version prefix the provider
    expects (e.g. https://api.openai.com/v1, http://localhost:1234/v1 for
    LM Studio, or Ollama's OpenAI-compatible endpoint). Works with any
    OpenAI-compatible server or hosted API.
    """

    def __init__(self, model: str | None = None, url: str | None = None,
                 api_key: str | None = None, timeout: float = 120.0):
        self.model = (model if model is not None else os.environ.get("LTPM_EMBED_MODEL", "")).strip()
        self.url = (url if url is not None else os.environ.get("LTPM_EMBED_URL", "")).strip().rstrip("/")
        self.api_key = (api_key if api_key is not None else os.environ.get("LTPM_EMBED_API_KEY", "")).strip()
        self.timeout = timeout

    def embed(self, texts: list[str]) -> list[list[float]]:
        if not self.url or not self.model:
            raise EmbedUnavailable(
                "set LTPM_EMBED_URL and LTPM_EMBED_MODEL (see docs/VIEWER.md)")
        headers = {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}
        return _embed_batched(
            texts,
            lambda chunk: [item["embedding"] for item in _post_json(
                f"{self.url}/embeddings", {"model": self.model, "input": chunk}, headers, self.timeout,
            )["data"]],
        )


def make_embedder(provider: str | None = None, model: str | None = None,
                  url: str | None = None, api_key: str | None = None):
    """Build the embedder selected by LTPM_EMBED_PROVIDER ("ollama"|"openai")."""
    provider = (provider or os.environ.get("LTPM_EMBED_PROVIDER") or "ollama").strip().lower()
    if provider == "ollama":
        return OllamaEmbedder(model=model, url=url)
    if provider in ("openai", "openai-compatible"):
        return OpenAIEmbedder(model=model, url=url, api_key=api_key)
    raise EmbedUnavailable(f"unknown LTPM_EMBED_PROVIDER {provider!r} (use 'ollama' or 'openai')")


class SearchIndex:
    """Per-tenant semantic index: Chroma persistence + content-hash diff sync."""

    def __init__(self, tenant: str, embedder=None, chroma_dir: str | None = None,
                 model: str | None = None):
        self.tenant = tenant
        self.model = model or configured_model()
        self.embedder = embedder if embedder is not None else make_embedder(model=self.model or None)
        self.chroma_dir = chroma_dir or os.environ.get("LTPM_CHROMA_DIR", DEFAULT_CHROMA_DIR)
        os.makedirs(self.chroma_dir, exist_ok=True)
        self._check_model_marker()
        self._client = chromadb.PersistentClient(path=self.chroma_dir)
        self._collection = self._client.get_or_create_collection(collection_name(tenant))
        self._qcache: OrderedDict[str, list[float]] = OrderedDict()
        self._synced_etag: str | None = None

    def _check_model_marker(self) -> None:
        marker = os.path.join(self.chroma_dir, f"model-{collection_name(self.tenant)}.txt")
        try:
            with open(marker) as fh:
                previous = fh.read().strip()
        except OSError:
            previous = None
        if previous and previous != self.model:
            # Stored vectors came from a different model: drop and rebuild.
            client = chromadb.PersistentClient(path=self.chroma_dir)
            try:
                client.delete_collection(collection_name(self.tenant))
            except Exception:  # noqa: BLE001 — may not exist; best effort
                pass
        with open(marker, "w") as fh:
            fh.write(self.model + "\n")

    def _stored_hashes(self) -> dict[str, str]:
        """node_id -> content hash currently in the index (Chroma metadata)."""
        got = self._collection.get(include=["metadatas"])
        return {
            node_id: (meta or {}).get("hash", "")
            for node_id, meta in zip(got.get("ids") or [], got.get("metadatas") or [])
        }

    def sync(self, nodes: list[dict]) -> None:
        """Diff the graph against the index; embed+upsert new/changed, delete gone."""
        docs = {node["id"]: node_document(node) for node in nodes}
        hashes = {node_id: content_hash(text) for node_id, text in docs.items()}
        have = self._stored_hashes()
        to_add = sorted(node_id for node_id, h in hashes.items() if have.get(node_id) != h)
        to_del = sorted(node_id for node_id in have if node_id not in hashes)
        if to_add:
            vectors = self.embedder.embed([docs[node_id] for node_id in to_add])
            self._collection.upsert(
                ids=to_add,
                embeddings=vectors,
                metadatas=[{"hash": hashes[node_id]} for node_id in to_add],
            )
        if to_del:
            self._collection.delete(ids=to_del)

    def ensure_synced(self, nodes: list[dict], etag: str) -> None:
        if etag != self._synced_etag:
            self.sync(nodes)
            self._synced_etag = etag

    def _query_vector(self, query: str) -> list[float]:
        if query in self._qcache:
            self._qcache.move_to_end(query)
            return self._qcache[query]
        vector = self.embedder.embed([query])[0]
        self._qcache[query] = vector
        while len(self._qcache) > QUERY_CACHE_SIZE:
            self._qcache.popitem(last=False)
        return vector

    def search(self, query: str, k: int = TOP_K) -> list[dict]:
        """Top-k hits as [{"id": str, "score": float}], best first."""
        query = query.strip()
        if not query or self._collection.count() == 0:
            return []
        vector = self._query_vector(query)
        res = self._collection.query(query_embeddings=[vector], n_results=k)
        return [
            {"id": node_id, "score": cosine_from_l2(distance)}
            for node_id, distance in zip(res["ids"][0], res["distances"][0])
        ]
