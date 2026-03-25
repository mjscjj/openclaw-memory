#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:8091}"
API_KEY="${API_KEY:-}"

if [[ -z "$API_KEY" ]]; then
  echo "[1/4] Provisioning tenant via $BASE_URL/v1alpha1/mem9s"
  API_KEY="$(curl -fsS -X POST "$BASE_URL/v1alpha1/mem9s" -H 'content-type: application/json' -d '{"name":"scheme-b-smoke"}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
fi

echo "Using API_KEY=$API_KEY"

echo "[2/4] Store memory"
MEMORY_ID="$(curl -fsS -X POST "$BASE_URL/v1alpha2/mem9s/memories" \
  -H "x-api-key: $API_KEY" \
  -H 'x-mnemo-agent-id: smoke-test' \
  -H 'content-type: application/json' \
  -d '{"content":"Scheme B MySQL smoke memory","source":"smoke-test","tags":["scheme-b","mysql"]}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"

echo "Stored MEMORY_ID=$MEMORY_ID"

echo "[3/4] Search memory"
curl -fsS "$BASE_URL/v1alpha2/mem9s/memories?q=scheme%20mysql&limit=5" \
  -H "x-api-key: $API_KEY" \
  -H 'x-mnemo-agent-id: smoke-test'

echo
echo "[4/4] Ingest lifecycle-style payload"
curl -fsS -X POST "$BASE_URL/v1alpha2/mem9s/memories" \
  -H "x-api-key: $API_KEY" \
  -H 'x-mnemo-agent-id: smoke-test' \
  -H 'content-type: application/json' \
  -d '{"agent_id":"smoke-test","session_id":"session-smoke","mode":"smart","messages":[{"role":"user","content":"Remember that scheme B needs plain MySQL memory."},{"role":"assistant","content":"I built a degraded keyword-only mem9-compatible shim for that."}]}'

echo
echo "Smoke test complete."
