"""Core primitive tests: node/edge CRUD, queries, search, break-glass query.

Runs against the LIVE Memgraph instance at bolt://localhost:7687.
Each test cleans up after itself using a unique run id.
"""
import uuid

import pytest

from servers import long_term_memory as ltm

OWNER = "test_owner"
RUN = uuid.uuid4().hex[:8]


@pytest.fixture(autouse=True)
def cleanup():
    yield
    # sweep all nodes created by this run for this owner
    ltm.execute_cypher(
        OWNER,
        f"MATCH (n) WHERE n.owner_id = $owner_id AND n.run = '{RUN}' DETACH DELETE n",
    )


def run_tag():
    return {"run": RUN}


def test_create_and_get_node():
    node_id = ltm.create_node(OWNER, "Fact", {**run_tag(), "text": "hello world"})
    assert isinstance(node_id, str) and node_id

    node = ltm.get_node(OWNER, node_id)
    assert node is not None
    assert node["properties"]["text"] == "hello world"
    assert node["label"] == "Fact"


def test_update_node_merges_properties():
    node_id = ltm.create_node(OWNER, "Fact", {**run_tag(), "a": 1})
    ltm.update_node(OWNER, node_id, {"b": 2})

    node = ltm.get_node(OWNER, node_id)
    assert node["properties"]["a"] == 1
    assert node["properties"]["b"] == 2


def test_delete_node_removes_with_edges():
    a = ltm.create_node(OWNER, "Fact", run_tag())
    b = ltm.create_node(OWNER, "Fact", run_tag())
    ltm.create_edge(OWNER, a, b, "PART_OF")

    ltm.delete_node(OWNER, a)
    assert ltm.get_node(OWNER, a) is None
    assert ltm.get_node(OWNER, b) is not None


def test_edges_and_neighbors():
    src = ltm.create_node(OWNER, "Fact", run_tag())
    dst = ltm.create_node(OWNER, "Fact", run_tag())
    ltm.create_edge(OWNER, src, dst, "PART_OF", {"strength": 0.9})

    out = ltm.get_neighbors(OWNER, src, edge_type="PART_OF", direction="outgoing")
    assert len(out) == 1
    assert out[0]["id"] == dst
    assert out[0]["edge_type"] == "PART_OF"

    back = ltm.get_neighbors(OWNER, dst, edge_type="PART_OF", direction="incoming")
    assert len(back) == 1
    assert back[0]["id"] == src

    # no PART_OF edges incoming to src
    assert ltm.get_neighbors(OWNER, src, edge_type="PART_OF", direction="incoming") == []


def test_delete_edge():
    a = ltm.create_node(OWNER, "Fact", run_tag())
    b = ltm.create_node(OWNER, "Fact", run_tag())
    ltm.create_edge(OWNER, a, b, "NEXT")
    removed = ltm.delete_edge(OWNER, a, b, "NEXT")
    assert removed == 1
    assert ltm.get_neighbors(OWNER, a, edge_type="NEXT", direction="outgoing") == []


def test_query_nodes_by_label_and_properties():
    n1 = ltm.create_node(OWNER, "Todo", {**run_tag(), "done": True})
    n2 = ltm.create_node(OWNER, "Todo", {**run_tag(), "done": False})
    ltm.create_node(OWNER, "Note", {**run_tag(), "done": True})

    todos = ltm.query_nodes(OWNER, label="Todo")
    assert len(todos) == 2

    open_todos = ltm.query_nodes(OWNER, label="Todo", property_filters={"done": False})
    assert len(open_todos) == 1
    assert open_todos[0]["id"] == n2


def test_search_nodes_keyword():
    target = ltm.create_node(OWNER, "Fact", {**run_tag(), "text": "The zebra crossed the street"})
    ltm.create_node(OWNER, "Fact", {**run_tag(), "text": "unrelated"})

    hits = ltm.search_nodes(OWNER, "zebra")
    assert len(hits) == 1
    assert hits[0]["id"] == target


def test_execute_cypher_injects_owner():
    node_id = ltm.create_node(OWNER, "Fact", {**run_tag(), "v": 42})
    rows = ltm.execute_cypher(
        OWNER, f"MATCH (n) WHERE n.run = '{RUN}' AND n.owner_id = $owner_id RETURN n.v AS v"
    )
    assert rows[0]["v"] == 42


def test_execute_cypher_refused_without_owner_reference():
    with pytest.raises(ValueError):
        ltm.execute_cypher(OWNER, "MATCH (n) RETURN count(n) AS c")


def test_identifiers_are_validated():
    with pytest.raises(ValueError):
        ltm.create_node(OWNER, "Fact; DROP x", {})
    with pytest.raises(ValueError):
        ltm.create_node(OWNER, "Fact", {"bad key": 1})
    with pytest.raises(ValueError):
        ltm.create_edge(OWNER, "x", "y", "EVIL TYPE; DROP")
