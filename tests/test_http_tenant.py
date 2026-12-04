"""Unit tests for LTPM per-request tenant auth (no Memgraph needed)."""

import asyncio
import json
import types

import pytest

import servers.long_term_memory as ltm


def _store(tmp_path, mapping):
    path = tmp_path / "tokens.json"
    path.write_text(json.dumps(mapping))
    return path


def test_token_owner_resolves_valid(tmp_path, monkeypatch):
    monkeypatch.setenv("LTPM_TOKENS_FILE", str(_store(tmp_path, {"tok123": "alice"})))
    assert ltm.token_owner("tok123") == "alice"


def test_token_owner_rejects_unknown(tmp_path, monkeypatch):
    monkeypatch.setenv("LTPM_TOKENS_FILE", str(_store(tmp_path, {"tok123": "alice"})))
    with pytest.raises(ltm.LTPMAuthError):
        ltm.token_owner("nope")


def test_token_owner_rejects_empty():
    with pytest.raises(ltm.LTPMAuthError):
        ltm.token_owner("")


def test_token_owner_fails_closed_on_missing_store(tmp_path, monkeypatch):
    monkeypatch.setenv("LTPM_TOKENS_FILE", str(tmp_path / "missing.json"))
    with pytest.raises(ltm.LTPMAuthError):
        ltm.token_owner("tok123")


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("Bearer abc", "abc"),
        ("bearer   abc  ", "abc"),
        (None, None),
        ("", None),
        ("Basic abc", None),
        ("Bearer", None),
    ],
)
def test_bearer_token_parsing(value, expected):
    assert ltm.bearer_token(value) == expected


def test_resolve_tenant_http_valid(tmp_path, monkeypatch):
    import fastmcp.server.dependencies as deps

    monkeypatch.setenv("LTPM_TOKENS_FILE", str(_store(tmp_path, {"tok123": "alice"})))
    fake = types.SimpleNamespace(
        request=types.SimpleNamespace(headers={"authorization": "Bearer tok123"})
    )
    tok = deps.fastmcp_request_ctx.set(fake)
    try:
        assert ltm.resolve_tenant_http() == "alice"
    finally:
        deps.fastmcp_request_ctx.reset(tok)


def test_resolve_tenant_http_missing_header(tmp_path, monkeypatch):
    import fastmcp.server.dependencies as deps

    monkeypatch.setenv("LTPM_TOKENS_FILE", str(_store(tmp_path, {"tok123": "alice"})))
    fake = types.SimpleNamespace(request=types.SimpleNamespace(headers={}))
    tok = deps.fastmcp_request_ctx.set(fake)
    try:
        with pytest.raises(ltm.LTPMAuthError):
            ltm.resolve_tenant_http()
    finally:
        deps.fastmcp_request_ctx.reset(tok)


def _run_gate(headers, tmp_path, monkeypatch, mapping):
    monkeypatch.setenv("LTPM_TOKENS_FILE", str(_store(tmp_path, mapping)))
    passed = []

    async def inner(scope, receive, send):
        passed.append(scope)

    gate = ltm.LTPMTenantGate(inner)
    responses = []

    async def send(msg):  # ASGI `send` must be a coroutine function
        responses.append(msg)

    asyncio.run(
        gate({"type": "http", "path": "/mcp", "headers": headers}, None, send)
    )
    return passed, responses


def test_gate_401_without_token(tmp_path, monkeypatch):
    passed, responses = _run_gate([], tmp_path, monkeypatch, {"tok123": "alice"})
    assert passed == []
    assert responses[0]["status"] == 401


def test_gate_401_unknown_token(tmp_path, monkeypatch):
    passed, responses = _run_gate(
        [(b"authorization", b"Bearer nope")], tmp_path, monkeypatch, {"tok123": "alice"}
    )
    assert passed == []
    assert responses[0]["status"] == 401


def test_gate_passes_valid_token(tmp_path, monkeypatch):
    passed, responses = _run_gate(
        [(b"authorization", b"Bearer tok123")], tmp_path, monkeypatch, {"tok123": "alice"}
    )
    assert len(passed) == 1
    assert responses == []


def test_build_server_exposes_all_tools():
    server = ltm.build_server(lambda: "u")
    tools = asyncio.run(server.list_tools())  # async in fastmcp 4.x
    names = {t.name for t in tools}
    assert names == {
        "create_node", "update_node", "delete_node", "get_node", "create_edge",
        "delete_edge", "query_nodes", "get_neighbors", "search_nodes",
        "execute_cypher",
    }


def test_stdio_bootstrap_valid(tmp_path, monkeypatch):
    monkeypatch.setenv("LTPM_TOKENS_FILE", str(_store(tmp_path, {"tok123": "alice"})))
    monkeypatch.setenv("LTPM_USER_ID", "alice")
    monkeypatch.setenv("LTPM_AUTH_TOKEN", "tok123")
    assert ltm.bootstrap_tenant() == "alice"


def test_stdio_bootstrap_invalid(monkeypatch):
    monkeypatch.delenv("LTPM_USER_ID", raising=False)
    monkeypatch.delenv("LTPM_AUTH_TOKEN", raising=False)
    with pytest.raises(ltm.LTPMAuthError):
        ltm.bootstrap_tenant()
