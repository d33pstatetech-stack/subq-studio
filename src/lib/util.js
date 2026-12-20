/**
 * Small helpers shared by the adapters and the catalog sync. Nothing here
 * knows about a provider.
 */

/**
 * Run `fn` over `items` with at most `limit` in flight. Results keep the input
 * order. `fn` must resolve (callers that talk to a flaky upstream wrap their
 * own try/catch) — a rejection aborts the whole map.
 */
export async function mapLimit(items, limit, fn) {
  const list = Array.from(items || []);
  const out = new Array(list.length);
  if (!list.length) return out;
  const width = Math.max(1, Math.min(Number(limit) || 1, list.length));
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
  return out;
}

/** Clamp an integer into [min, max], falling back when it is not a number. */
export function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  const v = Number.isFinite(n) ? n : fallback;
  return Math.min(Math.max(v, min), max);
}

/**
 * Resolve a provider endpoint against a configurable base URL.
 *   - an absolute endpoint is used as-is
 *   - an endpoint that already starts with the base path is appended to the base
 *   - anything else is appended to the base origin
 * This is what lets MUAPI_BASE_URL / REPLICATE_BASE_URL / WAVESPEED_BASE_URL
 * point at a proxy without rewriting the catalog's stored endpoints.
 */
export function joinEndpoint(base, endpoint) {
  const ep = String(endpoint || '');
  if (/^https?:\/\//i.test(ep)) return ep;
  let b;
  try { b = new URL(String(base)); } catch { return ep; }
  const basePath = b.pathname.replace(/\/$/, '');
  const suffix = ep.startsWith('/') ? ep : `/${ep}`;
  if (basePath && (suffix === basePath || suffix.startsWith(`${basePath}/`))) {
    return `${b.origin}${suffix}`;
  }
  return `${b.origin}${suffix}`;
}

/** Normalise a base URL var: trimmed, no trailing slash, or the fallback. */
export function baseUrl(env, name, fallback) {
  const raw = env && typeof env === 'object' ? String(env[name] || '').trim() : '';
  const value = raw || fallback;
  return String(value).replace(/\/+$/, '');
}
