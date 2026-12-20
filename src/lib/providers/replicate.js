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
import { normalizeStatus, upstreamFailure } from '../providers.js';
import { normalizeReplicateModel } from '../catalog.js';
import { baseUrl as envBase, clampInt, mapLimit } from '../util.js';

const BASE = 'https://api.replicate.com/v1';
const REP_FAIL = ['failed', 'canceled', 'cancelled'];
const REP_DONE = ['succeeded', 'successful'];

/** Replicate returns output as a string, an array, or a nested object. */
export function extractReplicateOutputs(output) {
  if (!output) return [];
  const flat = Array.isArray(output) ? output.flat(4) : [output];
  return flat.filter((u) => typeof u === 'string' && u).slice(0, 20);
}

const DEFAULT_SYNC_MAX_MODELS = 1000;
const DEFAULT_SYNC_CONCURRENCY = 6;
const DEFAULT_SYNC_MAX_PAGES = 20;

export const replicate = {
  id: 'replicate',
  label: 'Replicate',
  secretName: 'REPLICATE_API_TOKEN',
  usesCatalog: true,
  base: BASE,

  apiKey(env) { return env.REPLICATE_API_TOKEN || ''; },

  /** REPLICATE_BASE_URL overrides the hard-coded upstream (proxy / staging). */
  baseUrl(env) { return envBase(env, 'REPLICATE_BASE_URL', BASE); },

  /**
   * `body` is the coerced parameter object (the prompt already merged in).
   * The adapter owns the wire shape: a versioned model posts {version, input}
   * to /predictions, an official model without a version posts {input} to
   * /models/{owner}/{name}/predictions.
   */
  async submit(env, model, body, { preferWait = false } = {}) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 500, error: 'REPLICATE_API_TOKEN not configured' };
    const base = this.baseUrl(env);
    const input = body && typeof body === 'object' ? body : {};
    let url = `${base}/predictions`;
    let payload = { input };
    const version = model && model.version_id ? String(model.version_id) : '';
    if (version) {
      payload = { version, input };
    } else if (model && model.id && /^[^/]+\/[^/:]+$/.test(model.id)) {
      url = `${base}/models/${model.id}/predictions`;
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
    let res;
    try {
      res = await fetch(`${this.baseUrl(env)}/predictions/${encodeURIComponent(jobId)}`, { headers: { Authorization: `Bearer ${key}` } });
    } catch (e) {
      return { ok: false, status: 'processing', outputs: [], error: `Network error: ${String((e && e.message) || e)}`.slice(0, 300), raw: null, retryable: true };
    }
    const raw = await res.json().catch(() => null);
    const status = normalizeStatus(raw && raw.status, { fail: REP_FAIL, done: REP_DONE });
    // 404/5xx without a status is a dead prediction, not a running one.
    if (!res.ok && (status === 'processing' || status === 'queued')) return upstreamFailure(raw, res.status);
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
    const res = await fetch(`${this.baseUrl(env)}/predictions/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` },
    });
    return { ok: res.ok, status: res.ok ? 'canceled' : 'failed', raw: await res.json().catch(() => null) };
  },

  /**
   * Catalog: union of curated collections (the firehose endpoint has no
   * filters and is dominated by one-off forks). Schemas come from each
   * model's latest_version.openapi_schema.
   *
   * Each `/collections/{slug}` payload already embeds every model's full
   * record (owner, name, run_count, is_official, latest_version plus its
   * openapi_schema), so the harvest is one request per collection — ~40
   * subrequests for the entire curated catalog — instead of one per
   * collection plus one per model. The per-model fan-out blew the Workers
   * subrequest budget on the free plan (50 per invocation) and silently
   * dropped 243 of 250 models. It paginates, fetches with bounded
   * concurrency, stops at a hard cap and reports progress, so the caller can
   * run it in the background and poll `GET /api/catalog/status`.
   *
   * opts: { maxModels, concurrency, maxPages, extraModels, onProgress }
   */
  async syncCatalog(env, opts = {}) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, error: 'REPLICATE_API_TOKEN not configured' };
    const base = this.baseUrl(env);
    const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
    const maxModels = clampInt(opts.maxModels ?? env.REPLICATE_SYNC_MAX_MODELS, 1, 2000, DEFAULT_SYNC_MAX_MODELS);
    const concurrency = clampInt(opts.concurrency ?? env.REPLICATE_SYNC_CONCURRENCY, 1, 16, DEFAULT_SYNC_CONCURRENCY);
    const maxPages = clampInt(opts.maxPages, 1, 50, DEFAULT_SYNC_MAX_PAGES);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const progress = (p) => { if (onProgress) { try { onProgress(p); } catch { /* progress is best effort */ } } };

    const getJson = async (url) => {
      const r = await fetch(url, { headers });
      if (!r.ok) throw new Error(`${url} -> ${r.status}`);
      return r.json();
    };
    /** Follow Replicate's `next` links, bounded by maxPages. */
    const paged = async (path) => {
      const out = [];
      let url = `${base}${path}`;
      for (let page = 0; url && page < maxPages; page++) {
        const body = await getJson(url);
        const results = Array.isArray(body) ? body : (body.results || body.data || []);
        out.push(...results);
        const next = typeof body.next === 'string' && body.next && body.next !== url ? body.next : null;
        url = next ? (/^https?:\/\//i.test(next) ? next : `${base}${next.startsWith('/') ? '' : '/'}${next}`) : null;
      }
      return out;
    };

    try {
      const cols = await paged('/collections');
      const slugs = [...new Set(cols.map((c) => c && c.slug).filter(Boolean))];
      progress({ phase: 'collections', done: 0, total: slugs.length });

      // Rows are collected per collection and only the compact normalised
      // entry is retained, so one collection's large payload is released
      // before the next (a full collection payload includes example outputs).
      const byName = new Map();
      let seen = 0;
      const failedCollections = [];
      await mapLimit(slugs, concurrency, async (slug) => {
        try {
          const col = await getJson(`${base}/collections/${encodeURIComponent(slug)}`);
          if (!Array.isArray(col.models)) throw new Error('Unexpected collection response');
          for (const m of col.models) {
            const name = m.owner && m.name
              ? `${m.owner}/${m.name}`
              : String(m.url || '').split('/v1/models/')[1];
            if (!name || !/^[^/]+\/[^/:]+$/.test(name)) continue;
            const prev = byName.get(name);
            if (prev) { if (!prev.collections.includes(slug)) prev.collections.push(slug); }
            else byName.set(name, { name, collections: [slug], record: m });
          }
        } catch { failedCollections.push(slug); }
        seen += 1;
        progress({ phase: 'collections', done: seen, total: slugs.length });
        return null;
      });

      if (failedCollections.length) {
        return { ok: false, error: `Could not refresh ${failedCollections.length} Replicate collection(s); the existing catalog was kept.` };
      }

      // Explicit extras not already present are fetched individually (1 request each).
      const required = new Set(String(env.REPLICATE_PINNED_MODELS || '').split(',').map((name) => name.trim()).filter(Boolean));
      const pinned = new Set();
      let missing = 0;
      for (const extraName of [...required, ...(opts.extraModels || [])]) {
        const name = String(extraName || '').trim();
        if (!/^[^/]+\/[^/:]+$/.test(name) || pinned.has(name)) continue;
        pinned.add(name);
        if (byName.has(name)) continue;
        try {
          const record = await getJson(`${base}/models/${name.split('/').map(encodeURIComponent).join('/')}`);
          byName.set(name, { name, collections: [], record });
        } catch {
          if (required.has(name)) return { ok: false, error: `Could not refresh pinned Replicate model ${name}; the existing catalog was kept.` };
          missing++;
        }
      }

      const all = [...byName.values()].sort((a, b) =>
        Number(pinned.has(b.name)) - Number(pinned.has(a.name)) ||
        (Number(b.record && b.record.is_official ? 1 : 0) - Number(a.record && a.record.is_official ? 1 : 0)) ||
        (Number(b.record && b.record.run_count || 0) - Number(a.record && a.record.run_count || 0)) ||
        a.name.localeCompare(b.name));
      const truncated = all.length > maxModels;
      const picked = all.slice(0, maxModels);
      progress({ phase: 'models', done: picked.length, total: picked.length, scanned: all.length, truncated });

      const found = picked.filter((e) => e.record && typeof e.record === 'object');
      return {
        ok: true,
        collections: slugs,
        entries: found,
        scanned: all.length,
        truncated,
        maxModels,
        missing,
      };
    } catch (e) {
      return { ok: false, error: 'Failed to fetch collections: ' + String((e && e.message) || e) };
    }
  },

  /** The sync result -> catalog rows (kept out of the route layer). */
  normalizeCatalog(res) {
    return (res.entries || []).map((e) => normalizeReplicateModel(e.record, e.collections || []));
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
    const r = await fetch(`${this.baseUrl(env)}${path}`, init);
    const txt = await r.text();
    let j = null;
    try { j = JSON.parse(txt); } catch { j = null; }
    return { ok: r.ok, status: r.status, data: j || { raw: txt } };
  },

  /**
   * Account check for the dashboard. Replicate has no public balance API, so
   * this validates the token and folds in the operator's manual value.
   */
  async balance(env) {
    const token = this.apiKey(env);
    const manual = await readManual(env, 'replicate');
    const billingUrl = 'https://replicate.com/account/billing';
    if (!token) {
      return { provider: 'replicate', source: manual ? 'manual' : 'unconfigured', manual, billingUrl, hint: 'No public balance API; set a manual value or REPLICATE_API_TOKEN for a token check.' };
    }
    try {
      const r = await fetch(`${this.baseUrl(env)}/account`, { headers: { Authorization: 'Bearer ' + token } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { provider: 'replicate', source: 'live-error', tokenValid: false, manual, error: j.detail || `HTTP ${r.status}`, billingUrl };
      return { provider: 'replicate', source: manual ? 'manual' : 'token-valid', tokenValid: true, username: j.username || j.name || null, manual, billingUrl, note: 'No public balance API; enter balance manually from the billing page.' };
    } catch (e) {
      return { provider: 'replicate', source: 'live-error', tokenValid: null, manual, error: String((e && e.message) || e), billingUrl };
    }
  },
};

async function readManual(env, provider) {
  try {
    return await env.DB.prepare('SELECT value, note, updated_at FROM manual_balances WHERE provider=?').bind(provider).first();
  } catch { return null; }
}
