/**
 * Cloudflare Access verification.
 *
 * Access at the edge is the primary gate. This module is the defense in depth
 * for anything that reaches the Worker without passing through it: a public
 * `*.workers.dev` URL, a custom domain with no policy, a route that was
 * misconfigured. It verifies the Access JWT — RS256 signature against the
 * team JWKS, issuer, audience, expiry and not-before.
 *
 * The presence of a header is never enough: any client can send
 * `Cf-Access-Jwt-Assertion: anything`.
 *
 * Configuration (Worker vars):
 *   CF_ACCESS_TEAM_DOMAIN  e.g. "yourteam.cloudflareaccess.com"
 *   CF_ACCESS_AUD          the application audience tag (AUD) from Access
 *   AUTH_MODE              "open" disables the gate (local/LAN experiments only;
 *                          /api/health reports it and the UI shows a banner)
 *
 * A deployment with no Access configuration fails closed.
 */

const JWKS_TTL_MS = 60 * 60 * 1000;
const CLOCK_SKEW_S = 60;
const jwksCache = new Map(); // teamDomain -> { at, keys }

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Local development bypass: only ever true for loopback hostnames. */
export function isLocalRequest(request) {
  try { return LOCAL_HOSTS.has(new URL(request.url).hostname); } catch { return false; }
}

function b64urlToBytes(s) {
  const b64 = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlToJson(s) {
  try { return JSON.parse(new TextDecoder().decode(b64urlToBytes(s))); } catch { return null; }
}

async function loadJwks(teamDomain) {
  const cached = jwksCache.get(teamDomain);
  if (cached && Date.now() - cached.at < JWKS_TTL_MS) return cached.keys;
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Access JWKS fetch failed (${res.status})`);
  const body = await res.json().catch(() => ({}));
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(teamDomain, { at: Date.now(), keys });
  return keys;
}

/** Verify one Access JWT. Returns { ok, reason?, payload? }. */
export async function verifyAccessJwt(token, { teamDomain, audience }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed token' };
  const header = b64urlToJson(parts[0]);
  const payload = b64urlToJson(parts[1]);
  if (!header || !payload) return { ok: false, reason: 'malformed token' };
  if (header.alg !== 'RS256') return { ok: false, reason: `unexpected alg ${header.alg}` };

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && payload.exp + CLOCK_SKEW_S <= now) return { ok: false, reason: 'token expired' };
  if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_S > now) return { ok: false, reason: 'token not yet valid' };
  if (String(payload.iss || '') !== `https://${teamDomain}`) return { ok: false, reason: 'issuer mismatch' };
  const aud = payload.aud;
  const audOk = Array.isArray(aud) ? aud.includes(audience) : aud === audience;
  if (!audOk) return { ok: false, reason: 'audience mismatch' };

  const keys = await loadJwks(teamDomain);
  const jwk = keys.find((k) => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk) return { ok: false, reason: 'unknown key id' };
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]), signed);
  if (!valid) return { ok: false, reason: 'bad signature' };
  return { ok: true, payload };
}

/** How this deployment is gated. Reported by /api/health. */
export function authMode(env) {
  if (String(env.AUTH_MODE || '').toLowerCase() === 'open') return 'open';
  if (env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD) return 'access';
  return 'unconfigured';
}

/**
 * Authenticate one request.
 * @returns {Promise<{ok: boolean, reason?: string, email?: string, local?: boolean, mode: string}>}
 */
export async function authenticate(request, env) {
  const mode = authMode(env);
  if (isLocalRequest(request)) return { ok: true, local: true, email: 'local', mode };
  if (mode === 'open') return { ok: true, mode, email: 'open' };
  if (mode === 'unconfigured') {
    return { ok: false, mode, reason: 'Access is not configured (set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD, or AUTH_MODE=open for an unprotected LAN deployment)' };
  }
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return { ok: false, mode, reason: 'missing Cf-Access-Jwt-Assertion' };
  try {
    const verified = await verifyAccessJwt(token, {
      teamDomain: String(env.CF_ACCESS_TEAM_DOMAIN).trim(),
      audience: String(env.CF_ACCESS_AUD).trim(),
    });
    if (!verified.ok) return { ok: false, mode, reason: verified.reason };
    return { ok: true, mode, email: String(verified.payload.email || ''), payload: verified.payload };
  } catch (e) {
    return { ok: false, mode, reason: String((e && e.message) || e) };
  }
}
