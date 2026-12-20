/**
 * WaveSpeed adapter.
 *
 * Request shape: POST {endpoint} with `Authorization: Bearer`; the endpoint is
 * the full /api/v3/... path. Responses wrap everything:
 *   {code, message, data: {id, status, outputs, ...}}
 * Poll: GET {base}/predictions/{id}/result -> same envelope.
 */
import { normalizeStatus, upstreamFailure } from '../status.js';
import { buildApiBody, withPrompt } from '../params.js';
import { normalizeWavespeedCatalog } from '../catalog.js';
import { baseUrl as envBase, joinEndpoint } from '../util.js';

const BASE = 'https://api.wavespeed.ai/api/v3';
const WS_FAIL = ['failed', 'cancelled', 'canceled', 'timeout', 'deleted'];
const WS_DONE = ['completed', 'succeeded'];

export function extractWsOutputs(data) {
  const d = (data && data.data) || data || {};
  const outs = d.outputs || d.output || [];
  const arr = Array.isArray(outs) ? outs.flat(3) : [outs];
  return arr.filter((u) => typeof u === 'string' && u).slice(0, 20);
}

export const wavespeed = {
  id: 'wavespeed',
  label: 'WaveSpeed',
  secretName: 'WAVESPEED_API_KEY',
  usesCatalog: true,
  base: BASE,

  apiKey(env) { return env.WAVESPEED_API_KEY || ''; },

  /** WAVESPEED_BASE_URL overrides the hard-coded upstream (proxy / staging). */
  baseUrl(env) { return envBase(env, 'WAVESPEED_BASE_URL', BASE); },

  /** A stored catalog endpoint resolved against the configured base. */
  endpointUrl(env, endpoint) { return joinEndpoint(this.baseUrl(env), endpoint); },

  /** Params object with the prompt merged in, coerced against the schema. */
  buildPayload(model, { params, prompt }, schema) {
    const input = withPrompt(buildApiBody(params || {}, schema), prompt);
    return { payload: input, input };
  },

  async submit(env, model, body) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 500, error: 'WAVESPEED_API_KEY not configured' };
    const url = this.endpointUrl(env, model && model.endpoint);
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    const payload = (data && data.data) || data || null;
    if (!res.ok || !payload || !payload.id) {
      const raw = (payload && (payload.error || payload.message)) || (data && data.message) || text || `HTTP ${res.status}`;
      return { ok: false, status: res.status, data, error: typeof raw === 'string' ? raw : JSON.stringify(raw).slice(0, 800) };
    }
    return { ok: true, status: res.status, jobId: String(payload.id), data };
  },

  async poll(env, jobId, { signal } = {}) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', outputs: [], error: 'WAVESPEED_API_KEY not configured', raw: null };
    let res;
    try {
      res = await fetch(`${this.baseUrl(env)}/predictions/${encodeURIComponent(jobId)}/result`, { headers: { Authorization: `Bearer ${key}` }, signal });
    } catch (e) {
      return { ok: false, status: 'processing', outputs: [], error: `Network error: ${String((e && e.message) || e)}`.slice(0, 300), raw: null, retryable: true };
    }
    const raw = await res.json().catch(() => null);
    const d = (raw && raw.data) || raw || {};
    const status = normalizeStatus(d.status, { fail: WS_FAIL, done: WS_DONE });
    // A non-OK envelope with no usable status is a dead job, not a running one.
    if (!res.ok && (status === 'processing' || status === 'queued')) {
      const failed = upstreamFailure(raw, res.status);
      return { ...failed, raw: { status, outputs: [], error: failed.error, timings: null } };
    }
    return {
      ok: res.ok,
      status,
      outputs: status === 'completed' ? extractWsOutputs(raw) : [],
      error: status === 'failed' ? String(d.error || 'Generation failed') : '',
      raw: { status, outputs: Array.isArray(d.outputs) ? d.outputs : [], error: d.error || '', timings: d.timings || null },
    };
  },

  async cancel(env, jobId) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', raw: { error: 'WAVESPEED_API_KEY not configured' } };
    const res = await fetch(`${this.baseUrl(env)}/predictions/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` },
    });
    return { ok: res.ok, status: res.ok ? 'canceled' : 'failed', raw: await res.json().catch(() => null) };
  },

  /** The authenticated bulk list includes each model's request schemas. */
  async syncCatalog(env) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, error: 'WAVESPEED_API_KEY not configured' };
    let res;
    try {
      res = await fetch(`${this.baseUrl(env)}/models`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(20_000),
        redirect: 'manual',
      });
    } catch {
      return { ok: false, error: 'Failed to fetch WaveSpeed catalog' };
    }
    if (!res.ok) return { ok: false, error: `Failed to fetch catalog (${res.status})` };
    const catalog = await res.json().catch(() => null);
    if (!Array.isArray(catalog?.data) || (catalog.code != null && catalog.code !== 200)) {
      return { ok: false, error: 'Invalid WaveSpeed catalog response' };
    }
    const rows = normalizeWavespeedCatalog(catalog);
    const missing = rows.filter((row) => !Object.keys(row.schema).length).length;
    return { ok: true, rows, scanned: rows.length, missing };
  },

  /** The sync result -> catalog rows (kept out of the route layer). */
  normalizeCatalog(res) { return res.rows; },

  /** Account balance for the dashboard. */
  async balance(env) {
    const key = this.apiKey(env);
    if (!key) return { provider: 'wavespeed', source: 'unconfigured', balance: null, hint: 'Set WAVESPEED_API_KEY' };
    try {
      const r = await fetch(`${this.baseUrl(env)}/balance`, { headers: { Authorization: 'Bearer ' + key } });
      const j = await r.json().catch(() => ({}));
      if (j.code !== 200) return { provider: 'wavespeed', source: 'live', balance: null, error: j.message || `HTTP ${r.status}` };
      return { provider: 'wavespeed', source: 'live', balance: j.data && j.data.balance, currency: 'USD', asOf: new Date().toISOString() };
    } catch (e) {
      return { provider: 'wavespeed', source: 'live', balance: null, error: String(e.message || e) };
    }
  },
};
