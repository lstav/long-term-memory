"""Server-held token-store authentication (fail-closed).

The token store is a JSON object mapping token -> user_id, placed at the
path in LTPM_TOKENS_FILE (overridden per-test to a temp file).
"""
import json

import pytest

from servers import long_term_memory as ltm


@pytest.fixture
def token_store(tmp_path, monkeypatch):
    store_file = tmp_path / "tokens.json"
    store_file.write_text(json.dumps({"tok_alice": "alice", "tok_mallory": "mallory"}))
    monkeypatch.setenv("LTPM_TOKENS_FILE", str(store_file))
    return store_file


def test_valid_token_returns_verified_tenant(token_store):
    assert ltm.authenticate("alice", "tok_alice") == "alice"
    assert ltm.authenticate("mallory", "tok_mallory") == "mallory"


def test_unknown_token_is_rejected(token_store):
    with pytest.raises(ltm.LTPMAuthError, match="unknown"):
        ltm.authenticate("alice", "bogus_token")


def test_token_owner_mismatch_is_rejected(token_store):
    # alice is not allowed to act under mallory's token.
    with pytest.raises(ltm.LTPMAuthError, match="does not belong"):
        ltm.authenticate("alice", "tok_mallory")


def test_missing_credentials_are_rejected(token_store):
    with pytest.raises(ltm.LTPMAuthError, match="both"):
        ltm.authenticate("", "tok_alice")
    with pytest.raises(ltm.LTPMAuthError, match="both"):
        ltm.authenticate("alice", "")


def test_missing_token_store_is_rejected(tmp_path, monkeypatch):
    monkeypatch.setenv("LTPM_TOKENS_FILE", str(tmp_path / "does_not_exist.json"))
    with pytest.raises(ltm.LTPMAuthError, match="could not read"):
        ltm.authenticate("alice", "tok_alice")


def test_malformed_token_store_is_rejected(tmp_path, monkeypatch):
    bad = tmp_path / "bad.json"
    bad.write_text("[1, 2, 3]")
    monkeypatch.setenv("LTPM_TOKENS_FILE", str(bad))
    with pytest.raises(ltm.LTPMAuthError, match="JSON object"):
        ltm.authenticate("alice", "tok_alice")
