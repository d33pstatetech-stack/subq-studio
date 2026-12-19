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
      http.js             JSON/CORS/auth, history writers, R2 archiver + range serving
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
  migrations/0001_init.sql  the entire schema
  test/worker.test.js       unit tests for the shared logic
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

R2 (`MEDIA`) holds every generated asset, upload and archived output under
`<provider>/<yyyymmdd>/<model>-<time>-<job>-<n>.<ext>`.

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

The queue is client-driven because the Worker is request-driven and the poll
loop already is; a server queue would need a Durable Object or cron trigger.
Closing the tab pauses the queue and it resumes on the next load.

## Setup

```bash
npm install
npm --prefix client install
cp .dev.vars.example .dev.vars          # fill in provider keys

# one-time Cloudflare resources
npx wrangler d1 create subq-studio       # paste database_id into wrangler.toml
npx wrangler r2 bucket create subq-studio-assets
npm run db:migrate:remote

# local
npm run db:migrate:local
npm run build:client                   # client/dist is what [assets] serves
npx wrangler dev                       # http://127.0.0.1:8787

# deploy
npm run build:client && npx wrangler deploy
```

Secrets (never in `wrangler.toml`): `MUAPI_API_KEY`, `REPLICATE_API_TOKEN`,
`WAVESPEED_API_KEY`, `OPENROUTER_API_KEY`, `VENICE_API_KEY`, `EXPLABS_API_KEY`,
`HUGGINGFACE_API_KEY`, `CIVITAI_API_KEY`, `JEV_API_KEY`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (plus `R2_ACCOUNT_ID` as a var).

## Verify

```bash
npm test                               # worker unit tests
npm --prefix client test               # SPA render + queue tests (vitest + jsdom)
npm --prefix client run typecheck
scripts/smoke-local.sh                 # end-to-end against local D1/R2
```

## API

Everything is under `/api` and protected by Cloudflare Access in production
(localhost bypasses in dev). Highlights:

- `GET /api/models?provider=&group=&q=` · `GET /api/models/:provider/:id` · `POST /api/sync`
- `GET /api/upscalers` · `POST /api/generate` · `GET /api/predictions/:provider/:id` · `POST /api/predictions/:provider/:id/cancel`
- `POST /api/outputs/save` · `POST /api/estimate`
- `POST /api/enhance` (SSE) · `POST /api/optimize` · `GET|PUT /api/llm-config` · `GET /api/guides`
- `GET /api/history/{runs,enhancements,stats,model-stats}` · `POST /api/history/{rate,link}`
- `POST /api/lora/resolve` · `GET /api/loras/{library,verifications,evidence,custom}`
- `GET /api/storage/{list,usage,file}` · `POST /api/storage/{upload,resolve}` · `DELETE /api/storage/object`
- `GET /api/balance[/:provider]` · `PUT /api/balance/:provider` · `GET /api/overview`
- `GET /api/health` · `GET /api/hf/file` · `POST /api/judge[/log]`

## Security

- Cloudflare Access in front of the Worker; the Worker re-checks
  `Cf-Access-Jwt-Assertion` on every protected route as defense in depth.
- Keys live only in Worker secrets and never reach the browser.
- LAN deployments: bind behind Access or a trusted reverse proxy; never
  port-forward the Worker directly.
