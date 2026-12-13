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
 * @property {(env, model, body) => Promise<{ok, status, jobId?, data, error?}>} submit
 * @property {(env, jobId) => Promise<{ok, status, outputs, error, raw}>} poll
 * @property {(env, jobId) => Promise<{ok, status, raw}>} cancel
 * @property {(env) => Promise<{ok, models, error?}>} syncCatalog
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
