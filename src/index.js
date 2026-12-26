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
 *
 * Auth: every /api route except /api/health requires a verified Cloudflare
 * Access JWT (src/lib/access.js). /api/health stays public but answers a
 * reduced payload to unauthenticated callers.
 */
import { json, withCors, withSecurityHeaders } from './lib/http.js';
import { authenticate } from './lib/access.js';
import { getProvider } from './lib/providers.js';
import { reconcileRuns } from './lib/reconcile.js';
import { handleCatalog } from './routes/catalog.js';
import { handleGeneration } from './routes/generate.js';
import { handleHistory } from './routes/history.js';
import { handleEnhance } from './routes/enhance.js';
import { handleLoras } from './routes/loras.js';
import { handleStorage } from './routes/storage.js';
import { handleBalances } from './routes/balance.js';
import { handleMisc } from './routes/misc.js';

const ROUTES = [handleCatalog, handleGeneration, handleHistory, handleEnhance, handleLoras, handleStorage, handleBalances, handleMisc];

const UNAUTHENTICATED = new Set(['/api/health']);

/**
 * A Response returned by the ASSETS binding or an upstream fetch can have
 * immutable headers; mutating them throws. Copy it into a fresh Response when
 * that happens (the body stream is only ever consumed once, by the caller).
 */
function asMutable(res) {
  if (!res) return res;
  try {
    res.headers.set('x-subq-probe', '1');
    res.headers.delete('x-subq-probe');
    return res;
  } catch {
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
}

function finish(res, request, env) {
  const out = asMutable(res);
  withCors(out, request, env);
  return withSecurityHeaders(out);
}

export default {
  async scheduled(_event, env) {
    // A cron invocation has nobody to answer: a D1 outage must log, not reject.
    try {
      await reconcileRuns(env);
    } catch (err) {
      console.error('scheduled reconciliation failed', err);
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return finish(new Response(null, { status: 204 }), request, env);
    }

    if (path.startsWith('/api/')) {
      const auth = await authenticate(request, env);
      if (!auth.ok && !UNAUTHENTICATED.has(path)) {
        return finish(json({
          error: 'Authentication required',
          message: auth.reason || 'Protected by Cloudflare Access',
          mode: auth.mode,
        }, 401), request, env);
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
          return finish(json(r.data, r.status), request, env);
        }
        for (const route of ROUTES) {
          const res = await route(request, env, path, url, ctx, auth);
          if (res) return finish(res, request, env);
        }
        return finish(json({ error: 'Not found' }, 404), request, env);
      } catch (err) {
        const status = Number(err && err.status) || 500;
        if (status >= 500) console.error(err);
        return finish(json({ error: status === 413 ? 'Payload too large' : 'Internal error', message: String((err && err.message) || err) }, status), request, env);
      }
    }

    // Static assets (the SPA), served by Cloudflare's asset pipeline.
    // `run_worker_first = true` in wrangler.toml routes asset requests through
    // here too, so the SPA gets the same security headers and CSP.
    if (env.ASSETS) {
      let res = null;
      try { res = await env.ASSETS.fetch(request); } catch { res = null; } // a miss throws in some runtimes
      if (res && (res.status !== 404 || request.method !== 'GET')) return finish(res, request, env);
      // SPA fallback, explicit rather than relying on the runtime's
      // not_found_handling: an unmatched navigation path serves index.html.
      const accept = request.headers.get('Accept') || '';
      if (request.method === 'GET' && accept.includes('text/html')) {
        try {
          const indexUrl = new URL(request.url);
          indexUrl.pathname = '/';
          indexUrl.search = '';
          const indexRes = await env.ASSETS.fetch(new Request(indexUrl.toString(), { headers: request.headers }));
          if (indexRes) return finish(indexRes, request, env);
        } catch { /* fall through */ }
      }
      if (res) return finish(res, request, env);
    }
    return finish(new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }), request, env);
  },
};
