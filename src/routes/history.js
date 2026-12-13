/**
 * History routes: one run log and one enhancement log for the whole studio.
 *
 *   GET    /api/history/runs            ?provider=&model=&status=&rated=&min_rating=&order=newest|top&limit=&offset=
 *   DELETE /api/history/runs/:id       drop a run + its archived R2 objects
 *   GET    /api/history/enhancements    ?kind=&model_like=&limit=
 *   GET    /api/history/stats
 *   GET    /api/history/model-stats     ?provider=&limit=
 *   POST   /api/history/rate           {id | provider+external_job_id, rating}
 *   POST   /api/history/link           {provider, external_job_id, enhancement_id}
 */
import { json, readJson, intParam } from '../lib/http.js';

const RUN_COLS = `id, source_app, provider, model, enhancement_id, external_job_id, status,
  substr(input_json, 1, 4000) AS input_preview, loras_json, output_urls_json, r2_keys_json,
  rating, notes, cost_hint, created_at, updated_at`;

export async function handleHistory(request, env, path, url) {
  // ─── GET /api/history/runs ───
  if (path === '/api/history/runs' && request.method === 'GET') {
    const limit = intParam(url.searchParams.get('limit'), 50, 1, 200);
    const offset = intParam(url.searchParams.get('offset'), 0, 0, 1e9);
    const conds = [], vals = [];
    for (const [k, col] of [['provider', 'provider'], ['model', 'model'], ['source_app', 'source_app'], ['status', 'status']]) {
      const v = url.searchParams.get(k);
      if (v) { conds.push(`${col} = ?`); vals.push(v); }
    }
    if (url.searchParams.get('model_like')) { conds.push('model LIKE ?'); vals.push(`%${url.searchParams.get('model_like')}%`); }
    if (url.searchParams.get('rated')) conds.push('rating IS NOT NULL');
    if (url.searchParams.get('unrated')) conds.push('rating IS NULL');
    const minRating = parseInt(url.searchParams.get('min_rating') || '', 10);
    if (minRating >= 1 && minRating <= 5) { conds.push('rating >= ?'); vals.push(minRating); }
    if (url.searchParams.get('with_outputs')) conds.push(`(output_urls_json NOT IN ('[]', '') OR r2_keys_json NOT IN ('[]', ''))`);
    const order = url.searchParams.get('order') === 'top' ? 'ORDER BY rating IS NULL, rating DESC, created_at DESC' : 'ORDER BY created_at DESC';
    try {
      const { results } = await env.DB.prepare(
        `SELECT ${RUN_COLS} FROM runs${conds.length ? ' WHERE ' + conds.join(' AND ') : ''} ${order} LIMIT ? OFFSET ?`
      ).bind(...vals, limit, offset).all();
      const total = await env.DB.prepare(`SELECT COUNT(*) AS c FROM runs${conds.length ? ' WHERE ' + conds.join(' AND ') : ''}`).bind(...vals).first();
      return json({ runs: results || [], total: total?.c || 0, limit, offset });
    } catch (e) {
      if (/no such table/i.test(String(e.message))) return json({ runs: [], total: 0 });
      return json({ error: e.message }, 500);
    }
  }

  // ─── DELETE /api/history/runs/:id ───
  {
    const m = path.match(/^\/api\/history\/runs\/([^/]+)$/);
    if (m && request.method === 'DELETE') {
      const raw = decodeURIComponent(m[1]);
      if (!/^\d+$/.test(raw)) return json({ error: 'id must be a positive integer' }, 400);
      const id = Number(raw);
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'id must be a positive integer' }, 400);
      let row;
      try { row = await env.DB.prepare('SELECT id, r2_keys_json FROM runs WHERE id = ?').bind(id).first(); }
      catch (e) { return json({ error: 'DB error: ' + String(e.message || e).slice(0, 200) }, 500); }
      if (!row) return json({ error: 'Run not found' }, 404);
      let keys = [];
      try { const parsed = JSON.parse(row.r2_keys_json || '[]'); if (Array.isArray(parsed)) keys = parsed.map(String).filter(Boolean); } catch { keys = []; }
      try { await env.DB.prepare('DELETE FROM runs WHERE id = ?').bind(id).run(); }
      catch (e) { return json({ error: 'DB error: ' + String(e.message || e).slice(0, 200) }, 500); }
      // R2 removal is best-effort: failing it must not lose the delete itself.
      const r2Errors = [];
      let r2Deleted = 0;
      if (keys.length) {
        if (!env.MEDIA) r2Errors.push('MEDIA not bound; ' + keys.length + ' object(s) left behind');
        else for (const key of keys) {
          try { await env.MEDIA.delete(key); r2Deleted += 1; }
          catch (e) { r2Errors.push(key + ': ' + String(e.message || e).slice(0, 160)); }
        }
      }
      return json({ ok: true, id, r2Deleted, r2Errors });
    }
  }

  // ─── GET /api/history/enhancements ───
  if (path === '/api/history/enhancements' && request.method === 'GET') {
    const limit = intParam(url.searchParams.get('limit'), 50, 1, 200);
    const kind = url.searchParams.get('kind') || 'enhanced';
    const conds = ['kind = ?'], vals = [kind];
    if (url.searchParams.get('model_like')) { conds.push('target_model LIKE ?'); vals.push(`%${url.searchParams.get('model_like')}%`); }
    try {
      const { results } = await env.DB.prepare(
        `SELECT id, source_app, kind, substr(raw_prompt, 1, 2000) AS raw_prompt, substr(enhanced_prompt, 1, 6000) AS enhanced_prompt,
                target_provider, target_model, llm_provider, llm_model, template_version, created_at
         FROM enhancements WHERE ${conds.join(' AND ')} ORDER BY created_at DESC LIMIT ?`
      ).bind(...vals, limit).all();
      return json({ enhancements: results || [], total: results ? results.length : 0 });
    } catch (e) {
      if (/no such table/i.test(String(e.message))) return json({ enhancements: [], total: 0 });
      return json({ error: e.message }, 500);
    }
  }

  // ─── GET /api/history/stats ───
  if (path === '/api/history/stats' && request.method === 'GET') {
    try {
      const total = await env.DB.prepare('SELECT COUNT(*) AS c FROM runs').first();
      const withR2 = await env.DB.prepare("SELECT COUNT(*) AS c FROM runs WHERE r2_keys_json != '[]'").first();
      const rated = await env.DB.prepare('SELECT COUNT(*) AS c, AVG(rating) AS avg FROM runs WHERE rating IS NOT NULL').first();
      const enh = await env.DB.prepare('SELECT COUNT(*) AS c FROM enhancements').first();
      const byProv = await env.DB.prepare('SELECT provider, COUNT(*) AS c FROM runs GROUP BY provider ORDER BY c DESC').all();
      const byModel = await env.DB.prepare('SELECT model, COUNT(*) AS c FROM runs GROUP BY model ORDER BY c DESC LIMIT 15').all();
      const topRated = await env.DB.prepare('SELECT model, AVG(rating) AS avg, COUNT(*) AS c FROM runs WHERE rating IS NOT NULL GROUP BY model HAVING c >= 2 ORDER BY avg DESC LIMIT 10').all();
      return json({
        runs: total?.c || 0, with_r2: withR2?.c || 0,
        rated: rated?.c || 0, avg_rating: rated?.avg != null ? Math.round(rated.avg * 100) / 100 : null,
        enhancements: enh?.c || 0,
        by_provider: byProv.results || [], by_model: byModel.results || [], top_rated_models: topRated.results || [],
      });
    } catch (e) {
      if (/no such table/i.test(String(e.message))) return json({ runs: 0, enhancements: 0 });
      return json({ error: e.message }, 500);
    }
  }

  // ─── GET /api/history/model-stats ───
  if (path === '/api/history/model-stats' && request.method === 'GET') {
    const limit = intParam(url.searchParams.get('limit'), 50, 1, 200);
    const conds = [], vals = [];
    const provider = url.searchParams.get('provider');
    if (provider) { conds.push('provider = ?'); vals.push(provider); }
    try {
      const { results } = await env.DB.prepare(
        `SELECT model, provider, COUNT(*) AS runs, AVG(rating) AS avg_rating FROM runs${conds.length ? ' WHERE ' + conds.join(' AND ') : ''} GROUP BY model ORDER BY runs DESC LIMIT ?`
      ).bind(...vals, limit).all();
      return json((results || []).filter((r) => r && r.model).map((r) => ({
        model: r.model, provider: r.provider, runs: Number(r.runs) || 0,
        avg_rating: r.avg_rating == null ? null : Number(r.avg_rating),
      })));
    } catch (e) {
      if (/no such table/i.test(String(e.message))) return json([]);
      return json({ error: e.message }, 500);
    }
  }

  // ─── POST /api/history/rate ───
  if (path === '/api/history/rate' && request.method === 'POST') {
    const b = await readJson(request);
    if (!b) return json({ error: 'Invalid JSON' }, 400);
    const id = parseInt(b.id, 10) || null;
    const rating = b.rating === null ? null : parseInt(b.rating, 10);
    if (rating !== null && !(rating >= 1 && rating <= 5)) return json({ error: 'rating (1-5) required, or null to clear' }, 400);
    let where, vals;
    if (id) { where = 'id = ?'; vals = [rating, id]; }
    else if (b.provider && b.external_job_id) { where = 'provider = ? AND external_job_id = ?'; vals = [rating, String(b.provider), String(b.external_job_id)]; }
    else return json({ error: 'id or (provider + external_job_id) required' }, 400);
    try {
      await env.DB.prepare(`UPDATE runs SET rating = ?, updated_at = datetime('now') WHERE ${where}`).bind(...vals).run();
      return json({ ok: true });
    } catch (e) { return json({ error: e.message }, 500); }
  }

  // ─── POST /api/history/link ───
  if (path === '/api/history/link' && request.method === 'POST') {
    const b = await readJson(request);
    if (!b) return json({ error: 'Invalid JSON' }, 400);
    const enh = parseInt(b.enhancement_id, 10);
    if (!b.provider || !b.external_job_id || !enh) return json({ error: 'provider, external_job_id, enhancement_id required' }, 400);
    try {
      await env.DB.prepare('UPDATE runs SET enhancement_id = ?, updated_at = datetime(\'now\') WHERE provider = ? AND external_job_id = ?')
        .bind(enh, String(b.provider), String(b.external_job_id)).run();
      return json({ ok: true });
    } catch (e) { return json({ error: e.message }, 500); }
  }

  // ─── PATCH /api/history/runs/:id  (notes) ───
  {
    const m = path.match(/^\/api\/history\/runs\/(\d+)$/);
    if (m && request.method === 'PATCH') {
      const b = await readJson(request);
      if (!b) return json({ error: 'Invalid JSON' }, 400);
      try {
        await env.DB.prepare("UPDATE runs SET notes = ?, updated_at = datetime('now') WHERE id = ?")
          .bind(String(b.notes || '').slice(0, 2000), Number(m[1])).run();
        return json({ ok: true });
      } catch (e) { return json({ error: e.message }, 500); }
    }
  }

  return null;
}
