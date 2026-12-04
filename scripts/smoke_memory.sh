#!/usr/bin/env bash
# Live smoke for the remote memory MCP endpoint.
# Usage: bash scripts/smoke_memory.sh [BASE_URL]   (default http://127.0.0.1:9293)
set -euo pipefail
BASE="${1:-http://127.0.0.1:9293}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
PY="${LTPM_PY:-$HERE/.venv/bin/python}"
[ -x "$PY" ] || PY=python3

INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}'

# post <url> <json> [auth_value] [session_id]
post() {
  local url="$1" body="$2" auth="${3:-}" sid="${4:-}"
  local hdrs=()
  [ -n "$auth" ] && hdrs+=(-H "Authorization: $auth")
  [ -n "$sid" ] && hdrs+=(-H "Mcp-Session-Id: $sid")
  curl -sS -X POST "$url" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' "${hdrs[@]}" -d "$body"
}

# init_session <auth_value> -> prints the Mcp-Session-Id from an initialize call
init_session() {
  curl -sS -D - -o /dev/null -X POST "$BASE/memory/mcp" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -H "Authorization: $1" -d "$INIT" \
    | tr -d '\r' | awk 'tolower($1)=="mcp-session-id:"{print $2}'
}

extract_text() { # pull result.content[0].text out of a (possibly SSE) MCP response
  "$PY" -c '
import json, sys
body = sys.stdin.read()
if "data:" in body:
    body = next(l[5:].strip() for l in body.splitlines() if l.startswith("data:"))
d = json.loads(body)
if "error" in d:
    print("MCP-ERROR:", d["error"]); sys.exit(1)
print(json.loads(d["result"]["content"][0]["text"]))
'
}

echo "== 1) memory without token -> 401 (gate runs before MCP session) =="
code=$(curl -s -o /tmp/ltpm_401.body -w '%{http_code}' -X POST "$BASE/memory/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$INIT")
echo "  code=$code body=$(cat /tmp/ltpm_401.body)"
[ "$code" = "401" ]

echo "== 2) test-tenant round trip (create/get/delete) =="
TEST_TOKEN=$("$PY" servers/ltpm_admin.py issue test_remote_smoke)
AUTH="Bearer $TEST_TOKEN"
echo "  issued test token: ${TEST_TOKEN:0:6}..."

SID=$(init_session "$AUTH")
echo "  session: ${SID:-<none>}"

NODE_ID=$(post "$BASE/memory/mcp" \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_node","arguments":{"label":"Smoke","properties":{"note":"remote smoke"}}}}' \
  "$AUTH" "$SID" | extract_text)
echo "  created node: $NODE_ID"
[ -n "$NODE_ID" ] && [ "$NODE_ID" != "null" ]

GOT=$(post "$BASE/memory/mcp" \
  "$(printf '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_node","arguments":{"node_id":"%s"}}}' "$NODE_ID")" \
  "$AUTH" "$SID" | extract_text)
echo "  get_node: $GOT"
# fastmcp 4.x serializes dict results as Python repr (single quotes), not JSON
echo "$GOT" | grep -Eq "label['\"]: *['\"]Smoke['\"]"

DEL=$(post "$BASE/memory/mcp" \
  "$(printf '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"delete_node","arguments":{"node_id":"%s"}}}' "$NODE_ID")" \
  "$AUTH" "$SID" | extract_text)
echo "  delete_node -> $DEL"
[ "$DEL" = "1" ]

echo "== 3) cleanup: revoke test token =="
"$PY" servers/ltpm_admin.py revoke "$TEST_TOKEN"

echo "SMOKE OK"
