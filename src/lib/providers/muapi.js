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
import { normalizeStatus, upstreamFailure } from '../status.js';
import { buildApiBody, withPrompt } from '../params.js';
import { normalizeMuapiCatalog } from '../catalog.js';
import { baseUrl as envBase, joinEndpoint, mapLimit } from '../util.js';

const BASE = 'https://api.muapi.ai/api/v1';
const OPENAPI_URL = 'https://api.muapi.ai/openapi.json';
const MUAPI_FAIL = ['failed', 'error', 'canceled', 'cancelled', 'timeout'];
const MUAPI_DONE = ['completed', 'succeeded', 'success'];
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // ingest holds the file twice in memory
const DETAIL_CONCURRENCY = 5;
const DETAIL_TIMEOUT_MS = 8_000;
// Keep the bulk requests and detail lookups below the Worker subrequest ceiling.
const MAX_DETAIL_REQUESTS = 44;

function needsModelSchema(model, row) {
  // Execution sandboxes are not media generation models.
  if (!model || model.domain === 'sandbox' || !/^[a-zA-Z0-9][\w.-]*$/.test(model.name)) return false;
  if (!Object.keys(row.schema).length) return true;
  return Array.isArray(model.input_fields) && model.input_fields.some((name) => name !== 'webhook_url' && !Object.hasOwn(row.schema, name));
}

/** Translate the playground schema dialect, then use the same normalizer as bulk OpenAPI. */
function detailSchemaNode(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  const out = { ...node };
  if (node.type === 'int') {
    const numbers = [node.minimum, node.maximum, node.minValue, node.maxValue, node.default, node.step,
      ...(Array.isArray(node.enum) ? node.enum : [])];
    // Legacy `int` also labels decimal controls (e.g. temperature, step .1).
    out.type = numbers.some((n) => Number.isFinite(n) && !Number.isInteger(n)) ? 'number' : 'integer';
  }
  if (out.type === 'integer' || out.type === 'number') {
    if (out.minimum === undefined && Number.isFinite(node.minValue)) out.minimum = node.minValue;
    if (out.maximum === undefined && Number.isFinite(node.maxValue)) out.maximum = node.maxValue;
  }
  if (node.properties && typeof node.properties === 'object') {
    out.properties = Object.fromEntries(Object.entries(node.properties).map(([k, v]) => [k, detailSchemaNode(v)]));
  }
  for (const key of ['items', 'additionalProperties']) {
    if (node[key] && typeof node[key] === 'object') out[key] = detailSchemaNode(node[key]);
  }
  for (const key of ['allOf', 'anyOf', 'oneOf']) {
    if (Array.isArray(node[key])) out[key] = node[key].map(detailSchemaNode);
  }
  return out;
}

function enrichModelSchema(model, row, record) {
  if (record?.name !== model.name || record.endpoint !== model.endpoint) return row;
  const doc = record.input_schema;
  const input = doc?.schemas?.input_data;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return row;

  // Wrap the exact request schema in one path so shared normalization handles
  // types, nested items, ordering, required fields, and webhook exclusion.
  const path = '/api/v1/model-detail';
  const detail = normalizeMuapiCatalog({ models: [{ ...model, endpoint: path }] }, {
    ...doc,
    paths: { [path]: { post: { requestBody: { content: { 'application/json': { schema: detailSchemaNode(input) } } } } } },
  })[0];
  const additions = Object.entries(detail.schema).filter(([name]) => !Object.hasOwn(row.schema, name));
  if (!additions.length) return row;
  const defaults = Object.fromEntries(additions.filter(([name]) => Object.hasOwn(detail.defaults, name))
    .map(([name]) => [name, detail.defaults[name]]));
  return { ...row, schema: { ...row.schema, ...Object.fromEntries(additions) }, defaults: { ...row.defaults, ...defaults } };
}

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

/* ─────────────────────────── output extraction ───────────────────────────
   The walk is a fallback for undocumented shapes. It must never return an
   echo of what we sent: "Use as input", upscale and archiving all trust it. */

const OUTPUT_KEYS = ['outputs', 'output_urls', 'output', 'output_url'];

/** Fields that describe the job, never its result. */
const SKIP_KEY_RE = /^(status|state|error|errors|detail|message|msg|code|request_id|task_id|job_id|id|model|cost|price|credits|usage|created_at|updated_at|started_at|completed_at|duration|width|height|seed|webhook|webhook_url|timings|logs|metrics|progress|prompt|negative_prompt|aspect_ratio|resolution)$/i;
/** Names that mean "an input we were given". */
const INPUT_KEY_RE = /(^|[_-])(input|inputs|prompt|source|origin|original|init|reference|ref|mask|start|first[_-]?frame|last[_-]?frame|thumbnail|preview|cover|avatar|character)([_-]|$)/i;

/** True when a key echoes an input (or job metadata) rather than a result. */
export function isMuapiInputKey(key) {
  const k = String(key || '').toLowerCase();
  if (SKIP_KEY_RE.test(k)) return true;
  if (INPUT_KEY_RE.test(k)) return true;
  // `image_url`, `video_url`, `mask_url`… are inputs; `output_url` is not.
  if (/_url$/.test(k) && !/(output|result|generated|download|final)/.test(k)) return true;
  return false;
}

const isUrl = (v) => typeof v === 'string' && /^https?:\/\//i.test(v);

function collectUrls(value, out = [], depth = 0) {
  if (value == null || depth > 5) return out;
  if (isUrl(value)) { out.push(value); return out; }
  if (Array.isArray(value)) { for (const v of value) collectUrls(v, out, depth + 1); return out; }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (isMuapiInputKey(k)) continue;
      collectUrls(v, out, depth + 1);
    }
  }
  return out;
}

/** Pull the generated media URLs out of whatever MuAPI returns. */
export function extractMuapiOutputs(data) {
  if (!data) return [];
  const containers = [data, data.detail, data.data]
    .filter((c) => c && typeof c === 'object' && !Array.isArray(c));
  // 1. explicit output fields win outright.
  for (const c of containers) {
    for (const key of OUTPUT_KEYS) {
      if (!(key in c)) continue;
      const urls = [...new Set(collectUrls(c[key]))];
      if (urls.length) return urls.slice(0, 20);
    }
  }
  // 2. otherwise walk the media-ish keys, skipping inputs and job metadata.
  //    Container keys (`result`, `artifacts`, …) are still descended into so
  //    a nested generated media field is found; a URL is only collected under
  //    a media-ish key, never from an arbitrary string.
  const found = [];
  const walk = (v, depth, mediaKey) => {
    if (v == null || depth > 6) return;
    if (typeof v === 'string') { if (mediaKey && isUrl(v)) found.push(v); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1, mediaKey); return; }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (isMuapiInputKey(k)) continue;
        walk(x, depth + 1, /url|output|image|video|audio|file/i.test(k));
      }
    }
  };
  walk(data, 0, false);
  return [...new Set(found)].slice(0, 20);
}

export const muapi = {
  id: 'muapi',
  label: 'MuAPI',
  secretName: 'MUAPI_API_KEY',
  usesCatalog: true,
  base: BASE,

  apiKey(env) { return env.MUAPI_API_KEY || ''; },

  /** MUAPI_BASE_URL overrides the hard-coded upstream (proxy / staging). */
  baseUrl(env) { return envBase(env, 'MUAPI_BASE_URL', BASE); },

  /** A stored catalog endpoint resolved against the configured base. */
  endpointUrl(env, endpoint) { return joinEndpoint(this.baseUrl(env), endpoint); },

  /** Params object with the prompt merged in, coerced against the schema. */
  buildPayload(model, { params, prompt }, schema) {
    const input = withPrompt(buildApiBody(params || {}, schema), prompt);
    return { payload: input, input };
  },

  async submit(env, model, body) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 500, error: 'MUAPI_API_KEY not configured' };
    const url = this.endpointUrl(env, model && model.endpoint);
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

  async poll(env, jobId, { signal } = {}) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', outputs: [], error: 'MUAPI_API_KEY not configured', raw: null };
    let res;
    try {
      res = await fetch(`${this.baseUrl(env)}/predictions/${encodeURIComponent(jobId)}/result`, { headers: { 'x-api-key': key }, signal });
    } catch (e) {
      // The poll itself failed (DNS, TLS, timeout): still unresolved, so the
      // client may retry — but it now sees a readable reason.
      return { ok: false, status: 'processing', outputs: [], error: `Network error: ${String((e && e.message) || e)}`.slice(0, 300), raw: null, retryable: true };
    }
    const raw = await res.json().catch(() => null);
    // MuAPI reports failures as non-2xx with the real status nested under detail.
    const d = (raw && raw.detail) || raw || {};
    const status = normalizeStatus(d.status || (raw && raw.status), { fail: MUAPI_FAIL, done: MUAPI_DONE });
    // A non-OK upstream with no usable status is a dead job, not a running one.
    if (!res.ok && (status === 'processing' || status === 'queued')) {
      return upstreamFailure(raw, res.status, flattenMuapiError(d.error || (raw && raw.error) || d.message || (raw && raw.message) || raw, res.status));
    }
    const outputs = status === 'completed' ? extractMuapiOutputs(raw) : [];
    const error = status === 'failed'
      ? flattenMuapiError(d.error || (raw && raw.error) || d.message || (raw && raw.message) || 'Generation failed', res.status)
      : '';
    return { ok: res.ok, status, outputs, error, raw };
  },

  async cancel(env, jobId) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', raw: { error: 'MUAPI_API_KEY not configured' } };
    const res = await fetch(`${this.baseUrl(env)}/predictions/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST', headers: { 'x-api-key': key },
    });
    return { ok: res.ok, status: res.ok ? 'canceled' : 'failed', raw: await res.json().catch(() => null) };
  },

  /** Sync bulk model metadata and OpenAPI, then ask the provider for exact-model schemas where needed. */
  async syncCatalog(env) {
    const base = this.baseUrl(env);
    const key = this.apiKey(env);
    const headers = key ? { 'x-api-key': key } : {};
    const [catRes, specRes] = await Promise.all([
      fetch(`${base}/models`, { headers, redirect: 'manual' }),
      fetch(OPENAPI_URL),
    ]);
    if (!catRes.ok) return { ok: false, error: `Failed to fetch catalog (${catRes.status})` };
    if (!specRes.ok) return { ok: false, error: `Failed to fetch OpenAPI spec (${specRes.status})` };
    const [models, spec] = await Promise.all([catRes.json(), specRes.json()]);
    const rows = normalizeMuapiCatalog(models, spec);
    const byName = new Map((models.models || []).map((model) => [model.name, model]));
    const partial = rows.filter((row) => needsModelSchema(byName.get(row.id), row));
    if (partial.length > MAX_DETAIL_REQUESTS) {
      return { ok: false, error: `MuAPI needs ${partial.length} per-model schema lookups, above the Worker sync budget; the existing catalog was kept.` };
    }
    const enriched = await mapLimit(partial, DETAIL_CONCURRENCY, async (row) => {
      try {
        const model = byName.get(row.id);
        const res = await fetch(`${base}/models/${encodeURIComponent(model.name)}`, {
          headers, redirect: 'manual', signal: AbortSignal.timeout(DETAIL_TIMEOUT_MS),
        });
        if (res.status === 404) return row;
        if (!res.ok) return null;
        return enrichModelSchema(model, row, await res.json());
      } catch {
        return null;
      }
    });
    const failed = enriched.filter((row) => row === null).length;
    // An upstream outage or rate limit must not replace previously stored schemas with incomplete ones.
    if (failed) return { ok: false, error: `Could not refresh ${failed} MuAPI model schemas; the existing catalog was kept.` };
    const replacements = new Map(enriched.map((row) => [row.id, row]));
    const resolved = rows.map((row) => replacements.get(row.id) || row);
    const missing = resolved.filter((row) => needsModelSchema(byName.get(row.id), row)).length;
    return { ok: true, rows: resolved, scanned: rows.length, missing };
  },

  /** The sync result -> catalog rows (kept out of the route layer). */
  normalizeCatalog(res) { return res.rows || normalizeMuapiCatalog(res.models, res.spec); },

  /** Live price quote for a dynamic-pricing model. */
  async estimate(env, model, body) {
    if (!model || !model.estimate_endpoint) return null;
    const key = this.apiKey(env);
    if (!key) return null;
    const url = this.endpointUrl(env, model.estimate_endpoint);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) return null;
    return { ok: true, data };
  },

  /** Upload a local file and return a hosted URL. */
  async upload(env, file) {
    const key = this.apiKey(env);
    if (!key) throw new Error('MUAPI_API_KEY not configured');
    const fd = new FormData();
    fd.append('file', file);
    const up = await fetch(`${this.baseUrl(env)}/upload_file`, { method: 'POST', headers: { 'x-api-key': key }, body: fd });
    const data = await up.json().catch(() => null);
    if (!up.ok) throw new Error('MuAPI upload failed: ' + JSON.stringify(data).slice(0, 300));
    const url = data && (data.url || data.output_url);
    if (!url) throw new Error('MuAPI upload gave no URL');
    return url;
  },

  /**
   * `/api/storage/resolve`: hand the bytes to MuAPI so the provider fetches
   * them itself. null means "this provider cannot ingest a file".
   */
  async resolveUpload(env, obj, key) {
    if (!this.apiKey(env)) return null;
    if (obj.size > MAX_UPLOAD_BYTES) {
      const err = new Error('file too large (25MB cap)');
      err.status = 413;
      throw err;
    }
    const ct = obj.httpMetadata?.contentType || 'application/octet-stream';
    const file = new File([await obj.arrayBuffer()], String(key || '').split('/').pop() || 'file', { type: ct });
    const url = await this.upload(env, file);
    return { url, via: 'muapi-upload' };
  },

  /** Account balance for the dashboard. */
  async balance(env) {
    const key = this.apiKey(env);
    if (!key) return { provider: 'muapi', source: 'unconfigured', balance: null, hint: 'Set MUAPI_API_KEY' };
    try {
      const r = await fetch(`${this.baseUrl(env)}/account/balance`, { headers: { 'x-api-key': key } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { provider: 'muapi', source: 'live', balance: null, error: j.message || `HTTP ${r.status}` };
      const balance = typeof j.balance === 'number' ? j.balance : (j.data && j.data.balance) ?? null;
      return { provider: 'muapi', source: 'live', balance, currency: 'credits/USD', asOf: new Date().toISOString() };
    } catch (e) {
      return { provider: 'muapi', source: 'live', balance: null, error: String((e && e.message) || e) };
    }
  },
};
