#!/usr/bin/env bash
# The recordable before/after demo: two app instances share one cache: a raw
# MongoClient write (never touching this app's Mongoose model) leaves both
# instances serving stale data until the watcher is running — at which point
# the exact same write is caught and both instances recover within ~1s.
#
# Run from examples/demo-app/. Requires docker compose + curl + jq.
set -euo pipefail
cd "$(dirname "$0")/.."

narrate() {
  echo
  echo "=== $1 ==="
  echo
}

wait_for_http() {
  local url=$1
  for _ in $(seq 1 30); do
    if curl -sf "$url" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "timed out waiting for $url" >&2
  exit 1
}

narrate "Starting Mongo (1-node replica set), Redis, and two app instances — watcher NOT started yet"
docker compose up -d --build mongo mongo-init redis app1 app2
wait_for_http "http://localhost:3001/products"
wait_for_http "http://localhost:3002/products"

narrate "Creating a product"
PRODUCT_ID=$(curl -s -X POST http://localhost:3001/products \
  -H 'Content-Type: application/json' \
  -d '{"name":"Widget","price":9.99,"stock":100}' | jq -r ._id)
echo "product id: $PRODUCT_ID"

narrate "Warming both instances' caches (X-Cache-Tier: db on first read)"
curl -i "http://localhost:3001/products/$PRODUCT_ID" | grep -i x-cache-tier
curl -i "http://localhost:3002/products/$PRODUCT_ID" | grep -i x-cache-tier

narrate "Raw write, bypassing Mongoose entirely — watcher is still stopped"
node scripts/raw-write.js "$PRODUCT_ID" 999

narrate "Both instances still serve the OLD value from their local cache — the bug, made visible"
curl -i "http://localhost:3001/products/$PRODUCT_ID"
curl -i "http://localhost:3002/products/$PRODUCT_ID"

narrate "Starting the watcher"
docker compose up -d --build watcher
wait_for_http "http://localhost:3100/health"
sleep 1

narrate "Same raw write again, watcher now running"
node scripts/raw-write.js "$PRODUCT_ID" 42

narrate "Waiting ~1s for the change-stream event to propagate"
sleep 1

narrate "First read after invalidation: X-Cache-Tier: db (a real refetch happened)"
curl -i "http://localhost:3001/products/$PRODUCT_ID" | grep -i x-cache-tier

narrate "Second read: X-Cache-Tier: local (re-cached) — and the other instance already agrees, via broadcast"
curl -i "http://localhost:3001/products/$PRODUCT_ID" | grep -i x-cache-tier
curl -i "http://localhost:3002/products/$PRODUCT_ID" | grep -i x-cache-tier

narrate "Done. Tear down with: docker compose --profile watcher down"
