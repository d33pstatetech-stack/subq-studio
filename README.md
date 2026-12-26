# subq studio

One console for generative media across **MuAPI**, **Replicate** and **WaveSpeed**:
browse every provider's catalog, compose a prompt, enhance it, attach LoRAs,
generate, poll, rate, and archive the result to R2. One Worker, one SPA, one D1
database, one R2 bucket.

It replaces four fragmented apps:

| Old app | What it did | Where it lives now |
|---|---|---|
| `generative-ai-dashboard` | hub links, balances, R2 browser, shared LoRA library, prompt atlas | `Overview`, `Files`, `LoRAs`, `/api/balance`, `/api/storage`, `/api/loras` |
| `muapi-prompt-generator` | MuAPI catalog + generation | `Generate` via the MuAPI adapter |
| `replicate-generator` | Replicate catalog + generation | `Generate` via the Replicate adapter |
| `wavespeed-ai` | WaveSpeed catalog + generation | `Generate` via the WaveSpeed adapter |

The three generators were ~90% the same code. That shared 90% is now written
once: the provider contract, the enhancer, the LoRA library, the history log,
the R2 archiver and the whole React client.

## Architecture

```
subq-studio/
  src/
    index.js              Worker entry: route table, auth gate, SPA fallback
    lib/
      access.js           Cloudflare Access JWT verification (JWKS, iss/aud/exp) + auth mode
      http.js             JSON/CORS/CSP, body caps, history writers, R2 archiver + range serving
      body.js             capped streaming reader for uploads
      history.js          run cost resolution
      stats.js            one aggregate shape for /api/history/stats and /api/overview
      util.js             base-URL/endpoint joining, bounded concurrency
      providers.js        the Provider interface + status normalisation
      providers/
        muapi.js          x-api-key, request_id, detail-nested errors
        replicate.js      Bearer + Prefer: wait, versioned predictions, output shapes
        wavespeed.js      Bearer, {code,message,data} envelope
      catalog.js          per-provider catalog sync -> one models/model_params schema
      params.js           schema-driven request body coercion
      enhancer.js         LLM fallback chain, prompt templates, refusal guard
      prompt-guides.js    Prompt Atlas resolution
      lora.js             URL resolution, identity rule, rating evidence
      r2-presign.js       SigV4 presigned GET for provider fetches
    routes/               catalog, generate, history, enhance, loras, storage, balance, misc
  client/                 React 19 + Vite 8 + Tailwind 4 SPA
  migrations/             numbered, additive SQL migrations (0001 … 0004)
  test/                   node --test suites: worker, routes, security, catalog writes, provider schemas
  scripts/smoke-local.sh    end-to-end smoke test against local D1/R2
```

### The provider contract

Every provider implements the same interface, so no route branches on a
provider name:

```js
{ id, label, secretName, usesCatalog,
  apiKey(env),
  buildPayload(model, { params, prompt }, schema)
    -> { payload, input },        // provider-shaped body + logical input
  submit(env, model, payload, opts) -> { ok, status, jobId, data, error },
  poll(env, jobId)              -> { ok, status, outputs, error, raw },
  cancel(env, jobId)            -> { ok, status, raw },
  syncCatalog(env)             -> { ok, ... }
}
```

`buildPayload` is the only place that knows a provider's request shape
(Replicate wraps `{version, input}`; MuAPI/WaveSpeed send the coerced params
object with the prompt merged in). `poll()` always returns the same status
vocabulary -- `queued | processing | completed | failed | canceled`
(`src/lib/status.js`) -- and a terminal answer is a successful poll even when
the provider reported the failure with a non-2xx HTTP status (MuAPI does), so
the client always receives the real error text. The client polls one contract
regardless of which provider produced the job.

### Data model (one D1 database)

| Area | Tables |
|---|---|
| Catalog | `models`, `model_params`, `catalog_meta` (keyed by provider) |
| History | `runs`, `enhancements`, `prompt_templates`, `judge_verdicts` |
| LoRAs | `lora_library`, `lora_verifications`, `custom_loras` |
| Enhancer | `llm_config`, `prompt_guides`, `prompts` (legacy) |
| Dashboard | `balance_cache`, `manual_balances` |

R2 (`MEDIA`) is the only asset store. Uploads go under `uploads/`; generated
outputs are saved under `<provider>/jobs/<job-hash>/<output-index>.<ext>`.
History and Results prefer the archived copy. The browser can check for immediate
results; a Cloudflare Cron Trigger also checks up to three due jobs each minute
for up to two hours after submission, including jobs with incomplete archives.
It never submits or cancels provider jobs. Apply D1 migration `0004` before
deploying the Worker with the trigger.

### Pipeline queue (upscale / enhance chains)

Any output can be chained through upscalers or enhancers:

1. `GET /api/upscalers` lists every model whose schema declares a media input
   (image/video/audio/mask), ranked so upscale/enhance/restore models surface
   first, and reports which parameter accepts the asset.
2. The client queue (`client/src/lib/queue.ts`) is persisted and strictly
   sequential. Each item is a chain of stages: stage 1 receives the source
   asset, every later stage receives the previous stage's first output.
3. Every stage is an ordinary generation, so it lands in History with its
   prompt, rating and output like any other run. The final output is archived
   to R2 automatically.

Each stage may declare a required prompt (the upscale dialog collects it per
stage). Polling uses one shared policy everywhere (`client/src/lib/hooks.ts`):
exponential backoff, a 30-minute ceiling, a consecutive-failure cap, and a
pause while the tab is hidden.

The queue is client-driven because the Worker is request-driven and the poll
loop already is; a server queue would need a Durable Object or cron trigger.
Closing the tab pauses the queue and it resumes on the next load at the first
incomplete stage — a stage that already produced output is never re-submitted
or paid for twice, and an in-flight job is polled rather than restarted.
Because the queue is persisted in localStorage, every open tab sees the same
items: a Web Lock (`studio.queue.pump`) makes exactly one tab the runner, and
the others wait for it and take over if it is closed. A tab that cancels or
changes the queue writes to storage; the runner adopts that and stops.

## Setup

```bash
npm install
npm --prefix client install
cp .dev.vars.example .dev.vars          # fill in provider keys

# one-time Cloudflare resources
npx wrangler d1 create subq-studio       # paste database_id into wrangler.toml
npx wrangler r2 bucket create subq-studio-assets
npm run db:migrate:remote                # applies every numbered file once (schema_migrations ledger)
npm run db:migrate:status                # ledger + pending files

# local
npm run db:migrate:local
npm run build:client                   # client/dist is what [assets] serves
npx wrangler dev                       # http://127.0.0.1:8787

# deploy
npm run build:client && npx wrangler deploy
```

`npm run db:migrate:local|remote` is `scripts/migrate.mjs`: it applies every
`migrations/NNNN_*.sql` in numeric order, records the checksum in
`schema_migrations`, and refuses to re-apply or silently accept an edited
migration. `node scripts/migrate.mjs --dry-run` shows the plan without touching
a database; `npm run db:migrate:status` prints the ledger.

Secrets (never in `wrangler.toml`): `MUAPI_API_KEY`, `REPLICATE_API_TOKEN`,
`WAVESPEED_API_KEY`, `OPENROUTER_API_KEY`, `VENICE_API_KEY`, `EXPLABS_API_KEY`,
`HUGGINGFACE_API_KEY`, `CIVITAI_API_KEY`, `JEV_API_KEY`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (plus `R2_ACCOUNT_ID` / `R2_BUCKET`
vars). Access gating uses the vars `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`;
`AUTH_MODE=open` disables the Worker's own gate for an unprotected LAN
deployment and is surfaced by `/api/health` and a warning banner in the SPA.

### Legacy import

The six pre-consolidation D1 databases can be folded in without network access:

```bash
npx wrangler d1 export <legacy-db> --remote --output=legacy-exports/<legacy-db>.sql
node scripts/import-legacy.mjs --from ./legacy-exports --out ./legacy-import.sql
npx wrangler d1 execute subq-studio --remote --file=legacy-import.sql
```

`scripts/import-legacy.mjs` is idempotent (`INSERT OR REPLACE` / `INSERT OR IGNORE`)
and also seeds the conservative `lora_library` and `prompt_guides` rows
(`scripts/seed-data.mjs`), which otherwise ship empty.

## Verify

```bash
npm test                               # worker unit + route tests (node:sqlite D1 shim + in-memory R2)
npm --prefix client test               # SPA render, primitives, queue + core tests (vitest + jsdom)
npm --prefix client run typecheck
scripts/smoke-local.sh                 # end-to-end against local D1/R2 (needs workerd; see below)
```

`scripts/smoke-local.sh` and `wrangler dev` need a working `workerd`, which is
not available on every host (on some Windows images `workerd.exe` fails to
start with a missing-DLL error). `npm test` does not need it: the Worker's
`fetch()` handler is exercised against `test/helpers/bindings.js`, a
`node:sqlite`-backed D1 shim plus an in-memory R2 bucket, so route-level tests
run anywhere Node 22+ is installed.

## API

Everything is under `/api` and protected by Cloudflare Access in production
(localhost bypasses in dev). Highlights:

- `GET /api/models?provider=&group=&category=&q=&limit=&offset=` · `GET /api/models/:provider/:id` · `POST /api/sync` (`background:true` for long harvests) · `GET /api/catalog/status`
- `GET /api/upscalers` · `POST /api/generate` · `GET /api/predictions/:provider/:id` · `POST /api/predictions/:provider/:id/cancel`
- `POST /api/outputs/save` · `POST /api/estimate`
- `POST /api/enhance` (SSE) · `POST /api/optimize` · `GET|PUT /api/llm-config` · `POST /api/llm-config/test` · `GET /api/guides`
- `GET /api/history/{runs,enhancements,stats,model-stats}` · `POST /api/history/{rate,link}` · `DELETE /api/history/runs/:id` · `PATCH /api/history/runs/:id`
- `POST /api/lora/resolve` · `GET /api/loras/{library,verifications,evidence,custom}`
- `GET /api/storage/{list,usage,file}` · `POST /api/storage/{upload,resolve}` · `DELETE /api/storage/object` (uploads always land under `uploads/`, refuse silent overwrite and SVG)
- `GET /api/balance[/:provider]` · `PUT /api/balance/:provider` · `GET /api/overview`
- `GET /api/health` · `GET /api/hf/file` · `POST /api/judge[/log]`

`/api/history/runs` accepts `since`/`until` (UTC timestamps), `rated`/`unrated`,
`min_rating`, `order`, `model_like`, and returns the extracted `prompt` next to
`input_preview`. Replicate sync uses curated collections and configured pins,
not its entire public directory. Collection records already carry the input
schema; per-model lookups are bounded and fill missing records only. The
model cap defaults to 2,000 (`REPLICATE_SYNC_MAX_MODELS`). Refresh providers
in separate requests to keep each sync within its Worker subrequest budget.
Syncs write only new, changed, or removed catalog rows. To protect the shared
D1 write quota, each provider allows one refresh at a time and waits two hours
after a successful refresh before accepting another. Generations and browsing
the stored catalog are not subject to this cooldown.

Generate and pipeline parameter controls use the per-model schema stored in the
catalog. After updating schema normalization or when a provider changes its
model options, use **Sync catalog from providers** to refresh stored schemas.
Run `node scripts/audit-catalog-schemas.mjs [provider]` with provider credentials
in the environment to check live coverage using the same adapters and
normalizer, without writing to D1 or submitting any generations. For a
production-equivalent Replicate audit, set the same pin and model-cap
configuration as the Worker. Decimal fields without a provider-defined step
nudge by `0.01` without rounding manually entered values.

## Security

- A Cloudflare Access application (`subq-studio`, self-hosted on
  `subq-studio.d33pstatetech.workers.dev/*`) gates the whole hostname at the
  edge; its policy allows only the owner's email addresses. The Worker
  verifies the Access JWT on every protected route: RS256 signature against
  the team JWKS (`https://<team>/cdn-cgi/access/certs`), issuer, audience
  (`CF_ACCESS_AUD`), expiry and not-before. Remembering that a
  header was present is not authentication. A deployment without
  `CF_ACCESS_TEAM_DOMAIN`/`CF_ACCESS_AUD` fails closed unless `AUTH_MODE=open`
  is set explicitly (reported by `/api/health` and shown as a banner in the SPA).
- CORS is same-origin by default with an `ALLOWED_ORIGINS` allow-list — never a
  wildcard. Security headers (CSP, `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy`, `Permissions-Policy`, COOP) are applied to API and SPA
  responses (`run_worker_first` routes assets through the Worker).
- Request bodies are capped by bytes (1 MB JSON; 100 MB uploads, counted while
  streaming into R2 in bounded parts rather than buffered whole), the output
  archiver refuses private/loopback/IP-literal/non-https URLs and streams
  through a byte cap, and uploads are namespaced under `uploads/` with a type
  allow-list and overwrite guard. A stored object is handed to a provider's
  ingest endpoint only up to 25 MB (that call holds it in memory); anything
  larger needs the R2 API token so it can be exposed as a presigned URL.
- Provider URLs returned by generation are treated as untrusted input: history
  and results prefer the archived R2 copy when one exists.
- Keys live only in Worker secrets and never reach the browser. LLM override
  keys entered in Settings are stored in D1 in plaintext (single-operator
  studio); prefer the named Worker secrets.
- LAN deployments: use `AUTH_MODE=open` behind a trusted network, or put
  Cloudflare Access in front of a custom domain and set `workers_dev = false`
  so the public `*.workers.dev` hostname cannot bypass the edge gate.
