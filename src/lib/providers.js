/**
 * The provider registry: the ONE place that knows how MuAPI, Replicate and
 * WaveSpeed differ.
 *
 * Before the merge, each app was its own worker with its own copy of:
 *   - the auth header (x-api-key vs Bearer)
 *   - the submit endpoint and request shape
 *   - the poll endpoint and response envelope
 *   - how outputs are extracted from the response
 *   - how a catalog sync talks to the provider
 * Three near-identical implementations drifted apart over time (MuAPI's
 * `detail` nesting, WaveSpeed's `data` wrapper, Replicate's `Prefer: wait`).
 *
 * Now there is exactly one interface, documented on `Provider` below, and one
 * adapter per provider. Routes call `provider.submit()` / `provider.poll()`
 * and never branch on the provider name.
 */

/**
 * @typedef {Object} Provider
 * @property {string} id                      'muapi' | 'replicate' | 'wavespeed'
 * @property {string} label                  display name
 * @property {string} secretName             Worker secret holding the API key
 * @property {boolean} usesCatalog          whether models live in our D1 catalog
 * @property {(env) => string} apiKey
 * @property {(env) => string} baseUrl       configurable upstream base
 * @property {(env, model, body, opts) => Promise<{ok, status, jobId?, data, error?}>} submit
 *           `body` is the coerced parameter object (prompt included); the
 *           adapter owns the wire shape (Replicate wraps it as {version, input}).
 * @property {(env, jobId) => Promise<{ok, status, outputs, error, raw}>} poll
 * @property {(env, jobId) => Promise<{ok, status, raw}>} cancel
 * @property {(env, opts) => Promise<{ok, ...}>} syncCatalog
 * @property {(syncResult) => Array} normalizeCatalog  sync result -> catalog rows
 * @property {(env, model, body) => Promise<{ok, data}|null>} [estimate]
 * @property {(env) => Promise<object>} [balance]
 * @property {(env, obj, key) => Promise<{url, via}|null>} [resolveUpload]
 */

import { muapi } from './providers/muapi.js';
import { replicate } from './providers/replicate.js';
import { wavespeed } from './providers/wavespeed.js';

export const PROVIDERS = { muapi, replicate, wavespeed };

export const PROVIDER_IDS = Object.keys(PROVIDERS);

/** Resolve ?provider= or a path segment; returns null for unknown names. */
export function getProvider(name) {
  return PROVIDERS[String(name || '').toLowerCase()] || null;
}

/**
 * Every provider normalises its terminal states to exactly these strings, so
 * the client polls one contract:
 *   queued | processing | completed | failed | canceled
 */
export const TERMINAL = new Set(['completed', 'failed', 'canceled']);

/** The vocabulary a `runs.status` column may hold (terminal + in-flight). */
export const RUN_STATUSES = ['submitted', 'queued', 'processing', 'completed', 'failed', 'canceled'];

/** Normalise a provider's own status vocabulary onto the shared contract. */
export function normalizeStatus(raw, { fail = [], done = [] } = {}) {
  const s = String(raw || '').toLowerCase();
  if (done.includes(s)) return 'completed';
  if (fail.includes(s)) return s === 'canceled' || s === 'cancelled' ? 'canceled' : 'failed';
  if (s === 'completed' || s === 'succeeded' || s === 'success') return 'completed';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'canceled' || s === 'cancelled') return 'canceled';
  if (s === 'queued' || s === 'starting' || s === 'created' || s === 'pending') return 'queued';
  return 'processing';
}

/**
 * Status for a `runs` row. A fresh submission keeps `submitted`; everything
 * else lands on the shared vocabulary, so history, the poll route and the
 * client agree on one set of strings.
 */
export function normalizeRunStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'submitted';
  if (s === 'submitted' || s === 'submitting') return 'submitted';
  return normalizeStatus(s);
}

/** Best-effort human-readable message out of whatever an upstream returned. */
export function upstreamErrorText(raw, httpStatus = 0) {
  const pick = (v) => {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (v && typeof v === 'object') {
      for (const k of ['message', 'error', 'detail', 'title', 'msg', 'description']) {
        const inner = pick(v[k]);
        if (inner) return inner;
      }
    }
    return '';
  };
  const text = pick(raw);
  return (text || `HTTP ${httpStatus}`).slice(0, 800);
}

/**
 * A poll answer for an upstream that is non-OK and carries no usable status.
 * Only a missing job is terminal without an explicit upstream job status.
 * Rate limits, auth failures and gateway errors say nothing about the job.
 */
export function upstreamFailure(raw, httpStatus, fallback = '') {
  return {
    ok: false,
    status: httpStatus === 404 || httpStatus === 410 ? 'failed' : 'processing',
    outputs: [],
    error: (fallback || upstreamErrorText(raw, httpStatus)).slice(0, 800),
    raw: raw ?? null,
    upstreamStatus: httpStatus,
  };
}
