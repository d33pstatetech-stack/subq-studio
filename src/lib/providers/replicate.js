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
import { normalizeStatus, upstreamFailure } from '../status.js';
import { buildApiBody, withPrompt } from '../params.js';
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

const SYNC_MAX_MODELS = 2000;
const SYNC_MAX_CONCURRENCY = 6;
const DEFAULT_SYNC_MAX_PAGES = 20;
// Workers Free allows 50 external subrequests per invocation. A sync-all can
// also fetch MuAPI and WaveSpeed; do not spend the whole budget on Replicate.
const SYNC_REQUEST_BUDGET = 46;
const MODEL_ID = /^[\w-][\w.-]*\/[\w-][\w.-]*$/;

function hasSchema(record) {
  const version = record?.latest_version;
  return [version?.openapi_schema, version?._extras?.dereferenced_openapi_schema]
    .some((schema) => schema && typeof schema === 'object' && Object.keys(schema).length > 0);
}

function modelName(record) {
  const name = record?.owner && record?.name
    ? `${record.owner}/${record.name}`
    : String(record?.url || '').split('/v1/models/')[1];
  return MODEL_ID.test(name) ? name : null;
}

function collectionPageUrl(base, current, next) {
  const initial = new URL(`${base}/collections`);
  // Support absolute, root-relative and query-only provider cursors, plus a
  // path relative to the configured API prefix (e.g. /collections?cursor=…).
  const url = new URL(next.replace(/^\/collections(?=\?|$)/, initial.pathname), current);
  // Some Replicate pagination URLs advertise HTTP; never send the bearer over it.
  if (url.protocol === 'http:' && initial.protocol === 'https:' && url.host === initial.host) url.protocol = 'https:';
  if (url.origin !== initial.origin || url.pathname !== initial.pathname || url.username || url.password || url.hash) {
    throw new Error('Replicate returned an invalid collection cursor');
  }
  return url.href;
}

function retainModel(record, name) {
  // Collection records can include large examples. Keep only the metadata and
  // schema consumed by the catalog normalizer.
  const [owner, model] = name.split('/');
  const { description, url, run_count, is_official, latest_version } = record;
  return { owner, name: model, description, url, run_count, is_official, latest_version };
}

export const replicate = {
  id: 'replicate',
  label: 'Replicate',
  secretName: 'REPLICATE_API_TOKEN',
  usesCatalog: true,
  base: BASE,

  apiKey(env) { return env.REPLICATE_API_TOKEN || ''; },

  /** REPLICATE_BASE_URL overrides the hard-coded upstream (proxy / staging). */
  baseUrl(env) { return envBase(env, 'REPLICATE_BASE_URL', BASE); },

  buildPayload(model, { params, prompt }, schema) {
    const input = withPrompt(buildApiBody(params || {}, schema), prompt);
    const version = model && model.version_id ? String(model.version_id) : '';
    return { payload: version ? { version, input } : { input }, input };
  },

  /** Versioned models use /predictions; official models use their model route. */
  async submit(env, model, payload, { preferWait = false } = {}) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 500, error: 'REPLICATE_API_TOKEN not configured' };
    const base = this.baseUrl(env);
    let url = `${base}/predictions`;
    if (!payload.version && model && model.id && /^[^/]+\/[^/:]+$/.test(model.id)) {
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

  async poll(env, jobId, { signal } = {}) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, status: 'failed', outputs: [], error: 'REPLICATE_API_TOKEN not configured', raw: null };
    let res;
    try {
      res = await fetch(`${this.baseUrl(env)}/predictions/${encodeURIComponent(jobId)}`, { headers: { Authorization: `Bearer ${key}` }, signal });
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
   * Catalog: curated collections plus explicit pins, not every public model.
   * Collections already embed each model's latest_version.openapi_schema.
   * Use details only for named extras and to fill selected missing schemas
   * with the spare request budget; never fan out to every model.
   *
   * opts: { maxModels, concurrency, maxPages, extraModels, onProgress }
   */
  async syncCatalog(env, opts = {}) {
    const key = this.apiKey(env);
    if (!key) return { ok: false, error: 'REPLICATE_API_TOKEN not configured' };
    const base = this.baseUrl(env);
    const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
    const maxModels = clampInt(opts.maxModels ?? env.REPLICATE_SYNC_MAX_MODELS, 1, SYNC_MAX_MODELS, SYNC_MAX_MODELS);
    const concurrency = clampInt(opts.concurrency ?? env.REPLICATE_SYNC_CONCURRENCY, 1, SYNC_MAX_CONCURRENCY, SYNC_MAX_CONCURRENCY);
    const maxPages = clampInt(opts.maxPages, 1, SYNC_REQUEST_BUDGET, DEFAULT_SYNC_MAX_PAGES);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const progress = (p) => { if (onProgress) { try { onProgress(p); } catch { /* progress is best effort */ } } };
    let requests = 0;

    const getJson = async (url) => {
      if (requests >= SYNC_REQUEST_BUDGET) throw new Error('Replicate request budget exhausted');
      requests++;
      const r = await fetch(url, { headers, redirect: 'manual' });
      if (!r.ok) {
        await r.body?.cancel().catch(() => {});
        const error = new Error(`Replicate HTTP ${r.status}`);
        error.status = r.status;
        throw error;
      }
      return r.json();
    };
    const fetchModel = async (name) => {
      const record = await getJson(`${base}/models/${name}`);
      if (modelName(record) !== name) throw new Error('Unexpected Replicate model response');
      return retainModel(record, name);
    };
    /** Incomplete collection discovery must never replace a good catalog. */
    const listCollections = async () => {
      const slugs = new Set();
      const visited = new Set();
      let url = `${base}/collections`;
      while (url) {
        if (visited.has(url)) throw new Error('Replicate repeated a collection cursor');
        if (visited.size >= maxPages) throw new Error('Replicate collection page limit reached');
        visited.add(url);
        const body = await getJson(url);
        const results = Array.isArray(body) ? body : body?.results || body?.data;
        if (!Array.isArray(results)) throw new Error('Unexpected Replicate collection list');
        for (const collection of results) {
          if (typeof collection?.slug === 'string' && collection.slug) slugs.add(collection.slug);
        }
        if (requests + slugs.size > SYNC_REQUEST_BUDGET) throw new Error('Replicate collections exceed the request budget');
        url = typeof body.next === 'string' && body.next ? collectionPageUrl(base, url, body.next) : null;
      }
      return [...slugs];
    };

    try {
      const slugs = await listCollections();
      const collectionOrder = new Map(slugs.map((slug, i) => [slug, i]));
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
            const name = modelName(m);
            if (!name) continue;
            const prev = byName.get(name);
            if (prev) {
              if (!prev.collections.includes(slug)) prev.collections.push(slug);
              const incomingHasSchema = hasSchema(m);
              const previousHasSchema = hasSchema(prev.record);
              if ((incomingHasSchema && !previousHasSchema) ||
                  (incomingHasSchema === previousHasSchema && collectionOrder.get(slug) < collectionOrder.get(prev.source))) {
                prev.record = retainModel(m, name);
                prev.source = slug;
              }
            } else byName.set(name, { name, collections: [slug], record: retainModel(m, name), source: slug });
          }
        } catch { failedCollections.push(slug); }
        seen += 1;
        progress({ phase: 'collections', done: seen, total: slugs.length });
        return null;
      });

      if (failedCollections.length) {
        return { ok: false, error: `Could not refresh ${failedCollections.length} Replicate collection(s); the existing catalog was kept.` };
      }

      // Required pins take priority over optional extras and schema backfills.
      const required = new Set(String(env.REPLICATE_PINNED_MODELS || '').split(',').map((name) => name.trim()).filter((name) => MODEL_ID.test(name)));
      const pinned = new Set(required);
      const extras = Array.isArray(opts.extraModels) ? opts.extraModels : [];
      for (const value of extras) {
        const name = String(value || '').trim();
        if (MODEL_ID.test(name)) pinned.add(name);
      }
      const detailsFetched = new Set();
      let missing = 0;
      for (const name of pinned) {
        if (byName.has(name)) continue;
        if (requests < SYNC_REQUEST_BUDGET) {
          try {
            const record = await fetchModel(name);
            detailsFetched.add(name);
            byName.set(name, { name, collections: [], record });
            continue;
          } catch { /* required pins fail the sync; optional extras may be unavailable */ }
        }
        if (required.has(name)) return { ok: false, error: `Could not refresh pinned Replicate model ${name}; the existing catalog was kept.` };
        missing++;
      }

      const all = [...byName.values()].sort((a, b) =>
        Number(required.has(b.name)) - Number(required.has(a.name)) ||
        Number(pinned.has(b.name)) - Number(pinned.has(a.name)) ||
        Number(!!b.record.is_official) - Number(!!a.record.is_official) ||
        Number(b.record.run_count || 0) - Number(a.record.run_count || 0) ||
        a.name.localeCompare(b.name));
      const truncated = all.length > maxModels;
      const picked = all.slice(0, maxModels);
      const lookups = picked.filter((e) => !hasSchema(e.record) && !detailsFetched.has(e.name))
        .slice(0, SYNC_REQUEST_BUDGET - requests);
      const unavailable = new Set();
      let checked = 0;
      await mapLimit(lookups, concurrency, async (entry) => {
        try {
          const record = await fetchModel(entry.name);
          if (hasSchema(record)) entry.record = record;
        } catch (e) {
          if ((e?.status === 404 || e?.status === 410) && !entry.record.latest_version?.id && !pinned.has(entry.name)) {
            unavailable.add(entry.name);
          }
        }
        progress({ phase: 'schemas', done: ++checked, total: lookups.length });
      });
      const entries = picked.filter((e) => !unavailable.has(e.name)).map(({ name, collections, record }) => ({
        name, collections: collections.sort((a, b) => collectionOrder.get(a) - collectionOrder.get(b)), record,
      }));
      progress({ phase: 'models', done: entries.length, total: entries.length, scanned: all.length, truncated });

      return {
        ok: true,
        collections: slugs,
        entries,
        scanned: all.length,
        truncated,
        maxModels,
        missing,
        schemaMissing: entries.filter((e) => !hasSchema(e.record)).length,
        unavailable: unavailable.size,
        requests,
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
