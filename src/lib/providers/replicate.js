/**
 * Replicate adapter.
 *
 * Request shape: POST /v1/predictions (or /v1/models/{owner}/{name}/predictions)
 * with `Authorization: Bearer` and `Prefer: wait` when the caller wants a
 * short-circuit. Response: {id, status, output}. Poll: GET /v1/predictions/{id}.
 *
 * Replicate deletes outputs roughly an hour after generation, which is why the
 * archiver exists: every terminal run is streamed into R2.
 */
import { normalizeStatus } from '../status.js';
import { buildApiBody, withPrompt } from '../params.js';

const BASE = 'https://api.replicate.com/v1';
const REP_FAIL = ['failed', 'canceled', 'cancelled'];
const REP_DONE = ['succeeded', 'successful'];

/** Replicate returns output as a string, an array, or a nested object. */
export function extractReplicateOutputs(output) {
  if (!output) return [];
  const flat = Array.isArray(output) ? output.flat(4) : [output];
  return flat.filter((u) => typeof u === 'string' && u).slice(0, 20);
}

export const replicate = {
  id: 'replicate',
  label: 'Replicate',
  secretName: 'REPLICATE_API_TOKEN',
  usesCatalog: true,
  base: BASE,

  apiKey(env) { return env.REPLICATE_API_TOKEN || ''; },

  /**
   * Replicate takes {version|model, input}; the prompt lives inside input.
   * Input is schema-coerced like every other provider, so history rows and
   * the upstream request agree on types.
   */
  buildPayload(model, { params, prompt }, schema) {
    const input = withPrompt(buildApiBody(params || {}, schema), prompt);
    const payload = model && model.version_id ? { version: model.version_id, input } : { input };
    return { payload, input };
  },

  /**
   * `body` is the raw Replicate prediction body: {version} or {model?}, {input}.
   * Versioned models go to /predictions; official models without a version go
   * to /models/{owner}/{name}/predictions.
   */
  async submit(env, model, body, { preferWait = false } = {}) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 500, error: 'REPLICATE_API_TOKEN not configured' };
    let url = `${BASE}/predictions`;
    let payload = body;
    if (!body.version && model && model.id && /^[^/]+\/[^/:]+$/.test(model.id)) {
      url = `${BASE}/models/${model.id}/predictions`;
      payload = { input: body.input || {} };
    }
    const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
    if (preferWait) headers.Prefer = 'wait';
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!res.ok) {
      const detail = (data && (data.detail || data.error || data.title)) || text || `HTTP ${res.status}`;
      return { ok: false, status: res.status, data, error: typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 500) };
    }
    return { ok: true, status: res.status, jobId: data && data.id ? String(data.id) : '', data };
  },

  async poll(env, jobId) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', outputs: [], error: 'REPLICATE_API_TOKEN not configured', raw: null };
    const res = await fetch(`${BASE}/predictions/${encodeURIComponent(jobId)}`, { headers: { Authorization: `Bearer ${key}` } });
    const raw = await res.json().catch(() => null);
    const status = normalizeStatus(raw && raw.status, { fail: REP_FAIL, done: REP_DONE });
    return {
      ok: res.ok,
      status,
      outputs: status === 'completed' ? extractReplicateOutputs(raw && raw.output) : [],
      error: status === 'failed' ? String((raw && (raw.error || raw.status)) || 'Generation failed') : '',
      raw,
    };
  },

  async cancel(env, jobId) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', raw: { error: 'REPLICATE_API_TOKEN not configured' } };
    const res = await fetch(`${BASE}/predictions/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` },
    });
    return { ok: res.ok, status: res.ok ? 'canceled' : 'failed', raw: await res.json().catch(() => null) };
  },

  /**
   * Catalog: union of curated collections (the firehose endpoint has no
   * filters and is dominated by one-off forks). Schemas come from each
   * model's latest_version.openapi_schema. Parsing lives in
   * lib/catalog/replicate.js.
   */
  async syncCatalog(env) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, error: 'REPLICATE_API_TOKEN not configured' };
    const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
    const upstream = async (p) => {
      const r = await fetch(`https://api.replicate.com${p}`, { headers });
      if (!r.ok) throw new Error(`${p} -> ${r.status}`);
      return r.json();
    };
    try {
      const cols = await upstream('/v1/collections');
      return { ok: true, collections: (cols.results || []).map((c) => c.slug).filter(Boolean), upstream };
    } catch (e) {
      return { ok: false, error: 'Failed to fetch collections: ' + e.message };
    }
  },

  /** Generic proxy request (same-origin API for clients that cannot CORS). */
  async proxy(env, path, method, headers, bodyText) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 500, data: { error: 'REPLICATE_API_TOKEN not configured' } };
    const h = { Authorization: `Bearer ${key}` };
    const ct = headers.get('Content-Type');
    if (ct) h['Content-Type'] = ct;
    const prefer = headers.get('Prefer');
    if (prefer) h.Prefer = prefer;
    const init = { method, headers: h };
    if (method !== 'GET' && method !== 'HEAD' && bodyText) init.body = bodyText;
    const r = await fetch(`${BASE}${path}`, init);
    const txt = await r.text();
    let j = null;
    try { j = JSON.parse(txt); } catch { j = null; }
    return { ok: r.ok, status: r.status, data: j || { raw: txt } };
  },
};
