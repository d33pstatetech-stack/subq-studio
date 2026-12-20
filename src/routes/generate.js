/**
 * Generation routes: one submit/poll/cancel/archive loop for every provider.
 *
 *   POST /api/generate                 {provider, modelId, params, enhancementId, prompt}
 *   GET  /api/predictions/:provider/:id poll (normalised status/outputs/error)
 *   POST /api/predictions/:provider/:id/cancel
 *   POST /api/outputs/save            {provider, urls, model, jobId} archive to R2
 *   POST /api/estimate                {provider, modelId, params}
 *
 * The provider adapter owns every upstream difference (including the submit
 * body shape and the estimate call); this file owns the policy that used to be
 * copy-pasted three times: auth, HF URL rewriting, history writes and the
 * archive pipeline.
 */
import { json, readJson, bg, updateRun, archiveUrl, safeDecode } from '../lib/http.js';
import { getProvider, normalizeRunStatus, TERMINAL } from '../lib/providers.js';
import { buildApiBody, withPrompt } from '../lib/params.js';
import { insertRunWithCost, numericUsd, resolveRunCost } from '../lib/history.js';

/** Rewrite HF weight URLs to this Worker's proxy for allowlisted repos. */
function rewriteHfUrls(body, env, request) {
  const allow = String(env.HF_PROXY_REPO_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!env.HUGGINGFACE_API_KEY || !allow.length) return body;
  const allowed = (repo) => allow.some((entry) => entry === repo || (entry.endsWith('/*') && repo.startsWith(entry.slice(0, -1))));
  try {
    const str = JSON.stringify(body);
    if (!/huggingface\.co\/[^"']*\/resolve\//.test(str)) return body;
    const base = (env.HF_PROXY_BASE_URL || new URL(request.url).origin).replace(/\/$/, '');
    const proxied = str.replace(
      /https?:\/\/huggingface\.co\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/resolve\/[^/]+\/([^"?]+)/g,
      (m, repo, file) => (allowed(repo) ? `${base}/api/hf/file?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(file)}` : m),
    );
    return proxied === str ? body : JSON.parse(proxied);
  } catch {
    return body;
  }
}

async function modelRow(env, provider, modelId) {
  try {
    return await env.DB.prepare('SELECT * FROM models WHERE provider = ? AND id = ?').bind(provider, modelId).first();
  } catch { return null; }
}

async function archiveOutputs(env, provider, model, jobId, urls, allUrls = urls, oldKeys = []) {
  const saved = [], errors = [], keys = [...oldKeys];
  for (const [i, url] of urls.entries()) {
    const slot = allUrls[i] === url ? i : allUrls.indexOf(url);
    if (slot < 0) { errors.push({ url, error: 'Not an output of this job' }); continue; }
    try {
      const key = keys[slot];
      const existing = key ? await env.MEDIA.head(key) : null;
      const asset = existing?.size ? { key, size: existing.size, contentType: existing.httpMetadata?.contentType } :
        await archiveUrl(env, { url, provider, model, jobId, index: slot });
      saved.push({ ...asset, index: i });
      keys[slot] = asset.key;
    } catch (e) {
      errors.push({ url, error: String(e?.message || e).slice(0, 200) });
    }
  }
  if (jobId && saved.length) await updateRun(env, provider, jobId, { r2_keys: keys }, { respectTerminal: true });
  return { saved, errors, archived: saved.length > 0 };
}

function storedList(value) {
  try { const list = JSON.parse(value || '[]'); return Array.isArray(list) ? list : []; } catch { return []; }
}

function storedRun(env, provider, job) {
  return env.DB.prepare('SELECT model, output_urls_json, r2_keys_json FROM runs WHERE provider = ? AND external_job_id = ? ORDER BY id DESC LIMIT 1')
    .bind(provider, job).first();
}

async function schemaRow(env, provider, modelId) {
  try {
    const p = await env.DB.prepare('SELECT schema_json FROM model_params WHERE provider = ? AND model_id = ?').bind(provider, modelId).first();
    return p && p.schema_json ? JSON.parse(p.schema_json) : null;
  } catch { return null; }
}

export async function handleGeneration(request, env, path, url, ctx) {
  // ─── POST /api/generate ───
  if (path === '/api/generate' && request.method === 'POST') {
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const provider = getProvider(body.provider);
    if (!provider) return json({ error: 'provider must be muapi, replicate or wavespeed' }, 400);
    const modelId = String(body.modelId || '').trim();
    if (!modelId) return json({ error: 'modelId is required' }, 400);
    if (!provider.apiKey(env)) return json({ error: `${provider.secretName} not configured` }, 500);
    const model = await modelRow(env, provider.id, modelId);
    if (!model) return json({ error: 'Model not found in catalog' }, 404);
    const schema = await schemaRow(env, provider.id, modelId);

    // One body for every provider: coerced against the model schema, prompt
    // merged in, private HF weights proxied. The adapter wraps it (Replicate
    // sends {version|model, input}), so what history records is what went out.
    let apiBody = withPrompt(buildApiBody(body.params || {}, schema), body.prompt);
    apiBody = rewriteHfUrls(apiBody, env, request);

    let res;
    try {
      res = await provider.submit(env, model, apiBody, { preferWait: !!body.preferWait });
    } catch (e) {
      return json({ error: 'Network error', message: e.message }, 502);
    }
    if (!res.ok) {
      return json({ error: `${provider.label} error (${res.status})`, message: res.error || 'unknown', status: res.status, data: res.data ?? null }, res.status >= 400 ? res.status : 502);
    }
    const jobId = res.jobId || '';
    const status = normalizeRunStatus(res.data && res.data.status);
    const cost = resolveRunCost(res.data, model);
    if (jobId) {
      const enhancementId = parseInt(body.enhancementId, 10) || null;
      bg(ctx, insertRunWithCost(env, {
        source_app: 'studio', provider: provider.id, model: modelId, input: apiBody,
        enhancement_id: enhancementId, external_job_id: jobId,
        status, cost_hint: cost.hint,
      }, cost.usd));
    }
    return json({
      requestId: jobId,
      provider: provider.id,
      status,
      cost: numericUsd(res.data?.cost),
      base_price: model.cost ?? null,
      model: model.name,
      endpoint: model.endpoint,
      raw: res.data,
    });
  }

  // ─── GET /api/predictions/:provider/:id ───
  {
    const m = path.match(/^\/api\/predictions\/([a-z0-9_-]+)\/([^/]+)$/);
    if (m && request.method === 'GET') {
      const provider = getProvider(m[1]);
      if (!provider) return json({ error: 'unknown provider' }, 404);
      const id = safeDecode(m[2]);
      if (id === null) return json({ error: 'malformed job id' }, 400);
      let res;
      try {
        res = await provider.poll(env, id);
      } catch (e) {
        return json({ status: 'processing', outputs: [], error: `Network error: ${String((e && e.message) || e)}`.slice(0, 300), provider: provider.id, requestId: id, detail: null }, 502);
      }
      // A terminal answer is always HTTP 200 — a dead job must reach the client
      // as `failed`, not as a thrown request it keeps retrying forever.
      const terminal = TERMINAL.has(res.status);
      if (terminal) {
        bg(ctx, (async () => {
          const outputs = res.outputs || [];
          await updateRun(env, provider.id, id, { status: res.status, ...(outputs.length && { output_urls: outputs }) }, { respectTerminal: true });
          if (res.status !== 'completed' || !outputs.length || !env.MEDIA) return;
          const run = await storedRun(env, provider.id, id);
          if (!run) return;
          const result = await archiveOutputs(env, provider.id, run.model, id, outputs, outputs, storedList(run.r2_keys_json));
          if (result.errors.length) console.warn('automatic archive incomplete', { provider: provider.id, job: id, errors: result.errors.map((x) => x.error) });
        })());
      }
      return json({
        status: res.status, outputs: res.outputs || [], error: res.error || '',
        provider: provider.id, requestId: id, detail: res.raw?.detail || null,
      }, terminal || res.ok ? 200 : 502);
    }
  }

  // ─── POST /api/predictions/:provider/:id/cancel ───
  {
    const m = path.match(/^\/api\/predictions\/([a-z0-9_-]+)\/([^/]+)\/cancel$/);
    if (m && request.method === 'POST') {
      const provider = getProvider(m[1]);
      if (!provider) return json({ error: 'unknown provider' }, 404);
      const id = safeDecode(m[2]);
      if (id === null) return json({ error: 'malformed job id' }, 400);
      const res = await provider.cancel(env, id);
      if (res.status === 'canceled') bg(ctx, updateRun(env, provider.id, id, { status: 'canceled' }, { respectTerminal: true }));
      return json({ ok: res.ok, status: res.status, raw: res.raw ?? null }, res.ok ? 200 : 502);
    }
  }

  // ─── POST /api/outputs/save ─── archive provider output into R2 ───
  if (path === '/api/outputs/save' && request.method === 'POST') {
    if (!env.MEDIA) return json({ error: 'R2 not configured', configured: false }, 500);
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const provider = getProvider(body.provider);
    if (!provider) return json({ error: 'unknown provider' }, 400);
    const urls = Array.isArray(body.urls) ? body.urls.filter((u) => typeof u === 'string' && /^https?:\/\//.test(u)).slice(0, 10) : [];
    if (!urls.length) return json({ error: 'urls[] required (max 10)' }, 400);
    const model = String(body.model || 'output');
    const jobId = String(body.jobId || '');
    const run = jobId && env.DB ? await storedRun(env, provider.id, jobId) : null;
    const recorded = storedList(run?.output_urls_json);
    return json(await archiveOutputs(env, provider.id, run?.model || model, jobId, urls,
      recorded.length ? recorded : urls, storedList(run?.r2_keys_json)));
  }

  // ─── POST /api/estimate ───
  if (path === '/api/estimate' && request.method === 'POST') {
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const provider = getProvider(body.provider);
    if (!provider) return json({ error: 'unknown provider' }, 400);
    const model = await modelRow(env, provider.id, String(body.modelId || ''));
    if (!model) return json({ error: 'Model not found' }, 404);
    if (!model.dynamic_pricing && model.cost) {
      return json({ estimatedCost: model.cost, currency: model.cost_currency || 'USD', source: 'catalog' });
    }
    // The adapter knows whether (and where) a live quote exists.
    if (typeof provider.estimate === 'function') {
      try {
        const schema = await schemaRow(env, provider.id, model.id);
        const live = await provider.estimate(env, model, buildApiBody(body.params || {}, schema));
        const quoted = numericUsd(live?.data?.estimatedCost ?? live?.data?.cost);
        if (live?.ok && quoted !== null) return json({ ...live.data, estimatedCost: quoted, source: 'live' });
      } catch { /* fall back to the catalog price */ }
    }
    return json({ estimatedCost: model.cost || 0, currency: model.cost_currency || 'USD', source: 'catalog_base_price' });
  }

  return null;
}
