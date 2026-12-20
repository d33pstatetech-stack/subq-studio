import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import {
  applyMigrations, createCtx, createEnv, mintAccessJwt, req, withFetch,
} from './helpers/bindings.js';
import {
  archiveUrl, isAllowedArchiveUrl, limitStream, parseRange, readJson, serveR2Object, updateRun, insertRun,
} from '../src/lib/http.js';

const TEAM = 'team.cloudflareaccess.com';
const AUD = 'test-audience';

function authedEnv(extra = {}) {
  const env = createEnv({ CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, ...extra });
  applyMigrations(env.DB);
  return env;
}

async function call(path, { env, init = {}, token } = {}) {
  const headers = new Headers(init.headers || {});
  if (token) headers.set('Cf-Access-Jwt-Assertion', token);
  const ctx = createCtx();
  const res = await worker.fetch(req(path, { ...init, headers }), env || authedEnv(), ctx);
  await ctx.settle();
  return res;
}

/* ── the auth gate ──────────────────────────────────────────────────── */

test('unauthenticated callers get 401 on every protected route', async () => {
  const restore = withFetch();
  try {
    for (const path of ['/api/models', '/api/history/runs', '/api/storage/list', '/api/generate']) {
      const res = await call(path, { env: authedEnv() });
      assert.equal(res.status, 401, `${path} should be 401`);
      const body = await res.json();
      assert.match(body.message, /Cf-Access-Jwt-Assertion|Access/);
    }
  } finally { restore(); }
});

test('a spoofed header is not authentication', async () => {
  const restore = withFetch();
  try {
    const res = await call('/api/models', { env: authedEnv(), token: 'not-a-jwt' });
    assert.equal(res.status, 401);
    const res2 = await call('/api/models', {
      env: authedEnv(),
      init: { headers: { 'Cf-Access-Authenticated-User-Email': 'attacker@example.com' } },
    });
    assert.equal(res2.status, 401, 'the email header alone must not authenticate');
  } finally { restore(); }
});

test('a correctly signed Access JWT authenticates', async () => {
  const restore = withFetch();
  try {
    const { token } = await mintAccessJwt();
    const res = await call('/api/models', { env: authedEnv(), token });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.models, []);
  } finally { restore(); }
});

test('expired, wrong-audience and tampered tokens are rejected', async () => {
  const restore = withFetch();
  try {
    const expired = await mintAccessJwt({ exp: Math.floor(Date.now() / 1000) - 3600 });
    assert.equal((await call('/api/models', { env: authedEnv(), token: expired.token })).status, 401);

    const notYet = await mintAccessJwt({ nbf: Math.floor(Date.now() / 1000) + 3600 });
    assert.equal((await call('/api/models', { env: authedEnv(), token: notYet.token })).status, 401);

    const wrongAud = await mintAccessJwt({ aud: 'someone-else' });
    assert.equal((await call('/api/models', { env: authedEnv(), token: wrongAud.token })).status, 401);

    const wrongIss = await mintAccessJwt({ iss: 'https://evil.example.com' });
    assert.equal((await call('/api/models', { env: authedEnv(), token: wrongIss.token })).status, 401);

    const valid = await mintAccessJwt();
    const tampered = valid.token.slice(0, -4) + 'AAAA';
    assert.equal((await call('/api/models', { env: authedEnv(), token: tampered })).status, 401);
  } finally { restore(); }
});

test('an unconfigured deployment fails closed and says why', async () => {
  const env = createEnv();
  applyMigrations(env.DB);
  const res = await call('/api/models', { env });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.mode, 'unconfigured');
  assert.match(body.message, /CF_ACCESS_TEAM_DOMAIN/);
});

test('AUTH_MODE=open and localhost are the only bypasses', async () => {
  const open = createEnv({ AUTH_MODE: 'open' });
  applyMigrations(open.DB);
  assert.equal((await call('/api/models', { env: open })).status, 200);

  const local = authedEnv();
  const ctx = createCtx();
  const res = await worker.fetch(new Request('http://127.0.0.1:8787/api/models'), local, ctx);
  assert.equal(res.status, 200);
});

test('health is public but reduced for anonymous callers', async () => {
  const env = authedEnv({ MUAPI_API_KEY: 'secret-key' });
  const anon = await call('/api/health', { env });
  assert.equal(anon.status, 200);
  const anonBody = await anon.json();
  assert.equal(anonBody.status, 'ok');
  assert.equal(anonBody.providers, undefined, 'provider configuration must not leak');
  assert.equal(anonBody.models, undefined);

  const restore = withFetch();
  try {
    const { token } = await mintAccessJwt();
    const auth = await call('/api/health', { env, token });
    const body = await auth.json();
    assert.equal(body.providers.muapi, true);
    assert.equal(body.auth.authenticated, true);
    assert.equal(body.auth.email, 'operator@example.com');
  } finally { restore(); }
});

/* ── CORS and headers ───────────────────────────────────────────────── */

test('CORS never widens to a wildcard and only echoes allowed origins', async () => {
  const restore = withFetch();
  try {
    const { token } = await mintAccessJwt();
    const env = authedEnv();

    const same = await call('/api/models', { env, token, init: { headers: { Origin: 'https://studio.example.com' } } });
    assert.equal(same.headers.get('Access-Control-Allow-Origin'), 'https://studio.example.com');
    assert.equal(same.headers.get('Vary'), 'Origin');

    const evil = await call('/api/models', { env, token, init: { headers: { Origin: 'https://evil.example' } } });
    assert.equal(evil.headers.get('Access-Control-Allow-Origin'), null);

    const preflight = await call('/api/models', { env, init: { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), null);

    for (const res of [same, evil]) {
      assert.notEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
    }
  } finally { restore(); }
});

test('security headers are present on API and HTML responses', async () => {
  const env = authedEnv({ AUTH_MODE: 'open' });
  const api = await call('/api/models', { env });
  assert.equal(api.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(api.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(api.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(api.headers.get('Cache-Control'), 'no-store');

  env.ASSETS = {
    async fetch() {
      return new Response('<!doctype html><html><body>subq studio</body></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    },
  };
  const html = await worker.fetch(req('/', { headers: { Accept: 'text/html' } }), env, createCtx());
  const csp = html.headers.get('Content-Security-Policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(html.headers.get('X-Frame-Options'), 'DENY');
});

test('oversized JSON bodies are refused with 413 before parsing', async () => {
  const big = JSON.stringify({ prompt: 'x'.repeat(1_100_000) });
  const request = req('/api/generate', { method: 'POST', body: big, headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(() => readJson(request), (e) => e.status === 413);
});

test('readJson still answers null for malformed and empty bodies', async () => {
  assert.equal(await readJson(req('/x', { method: 'POST', body: 'not json' })), null);
  assert.equal(await readJson(req('/x', { method: 'POST', body: '' })), null);
  assert.deepEqual(await readJson(req('/x', { method: 'POST', body: '{"a":1}' })), { a: 1 });
});

/* ── archiving ──────────────────────────────────────────────────────── */

test('the archiver refuses private, loopback, IP-literal and non-https URLs', () => {
  const env = {};
  assert.equal(isAllowedArchiveUrl('https://replicate.delivery/x/out.png', env), true);
  assert.equal(isAllowedArchiveUrl('http://replicate.delivery/x/out.png', env), false);
  assert.equal(isAllowedArchiveUrl('https://localhost/x.png', env), false);
  assert.equal(isAllowedArchiveUrl('https://127.0.0.1/x.png', env), false);
  assert.equal(isAllowedArchiveUrl('https://169.254.169.254/latest/meta-data', env), false);
  assert.equal(isAllowedArchiveUrl('https://[::1]/x.png', env), false);
  assert.equal(isAllowedArchiveUrl('https://metadata.internal/x', env), false);
  assert.equal(isAllowedArchiveUrl('not a url', env), false);

  const strict = { ARCHIVE_HOST_ALLOWLIST: 'replicate.delivery, api.muapi.ai' };
  assert.equal(isAllowedArchiveUrl('https://pbxt.replicate.delivery/a.png', strict), true);
  assert.equal(isAllowedArchiveUrl('https://evil.example.com/a.png', strict), false);
});

test('limitStream aborts a body that exceeds the cap', async () => {
  const chunk = new Uint8Array(1024);
  let sent = 0;
  const source = new ReadableStream({
    pull(c) { if (sent++ < 10) c.enqueue(chunk); else c.close(); },
  });
  await assert.rejects(
    () => new Response(limitStream(source, 2048)).arrayBuffer(),
    /file too large/,
  );
});

test('unknown-length archives use bounded byte parts instead of an unmeasured R2 stream', async () => {
  const size = 8 * 1024 * 1024;
  const chunks = [new Uint8Array(size).fill(1), new Uint8Array([2, 3])];
  const lengths = [];
  let stored = 0;
  const MEDIA = {
    async createMultipartUpload(_key, opts) {
      assert.equal(opts.httpMetadata.contentType, 'video/mp4');
      return {
        async uploadPart(partNumber, data) {
          assert.ok(data instanceof Uint8Array);
          lengths.push(data.byteLength);
          assert.equal(data[0], partNumber);
          return { partNumber, etag: String(partNumber) };
        },
        async complete(parts) {
          assert.deepEqual(parts.map((p) => p.partNumber), [1, 2]);
          stored = lengths.reduce((total, length) => total + length, 0);
        },
        async abort() {},
      };
    },
    async head() { return { size: stored }; },
  };
  const restore = withFetch(async () => new Response(new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else controller.close();
    },
  }), { headers: { 'Content-Type': 'video/mp4' } }));
  try {
    const asset = await archiveUrl({ MEDIA }, { provider: 'replicate', model: 'fixture', url: 'https://assets.example.com/clip.mp4' });
    assert.deepEqual(lengths, [size, 2]);
    assert.equal(asset.size, size + 2);
  } finally { restore(); }
});

/* ── R2 serving ─────────────────────────────────────────────────────── */

test('serveR2Object supports full, ranged, invalid and conditional requests', async () => {
  const env = createEnv();
  await env.MEDIA.put('a/b.bin', '0123456789', { httpMetadata: { contentType: 'application/octet-stream' } });
  const request = (headers = {}) => req('/api/storage/file?key=a/b.bin', { headers });

  const full = await serveR2Object(env, 'a/b.bin', request());
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(full.headers.get('Cache-Control'), 'private, max-age=86400');
  assert.equal(await full.text(), '0123456789');

  const ranged = await serveR2Object(env, 'a/b.bin', request({ Range: 'bytes=2-4' }));
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('Content-Range'), 'bytes 2-4/10');
  assert.equal(await ranged.text(), '234');

  const suffix = await serveR2Object(env, 'a/b.bin', request({ Range: 'bytes=-3' }));
  assert.equal(suffix.status, 206);
  assert.equal(await suffix.text(), '789');

  const bad = await serveR2Object(env, 'a/b.bin', request({ Range: 'bytes=20-30' }));
  assert.equal(bad.status, 416);

  const etag = full.headers.get('ETag');
  const cached = await serveR2Object(env, 'a/b.bin', request({ 'If-None-Match': etag }));
  assert.equal(cached.status, 304);

  assert.equal((await serveR2Object(env, 'missing', request())).status, 404);
});

test('parseRange handles the RFC shapes', () => {
  assert.deepEqual(parseRange('bytes=0-4', 10), { start: 0, end: 4 });
  assert.deepEqual(parseRange('bytes=5-', 10), { start: 5, end: 9 });
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.equal(parseRange('bytes=10-20', 10), 'invalid');
  assert.equal(parseRange('bytes=-', 10), 'invalid');
  assert.equal(parseRange('items=0-1', 10), null);
  assert.equal(parseRange('', 10), null);
});

/* ── history writes ─────────────────────────────────────────────────── */

test('an archive attempt never turns a failed run into a success', async () => {
  const env = createEnv();
  applyMigrations(env.DB);
  await insertRun(env, { provider: 'muapi', model: 'm', input: {}, external_job_id: 'job-1', status: 'failed' });
  await insertRun(env, { provider: 'muapi', model: 'm', input: {}, external_job_id: 'job-2', status: 'completed' });

  await updateRun(env, 'muapi', 'job-1', { status: 'succeeded', r2_keys: ['k1'] }, { respectTerminal: true });
  await updateRun(env, 'muapi', 'job-2', { status: 'succeeded', r2_keys: ['k2'] }, { respectTerminal: true });

  const rows = await env.DB.prepare('SELECT external_job_id, status, r2_keys_json FROM runs ORDER BY id').all();
  assert.equal(rows.results[0].status, 'failed');
  assert.equal(rows.results[0].r2_keys_json, '[]');
  assert.equal(rows.results[1].status, 'succeeded');
  assert.equal(rows.results[1].r2_keys_json, '["k2"]');
});
