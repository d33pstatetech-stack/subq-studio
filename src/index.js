/**
 * subq-studio Worker entry.
 *
 * Route table (all under /api), then static assets:
 *
 *   catalog   /api/models, /api/models/:provider/:id, /api/categories,
 *             /api/families, /api/providers, /api/sync
 *   generate  /api/generate, /api/predictions/:provider/:id[/cancel],
 *             /api/outputs/save, /api/estimate
 *   history   /api/history/*
 *   enhance   /api/enhance, /api/optimize, /api/prompts, /api/llm-config,
 *             /api/guides
 *   loras     /api/lora/resolve, /api/loras/*
 *   storage   /api/storage/*
 *   balance   /api/balance/*, /api/overview
 *   misc      /api/health, /api/hf/file, /api/judge[/log]
 *
 * Everything else is served by the [assets] binding (the SPA).
 */
import { json, withCors, isAccessAuthenticated } from './lib/http.js';
import { getProvider } from './lib/providers.js';
import { handleCatalog } from './routes/catalog.js';
import { handleGeneration } from './routes/generate.js';
import { handleHistory } from './routes/history.js';
import { handleEnhance } from './routes/enhance.js';
import { handleLoras } from './routes/loras.js';
import { handleStorage } from './routes/storage.js';
import { handleBalances } from './routes/balance.js';
import { handleMisc } from './routes/misc.js';

// Every route that spends money, writes data or reads user content needs auth.
// Health is deliberately open; localhost bypasses in dev.
const PROTECTED_PREFIXES = [
  '/api/generate', '/api/predictions', '/api/outputs', '/api/estimate', '/api/sync',
  '/api/history', '/api/enhance', '/api/optimize', '/api/prompts', '/api/llm-config',
  '/api/guides', '/api/lora', '/api/loras', '/api/storage', '/api/balance', '/api/overview',
  '/api/judge', '/api/hf', '/api/replicate', '/api/upscalers',
];

const ROUTES = [handleCatalog, handleGeneration, handleHistory, handleEnhance, handleLoras, handleStorage, handleBalances, handleMisc];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { headers: withCors(new Response(null)).headers });

    if (path.startsWith('/api/')) {
      if (PROTECTED_PREFIXES.some((p) => path.startsWith(p)) && !isAccessAuthenticated(request)) {
        return withCors(json({ error: 'Authentication required', message: 'Protected by Cloudflare Access' }, 401));
      }
      try {
        // Replicate's generic passthrough has to run before the specific routes.
        if (path.startsWith('/api/replicate/')) {
          const provider = getProvider('replicate');
          const r = await provider.proxy(
            env, path.replace('/api/replicate', '') + url.search,
            request.method, request.headers,
            request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text(),
          );
          return withCors(json(r.data, r.status));
        }
        for (const route of ROUTES) {
          const res = await route(request, env, path, url, ctx);
          if (res) return withCors(res);
        }
        return withCors(json({ error: 'Not found' }, 404));
      } catch (err) {
        console.error(err);
        return withCors(json({ error: String((err && err.message) || err) }, 500));
      }
    }

    // Static assets (the SPA), served by Cloudflare's asset pipeline.
    if (env.ASSETS) {
      let res = null
      try { res = await env.ASSETS.fetch(request) } catch { res = null } // a miss throws in some runtimes
      if (res && (res.status !== 404 || request.method !== 'GET')) return res
      // SPA fallback, explicit rather than relying on the runtime's
      // not_found_handling: an unmatched navigation path serves index.html.
      const accept = request.headers.get('Accept') || ''
      if (request.method === 'GET' && accept.includes('text/html')) {
        try {
          const indexUrl = new URL(request.url)
          indexUrl.pathname = '/'
          indexUrl.search = ''
          const indexRes = await env.ASSETS.fetch(new Request(indexUrl.toString(), { headers: request.headers }))
          if (indexRes) return indexRes
        } catch { /* fall through */ }
      }
      if (res) return res
    }
    return new Response('Not found', { status: 404 })
  },
};
