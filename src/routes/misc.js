/**
 * Cross-cutting routes: health, the HuggingFace file proxy and the Jev judge.
 *
 *   GET  /api/health
 *   GET  /api/hf/file?repo=owner/repo&file=path&ref=main  (allowlisted repos only)
 *   POST /api/judge      {state, questions, model?, timeoutMs?}
 *   POST /api/judge/log  {app, model, question, probability, elapsed_ms}
 *
 * Route handlers receive `(request, env, path, url, ctx, auth)`; `auth` is the
 * result of src/lib/access.js#authenticate (see src/index.js).
 */
import { json, readJson } from '../lib/http.js';
import { authMode } from '../lib/access.js';

const HF_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function hfRepoAllowed(env, repo) {
  const allow = String(env.HF_PROXY_REPO_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean);
  return allow.some((entry) => entry === repo || (entry.endsWith('/*') && repo.startsWith(entry.slice(0, -1))));
}

/** A file path inside a repo: no absolute paths, no traversal, no query/fragment. */
export function isSafeRepoFile(file) {
  const f = String(file || '');
  if (!f || f.length > 512) return false;
  if (f.startsWith('/') || f.includes('\\') || /[?#]/.test(f)) return false;
  return !f.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

function validateJudgeBody(body) {
  if (!body || typeof body !== 'object') return 'Invalid JSON body';
  const s = JSON.stringify(body.state || '');
  if (!body.state || s.length < 2) return 'state is required';
  if (s.length > 12000) return 'state too large (12k char cap)';
  const q = body.questions;
  if (!q || typeof q !== 'object' || Array.isArray(q)) return 'questions must be an object';
  const ids = Object.keys(q);
  if (!ids.length) return 'at least one question is required';
  if (ids.length > 8) return 'at most 8 questions per call';
  for (const id of ids) {
    const qq = q[id] || {};
    if (!['choice', 'score', 'noul'].includes(qq.type)) return `question ${id}: type must be choice|score|noul`;
    if (!qq.instructions || typeof qq.instructions !== 'string') return `question ${id}: instructions required`;
  }
  return null;
}

export async function handleMisc(request, env, path, url, ctx, auth) {
  if (path === '/api/health' && request.method === 'GET') {
    const mode = authMode(env);
    // Unauthenticated callers (uptime probes) get the shape, never the data.
    if (!auth || !auth.ok) {
      return json({ status: 'ok', auth: { mode, authenticated: false }, timestamp: new Date().toISOString() });
    }
    let models = 0, syncedAt = null, runs = 0, enhancements = 0;
    try {
      const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM models').first();
      models = row?.c || 0;
      const meta = await env.DB.prepare('SELECT MAX(last_sync) AS t FROM catalog_meta').first();
      syncedAt = meta?.t || null;
      const r = await env.DB.prepare('SELECT COUNT(*) AS c FROM runs').first();
      runs = r?.c || 0;
      const e = await env.DB.prepare('SELECT COUNT(*) AS c FROM enhancements').first();
      enhancements = e?.c || 0;
    } catch { /* tables not migrated yet */ }
    return json({
      status: 'ok',
      auth: { mode, authenticated: true, email: auth.email || '' },
      providers: {
        muapi: !!env.MUAPI_API_KEY,
        replicate: !!env.REPLICATE_API_TOKEN,
        wavespeed: !!env.WAVESPEED_API_KEY,
      },
      models, history_runs: runs, history_enhancements: enhancements,
      has_r2: !!env.MEDIA, synced_at: syncedAt,
      timestamp: new Date().toISOString(),
    });
  }

  // ─── GET /api/hf/file ─── proxy private/gated HF weights to an upstream fetcher
  if (path === '/api/hf/file' && request.method === 'GET') {
    const repo = String(url.searchParams.get('repo') || '');
    const file = String(url.searchParams.get('file') || '');
    const ref = url.searchParams.get('ref') ?? 'main';
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) || !isSafeRepoFile(repo) || !file) return json({ error: 'repo and file required' }, 400);
    if (!isSafeRepoFile(file)) return json({ error: 'file must be a relative path inside the repo' }, 400);
    if (!/^[A-Za-z0-9._-]+$/.test(ref) || ref === '.' || ref === '..') return json({ error: 'invalid ref' }, 400);
    if (!hfRepoAllowed(env, repo)) return json({ error: 'repo not allowlisted (HF_PROXY_REPO_ALLOWLIST)' }, 403);
    const encoded = file.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const hfUrl = `https://huggingface.co/${repo}/resolve/${ref}/${encoded}`;
    const headers = { 'User-Agent': HF_UA };
    if (env.HUGGINGFACE_API_KEY) headers.Authorization = `Bearer ${env.HUGGINGFACE_API_KEY}`;
    const hfRes = await fetch(hfUrl, { headers });
    if (!hfRes.ok) {
      const txt = await hfRes.text().catch(() => '');
      return json({ error: `Failed to fetch ${hfUrl}: ${hfRes.status}`, details: txt.slice(0, 500) }, hfRes.status);
    }
    return new Response(hfRes.body, {
      headers: {
        'Content-Type': hfRes.headers.get('Content-Type') || 'application/octet-stream',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  }

  // ─── POST /api/judge ─── structured judgment proxy (never blocks callers)
  if (path === '/api/judge' && request.method === 'POST') {
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const check = validateJudgeBody(body);
    if (check) return json({ error: check }, 400);
    if (!env.JEV_API_KEY) return json({ ok: false, error: 'JEV_API_KEY not configured' });
    const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || 8000, 1000), 30000);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch('https://api.typesafe.ai/v1/systemone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.JEV_API_KEY}` },
        body: JSON.stringify({ model: body.model || 'jev-latest', state: body.state, questions: body.questions }),
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return json({ ok: false, error: data.error || data.message || `Jev HTTP ${res.status}`, upstreamStatus: res.status });
      return json({ ok: true, answers: data.answers || {}, usage: data.usage || null, elapsedMs: data.elapsedMs ?? null, model: body.model || 'jev-latest' });
    } catch (e) {
      return json({ ok: false, error: 'judge request failed: ' + String(e.message || e).slice(0, 200) });
    } finally {
      clearTimeout(to);
    }
  }

  // ─── POST /api/judge/log ─── calibration verdicts
  if (path === '/api/judge/log' && request.method === 'POST') {
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const prob = Number(body.probability);
    if (!body.app || !body.question || !Number.isFinite(prob)) return json({ error: 'app, question, probability required' }, 400);
    try {
      await env.DB.prepare('INSERT INTO judge_verdicts (app, model, question, probability, elapsed_ms) VALUES (?, ?, ?, ?, ?)')
        .bind(String(body.app).slice(0, 40), String(body.model || '').slice(0, 200), String(body.question).slice(0, 80), prob, Number(body.elapsed_ms) || null).run();
    } catch (e) {
      return json({ ok: false, error: 'Could not record the verdict: ' + String(e.message || e).slice(0, 160) }, 500);
    }
    return json({ ok: true });
  }

  return null;
}
