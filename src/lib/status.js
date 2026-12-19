/**
 * The shared job-status contract. Every provider normalises its own
 * vocabulary onto exactly these values, so the client polls one contract:
 *
 *   queued | processing | completed | failed | canceled
 *
 * Lives in its own module (not providers.js) so the adapters can import it
 * without the registry importing them — providers.js <-> providers/*.js used
 * to be a cycle that blew up whenever an adapter was imported first.
 */

export const TERMINAL = new Set(['completed', 'failed', 'canceled']);

export function isTerminal(status) {
  return TERMINAL.has(String(status || '').toLowerCase());
}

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
