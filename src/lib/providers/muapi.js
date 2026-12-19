/**
 * MuAPI adapter.
 *
 * Request shape: POST {endpoint} with `x-api-key`; the endpoint already
 * includes /api/v1/. Response: flat JSON, `request_id` identifies the job.
 * Poll: GET {base}/predictions/{id}/result -> {status, outputs, ...}.
 *
 * Errors nest, e.g. detail = { error: { code, message } }. They are flattened
 * here once instead of in every route.
 */
import { normalizeStatus } from '../status.js';
import { buildApiBody, withPrompt } from '../params.js';

const BASE = 'https://api.muapi.ai/api/v1';
const OPENAPI_URL = 'https://api.muapi.ai/openapi.json';
const MUAPI_FAIL = ['failed', 'error', 'canceled', 'cancelled', 'timeout'];
const MUAPI_DONE = ['completed', 'succeeded', 'success'];

/** Flatten MuAPI's nested error shapes into one readable line. */
export function flattenMuapiError(raw, status = 0) {
  if (typeof raw === 'string') return raw;
  try {
    const o = raw && typeof raw === 'object' && raw.error && typeof raw.error === 'object' ? raw.error : raw;
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      const parts = [];
      if (o.code) parts.push(`[${o.code}]`);
      if (o.message) parts.push(String(o.message));
      if (!parts.length) return JSON.stringify(o).slice(0, 800);
      const rest = Object.keys(o).filter((k) => k !== 'code' && k !== 'message');
      if (rest.length) parts.push(JSON.stringify(Object.fromEntries(rest.map((k) => [k, o[k]]))).slice(0, 400));
      return parts.join(' ');
    }
    return JSON.stringify(raw).slice(0, 800);
  } catch {
    return `HTTP ${status}`;
  }
}

/** Recursively pull media URLs out of whatever MuAPI returns. */
export function extractMuapiOutputs(data) {
  if (!data) return [];
  const direct = data.outputs || data.output_urls || data.output;
  if (Array.isArray(direct)) return direct.flat(3).filter((u) => typeof u === 'string');
  if (typeof direct === 'string') return [direct];
  const found = [];
  const walk = (v) => {
    if (!v) return;
    if (typeof v === 'string') { if (/^https?:\/\//.test(v)) found.push(v); return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (/url|output|image|video|audio|file/i.test(k)) walk(x);
      }
    }
  };
  walk(data);
  return [...new Set(found)].slice(0, 20);
}

export const muapi = {
  id: 'muapi',
  label: 'MuAPI',
  secretName: 'MUAPI_API_KEY',
  usesCatalog: true,
  base: BASE,

  apiKey(env) { return env.MUAPI_API_KEY || ''; },

  /** Params object with the prompt merged in, coerced against the schema. */
  buildPayload(model, { params, prompt }, schema) {
    const body = withPrompt(buildApiBody(params || {}, schema), prompt);
    return { payload: body, input: body };
  },

  async submit(env, model, body) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 500, error: 'MUAPI_API_KEY not configured' };
    const url = String(model.endpoint || '').startsWith('http') ? model.endpoint : `https://api.muapi.ai${model.endpoint}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!res.ok) {
      const raw = (data && (data.detail || data.error || data.message)) || text || `HTTP ${res.status}`;
      return { ok: false, status: res.status, data, error: flattenMuapiError(raw, res.status) };
    }
    return { ok: true, status: res.status, jobId: data && data.request_id ? String(data.request_id) : '', data };
  },

  async poll(env, jobId) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', outputs: [], error: 'MUAPI_API_KEY not configured', raw: null };
    const res = await fetch(`${BASE}/predictions/${encodeURIComponent(jobId)}/result`, { headers: { 'x-api-key': key } });
    const raw = await res.json().catch(() => null);
    // MuAPI reports failures as non-2xx with the real status nested under detail.
    const d = (raw && raw.detail) || raw || {};
    const status = normalizeStatus(d.status || raw?.status, { fail: MUAPI_FAIL, done: MUAPI_DONE });
    const outputs = status === 'completed' ? extractMuapiOutputs(raw) : [];
    const error = status === 'failed'
      ? flattenMuapiError(d.error || raw?.error || d.message || raw?.message || 'Generation failed', res.status)
      : '';
    return { ok: res.ok, status, outputs, error, raw };
  },

  async cancel(env, jobId) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', raw: { error: 'MUAPI_API_KEY not configured' } };
    const res = await fetch(`${BASE}/predictions/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST', headers: { 'x-api-key': key },
    });
    return { ok: res.ok, status: res.ok ? 'canceled' : 'failed', raw: await res.json().catch(() => null) };
  },

  /**
   * Catalog sync from the live model list + OpenAPI spec. The heavy lifting
   * (OpenAPI $ref resolution, schema extraction) lives in lib/catalog/muapi.js
   * because it is parsing, not transport.
   */
  async syncCatalog(env) {
    const key = this.apiKey(env);
    const headers = key ? { 'x-api-key': key } : {};
    const [catRes, specRes] = await Promise.all([
      fetch(`${BASE}/models`, { headers }),
      fetch(OPENAPI_URL),
    ]);
    if (!catRes.ok) return { ok: false, error: `Failed to fetch catalog (${catRes.status})` };
    if (!specRes.ok) return { ok: false, error: `Failed to fetch OpenAPI spec (${specRes.status})` };
    return { ok: true, models: await catRes.json(), spec: await specRes.json() };
  },

  /** Upload a local file and return a hosted URL. */
  async upload(env, file) {
    const key = this.apiKey(env);
    if (!key) throw new Error('MUAPI_API_KEY not configured');
    const fd = new FormData();
    fd.append('file', file);
    const up = await fetch(`${BASE}/upload_file`, { method: 'POST', headers: { 'x-api-key': key }, body: fd });
    const data = await up.json().catch(() => null);
    if (!up.ok) throw new Error('MuAPI upload failed: ' + JSON.stringify(data).slice(0, 300));
    const url = data && (data.url || data.output_url);
    if (!url) throw new Error('MuAPI upload gave no URL');
    return url;
  },
};
