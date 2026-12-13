/**
 * Balance / overview routes: the dashboard's job, folded into the studio.
 *
 *   GET /api/balance              all providers
 *   GET /api/balance/:provider    ?refresh=1
 *   PUT /api/balance/:provider    {value, note} manual fallback (replicate)
 *   GET /api/overview             links + provider status, one round trip
 */
import { json, readJson } from '../lib/http.js';
import { PROVIDER_IDS, getProvider } from '../lib/providers.js';

const CACHE_TTL_MS = 10 * 60 * 1000;
const BALANCEABLE = ['muapi', 'wavespeed', 'replicate'];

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

async function readManual(env, provider) {
  try {
    return await env.DB.prepare('SELECT value, note, updated_at FROM manual_balances WHERE provider=?').bind(provider).first();
  } catch { return null; }
}

async function fetchMuapi(env) {
  const key = env.MUAPI_API_KEY || '';
  if (!key) return { provider: 'muapi', source: 'unconfigured', balance: null, hint: 'Set MUAPI_API_KEY' };
  try {
    const r = await fetch('https://api.muapi.ai/api/v1/account/balance', { headers: { 'x-api-key': key } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { provider: 'muapi', source: 'live', balance: null, error: j.message || `HTTP ${r.status}` };
    const balance = typeof j.balance === 'number' ? j.balance : (j.data && j.data.balance) ?? null;
    return { provider: 'muapi', source: 'live', balance, currency: 'credits/USD', asOf: new Date().toISOString() };
  } catch (e) {
    return { provider: 'muapi', source: 'live', balance: null, error: String(e.message || e) };
  }
}

async function fetchReplicate(env) {
  const token = env.REPLICATE_API_TOKEN || '';
  const manual = await readManual(env, 'replicate');
  if (!token) {
    return { provider: 'replicate', source: manual ? 'manual' : 'unconfigured', manual, billingUrl: 'https://replicate.com/account/billing', hint: 'No public balance API; set a manual value or REPLICATE_API_TOKEN for a token check.' };
  }
  try {
    const r = await fetch('https://api.replicate.com/v1/account', { headers: { Authorization: 'Bearer ' + token } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { provider: 'replicate', source: 'live-error', tokenValid: false, manual, error: j.detail || `HTTP ${r.status}`, billingUrl: 'https://replicate.com/account/billing' };
    return { provider: 'replicate', source: manual ? 'manual' : 'token-valid', tokenValid: true, username: j.username || j.name || null, manual, billingUrl: 'https://replicate.com/account/billing', note: 'No public balance API; enter balance manually from the billing page.' };
  } catch (e) {
    return { provider: 'replicate', source: 'live-error', tokenValid: null, manual, error: String(e.message || e), billingUrl: 'https://replicate.com/account/billing' };
  }
}

async function fetchProvider(env, id, refresh) {
  const cached = await readCache(env, id);
  if (cached && cached.fresh && !refresh) return { ...cached.data, cached: true };
  let data;
  if (id === 'muapi') data = await fetchMuapi(env);
  else if (id === 'wavespeed') data = await getProvider('wavespeed').balance(env);
  else if (id === 'replicate') data = await fetchReplicate(env);
  else data = { provider: id, error: 'unknown provider' };
  if (data.source === 'live' || data.source === 'token-valid') await writeCache(env, id, data);
  return { ...data, cached: false };
}

export async function handleBalances(request, env, path, url) {
  if (path === '/api/balance' && request.method === 'GET') {
    const refresh = url.searchParams.get('refresh') === '1';
    const out = {};
    for (const p of BALANCEABLE) out[p] = await fetchProvider(env, p, refresh);
    return json({ balances: out });
  }
  const m = path.match(/^\/api\/balance\/([a-z]+)$/);
  if (m) {
    const provider = m[1];
    if (!BALANCEABLE.includes(provider)) return json({ error: 'unknown provider' }, 404);
    if (request.method === 'GET') return json(await fetchProvider(env, provider, url.searchParams.get('refresh') === '1'));
    if (request.method === 'PUT') {
      const body = await readJson(request);
      if (!body) return json({ error: 'Invalid JSON' }, 400);
      const value = body.value === null || body.value === undefined ? null : Number(body.value);
      if (value !== null && !Number.isFinite(value)) return json({ error: 'value must be a number or null' }, 400);
      await env.DB.prepare("INSERT OR REPLACE INTO manual_balances (provider, value, note, updated_at) VALUES (?, ?, ?, datetime('now'))")
        .bind(provider, value, String(body.note || '').slice(0, 500)).run();
      try { await env.DB.prepare('DELETE FROM balance_cache WHERE provider=?').bind(provider).run(); } catch { /* ignore */ }
      return json({ ok: true });
    }
  }

  // ─── GET /api/overview ─── one call for the app shell
  if (path === '/api/overview' && request.method === 'GET') {
    let stats = {};
    try {
      stats = await env.DB.prepare(
        'SELECT (SELECT COUNT(*) FROM runs) AS runs, (SELECT COUNT(*) FROM runs WHERE r2_keys_json != \'[]\') AS archived, (SELECT COUNT(*) FROM enhancements) AS enhancements, (SELECT COUNT(*) FROM lora_library) AS loras'
      ).first() || {};
    } catch { stats = {}; }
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
