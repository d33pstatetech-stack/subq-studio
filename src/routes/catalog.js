/**
 * Catalog routes: the unified model browser.
 *
 *   GET  /api/models                 ?provider=&group=&family=&q=&limit=&offset=
 *   GET  /api/models/:provider/:id   one model + its parameter schema
 *   GET  /api/categories            distinct categories (optionally per provider)
 *   GET  /api/families              distinct families
 *   GET  /api/providers             capability matrix
 *   GET  /api/upscalers             models that accept an existing asset
 *   GET  /api/catalog/status        sync state + progress per provider
 *   POST /api/sync                  re-harvest one or all provider catalogs
 */
import { json, intParam, readJson, safeDecode } from '../lib/http.js';
import { getProvider, PROVIDER_IDS } from '../lib/providers.js';
import { syncProvider, readCatalogMeta } from '../lib/catalog.js';
import { mediaInputParams } from '../lib/params.js';

// Names that mean "post-process an existing asset" rather than "generate".
// Ranked, not filtered: a model called "enhance" with no media input is still
// dropped, but a plain upscaler that happens to be called "super" is kept.
const UPSCALE_HINTS = [
  [/upscal/i, 6], [/super[-_ ]?res/i, 6], [/enhanc/i, 4], [/restor/i, 4],
  [/sharpen/i, 3], [/\bhd\b|high[-_ ]?res/i, 3], [/interpolat/i, 2], [/\bclean/i, 2],
];
function upscaleScore(row, inputParams) {
  const hay = `${row.id} ${row.name} ${row.category || ''} ${row.family || ''}`;
  let score = 0;
  for (const [re, pts] of UPSCALE_HINTS) if (re.test(hay)) score += pts;
  if (inputParams.some((p) => p.kind === 'image')) score += 2;
  if (row.group_of === 'image') score += 1;
  return score;
}

export async function handleCatalog(request, env, path, url, ctx) {
  // ─── GET /api/models ───
  if (path === '/api/models' && request.method === 'GET') {
    const provider = url.searchParams.get('provider');
    const group = url.searchParams.get('group');
    const family = url.searchParams.get('family');
    const category = url.searchParams.get('category');
    const q = url.searchParams.get('q');
    const limit = intParam(url.searchParams.get('limit'), 500, 1, 2000);
    const offset = intParam(url.searchParams.get('offset'), 0, 0, 1e9);
    const conds = ['is_active = 1']; const vals = [];
    if (provider) { conds.push('provider = ?'); vals.push(provider); }
    if (group) { conds.push('group_of = ?'); vals.push(group); }
    if (family) { conds.push('family = ?'); vals.push(family); }
    if (category) { conds.push('category = ?'); vals.push(category); }
    // T-076: an unindexed LIKE '%q%' is fine at this catalog size; switch to
    // FTS5 if the catalog ever grows past a few thousand rows.
    if (q) {
      conds.push('(name LIKE ? OR description LIKE ? OR id LIKE ? OR family LIKE ?)');
      const s = `%${q}%`; vals.push(s, s, s, s);
    }
    try {
      const { results } = await env.DB.prepare(
        `SELECT provider, id, name, description, category, family, group_of, cost, cost_currency, dynamic_pricing,
                endpoint, playground_url, run_count, is_official, version_id
         FROM models WHERE ${conds.join(' AND ')}
         ORDER BY run_count DESC, name ASC, provider ASC, id ASC LIMIT ? OFFSET ?`
      ).bind(...vals, limit, offset).all();
      const total = await env.DB.prepare(`SELECT COUNT(*) AS c FROM models WHERE ${conds.join(' AND ')}`).bind(...vals).first();
      // The write signal travels with the list, so a partial sync is visible
      // to the UI without a second request.
      const sync = await readCatalogMeta(env, provider || null);
      return json({ models: results || [], total: total?.c || 0, limit, offset, sync });
    } catch (e) {
      return json({ error: 'Catalog unavailable: ' + (e.message || 'unknown') }, 500);
    }
  }

  // ─── GET /api/models/:provider/:id ───
  {
    const m = path.match(/^\/api\/models\/([a-z0-9_-]+)\/(.+)$/);
    if (m && request.method === 'GET') {
      const provider = safeDecode(m[1]);
      const id = safeDecode(m[2]);
      if (provider === null || id === null) return json({ error: 'malformed model path' }, 400);
      if (!getProvider(provider)) return json({ error: 'unknown provider' }, 404);
      try {
        const model = await env.DB.prepare('SELECT * FROM models WHERE provider = ? AND id = ?').bind(provider, id).first();
        if (!model) return json({ error: 'Model not found' }, 404);
        const p = await env.DB.prepare('SELECT schema_json, defaults_json FROM model_params WHERE provider = ? AND model_id = ?').bind(provider, id).first();
        let paramSchema = { params: {}, defaults: {} };
        if (p) {
          try {
            paramSchema = {
              params: JSON.parse(p.schema_json || '{}'),
              defaults: JSON.parse(p.defaults_json || '{}'),
            };
          } catch { /* keep empty */ }
        }
        return json({ model, paramSchema });
      } catch (e) {
        return json({ error: 'Schema lookup failed: ' + (e.message || 'unknown') }, 500);
      }
    }
  }

  // ─── GET /api/categories & /api/families ───
  if ((path === '/api/categories' || path === '/api/families') && request.method === 'GET') {
    const col = path === '/api/categories' ? 'category' : 'family';
    const provider = url.searchParams.get('provider');
    const group = url.searchParams.get('group');
    const where = `is_active = 1 AND ${col} IS NOT NULL AND ${col} != ''` + (provider ? ' AND provider = ?' : '') + (group ? ' AND group_of = ?' : '');
    const stmt = env.DB.prepare(`SELECT ${col} AS v, COUNT(*) AS c FROM models WHERE ${where} GROUP BY ${col} ORDER BY c DESC, v ASC`);
    const args = [provider, group].filter(Boolean);
    const { results } = await (args.length ? stmt.bind(...args) : stmt).all();
    return json({ [path === '/api/categories' ? 'categories' : 'families']: results || [] });
  }

  // ─── GET /api/providers ─── capability matrix, so the UI never hardcodes it
  if (path === '/api/providers' && request.method === 'GET') {
    return json({
      providers: PROVIDER_IDS.map((id) => {
        const p = getProvider(id);
        return {
          id, label: p.label, secretName: p.secretName, usesCatalog: p.usesCatalog,
          configured: !!p.apiKey(env),
          generations: true, balance: typeof p.balance === 'function',
        };
      }),
    });
  }

  // ─── GET /api/catalog/status ─── sync signal + progress, safe to poll.
  if (path === '/api/catalog/status' && request.method === 'GET') {
    const provider = url.searchParams.get('provider');
    if (provider && !getProvider(provider)) return json({ error: 'unknown provider' }, 404);
    return json({ providers: await readCatalogMeta(env, provider || null) });
  }

  // ─── GET /api/upscalers ─── models that can post-process an existing asset.
  // A model qualifies when its schema declares a media input (image/video/
  // audio). Ranked so upscale/enhance/restore models surface first. The
  // client fills that input with the previous stage's output.
  if (path === '/api/upscalers' && request.method === 'GET') {
    const provider = url.searchParams.get('provider');
    const limit = intParam(url.searchParams.get('limit'), 100, 1, 300);
    const conds = ['m.is_active = 1',
      `(mp.schema_json LIKE '%"image%' OR mp.schema_json LIKE '%video_url%' OR mp.schema_json LIKE '%audio_url%' OR mp.schema_json LIKE '%mask%')`];
    const vals = [];
    if (provider) { conds.push('m.provider = ?'); vals.push(provider); }
    try {
      const { results } = await env.DB.prepare(
        `SELECT m.provider, m.id, m.name, m.category, m.family, m.group_of, m.cost, m.cost_currency, m.run_count, mp.schema_json
         FROM models m JOIN model_params mp ON mp.provider = m.provider AND mp.model_id = m.id
         WHERE ${conds.join(' AND ')} LIMIT 2000`
      ).bind(...vals).all();
      const rows = [];
      for (const r of results || []) {
        let schema = null;
        try { schema = JSON.parse(r.schema_json || '{}'); } catch { schema = null; }
        const inputParams = mediaInputParams(schema);
        if (!inputParams.length) continue;
        const row = { provider: r.provider, id: r.id, name: r.name, category: r.category, family: r.family, group_of: r.group_of, cost: r.cost, cost_currency: r.cost_currency, run_count: r.run_count, inputParams };
        rows.push({ ...row, score: upscaleScore(row, inputParams) });
      }
      rows.sort((a, b) => b.score - a.score || b.run_count - a.run_count || a.name.localeCompare(b.name));
      return json({ upscalers: rows.slice(0, limit) });
    } catch (e) {
      return json({ error: 'Upscaler lookup failed: ' + (e.message || 'unknown') }, 500);
    }
  }

  // ─── POST /api/sync ───
  if (path === '/api/sync' && request.method === 'POST') {
    const parsed = await readJson(request);
    const body = parsed && typeof parsed === 'object' ? parsed : {};
    const name = String(body.provider || '').toLowerCase();
    const targets = name ? [getProvider(name)] : PROVIDER_IDS.map(getProvider);
    if (targets.some((t) => !t)) return json({ error: 'unknown provider' }, 404);
    const extra = {
      extraModels: Array.isArray(body.extraModels) ? body.extraModels.map(String).slice(0, 100) : undefined,
      maxModels: body.maxModels,
      concurrency: body.concurrency,
    };
    // A long Replicate harvest can run after the response; the client polls
    // GET /api/catalog/status for the signal and the progress counters.
    const background = body.background === true || body.background === '1' || body.background === 1;
    if (targets.length === 1) return syncProvider(env, targets[0], extra, background ? ctx : null);
    const results = [];
    for (const p of targets) {
      try {
        const res = await syncProvider(env, p, extra, background ? ctx : null);
        results.push({ provider: p.id, status: res.status, body: await res.json() });
      } catch (e) {
        results.push({ provider: p.id, status: 500, body: { error: String(e.message || e), sync_state: 'failed' } });
      }
    }
    if (!background) return json({ results });
    const providers = results.filter((r) => r.status === 202).map((r) => r.provider);
    return json({ ok: providers.length > 0, background: true, providers, results, status_url: '/api/catalog/status' },
      providers.length ? 202 : results.some((r) => r.status >= 500) ? 503 : 429);
  }

  return null;
}
