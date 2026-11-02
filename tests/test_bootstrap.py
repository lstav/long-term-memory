"""Process bootstrap: tenant is resolved from the CLIENT'S config env
(LTPM_USER_ID + LTPM_AUTH_TOKEN) and validated fail-closed. The server
itself holds no default identity."""
import json

import pytest

from servers import long_term_memory as ltm


@pytest.fixture
def token_store(tmp_path, monkeypatch):
    store_file = tmp_path / "tokens.json"
    store_file.write_text(json.dumps({"tok_alice": "alice"}))
    monkeypatch.setenv("LTPM_TOKENS_FILE", str(store_file))
    return store_file


def test_bootstrap_with_valid_credentials_returns_tenant(token_store, monkeypatch):
    monkeypatch.setenv("LTPM_USER_ID", "alice")
    monkeypatch.setenv("LTPM_AUTH_TOKEN", "tok_alice")
    assert ltm.bootstrap_tenant() == "alice"


def test_bootstrap_without_credentials_fails_closed(token_store, monkeypatch):
    monkeypatch.delenv("LTPM_USER_ID", raising=False)
    monkeypatch.delenv("LTPM_AUTH_TOKEN", raising=False)
    with pytest.raises(ltm.LTPMAuthError, match="identity not provided"):
        ltm.bootstrap_tenant()


def test_bootstrap_with_only_one_credential_fails_closed(token_store, monkeypatch):
    monkeypatch.setenv("LTPM_USER_ID", "alice")
    monkeypatch.delenv("LTPM_AUTH_TOKEN", raising=False)
    with pytest.raises(ltm.LTPMAuthError, match="identity not provided"):
        ltm.bootstrap_tenant()


def test_bootstrap_with_mismatched_token_fails_closed(token_store, monkeypatch):
    monkeypatch.setenv("LTPM_USER_ID", "not_alice")
    monkeypatch.setenv("LTPM_AUTH_TOKEN", "tok_alice")
    with pytest.raises(ltm.LTPMAuthError, match="does not belong"):
        ltm.bootstrap_tenant()
