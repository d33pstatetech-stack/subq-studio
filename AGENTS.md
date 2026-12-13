# AGENTS.md — subq-studio

Consolidated generative-media console (MuAPI / Replicate / WaveSpeed) on
Cloudflare Workers. Worker at `src/`, SPA at `client/`.

## Ground rules

- Work in the devbox for anything Node (`/srv/ai-tools/devbox/run.sh`): the host
  has no Node.
- One provider interface (`src/lib/providers.js`). Never branch on a provider
  name in a route; add behaviour to the adapter or the interface.
- One identity rule for LoRAs (`normName` in `src/lib/lora.js` and
  `client/src/lib/lora.ts` must stay in lockstep) and one evidence rule.
- History writes are fire-and-forget (`bg()`): they must never break a
  generation.
- R2 is the only asset store (`MEDIA` binding). Never add a second bucket.
- Migrations are additive: new numbered files alongside `0001_init.sql`.

## What an agent will get wrong

- `client/dist` is git-ignored; `[assets]` serves it. Run `npm run build:client`
  before `wrangler deploy` or the SPA will be stale/missing.
- `wrangler.toml` needs `binding = "ASSETS"` in `[assets]` for `env.ASSETS` to
  exist in the Worker; without it the SPA fallback cannot run.
- Replicate sends `{version, input}`; MuAPI/WaveSpeed send the params object
  directly with the prompt merged in. `src/routes/generate.js` is the one place
  that knows this.
- Only `choices[0].delta.content` is the enhanced prompt. `reasoning_content`
  is chain-of-thought and must never be persisted or shown as the result.
- A 200 from an LLM can still be a refusal. `enhancementRejectReason` guards it.
- The smoke test needs the client built first (it checks the SPA).

## Verify

```bash
npm test                          # worker unit tests
npm --prefix client test          # SPA render tests
npm --prefix client run typecheck
scripts/smoke-local.sh            # e2e against local D1/R2
```
