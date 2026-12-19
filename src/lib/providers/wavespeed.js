/**
 * WaveSpeed adapter.
 *
 * Request shape: POST {endpoint} with `Authorization: Bearer`; the endpoint is
 * the full /api/v3/... path. Responses wrap everything:
 *   {code, message, data: {id, status, outputs, ...}}
 * Poll: GET {base}/predictions/{id}/result -> same envelope.
 */
import { normalizeStatus } from '../status.js';
import { buildApiBody, withPrompt } from '../params.js';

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

  /** Params object with the prompt merged in, coerced against the schema. */
  buildPayload(model, { params, prompt }, schema) {
    const body = withPrompt(buildApiBody(params || {}, schema), prompt);
    return { payload: body, input: body };
  },

  async submit(env, model, body) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 500, error: 'WAVESPEED_API_KEY not configured' };
    const url = String(model.endpoint || '').startsWith('http') ? model.endpoint : `https://api.wavespeed.ai${model.endpoint}`;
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

  async poll(env, jobId) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', outputs: [], error: 'WAVESPEED_API_KEY not configured', raw: null };
    const res = await fetch(`${BASE}/predictions/${encodeURIComponent(jobId)}/result`, { headers: { Authorization: `Bearer ${key}` } });
    const raw = await res.json().catch(() => null);
    const d = (raw && raw.data) || raw || {};
    const status = normalizeStatus(d.status, { fail: WS_FAIL, done: WS_DONE });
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
    const res = await fetch(`${BASE}/predictions/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` },
    });
    return { ok: res.ok, status: res.ok ? 'canceled' : 'failed', raw: await res.json().catch(() => null) };
  },

  /** Catalog: GET /api/v3/models returns every model WITH its request_schema. */
  async syncCatalog(env) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, error: 'WAVESPEED_API_KEY not configured' };
    const res = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) return { ok: false, error: `Failed to fetch catalog (${res.status})` };
    return { ok: true, catalog: await res.json() };
  },

  /** Account balance for the dashboard. */
  async balance(env) {
    const key = this.apiKey(env);
    if (!key) return { provider: 'wavespeed', source: 'unconfigured', balance: null, hint: 'Set WAVESPEED_API_KEY' };
    try {
      const r = await fetch(`${BASE}/balance`, { headers: { Authorization: 'Bearer ' + key } });
      const j = await r.json().catch(() => ({}));
      if (j.code !== 200) return { provider: 'wavespeed', source: 'live', balance: null, error: j.message || `HTTP ${r.status}` };
      return { provider: 'wavespeed', source: 'live', balance: j.data && j.data.balance, currency: 'USD', asOf: new Date().toISOString() };
    } catch (e) {
      return { provider: 'wavespeed', source: 'live', balance: null, error: String(e.message || e) };
    }
  },
};
