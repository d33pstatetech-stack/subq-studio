/**
 * Balance / overview routes: the dashboard's job, folded into the studio.
 *
 *   GET /api/balance              all providers (fetched in parallel)
 *   GET /api/balance/:provider    ?refresh=1
 *   PUT /api/balance/:provider    {value, note} manual fallback (replicate)
 *   GET /api/overview             links + provider status + the shared stats
 */
import { json, readJson } from '../lib/http.js';
import { PROVIDER_IDS, getProvider } from '../lib/providers.js';
import { statsResponse } from '../lib/stats.js';

const CACHE_TTL_MS = 10 * 60 * 1000;   // D1 cache: one live fetch per 10 minutes
const ISOLATE_TTL_MS = 30 * 1000;     // per-isolate cache: one D1 read per 30s
const isolateCache = new Map();       // provider -> { at, data }

const balanceable = () => PROVIDER_IDS.filter((id) => {
  const p = getProvider(id);
  return p && typeof p.balance === 'function';
});

async function readCache(env, provider) {
  try {
    const row = await env.DB.prepare('SELECT json, updated_at FROM balance_cache WHERE provider=?').bind(provider).first();
    if (!row) return null;
    const age = Date.now() - Date.parse(row.updated_at + 'Z');
    return { data: JSON.parse(row.json), ageMs: age, fresh: age < CACHE_TTL_MS };
  } catch { return null; }
}

async function writeCache(env, provider, data) {
  try {
    await env.DB.prepare("INSERT OR REPLACE INTO balance_cache (provider, json, updated_at) VALUES (?, ?, datetime('now'))")
      .bind(provider, JSON.stringify(data)).run();
  } catch { /* cache is best effort */ }
}

async function fetchProvider(env, id, refresh) {
  const provider = getProvider(id);
  if (!provider || typeof provider.balance !== 'function') {
    return { provider: id, source: 'unsupported', balance: null, error: 'this provider exposes no balance API' };
  }
  if (!refresh) {
    const hit = isolateCache.get(id);
    if (hit && Date.now() - hit.at < ISOLATE_TTL_MS) return { ...hit.data, cached: true };
  }
  const cached = await readCache(env, id);
  if (cached && cached.fresh && !refresh) {
    isolateCache.set(id, { at: Date.now(), data: cached.data });
    return { ...cached.data, cached: true };
  }
  // The adapter owns the upstream call (MuAPI credits, WaveSpeed balance,
  // Replicate token check + manual value).
  const data = await provider.balance(env);
  if (data.source === 'live' || data.source === 'token-valid') await writeCache(env, id, data);
  isolateCache.set(id, { at: Date.now(), data });
  return { ...data, cached: false };
}

export async function handleBalances(request, env, path, url) {
  if (path === '/api/balance' && request.method === 'GET') {
    const refresh = url.searchParams.get('refresh') === '1';
    const ids = balanceable();
    const results = await Promise.all(ids.map((p) => fetchProvider(env, p, refresh)));
    const out = {};
    ids.forEach((id, i) => { out[id] = results[i]; });
    return json({ balances: out });
  }
  const m = path.match(/^\/api\/balance\/([a-z]+)$/);
  if (m) {
    const provider = m[1];
    if (!balanceable().includes(provider)) return json({ error: 'unknown provider' }, 404);
    if (request.method === 'GET') return json(await fetchProvider(env, provider, url.searchParams.get('refresh') === '1'));
    if (request.method === 'PUT') {
      const body = await readJson(request);
      if (!body) return json({ error: 'Invalid JSON' }, 400);
      const value = body.value === null || body.value === undefined ? null : Number(body.value);
      if (value !== null && !Number.isFinite(value)) return json({ error: 'value must be a number or null' }, 400);
      await env.DB.prepare("INSERT OR REPLACE INTO manual_balances (provider, value, note, updated_at) VALUES (?, ?, ?, datetime('now'))")
        .bind(provider, value, String(body.note || '').slice(0, 500)).run();
      try { await env.DB.prepare('DELETE FROM balance_cache WHERE provider=?').bind(provider).run(); } catch { /* ignore */ }
      isolateCache.delete(provider);
      return json({ ok: true });
    }
  }

  // ─── GET /api/overview ─── one call for the app shell
  if (path === '/api/overview' && request.method === 'GET') {
    // The numbers come from the same source as /api/history/stats.
    const statsRes = await statsResponse(env);
    let stats = {};
    try { stats = await statsRes.json(); } catch { stats = {}; }
    return json({
      providers: PROVIDER_IDS.map((id) => {
        const p = getProvider(id);
        return { id, label: p.label, configured: !!p.apiKey(env) };
      }),
      storage: { r2: !!env.MEDIA },
      stats,
      links: [
        { id: 'muapi-billing', title: 'MuAPI Billing', url: 'https://muapi.ai/dashboard/billing', kind: 'billing' },
        { id: 'replicate-billing', title: 'Replicate Billing', url: 'https://replicate.com/account/billing', kind: 'billing' },
        { id: 'wavespeed-billing', title: 'WaveSpeed Billing', url: 'https://wavespeed.ai/billing', kind: 'billing' },
      ],
    });
  }

  return null;
}
