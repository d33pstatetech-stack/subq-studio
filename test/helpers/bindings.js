/**
 * Test bindings: a D1 shim on top of node:sqlite and an in-memory R2 bucket,
 * so the Worker's fetch() handler can be exercised under plain Node.
 *
 * `wrangler dev` needs workerd, which is not available in every environment
 * (see README "Verify"); these shims keep route-level tests runnable anywhere
 * `node --test` runs.
 *
 * The shims implement only the surface the Worker uses:
 *   D1: prepare().bind().all() / .first() / .run(), batch(), exec()
 *   R2: get(key, {range}), put(key, body, {httpMetadata}), head(), delete(), list()
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '..', '..');

function normalise(args) {
  return args.map((a) => {
    if (a === undefined) return null;
    if (typeof a === 'boolean') return a ? 1 : 0;
    return a;
  });
}

class D1Statement {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new D1Statement(this.db, this.sql, normalise(args)); }
  async all() {
    const rows = this.db.prepare(this.sql).all(...this.args);
    return { success: true, results: rows, meta: { duration: 0, changes: 0 } };
  }
  async first(column) {
    const row = this.db.prepare(this.sql).get(...this.args);
    if (row === undefined || row === null) return null;
    return column ? (row[column] ?? null) : row;
  }
  async run() {
    const r = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(r.changes ?? 0), last_row_id: Number(r.lastInsertRowid ?? 0), duration: 0 } };
  }
}

/** A D1-shaped database backed by node:sqlite. */
export function createD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA journal_mode = MEMORY;');
  return {
    _db: db,
    prepare(sql) { return new D1Statement(db, sql); },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    async exec(sql) { db.exec(sql); return { count: 1, duration: 0 }; },
  };
}

/** Apply every numbered migration, in order. */
export function applyMigrations(d1) {
  const dir = join(ROOT, 'migrations');
  const files = readdirSync(dir).filter((f) => /^\d+.*\.sql$/.test(f)).sort();
  for (const f of files) d1._db.exec(readFileSync(join(dir, f), 'utf8'));
  return files;
}

class FakeR2Object {
  constructor(entry, bytes) {
    this.key = entry.key;
    this.size = entry.size;
    this.httpMetadata = entry.httpMetadata;
    this.uploaded = entry.uploaded;
    this.httpEtag = `"${entry.size}-${entry.uploaded.getTime()}"`;
    this._bytes = bytes;
    this.body = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
  }
  async arrayBuffer() { return this._bytes.buffer.slice(this._bytes.byteOffset, this._bytes.byteOffset + this._bytes.byteLength); }
  async text() { return new TextDecoder().decode(this._bytes); }
  async json() { return JSON.parse(await this.text()); }
}

async function toBytes(value) {
  if (value instanceof ReadableStream) return new Uint8Array(await new Response(value).arrayBuffer());
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value && typeof value.arrayBuffer === 'function') return new Uint8Array(await value.arrayBuffer());
  throw new Error('unsupported R2 body type');
}

/** An in-memory R2 bucket. */
export function createR2() {
  const store = new Map();
  return {
    _store: store,
    async put(key, value, opts = {}) {
      const bytes = await toBytes(value);
      const entry = { key, size: bytes.byteLength, body: bytes, httpMetadata: opts.httpMetadata || {}, uploaded: new Date() };
      store.set(key, entry);
      return { key, size: entry.size, uploaded: entry.uploaded };
    },
    async head(key) {
      const e = store.get(key);
      return e ? { key, size: e.size, httpMetadata: e.httpMetadata, uploaded: e.uploaded, httpEtag: `"${e.size}-${e.uploaded.getTime()}"` } : null;
    },
    async get(key, opts = {}) {
      const e = store.get(key);
      if (!e) return null;
      let bytes = e.body;
      if (opts.range) {
        const { offset = 0, length = e.size - offset } = opts.range;
        bytes = e.body.subarray(offset, Math.min(e.size, offset + length));
      }
      return new FakeR2Object(e, bytes);
    },
    async delete(key) { store.delete(key); },
    /** The multipart surface `putStream` uses for an unknown-length or oversized body. */
    async createMultipartUpload(key, opts = {}) {
      const parts = new Map();
      return {
        key,
        async uploadPart(partNumber, value) {
          const bytes = await toBytes(value);
          if (!bytes.byteLength) throw new Error('an R2 part must not be empty');
          parts.set(partNumber, new Uint8Array(bytes));
          return { partNumber, etag: `"${partNumber}-${bytes.byteLength}"` };
        },
        async complete(list) {
          const ordered = list.map((p) => parts.get(p.partNumber));
          if (ordered.some((p) => !p)) throw new Error('complete() referenced a part that was never uploaded');
          const total = ordered.reduce((n, bytes) => n + bytes.byteLength, 0);
          const body = new Uint8Array(total);
          let offset = 0;
          for (const bytes of ordered) { body.set(bytes, offset); offset += bytes.byteLength; }
          store.set(key, { key, size: total, body, httpMetadata: opts.httpMetadata || {}, uploaded: new Date() });
          return { key, size: total };
        },
        async abort() { parts.clear(); },
      };
    },
    async list({ prefix = '', delimiter, cursor, limit = 1000 } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const slice = keys.slice(start, start + limit);
      const objects = [];
      const prefixes = new Set();
      for (const k of slice) {
        if (delimiter) {
          const rest = k.slice(prefix.length);
          const idx = rest.indexOf(delimiter);
          if (idx >= 0) { prefixes.add(prefix + rest.slice(0, idx + delimiter.length)); continue; }
        }
        const e = store.get(k);
        objects.push({ key: k, size: e.size, uploaded: e.uploaded });
      }
      const truncated = start + limit < keys.length;
      return {
        objects,
        delimitedPrefixes: [...prefixes],
        truncated,
        cursor: truncated ? String(start + limit) : undefined,
      };
    },
  };
}

/** A ctx that collects waitUntil promises so tests can await background work. */
export function createCtx() {
  const pending = [];
  return { pending, waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); }, async settle() { await Promise.all(pending.splice(0)); } };
}

/** A Worker env with the bindings every route expects. */
export function createEnv(overrides = {}) {
  return {
    DB: createD1(),
    MEDIA: createR2(),
    MUAPI_API_KEY: '',
    REPLICATE_API_TOKEN: '',
    WAVESPEED_API_KEY: '',
    OPENROUTER_API_KEY: '',
    VENICE_API_KEY: '',
    EXPLABS_API_KEY: '',
    HUGGINGFACE_API_KEY: '',
    CIVITAI_API_KEY: '',
    JEV_API_KEY: '',
    R2_ACCOUNT_ID: '',
    R2_ACCESS_KEY_ID: '',
    R2_SECRET_ACCESS_KEY: '',
    CF_ACCESS_TEAM_DOMAIN: '',
    CF_ACCESS_AUD: '',
    AUTH_MODE: '',
    GUIDE_INJECTION: '1',
    HF_PROXY_REPO_ALLOWLIST: '',
    ...overrides,
  };
}

export function req(path, init = {}) {
  const url = path.startsWith('http') ? path : `https://studio.example.com${path}`;
  return new Request(url, init);
}

/* ── Access JWT helpers ─────────────────────────────────────────────── */

function b64url(bytes) {
  const bin = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  return Buffer.from(bin).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let cachedKey = null;
async function testKey() {
  if (cachedKey) return cachedKey;
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  cachedKey = { pair, jwk: { ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' } };
  return cachedKey;
}

/** Mint an Access-shaped JWT. `over` can override any claim. */
export async function mintAccessJwt(over = {}) {
  const { pair, jwk } = await testKey();
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: jwk.kid };
  const payload = {
    iss: 'https://team.cloudflareaccess.com',
    aud: 'test-audience',
    email: 'operator@example.com',
    sub: 'user-1',
    iat: now,
    nbf: now - 5,
    exp: now + 600,
    ...over,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(signingInput));
  return { token: `${signingInput}.${b64url(new Uint8Array(sig))}`, jwk };
}

/** Stub global fetch for the Access JWKS endpoint (and anything else). */
export function withFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    if (url.includes('/cdn-cgi/access/certs')) {
      const { jwk } = await testKey();
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (handler) return handler(url, init);
    return new Response('unexpected fetch: ' + url, { status: 599 });
  };
  return () => { globalThis.fetch = original; };
}
