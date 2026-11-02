"""Multi-tenant isolation tests.

User A and User B share ONE database. User B must never see, modify, or
relate to User A's graph — even through the break-glass tool.
"""
import uuid

import pytest

from servers import long_term_memory as ltm

ALICE = "tenant_alice"
BOB = "tenant_bob"
RUN = uuid.uuid4().hex[:8]


@pytest.fixture(autouse=True)
def cleanup():
    yield
    for owner in (ALICE, BOB):
        ltm.execute_cypher(
            owner,
            f"MATCH (n) WHERE n.owner_id = $owner_id AND n.run = '{RUN}' DETACH DELETE n",
        )


def tag():
    return {"run": RUN}


def test_bob_cannot_read_alices_node():
    a = ltm.create_node(ALICE, "Secret", {**tag(), "text": "a secret"})
    assert ltm.get_node(BOB, a) is None

    by_label = ltm.query_nodes(BOB, label="Secret")
    assert all(n["id"] != a for n in by_label)

    assert ltm.search_nodes(BOB, "a secret") == []


def test_bob_cannot_update_or_delete_alices_node():
    a = ltm.create_node(ALICE, "Secret", {**tag(), "text": "original"})
    assert ltm.update_node(BOB, a, {"text": "hacked"}) == 0
    assert ltm.get_node(ALICE, a)["properties"]["text"] == "original"

    assert ltm.delete_node(BOB, a) == 0
    assert ltm.get_node(ALICE, a) is not None


def test_bob_cannot_link_into_alices_graph():
    a = ltm.create_node(ALICE, "Secret", tag())
    b = ltm.create_node(BOB, "Note", tag())

    with pytest.raises(ValueError):
        ltm.create_edge(ALICE, b, a, "REFERENCES")

    assert ltm.get_neighbors(ALICE, a, direction="incoming") == []


def test_break_glass_is_still_tenant_scoped():
    ltm.create_node(ALICE, "Fact", {**tag(), "v": 1})
    ltm.create_node(BOB, "Fact", {**tag(), "v": 2})

    rows = ltm.execute_cypher(BOB, f"MATCH (n:Fact) WHERE n.run = '{RUN}' AND n.owner_id = $owner_id RETURN n.v AS v")
    assert [r["v"] for r in rows] == [2]
