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
 * @property {(model, {params, prompt}, schema) => {payload: object, input: object}} buildPayload
 *           Turns user params + prompt into the upstream request body AND the
 *           model-input object history records. `payload` is provider-shaped
 *           (Replicate wraps input in {version|model, input}); `input` is the
 *           logical input after schema coercion, so history rows are
 *           comparable across providers. Routes never branch on provider
 *           names — payload shape lives here and nowhere else.
 * @property {(env, model, payload, opts) => Promise<{ok, status, jobId?, data, error?}>} submit
 * @property {(env, jobId) => Promise<{ok, status, outputs, error, raw}>} poll
 * @property {(env, jobId) => Promise<{ok, status, raw}>} cancel
 * @property {(env) => Promise<{ok, models, error?}>} syncCatalog
 */

import { muapi } from './providers/muapi.js';
import { replicate } from './providers/replicate.js';
import { wavespeed } from './providers/wavespeed.js';

// The status contract lives in status.js so the adapters can import it
// without a cycle through this registry. Re-exported for convenience.
export { normalizeStatus, isTerminal, TERMINAL } from './status.js';

export const PROVIDERS = { muapi, replicate, wavespeed };

export const PROVIDER_IDS = Object.keys(PROVIDERS);

/** Resolve ?provider= or a path segment; returns null for unknown names. */
export function getProvider(name) {
  return PROVIDERS[String(name || '').toLowerCase()] || null;
}
