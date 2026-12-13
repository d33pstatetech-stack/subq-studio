/**
 * Catalog routes: the unified model browser.
 *
 *   GET  /api/models                 ?provider=&group=&family=&q=&limit=&offset=
 *   GET  /api/models/:provider/:id   one model + its parameter schema
 *   GET  /api/categories            distinct categories (optionally per provider)
 *   GET  /api/families              distinct families
 *   POST /api/sync                  re-harvest one or all provider catalogs
 */
import { json, intParam, withCors } from '../lib/http.js';
import { getProvider, PROVIDER_IDS } from '../lib/providers.js';
import { syncProvider } from '../lib/catalog.js';

export async function handleCatalog(request, env, path, url) {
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
    if (q) {
      conds.push('(name LIKE ? OR description LIKE ? OR id LIKE ? OR family LIKE ?)');
      const s = `%${q}%`; vals.push(s, s, s, s);
    }
    try {
      const { results } = await env.DB.prepare(
        `SELECT provider, id, name, description, category, family, group_of, cost, cost_currency, dynamic_pricing,
                endpoint, playground_url, run_count, is_official, version_id
         FROM models WHERE ${conds.join(' AND ')}
         ORDER BY run_count DESC, name ASC LIMIT ? OFFSET ?`
      ).bind(...vals, limit, offset).all();
      const total = await env.DB.prepare(`SELECT COUNT(*) AS c FROM models WHERE ${conds.join(' AND ')}`).bind(...vals).first();
      return json({ models: results || [], total: total?.c || 0, limit, offset });
    } catch (e) {
      return json({ error: 'Catalog unavailable: ' + (e.message || 'unknown') }, 500);
    }
  }

  // ─── GET /api/models/:provider/:id ───
  {
    const m = path.match(/^\/api\/models\/([a-z0-9_-]+)\/(.+)$/);
    if (m && request.method === 'GET') {
      const provider = decodeURIComponent(m[1]);
      const id = decodeURIComponent(m[2]);
      if (!getProvider(provider)) return json({ error: 'unknown provider' }, 404);
      try {
        const model = await env.DB.prepare('SELECT * FROM models WHERE provider = ? AND id = ?').bind(provider, id).first();
        if (!model) return json({ error: 'Model not found' }, 404);
        const p = await env.DB.prepare('SELECT schema_json, defaults_json FROM model_params WHERE provider = ? AND model_id = ?').bind(provider, id).first();
        let paramSchema = { params: {}, defaults: {} };
        if (p) {
          try { paramSchema = { params: JSON.parse(p.schema_json || '{}'), defaults: JSON.parse(p.defaults_json || '{}') }; } catch { /* keep empty */ }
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
    const where = `${col} IS NOT NULL AND ${col} != ''` + (provider ? ' AND provider = ?' : '');
    const stmt = env.DB.prepare(`SELECT ${col} AS v, COUNT(*) AS c FROM models WHERE ${where} GROUP BY ${col} ORDER BY c DESC`);
    const { results } = await (provider ? stmt.bind(provider) : stmt).all();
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

  // ─── POST /api/sync ───
  if (path === '/api/sync' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch { /* all providers */ }
    const name = String(body.provider || '').toLowerCase();
    const targets = name ? [getProvider(name)] : PROVIDER_IDS.map(getProvider);
    if (targets.some((t) => !t)) return json({ error: 'unknown provider' }, 404);
    const results = [];
    for (const p of targets) {
      try {
        const res = await syncProvider(env, p);
        results.push({ provider: p.id, status: res.status, body: await res.json() });
      } catch (e) {
        results.push({ provider: p.id, status: 500, body: { error: String(e.message || e) } });
      }
    }
    if (targets.length === 1) return json(results[0].body, results[0].status);
    return json({ results });
  }

  return null;
}
