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

/** The vocabulary a `runs.status` column may hold (terminal + in-flight). */
export const RUN_STATUSES = ['submitted', 'queued', 'processing', 'completed', 'failed', 'canceled'];

/** A fresh history row keeps `submitted`; later states use the poll vocabulary. */
export function normalizeRunStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'submitted' || s === 'submitting') return 'submitted';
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
