/**
 * LoRA routes: the central library, user-added adapters and proven pairs.
 *
 *   POST   /api/lora/resolve         {url} -> HF/CivitAI model card(s)
 *   GET    /api/loras/library       central library (seeded from D1)
 *   GET    /api/loras/verifications run-confirmed lora <-> model pairs
 *   GET    /api/loras/evidence      pairs proven by 4-5 star runs
 *   GET    /api/loras/custom        user-added adapters
 *   POST   /api/loras/custom
 *   PATCH  /api/loras/custom/:id    rename
 *   DELETE /api/loras/custom/:id
 */
import { json, readJson } from '../lib/http.js';
import { resolveLoraUrl, customLoraToEntry, buildLoraEvidence } from '../lib/lora.js';

export async function handleLoras(request, env, path, url) {
  // ─── POST /api/lora/resolve ───
  if (path === '/api/lora/resolve' && request.method === 'POST') {
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const u = String(body.url || '').trim();
    if (!u) return json({ error: 'url is required' }, 400);
    try {
      return json(await resolveLoraUrl(u, env));
    } catch (e) {
      return json({ error: String((e && e.message) || e).slice(0, 300) }, 422);
    }
  }

  // ─── GET /api/loras/library ───
  if (path === '/api/loras/library' && request.method === 'GET') {
    try {
      const rows = await env.DB.prepare('SELECT * FROM lora_library ORDER BY id ASC').all();
      const loras = (rows.results || []).map((row) => {
        let triggers = [];
        try { const t = JSON.parse(row.triggers_json || '[]'); if (Array.isArray(t)) triggers = t; } catch { /* keep [] */ }
        return { ...row, triggers };
      });
      return json({ loras });
    } catch (e) {
      if (/no such table/i.test(String(e.message))) return json({ loras: [] });
      return json({ error: e.message }, 500);
    }
  }

  // ─── GET /api/loras/verifications ───
  if (path === '/api/loras/verifications' && request.method === 'GET') {
    try {
      const rows = await env.DB.prepare('SELECT lora_id, model_id, provider AS app, job_id, ran_at FROM lora_verifications ORDER BY lora_id ASC, model_id ASC, provider ASC').all();
      return json({ verifications: rows.results || [] });
    } catch (e) {
      if (/no such table/i.test(String(e.message))) return json({ verifications: [] });
      return json({ error: e.message }, 500);
    }
  }

  // ─── GET /api/loras/evidence ───
  if (path === '/api/loras/evidence' && request.method === 'GET') {
    try {
      return json(await buildLoraEvidence(env.DB));
    } catch (e) {
      if (/no such table/i.test(String(e.message))) return json({ min_runs: 2, min_solo: 1, pairs: [], norm: [], scanned: {} });
      return json({ error: e.message }, 500);
    }
  }

  // ─── /api/loras/custom ───
  if (path === '/api/loras/custom' && request.method === 'GET') {
    try {
      const rows = await env.DB.prepare('SELECT * FROM custom_loras ORDER BY id DESC').all();
      return json({ loras: (rows.results || []).map(customLoraToEntry) });
    } catch (e) {
      if (/no such table/i.test(String(e.message))) return json({ loras: [] });
      return json({ error: e.message }, 500);
    }
  }
  if (path === '/api/loras/custom' && request.method === 'POST') {
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const source = String(body.source || '').trim();
    const repo = String(body.repo || '').trim();
    const name = String(body.name || repo || '').trim();
    const file = String(body.file || '').trim();
    const fileUrl = String(body.file_url || '').trim();
    if (!['hf', 'civitai'].includes(source)) return json({ error: 'source must be hf or civitai' }, 400);
    if (!repo || !name) return json({ error: 'repo and name are required' }, 400);
    if (!/^https?:\/\//.test(fileUrl)) return json({ error: 'file_url must be a full https URL' }, 400);
    const triggers = Array.isArray(body.triggers) ? body.triggers.map(String).slice(0, 12) : [];
    const formats = body.formats && typeof body.formats === 'object' ? body.formats : {};
    try {
      const r = await env.DB.prepare(
        'INSERT OR IGNORE INTO custom_loras (source, repo, name, file, repo_url, file_url, base_model, pipeline, triggers_json, formats_json, version_note, nsfw, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(
        source, repo, name.slice(0, 200), file.slice(0, 200), String(body.repo_url || '').slice(0, 500), fileUrl.slice(0, 1000),
        String(body.base_model || '').slice(0, 200), body.pipeline === 'video-generation' ? 'video-generation' : 'text-to-image',
        JSON.stringify(triggers), JSON.stringify(formats), String(body.version_note || '').slice(0, 200), body.nsfw ? 1 : 0, 'ui',
      ).run();
      const row = await env.DB.prepare('SELECT * FROM custom_loras WHERE source = ? AND repo = ? AND file = ?').bind(source, repo, file).first();
      return json({ ok: true, deduplicated: (r.meta.changes || 0) === 0, lora: row ? customLoraToEntry(row) : null });
    } catch (e) {
      return json({ error: 'DB error: ' + String(e.message || e).slice(0, 200) }, 500);
    }
  }
  {
    const m = path.match(/^\/api\/loras\/custom\/(\d+)$/);
    if (m && request.method === 'DELETE') {
      try {
        const r = await env.DB.prepare('DELETE FROM custom_loras WHERE id = ?').bind(Number(m[1])).run();
        if ((r.meta.changes || 0) === 0) return json({ error: 'custom LoRA not found' }, 404);
        return json({ ok: true, id: Number(m[1]) });
      } catch (e) { return json({ error: 'DB error: ' + String(e.message || e).slice(0, 200) }, 500); }
    }
    if (m && request.method === 'PATCH') {
      const body = await readJson(request);
      if (!body) return json({ error: 'Invalid JSON' }, 400);
      const name = String(body.name || '').trim();
      if (!name) return json({ error: 'name is required' }, 400);
      if (name.length > 200) return json({ error: 'name must be 200 characters or fewer' }, 400);
      try {
        const r = await env.DB.prepare('UPDATE custom_loras SET name = ? WHERE id = ?').bind(name, Number(m[1])).run();
        if ((r.meta.changes || 0) === 0) return json({ error: 'custom LoRA not found' }, 404);
        const row = await env.DB.prepare('SELECT * FROM custom_loras WHERE id = ?').bind(Number(m[1])).first();
        return json({ ok: true, lora: row ? customLoraToEntry(row) : null });
      } catch (e) { return json({ error: 'DB error: ' + String(e.message || e).slice(0, 200) }, 500); }
    }
  }

  return null;
}
