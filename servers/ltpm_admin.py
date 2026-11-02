"""LTPM identity admin: issue and revoke client tokens.

The token store is a JSON object mapping token -> user_id, held by the
server for verification. Default location: ~/.config/ltpm/tokens.json
(override with LTPM_TOKENS_FILE).

Usage (from the repo root):
    python servers/ltpm_admin.py issue <user_id>     # print a new token
    python servers/ltpm_admin.py revoke <token>      # remove a token
    python servers/ltpm_admin.py list                # show issued tokens (masked)
"""

import json
import os
import secrets
import sys
from pathlib import Path

STORE = Path(os.environ.get("LTPM_TOKENS_FILE", "~/.config/ltpm/tokens.json")).expanduser()


def _load() -> dict:
    if STORE.exists():
        return json.loads(STORE.read_text())
    return {}


def _save(store: dict) -> None:
    STORE.parent.mkdir(parents=True, exist_ok=True)
    STORE.write_text(json.dumps(store, indent=2) + "\n")
    STORE.chmod(0o600)


def issue(user_id: str) -> str:
    store = _load()
    token = secrets.token_urlsafe(32)
    store[token] = user_id
    _save(store)
    return token


def revoke(token: str) -> bool:
    store = _load()
    if token not in store:
        return False
    del store[token]
    _save(store)
    return True


def list_tokens() -> None:
    store = _load()
    if not store:
        print(f"(no tokens issued; store: {STORE})")
        return
    for token, user in store.items():
        print(f"  {token[:6]}...{token[-4:]}  ->  {user}")


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 2
    cmd = argv[1]
    if cmd == "issue" and len(argv) == 3:
        token = issue(argv[2])
        print(token)
        return 0
    if cmd == "revoke" and len(argv) == 3:
        ok = revoke(argv[2])
        print("revoked" if ok else "token not found")
        return 0 if ok else 1
    if cmd == "list":
        list_tokens()
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
