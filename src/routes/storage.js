/**
 * Storage routes: R2 is the studio's single asset store.
 *
 *   GET    /api/storage/list      ?prefix=&recursive=1&delimiter=/&cursor=
 *   GET    /api/storage/usage
 *   GET    /api/storage/file      ?key=    (range-capable, for <video>)
 *   POST   /api/storage/upload    ?key=    raw bytes, always under uploads/
 *   POST   /api/storage/resolve   {key}    -> provider-hosted URL or presigned URL
 *   DELETE /api/storage/object    ?key=
 */
import { json, readJson, serveR2Object, limitStream, putStream } from '../lib/http.js';
import { getProvider } from '../lib/providers.js';
import { r2PresignGet } from '../lib/r2-presign.js';

const FREE_TIER_BYTES = 10737418240; // 10 GB
const USAGE_TTL_MS = 5 * 60 * 1000;
let usageCache = { at: 0, data: null };

/** Upload ceiling (the platform request limit); the body is streamed, never buffered whole. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/**
 * Largest object handed to a provider's ingest endpoint: that call needs the
 * whole file in memory twice, so bigger objects must be exposed by URL.
 */
export const MAX_INGEST_BYTES = 25 * 1024 * 1024;
const MAX_DATA_URI_BYTES = 12 * 1024 * 1024;
const UPLOAD_NAMESPACE = 'uploads';
const MAX_KEY_LENGTH = 512;

/** Media families an upload may declare. SVG is excluded: it can carry script. */
const ALLOWED_TYPE_PREFIXES = ['image/', 'video/', 'audio/', 'model/'];
const ALLOWED_EXACT_TYPES = new Set(['application/octet-stream', 'application/zip', 'application/json', 'text/plain']);
const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp', 'mp4', 'webm', 'mov', 'm4v', 'mkv',
  'mp3', 'wav', 'ogg', 'm4a', 'flac', 'glb', 'gltf', 'safetensors', 'ckpt', 'pth', 'bin', 'zip', 'json', 'txt',
]);

/**
 * Every upload lands under `uploads/`, so a client can never write into the
 * archiver's `<provider>/<yyyymmdd>/…` namespace and can never collide with an
 * archived asset. Returns the normalised key, or null when it is unusable.
 */
export function normaliseUploadKey(raw) {
  const cleaned = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned) return null;
  const segments = cleaned.split('/').filter(Boolean);
  if (!segments.length) return null;
  if (segments.some((s) => s === '.' || s === '..' || /[\u0000-\u001f]/.test(s))) return null;
  if (segments[0].toLowerCase() !== UPLOAD_NAMESPACE) segments.unshift(UPLOAD_NAMESPACE);
  const key = segments.join('/');
  return key.length > MAX_KEY_LENGTH ? null : key;
}

/** null when the declared type is acceptable for an upload, else a reason. */
export function checkUploadType(contentType, key) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
  if (/^image\/svg/.test(type)) return 'SVG uploads are refused (they can carry script)';
  if (ALLOWED_TYPE_PREFIXES.some((p) => type.startsWith(p))) return null;
  if (type === 'application/octet-stream') {
    const m = String(key || '').split('?')[0].match(/\.([a-z0-9]{2,6})$/i);
    if (m && BINARY_EXTENSIONS.has(m[1].toLowerCase())) return null;
    return 'application/octet-stream needs a recognised media or weight extension';
  }
  if (ALLOWED_EXACT_TYPES.has(type)) return null;
  return `content type ${type} is not accepted for uploads`;
}

export async function handleStorage(request, env, path, url) {
  if (path === '/api/storage/list' && request.method === 'GET') {
    if (!env.MEDIA) return json({ configured: false, hint: 'Bind an R2 bucket as MEDIA' });
    const prefix = url.searchParams.get('prefix') || '';
    const recursive = url.searchParams.get('recursive') === '1';
    const delimiter = recursive ? undefined : (url.searchParams.get('delimiter') || '/');
    const cursor = url.searchParams.get('cursor') || undefined;
    const listed = await env.MEDIA.list({ prefix, delimiter, cursor, limit: 1000 });
    return json({
      configured: true, prefix, recursive,
      folders: listed.delimitedPrefixes || [],
      objects: (listed.objects || []).map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded })),
      truncated: !!listed.truncated, cursor: listed.truncated ? (listed.cursor || null) : null,
    });
  }

  if (path === '/api/storage/usage' && request.method === 'GET') {
    if (!env.MEDIA) return json({ configured: false, hint: 'Bind an R2 bucket as MEDIA' });
    const now = Date.now();
    if (usageCache.data && now - usageCache.at < USAGE_TTL_MS) return json(usageCache.data);
    let cursor; let bytes = 0; let objects = 0;
    for (let i = 0; i < 1000; i++) {
      const listed = await env.MEDIA.list({ cursor, limit: 1000 });
      for (const o of listed.objects || []) { bytes += o.size || 0; objects += 1; }
      if (listed.truncated) cursor = listed.cursor;
      else break;
    }
    const data = { objects, bytes, freeTierBytes: FREE_TIER_BYTES, updatedAt: new Date().toISOString() };
    usageCache = { at: now, data };
    return json(data);
  }

  if (path === '/api/storage/file' && request.method === 'GET') {
    if (!env.MEDIA) return json({ configured: false }, 500);
    const key = (url.searchParams.get('key') || '').replace(/^\/+/, '');
    if (!key) return json({ error: 'key required' }, 400);
    return serveR2Object(env, key, request);
  }

  if (path === '/api/storage/upload' && request.method === 'POST') {
    if (!env.MEDIA) return json({ configured: false }, 500);
    const key = normaliseUploadKey(url.searchParams.get('key'));
    if (!key) return json({ error: 'key query param required (no empty, "." or ".." path segments)' }, 400);
    const ct = (request.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const typeProblem = checkUploadType(ct, key);
    if (typeProblem) return json({ error: typeProblem }, 415);
    // Size is checked from Content-Length *and* while streaming, because a
    // chunked upload declares nothing.
    const tooLarge = `File is larger than the ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB upload limit. Compress it or split it first.`;
    const declared = Number(request.headers.get('content-length') || 0);
    if (declared > MAX_UPLOAD_BYTES) return json({ error: tooLarge }, 413);
    const existing = await env.MEDIA.head(key);
    if (existing && url.searchParams.get('overwrite') !== '1') {
      return json({ error: 'key already exists; pass ?overwrite=1 to replace it', key, exists: true, size: existing.size }, 409);
    }
    if (!request.body) return json({ error: 'empty body' }, 400);
    try {
      // Never trust the declared length: the stream is counted as it lands.
      const asset = await putStream(env.MEDIA, key, limitStream(request.body, MAX_UPLOAD_BYTES), 0, MAX_UPLOAD_BYTES, { httpMetadata: { contentType: ct } });
      return json({ ok: true, key, size: asset.size, contentType: ct });
    } catch (e) {
      const message = String((e && e.message) || e);
      if (e && e.status === 413) return json({ error: tooLarge }, 413);
      if (/empty file/.test(message)) return json({ error: 'empty body' }, 400);
      throw e;
    }
  }

  /**
   * Resolve an R2 key into something an upstream provider can fetch.
   * Preference order:
   *   1. Ask the target provider to ingest the bytes (the adapter decides;
   *      only for objects small enough to hold in memory).
   *   2. Presign a GET URL against R2 (WaveSpeed can pull from any public URL).
   *   3. A data URI for small files when neither is possible.
   */
  if (path === '/api/storage/resolve' && request.method === 'POST') {
    if (!env.MEDIA) return json({ error: 'R2 not configured' }, 500);
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const key = String(body.key || '').replace(/^\/+/, '');
    if (!key) return json({ error: 'key required' }, 400);
    const provider = getProvider(body.provider || 'muapi');
    if (!provider) return json({ error: 'unknown provider' }, 400);
    const obj = await env.MEDIA.get(key);
    if (!obj) return json({ error: 'not found' }, 404);

    const canPresign = !!(env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_ACCOUNT_ID);
    if (typeof provider.resolveUpload === 'function' && obj.size <= MAX_INGEST_BYTES) {
      try {
        const uploaded = await provider.resolveUpload(env, obj, key);
        if (uploaded && uploaded.url) return json({ url: uploaded.url, key, via: uploaded.via });
      } catch (e) {
        return json({ error: String((e && e.message) || e) }, e && e.status === 413 ? 413 : 502);
      }
    }
    if (canPresign) {
      const presigned = await r2PresignGet(env, key, 3600);
      return json({ url: presigned.url, key, via: 'presigned-url', expiresIn: presigned.expiresIn });
    }
    if (obj.size <= MAX_DATA_URI_BYTES) {
      const ct = obj.httpMetadata?.contentType || 'application/octet-stream';
      const bytes = new Uint8Array(await obj.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return json({ url: `data:${ct};base64,${btoa(bin)}`, key, via: 'data-uri' });
    }
    const mb = (n) => Math.round(n / 1048576);
    return json({
      error: obj.size > MAX_INGEST_BYTES
        ? `Files over ${mb(MAX_INGEST_BYTES)} MB cannot be handed to the provider directly, and no presigned URL is configured. Set R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_ACCOUNT_ID so the provider can fetch a signed link.`
        : `No way to expose this file to the provider: configure R2 API token secrets for presigned URLs, or use MuAPI for upload.`,
    }, 422);
  }

  if (path === '/api/storage/object' && request.method === 'DELETE') {
    if (!env.MEDIA) return json({ configured: false }, 500);
    const key = (url.searchParams.get('key') || '').replace(/^\/+/, '');
    if (!key) return json({ error: 'key required' }, 400);
    await env.MEDIA.delete(key);
    return json({ ok: true, key });
  }

  return null;
}
