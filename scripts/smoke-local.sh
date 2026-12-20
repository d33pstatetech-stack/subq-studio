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
TMP=$(mktemp -d "${TMPDIR:-/tmp}/subq-smoke.XXXXXXXX")
LOG="$TMP/wrangler.log"
DEV_PID=
cleanup() {
  if [ -n "$DEV_PID" ]; then
    if [[ ${OSTYPE:-} == msys* || ${OSTYPE:-} == cygwin* ]]; then
      WIN_PID=$(ps -p "$DEV_PID" | awk 'NR == 2 { print $4 }')
      if [ -n "$WIN_PID" ]; then MSYS2_ARG_CONV_EXCL='*' taskkill.exe /PID "$WIN_PID" /T /F >/dev/null 2>&1 || true; fi
    fi
    kill "$DEV_PID" 2>/dev/null || true
    wait "$DEV_PID" 2>/dev/null || true
  fi
  # Windows can retain SQLite handles for a moment after the child exits.
  for _ in 1 2 3 4 5; do
    if rm -rf "$TMP" 2>/dev/null; then return; fi
    sleep 1
  done
  rm -rf "$TMP"
}
trap cleanup EXIT
export CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false CLOUDFLARE_INCLUDE_PROCESS_ENV=false
: > "$TMP/empty.env"
npx --no-install wrangler d1 migrations apply subq-studio --local --persist-to "$TMP/state" --env-file "$TMP/empty.env"
npx --no-install wrangler dev --ip 127.0.0.1 --port "$PORT" --local --persist-to "$TMP/state" \
  --env-file "$TMP/empty.env" --var AUTH_MODE:open --var MUAPI_API_KEY: --var REPLICATE_API_TOKEN: --var WAVESPEED_API_KEY: >"$LOG" 2>&1 &
DEV_PID=$!

for _ in $(seq 1 60); do
  if curl -sf "$BASE/api/health" >/dev/null 2>&1; then break; fi
  sleep 1
  if ! kill -0 "$DEV_PID" 2>/dev/null; then echo "wrangler dev exited early"; cat "$LOG"; exit 1; fi
done

fail() { echo "FAIL: $1"; echo "--- server log ---"; tail -40 "$LOG"; exit 1; }
has() { echo "$2" | grep -q -- "$1" || fail "$3 (missing '$1' in: ${2:0:300})"; echo "ok: $3"; }

echo "== health =="
HEALTH=$(curl -s "$BASE/api/health") || fail health
echo "$HEALTH"
has '"status":"ok"' "$HEALTH" "health reports ok"

SCHEDULED=$(curl -fsS "$BASE/cdn-cgi/local/scheduled?format=json") || fail "local scheduled invocation"
has '"outcome"[[:space:]]*:[[:space:]]*"ok"' "$SCHEDULED" "scheduled Worker queries local D1"

echo "== providers =="
PROV=$(curl -s "$BASE/api/providers")
has '"id":"muapi"' "$PROV" "provider muapi"
has '"id":"replicate"' "$PROV" "provider replicate"
has '"id":"wavespeed"' "$PROV" "provider wavespeed"

echo "== seed one catalog row =="
npx --no-install wrangler d1 execute subq-studio --local --persist-to "$TMP/state" --env-file "$TMP/empty.env" --command "INSERT OR REPLACE INTO models (provider, id, name, category, group_of, cost, endpoint) VALUES ('muapi','smoke-model','Smoke Model','Text to Image','image',0.02,'/api/v1/smoke-model'); INSERT OR REPLACE INTO model_params (provider, model_id, schema_json, defaults_json) VALUES ('muapi','smoke-model','{\"prompt\":{\"type\":\"string\",\"required\":true},\"steps\":{\"type\":\"number\",\"default\":20},\"image_url\":{\"type\":\"string\",\"format\":\"uri\"}}','{\"steps\":20}');" >/dev/null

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
head -c 2048 /dev/urandom > "$TMP/blob.bin"
UP=$(curl -s -X POST --data-binary "@$TMP/blob.bin" -H 'Content-Type: application/octet-stream' "$BASE/api/storage/upload?key=smoke/blob.bin")
has '"ok":true' "$UP" "upload"
LIST=$(curl -s "$BASE/api/storage/list?prefix=uploads/smoke/")
has 'uploads/smoke/blob.bin' "$LIST" "list"
KEY=uploads/smoke/blob.bin
CODE=$(curl -s -o "$TMP/readback.bin" -w '%{http_code}' "$BASE/api/storage/file?key=$KEY")
[ "$CODE" = "200" ] || fail "file GET returned $CODE"
cmp -s "$TMP/blob.bin" "$TMP/readback.bin" || fail "R2 bytes differ from upload"
echo "ok: file served byte-for-byte"
RCODE=$(curl -s -o /dev/null -w '%{http_code}' -H 'Range: bytes=0-99' "$BASE/api/storage/file?key=$KEY")
[ "$RCODE" = "206" ] || fail "range request returned $RCODE (want 206)"; echo "ok: range request 206"
DEL=$(curl -s -X DELETE "$BASE/api/storage/object?key=$KEY")
has '"ok":true' "$DEL" "delete"

echo "== validation without contacting providers =="
GCODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"provider":"invalid-smoke-provider","modelId":"smoke-model"}' "$BASE/api/generate")
[ "$GCODE" = "400" ] || fail "generate with an invalid provider returned $GCODE (want 400)"
echo "ok: generate rejects unknown providers"
BCODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d 'not json' "$BASE/api/generate")
[ "$BCODE" = "400" ] || fail "invalid JSON returned $BCODE (want 400)"; echo "ok: invalid JSON 400s"

echo "== unknown route -> 404 JSON =="
UCODE=$(curl -s -o "$TMP/404.json" -w '%{http_code}' "$BASE/api/nope")
cat "$TMP/404.json"; echo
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
