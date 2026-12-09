"""Unit tests for viewer.search — stub embedder (no network), real Chroma in tmp dirs."""

import os

import pytest

from viewer import search as S


class StubEmbedder:
    """Deterministic bag-of-characters embedder (no network)."""

    def __init__(self, dim: int = 64):
        self.dim = dim
        self.calls: list[list[str]] = []

    def embed(self, texts):
        self.calls.append(list(texts))
        out = []
        for text in texts:
            vec = [0.0] * self.dim
            for ch in text.lower():
                vec[ord(ch) % self.dim] += 1.0
            out.append(S.l2_normalize(vec))
        return out


@pytest.fixture()
def index(tmp_path):
    return S.SearchIndex("t", embedder=StubEmbedder(), chroma_dir=str(tmp_path / "chroma"))


def sample_nodes():
    return [
        {"id": "1", "label": "Device", "name": "DGX Spark",
         "properties": {"facts": "GB10 Grace Blackwell"}},
        {"id": "2", "label": "Convention", "name": "Data layout",
         "properties": {"root": "/data"}},
        {"id": "3", "label": "Error", "name": "nvidia-smi failure",
         "properties": {"fix": "reboot"}},
    ]


def test_node_document_is_deterministic_and_order_stable():
    a = {"id": "1", "label": "L", "name": "N", "properties": {"b": 2, "a": 1}}
    b = {"id": "1", "label": "L", "name": "N", "properties": {"a": 1, "b": 2}}
    assert S.node_document(a) == S.node_document(b)
    assert S.node_document(a).splitlines() == ["N", "L", "a: 1", "b: 2"]


def test_content_hash_stable():
    assert S.content_hash("x") == S.content_hash("x")
    assert S.content_hash("x") != S.content_hash("y")


def test_collection_name_sanitizes_tenants():
    assert S.collection_name("test_viewer") == "ltpm-test_viewer"
    assert S.collection_name("../../x y") == "ltpm-x-y"
    assert S.collection_name("ab") == "ltpm-ab"


def test_sync_embeds_new_then_only_changed(index):
    stub = index.embedder
    nodes = sample_nodes()
    index.sync(nodes)
    assert len(stub.calls) == 1 and len(stub.calls[0]) == 3
    index.sync(nodes)  # unchanged -> nothing re-embedded
    assert len(stub.calls) == 1
    nodes[0] = dict(nodes[0], properties={"facts": "different"})
    index.sync(nodes)
    assert len(stub.calls) == 2
    assert stub.calls[1] == [S.node_document(nodes[0])]


def test_sync_deletes_removed_nodes(index):
    nodes = sample_nodes()
    index.sync(nodes)
    assert index._collection.count() == 3
    index.sync(nodes[:2])
    assert index._collection.count() == 2


def test_search_ranks_and_scores(index):
    index.sync(sample_nodes())
    hits = index.search("DGX Spark facts")
    assert hits and hits[0]["id"] == "1"
    assert all(0.0 <= hit["score"] <= 1.0 for hit in hits)


def test_search_respects_top_k(tmp_path):
    # K is the product cutoff: with more nodes than K, only K come back (the
    # viewer dims everything outside the K — a K >= graph size would dim nothing).
    idx = S.SearchIndex("t-k", embedder=StubEmbedder(), chroma_dir=str(tmp_path / "chroma"))
    nodes = [{"id": str(i), "label": "N", "name": f"node {i}", "properties": {}} for i in range(15)]
    idx.sync(nodes)
    assert idx._collection.count() == 15
    assert len(idx.search("node 3", k=S.TOP_K)) == S.TOP_K


def test_search_empty_query_does_not_embed(index):
    stub = index.embedder
    index.sync(sample_nodes())
    calls_before = len(stub.calls)
    assert index.search("   ") == []
    assert len(stub.calls) == calls_before


def test_query_vector_is_cached(index):
    stub = index.embedder
    index.sync(sample_nodes())
    index.search("alpha beta")
    index.search("alpha beta")
    assert sum(1 for call in stub.calls if call == ["alpha beta"]) == 1


def test_model_change_drops_collection(tmp_path):
    directory = str(tmp_path / "chroma")
    S.SearchIndex("t", embedder=StubEmbedder(), chroma_dir=directory, model="m1").sync(sample_nodes())
    idx2 = S.SearchIndex("t", embedder=StubEmbedder(), chroma_dir=directory, model="m2")
    assert idx2._collection.count() == 0


def _embedder_configured() -> bool:
    """True when LTPM_EMBED_URL + LTPM_EMBED_MODEL are set (env or repo .env)."""
    return bool(os.environ.get("LTPM_EMBED_URL", "").strip()) and bool(
        os.environ.get("LTPM_EMBED_MODEL", "").strip())


requires_embedder = pytest.mark.skipif(
    not _embedder_configured(), reason="embedding backend not configured")


@requires_embedder
def test_real_embedder_ranks_semantically(tmp_path):
    index = S.SearchIndex("t-int", embedder=S.make_embedder(), chroma_dir=str(tmp_path / "chroma"))
    nodes = [
        {"id": "1", "label": "Device", "name": "DGX Spark",
         "properties": {"facts": "GB10 Grace Blackwell superchip for local AI"}},
        {"id": "2", "label": "Recipe", "name": "Banana bread",
         "properties": {"steps": "mix, bake, serve"}},
    ]
    index.sync(nodes)
    hits = index.search("hardware machine for running neural networks")
    assert hits and hits[0]["id"] == "1"


def test_make_embedder_selects_provider(monkeypatch):
    monkeypatch.setenv("LTPM_EMBED_PROVIDER", "openai")
    assert isinstance(S.make_embedder(), S.OpenAIEmbedder)
    monkeypatch.setenv("LTPM_EMBED_PROVIDER", "ollama")
    assert isinstance(S.make_embedder(), S.OllamaEmbedder)
    monkeypatch.setenv("LTPM_EMBED_PROVIDER", "bogus")
    with pytest.raises(S.EmbedUnavailable):
        S.make_embedder()


def test_embedder_requires_config(monkeypatch):
    monkeypatch.delenv("LTPM_EMBED_URL", raising=False)
    monkeypatch.delenv("LTPM_EMBED_MODEL", raising=False)
    with pytest.raises(S.EmbedUnavailable):
        S.OllamaEmbedder().embed(["x"])
    with pytest.raises(S.EmbedUnavailable):
        S.OpenAIEmbedder().embed(["x"])
