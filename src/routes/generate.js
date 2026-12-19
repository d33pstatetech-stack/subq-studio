/**
 * Generation routes: one submit/poll/cancel/archive loop for every provider.
 *
 *   POST /api/generate                 {provider, modelId, params, enhancementId, prompt}
 *   GET  /api/predictions/:provider/:id poll (normalised status/outputs/error)
 *   POST /api/predictions/:provider/:id/cancel
 *   POST /api/outputs/save            {provider, urls, model, jobId} archive to R2
 *   POST /api/estimate                {provider, modelId, params}
 *
 * The provider adapter owns every upstream difference; this file owns the
 * policy that used to be copy-pasted three times: auth, HF URL rewriting,
 * history writes and the archive pipeline.
 */
import { json, readJson, bg, insertRun, updateRun, archiveUrl } from '../lib/http.js';
import { getProvider } from '../lib/providers.js';
import { buildApiBody } from '../lib/params.js';

/** Rewrite HF weight URLs to this Worker's proxy for allowlisted repos. */
function rewriteHfUrls(body, env, request) {
  const allow = String(env.HF_PROXY_REPO_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!env.HUGGINGFACE_API_KEY || !allow.length) return body;
  const allowed = (repo) => allow.some((entry) => entry === repo || (entry.endsWith('/*') && repo.startsWith(entry.slice(0, -1))));
  try {
    const str = JSON.stringify(body);
    if (!/huggingface\.co\/[^"']*\/resolve\//.test(str)) return body;
    const base = (env.HF_PROXY_BASE_URL || new URL(request.url).origin).replace(/\/$/, '');
    // The git ref is captured and forwarded: rewriting a /resolve/v1/… URL to
    // the proxy's main branch would silently fetch the wrong weights.
    const proxied = str.replace(
      /https?:\/\/huggingface\.co\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/resolve\/([^/"?#]+)\/([^"?]+)/g,
      (m, repo, ref, file) => (allowed(repo)
        ? `${base}/api/hf/file?repo=${encodeURIComponent(repo)}&ref=${encodeURIComponent(ref)}&file=${encodeURIComponent(file)}`
        : m),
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

    // The adapter owns the payload shape; the route owns policy (rewriting,
    // history). Both see the same coerced input.
    const built = provider.buildPayload(model, { params: body.params || {}, prompt: body.prompt }, schema);
    const payload = rewriteHfUrls(built.payload, env, request);
    const inputForHistory = rewriteHfUrls(built.input, env, request);

    let res;
    try {
      res = await provider.submit(env, model, payload, { preferWait: !!body.preferWait });
    } catch (e) {
      return json({ error: 'Network error', message: e.message }, 502);
    }
    if (!res.ok) {
      return json({ error: `${provider.label} error (${res.status})`, message: res.error || 'unknown', status: res.status, data: res.data ?? null }, res.status >= 400 && res.status < 600 ? res.status : 502);
    }
    const jobId = res.jobId || '';
    if (jobId) {
      const enhancementId = parseInt(body.enhancementId, 10) || null;
      bg(ctx, insertRun(env, {
        source_app: 'studio', provider: provider.id, model: modelId, input: inputForHistory,
        enhancement_id: enhancementId, external_job_id: jobId,
        status: (res.data && res.data.status) || 'submitted',
        cost_hint: res.data && res.data.cost != null ? String(res.data.cost) : (model.cost ? JSON.stringify({ base_price_usd: model.cost }) : ''),
      }));
    }
    return json({
      requestId: jobId,
      provider: provider.id,
      status: (res.data && res.data.status) || 'submitted',
      cost: res.data && res.data.cost != null ? res.data.cost : null,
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
      const id = decodeURIComponent(m[2]);
      const res = await provider.poll(env, id);
      const terminal = res.status === 'completed' || res.status === 'failed' || res.status === 'canceled';
      if (terminal) {
        bg(ctx, updateRun(env, provider.id, id, { status: res.status, output_urls: res.outputs || [] }));
      }
      // A terminal answer is a successful poll even when the provider used a
      // non-2xx HTTP status to report the failure (MuAPI does): the client
      // must receive {status:'failed', error} and show the real message, not
      // a thrown 502.
      const httpStatus = terminal || res.ok ? 200 : 502;
      return json({ status: res.status, outputs: res.outputs || [], error: res.error || '', provider: provider.id, requestId: id, detail: res.raw?.detail || null }, httpStatus);
    }
  }

  // ─── POST /api/predictions/:provider/:id/cancel ───
  {
    const m = path.match(/^\/api\/predictions\/([a-z0-9_-]+)\/([^/]+)\/cancel$/);
    if (m && request.method === 'POST') {
      const provider = getProvider(m[1]);
      if (!provider) return json({ error: 'unknown provider' }, 404);
      const id = decodeURIComponent(m[2]);
      const res = await provider.cancel(env, id);
      if (res.status === 'canceled') bg(ctx, updateRun(env, provider.id, id, { status: 'canceled' }));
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
    const saved = [], errors = [];
    for (let i = 0; i < urls.length; i++) {
      try {
        saved.push(await archiveUrl(env, { url: urls[i], provider: provider.id, model, jobId, index: i }));
      } catch (e) {
        errors.push({ url: urls[i], error: String((e && e.message) || e).slice(0, 200) });
      }
    }
    if (jobId) {
      bg(ctx, updateRun(env, provider.id, jobId, {
        status: errors.length && !saved.length ? 'save_failed' : 'succeeded',
        output_urls: urls,
        r2_keys: saved.map((s) => s.key),
      }));
    }
    return json({ saved, errors });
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
    if (provider.id === 'muapi' && model.estimate_endpoint) {
      const schema = await schemaRow(env, provider.id, model.id);
      const apiBody = buildApiBody(body.params || {}, schema);
      const base = env.MUAPI_BASE_URL || 'https://api.muapi.ai/api/v1';
      const res = await fetch(`${base.replace('/api/v1', '')}${model.estimate_endpoint}`, {
        method: 'POST',
        headers: { 'x-api-key': env.MUAPI_API_KEY || '', 'Content-Type': 'application/json' },
        body: JSON.stringify(apiBody),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) return json({ ...data, source: 'live' });
    }
    return json({ estimatedCost: model.cost || 0, currency: model.cost_currency || 'USD', source: 'catalog_base_price' });
  }

  return null;
}
