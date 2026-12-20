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
 * @property {(model, {params, prompt}, schema) => {payload: object, input: object}} buildPayload
 *           Coerces model input and merges the prompt. `payload` is the wire
 *           body; `input` is the logical input recorded in history.
 * @property {(env, model, payload, opts) => Promise<{ok, status, jobId?, data, error?}>} submit
 * @property {(env, jobId, opts?: {signal?: AbortSignal}) => Promise<{ok, status, outputs, error, raw}>} poll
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

// Adapters import status.js directly to avoid a cycle through this registry.
export { normalizeStatus, normalizeRunStatus, isTerminal, TERMINAL, RUN_STATUSES, upstreamErrorText, upstreamFailure } from './status.js';
