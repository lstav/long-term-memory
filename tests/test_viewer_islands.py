"""Unit tests for viewer.islands — pure functions, no DB needed."""

from viewer.islands import compute_islands


def n(i, label=None, island_name=None):
    node = {"id": str(i), "label": label}
    if island_name is not None:
        node["properties"] = {"island_name": island_name}
    return node


def test_two_components_plus_orphan():
    nodes = [n(1, "A"), n(2, "A"), n(3, "B"), n(4, "B"), n(5)]
    edges = [{"source": "1", "target": "2"}, {"source": "3", "target": "4"}]
    islands, mapping = compute_islands(nodes, edges)
    assert [i["size"] for i in islands] == [2, 2, 1]
    assert [i["id"] for i in islands] == ["isl-0", "isl-1", "isl-2"]
    assert islands[0]["name"] == "A"
    assert islands[1]["name"] == "B"
    assert islands[2]["name"] == "Island"
    assert mapping["1"] == "isl-0"
    assert mapping["2"] == "isl-0"
    assert mapping["5"] == "isl-2"
    assert set(mapping) == {"1", "2", "3", "4", "5"}


def test_dominant_label_wins():
    nodes = [n(1, "X"), n(2, "X"), n(3, "Y")]
    edges = [{"source": "1", "target": "2"}, {"source": "2", "target": "3"}]
    islands, _ = compute_islands(nodes, edges)
    assert islands[0]["name"] == "X"


def test_label_tie_breaks_alphabetically():
    nodes = [n(1, "Z"), n(2, "A")]
    edges = [{"source": "1", "target": "2"}]
    islands, _ = compute_islands(nodes, edges)
    assert islands[0]["name"] == "A"


def test_no_edges_every_node_its_own_island():
    nodes = [n(1), n(2), n(3)]
    islands, mapping = compute_islands(nodes, [])
    assert len(islands) == 3
    assert len(set(mapping.values())) == 3
    assert islands[0]["id"] == "isl-0"


def test_self_loop_does_not_crash_or_split():
    nodes = [n(1, "A"), n(2, "B")]
    edges = [{"source": "1", "target": "1"}, {"source": "1", "target": "2"}]
    islands, _ = compute_islands(nodes, edges)
    assert len(islands) == 1
    assert islands[0]["size"] == 2


def test_edge_with_unknown_endpoint_is_ignored():
    nodes = [n(1)]
    edges = [{"source": "1", "target": "999"}]
    islands, mapping = compute_islands(nodes, edges)
    assert len(islands) == 1
    assert mapping["1"] == "isl-0"


def test_empty_graph():
    assert compute_islands([], []) == ([], {})


def test_island_name_property_overrides_derived_name():
    nodes = [n(1, "A", island_name="The data pipeline"), n(2, "A")]
    edges = [{"source": "1", "target": "2"}]
    islands, _ = compute_islands(nodes, edges)
    assert islands[0]["name"] == "The data pipeline"


def test_island_name_majority_wins_over_conflict():
    nodes = [
        n(1, "X", island_name="Alpha"),
        n(2, "X", island_name="Alpha"),
        n(3, "X", island_name="Bravo"),
    ]
    edges = [{"source": "1", "target": "2"}, {"source": "2", "target": "3"}]
    islands, _ = compute_islands(nodes, edges)
    assert islands[0]["name"] == "Alpha"


def test_island_name_tie_breaks_alphabetically():
    nodes = [n(1, "X", island_name="Zeta"), n(2, "X", island_name="Alpha")]
    edges = [{"source": "1", "target": "2"}]
    islands, _ = compute_islands(nodes, edges)
    assert islands[0]["name"] == "Alpha"


def test_empty_island_name_falls_back_to_derived_label():
    nodes = [n(1, "A", island_name=""), n(2, "A")]
    edges = [{"source": "1", "target": "2"}]
    islands, _ = compute_islands(nodes, edges)
    assert islands[0]["name"] == "A"
