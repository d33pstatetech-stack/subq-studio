#!/usr/bin/env bash
# Local smoke test: starts `wrangler dev` against the local D1/R2, seeds one
# catalog row, and exercises the read-only, storage and validation routes.
# No provider keys are required (or used): nothing here calls a paid API.
#
#   ./scripts/smoke-local.sh          (inside the devbox container)
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-8787}"
BASE="http://127.0.0.1:$PORT"
npx wrangler dev --port "$PORT" --local >/tmp/subq-wrangler.log 2>&1 &
DEV_PID=$!
trap 'kill $DEV_PID 2>/dev/null || true' EXIT

for _ in $(seq 1 60); do
  if curl -sf "$BASE/api/health" >/dev/null 2>&1; then break; fi
  sleep 1
  if ! kill -0 $DEV_PID 2>/dev/null; then echo "wrangler dev exited early"; cat /tmp/subq-wrangler.log; exit 1; fi
done

fail() { echo "FAIL: $1"; echo "--- server log ---"; tail -40 /tmp/subq-wrangler.log; exit 1; }
has() { echo "$2" | grep -q -- "$1" || fail "$3 (missing '$1' in: ${2:0:300})"; echo "ok: $3"; }

echo "== health =="
HEALTH=$(curl -s "$BASE/api/health") || fail health
echo "$HEALTH"
has '"status":"ok"' "$HEALTH" "health reports ok"

echo "== providers =="
PROV=$(curl -s "$BASE/api/providers")
has '"id":"muapi"' "$PROV" "provider muapi"
has '"id":"replicate"' "$PROV" "provider replicate"
has '"id":"wavespeed"' "$PROV" "provider wavespeed"

echo "== seed one catalog row =="
npx wrangler d1 execute subq-studio --local --command "INSERT OR REPLACE INTO models (provider, id, name, category, group_of, cost, endpoint) VALUES ('muapi','smoke-model','Smoke Model','Text to Image','image',0.02,'/api/v1/smoke-model'); INSERT OR REPLACE INTO model_params (provider, model_id, schema_json, defaults_json) VALUES ('muapi','smoke-model','{\"prompt\":{\"type\":\"string\",\"required\":true},\"steps\":{\"type\":\"number\",\"default\":20},\"image_url\":{\"type\":\"string\",\"format\":\"uri\"}}','{\"steps\":20}');" >/dev/null

MODELS=$(curl -s "$BASE/api/models")
has '"total":1' "$MODELS" "catalog lists the seeded model"
DETAIL=$(curl -s "$BASE/api/models/muapi/smoke-model")
has '"Smoke Model"' "$DETAIL" "model detail by provider/id"
has '"steps"' "$DETAIL" "parameter schema included"
MCODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/models/muapi/nope")
[ "$MCODE" = "404" ] || fail "unknown model returned $MCODE (want 404)"; echo "ok: unknown model 404s"

echo "== estimate from catalog base price =="
EST=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"provider":"muapi","modelId":"smoke-model","params":{}}' "$BASE/api/estimate")
has '0.02' "$EST" "estimate uses catalog price"

echo "== upscaler discovery =="
UPS=$(curl -s "$BASE/api/upscalers")
has 'smoke-model' "$UPS" "model with a media input is offered"
has 'image_url' "$UPS" "its media input is reported"

echo "== storage upload/list/file/range/delete =="
head -c 2048 /dev/urandom > /tmp/subq-blob.bin
UP=$(curl -s -X POST --data-binary @/tmp/subq-blob.bin -H 'Content-Type: application/octet-stream' "$BASE/api/storage/upload?key=smoke/blob.bin")
has '"ok":true' "$UP" "upload"
LIST=$(curl -s "$BASE/api/storage/list?prefix=smoke/")
has 'smoke/blob.bin' "$LIST" "list"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/storage/file?key=smoke/blob.bin")
[ "$CODE" = "200" ] || fail "file GET returned $CODE"; echo "ok: file served"
RCODE=$(curl -s -o /dev/null -w '%{http_code}' -H 'Range: bytes=0-99' "$BASE/api/storage/file?key=smoke/blob.bin")
[ "$RCODE" = "206" ] || fail "range request returned $RCODE (want 206)"; echo "ok: range request 206"
DEL=$(curl -s -X DELETE "$BASE/api/storage/object?key=smoke/blob.bin")
has '"ok":true' "$DEL" "delete"

echo "== validation without provider keys =="
GCODE=$(curl -s -o /tmp/subq-gen.json -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"provider":"muapi","modelId":"smoke-model","params":{},"prompt":"x"}' "$BASE/api/generate")
cat /tmp/subq-gen.json; echo
[ "$GCODE" = "500" ] || fail "generate without a key returned $GCODE (want 500)"; echo "ok: generate reports the missing key"
ECODE=$(curl -s -o /tmp/subq-enh.json -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"rawPrompt":"a cat","provider":"muapi","modelId":"does/not-exist"}' "$BASE/api/enhance")
cat /tmp/subq-enh.json; echo
[ "$ECODE" = "404" ] || fail "enhance for unknown model returned $ECODE (want 404)"; echo "ok: enhance 404s on unknown model"
BCODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d 'not json' "$BASE/api/generate")
[ "$BCODE" = "400" ] || fail "invalid JSON returned $BCODE (want 400)"; echo "ok: invalid JSON 400s"

echo "== unknown route -> 404 JSON =="
UCODE=$(curl -s -o /tmp/subq-404.json -w '%{http_code}' "$BASE/api/nope")
cat /tmp/subq-404.json; echo
[ "$UCODE" = "404" ] || fail "unknown route returned $UCODE"

echo "== SPA served from client/dist =="
SPA=$(curl -s "$BASE/")
echo "$SPA" | grep -q 'subq studio' || fail "root did not serve the SPA (build the client first: npm run build:client)"
echo "ok: SPA index served"
DEEP=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/history")
[ "$DEEP" = "200" ] || fail "deep link returned $DEEP (SPA fallback broken)"
echo "ok: SPA deep link falls back to index"

echo
echo "ALL SMOKE CHECKS PASSED"
