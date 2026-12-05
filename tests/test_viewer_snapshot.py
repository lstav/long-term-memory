"""Snapshot + etag tests against live Memgraph (tenant: test_viewer, self-cleaning)."""

import pytest

import servers.long_term_memory as ltm
from viewer.snapshot import build_snapshot, etag_for, fetch_graph

TENANT = "test_viewer"


@pytest.fixture(autouse=True)
def _clean_tenant():
    yield
    for node in ltm.query_nodes(TENANT):
        ltm.delete_node(TENANT, node["id"])


def test_fetch_graph_shapes_and_owner_id_stripped():
    a = ltm.create_node(TENANT, "Widget", {"name": "gadget", "secret": 1})
    b = ltm.create_node(TENANT, "Widget", {"name": "mate"})
    ltm.create_edge(TENANT, a, b, "USES")
    nodes, edges = fetch_graph(TENANT)
    node = next(n for n in nodes if n["id"] == a)
    assert node["label"] == "Widget"
    assert node["name"] == "gadget"
    assert node["properties"]["secret"] == 1
    assert "owner_id" not in node["properties"]
    edge = next(e for e in edges if e["source"] == a and e["target"] == b)
    assert set(edge) == {"source", "edge_id", "target", "type", "properties"}
    assert "owner_id" not in edge["properties"]


def test_name_not_string_is_null():
    nid = ltm.create_node(TENANT, "Widget", {"name": {"weird": True}})
    nodes, _ = fetch_graph(TENANT)
    node = next(n for n in nodes if n["id"] == nid)
    assert node["name"] is None


def test_etag_stable_then_changes_on_write():
    ltm.create_node(TENANT, "Widget", {"name": "anchor"})
    e1 = etag_for(TENANT)
    assert e1 == etag_for(TENANT)          # stable across no-op reads

    ltm.create_node(TENANT, "Widget", {"name": "more"})
    assert etag_for(TENANT) != e1          # structural change flips it


def test_property_only_edit_flips_etag():
    nid = ltm.create_node(TENANT, "Widget", {"name": "prop-edit", "v": 1})
    before = etag_for(TENANT)
    assert ltm.update_node(TENANT, nid, {"v": 2}) == 1
    assert etag_for(TENANT) != before      # spec: property edits count as changes


def test_build_snapshot_public_shape():
    a = ltm.create_node(TENANT, "Widget", {"name": "a"})
    b = ltm.create_node(TENANT, "Gadget", {"name": "b"})
    ltm.create_edge(TENANT, a, b, "USES")
    snap = build_snapshot(TENANT)
    assert set(snap) == {"tenant", "generated_at", "nodes", "edges", "islands"}
    assert snap["tenant"] == TENANT
    node_a = next(n for n in snap["nodes"] if n["id"] == a)
    assert node_a["island"] in {i["id"] for i in snap["islands"]}
    edge = next(e for e in snap["edges"] if e["source"] == a)
    assert set(edge) == {"source", "target", "type", "properties"}  # no edge_id
    assert "owner_id" not in edge["properties"]
    isl2 = next(i for i in snap["islands"] if i["size"] == 2)
    assert isl2["name"] == "Gadget"  # label tie (Gadget/Widget) -> alphabetical
