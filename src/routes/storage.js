/**
 * Storage routes: R2 is the studio's single asset store.
 *
 *   GET    /api/storage/list      ?prefix=&recursive=1&delimiter=/&cursor=
 *   GET    /api/storage/usage
 *   GET    /api/storage/file      ?key=    (range-capable, for <video>)
 *   POST   /api/storage/upload    ?key=    raw bytes
 *   POST   /api/storage/resolve   {key}    -> provider-hosted URL or presigned URL
 *   DELETE /api/storage/object    ?key=
 */
import { json, readJson, serveR2Object } from '../lib/http.js';
import { getProvider } from '../lib/providers.js';
import { r2PresignGet } from '../lib/r2-presign.js';

const FREE_TIER_BYTES = 10737418240; // 10 GB
const USAGE_TTL_MS = 5 * 60 * 1000;
let usageCache = { at: 0, data: null };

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
    const key = (url.searchParams.get('key') || '').replace(/^\/+/, '').slice(0, 512);
    if (!key) return json({ error: 'key query param required' }, 400);
    const ct = request.headers.get('content-type') || 'application/octet-stream';
    const buf = await request.arrayBuffer();
    if (!buf || buf.byteLength === 0) return json({ error: 'empty body' }, 400);
    if (buf.byteLength > 100 * 1024 * 1024) return json({ error: 'file too large for Worker upload (100MB cap); use presigned URL flow' }, 413);
    await env.MEDIA.put(key, buf, { httpMetadata: { contentType: ct } });
    return json({ ok: true, key, size: buf.byteLength });
  }

  /**
   * Resolve an R2 key into something an upstream provider can fetch.
   * Preference order:
   *   1. Ask the target provider to ingest the bytes (MuAPI has an upload API).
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

    if (provider.id === 'muapi' && typeof provider.upload === 'function' && env.MUAPI_API_KEY) {
      if (obj.size > 100 * 1024 * 1024) return json({ error: 'file too large (100MB cap)' }, 413);
      try {
        const ct = obj.httpMetadata?.contentType || 'application/octet-stream';
        const file = new File([await obj.arrayBuffer()], key.split('/').pop(), { type: ct });
        const uploaded = await provider.upload(env, file);
        return json({ url: uploaded, key, via: 'muapi-upload' });
      } catch (e) {
        return json({ error: String(e.message || e) }, 502);
      }
    }
    if (env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_ACCOUNT_ID) {
      const presigned = await r2PresignGet(env, key, 3600);
      return json({ url: presigned.url, key, via: 'presigned-url', expiresIn: presigned.expiresIn });
    }
    if (obj.size <= 12 * 1024 * 1024) {
      const ct = obj.httpMetadata?.contentType || 'application/octet-stream';
      const bytes = new Uint8Array(await obj.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return json({ url: `data:${ct};base64,${btoa(bin)}`, key, via: 'data-uri' });
    }
    return json({ error: 'No way to expose this file to the provider: configure R2 API token secrets for presigned URLs, or use MuAPI for upload.' }, 422);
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
