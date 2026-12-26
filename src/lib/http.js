/**
 * Shared plumbing for every subq-studio route.
 *
 * Nothing here knows about a specific provider. Provider differences live in
 * src/lib/providers.js; routes live in src/routes/.
 */

export function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  });
}

/* ─────────────────────────── CORS ───────────────────────────
   Same-origin by default. The SPA is served from this Worker, so no
   cross-origin access is needed; an allow-list exists for a split deployment
   (ALLOWED_ORIGINS). A wildcard here would let any page a browser visits call
   the authenticated API. */

const ALLOW_HEADERS = 'Content-Type, Prefer, Range, Cf-Access-Jwt-Assertion';
const EXPOSE_HEADERS = 'X-Provider-Used, X-Model-Used';

export function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  if (!origin) return {};
  let sameOrigin = '';
  try { sameOrigin = new URL(request.url).origin; } catch { /* ignore */ }
  const allowed = new Set([sameOrigin]);
  for (const o of String(env?.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)) allowed.add(o);
  if (!allowed.has(origin)) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': ALLOW_HEADERS,
    'Access-Control-Expose-Headers': EXPOSE_HEADERS,
    'Access-Control-Max-Age': '600',
  };
}

/** Apply the CORS policy for this request. Never adds a wildcard. */
export function withCors(res, request, env) {
  if (!request) return res;
  for (const [k, v] of Object.entries(corsHeaders(request, env))) res.headers.set(k, v);
  return res;
}

/* ─────────────────────────── Security headers ─────────────────────────── */

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

export const CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  "connect-src 'self' https:",
].join('; ');

/** Add the baseline security headers; HTML gets the CSP as well. */
export function withSecurityHeaders(res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  const ct = res.headers.get('Content-Type') || '';
  if (ct.includes('text/html')) res.headers.set('Content-Security-Policy', CSP);
  return res;
}

/** Fire-and-forget: history writes must never break the generation path. */
export function bg(ctx, p) {
  try {
    const q = Promise.resolve(p).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(q);
  } catch { /* best effort */ }
}

export function truncJson(v, max = 32768) {
  let s = '';
  try { s = JSON.stringify(v ?? null); } catch { s = 'null'; }
  if (s.length > max) return s.slice(0, max) + `...{"__truncated":true,"__orig_len":${s.length}}`;
  return s;
}

/** Collect any LoRA-ish keys at any depth so history rows are searchable. */
export function extractLoras(input) {
  const out = {};
  const walk = (o, prefix) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (/lora/i.test(k)) out[prefix + k] = v;
      else if (v && typeof v === 'object') walk(v, prefix + k + '.');
    }
  };
  try { walk(input || {}, ''); } catch { /* ignore */ }
  return out;
}

export async function insertRun(env, row) {
  if (!env.DB) return null;
  try {
    const r = await env.DB.prepare(
      'INSERT INTO runs (source_app, provider, model, input_json, loras_json, enhancement_id, external_job_id, status, cost_hint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      row.source_app || 'studio', row.provider, String(row.model || ''),
      truncJson(row.input || {}),
      truncJson(row.loras && Object.keys(row.loras).length ? row.loras : extractLoras(row.input || {})),
      row.enhancement_id || null, String(row.external_job_id || ''),
      row.status || 'submitted', row.cost_hint || '',
    ).run();
    return (r && r.meta && r.meta.last_row_id) || null;
  } catch (e) { console.error('run insert failed', e); return null; }
}

/**
 * Patch a run by (provider, external_job_id).
 * `opts.respectTerminal` refuses to move a run that already failed/canceled
 * (an archive attempt must never turn a failure into a success).
 */
export async function updateRun(env, provider, jobId, patch, opts = {}) {
  if (!env.DB || !jobId) return;
  try {
    const sets = [], vals = [];
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(patch.status); }
    if (patch.output_urls !== undefined) { sets.push('output_urls_json = ?'); vals.push(truncJson(patch.output_urls)); }
    if (patch.r2_keys !== undefined) {
      // Merge non-null slots atomically so a failed or concurrent retry cannot
      // erase a previously archived output. Ordered input preserves positions.
      sets.push(`r2_keys_json = (SELECT json_group_array(asset) FROM (
        SELECT n.key AS slot, COALESCE(n.value, o.value) AS asset FROM json_each(?) n
        LEFT JOIN json_each(CASE WHEN json_valid(r2_keys_json) THEN r2_keys_json ELSE '[]' END) o ON o.key = n.key
        UNION ALL
        SELECT o.key, o.value FROM json_each(CASE WHEN json_valid(r2_keys_json) THEN r2_keys_json ELSE '[]' END) o
        WHERE o.key >= ? ORDER BY slot
      ))`);
      vals.push(truncJson(patch.r2_keys), patch.r2_keys.length);
    }
    if (patch.notes !== undefined) { sets.push('notes = ?'); vals.push(String(patch.notes).slice(0, 2000)); }
    if (!sets.length) return;
    sets.push(`updated_at = datetime('now')`);
    const where = ['provider = ?', 'external_job_id = ?'];
    if (opts.respectTerminal) {
      where.push("status NOT IN ('failed', 'canceled')");
      if (patch.status === 'failed' || patch.status === 'canceled') where.push("status <> 'completed'");
    }
    await env.DB.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`).bind(...vals, provider, jobId).run();
  } catch (e) { console.error('run update failed', e); }
}

export async function insertEnhancement(env, row) {
  if (!env.DB) return null;
  try {
    const r = await env.DB.prepare(
      'INSERT INTO enhancements (source_app, kind, raw_prompt, enhanced_prompt, target_provider, target_model, params_json, loras_json, llm_provider, llm_model, template_version, retrieval_refs_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      row.source_app || 'studio', row.kind || 'enhanced', row.raw_prompt, row.enhanced,
      row.target_provider || '', row.target_model || '',
      truncJson(row.params || {}), truncJson(row.loras || {}),
      row.llm_provider || '', row.llm_model || '',
      row.template_version || 'v0', truncJson(row.retrieval_refs || []),
    ).run();
    return (r && r.meta && r.meta.last_row_id) || null;
  } catch (e) { console.error('enhancement insert failed', e); return null; }
}

/* ─────────────────────────── R2 archiving ─────────────────────────── */

const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.internal|.*\.local)$/i;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** True when a URL may be fetched by the archiver. */
export function isAllowedArchiveUrl(raw, env) {
  let u;
  try { u = new URL(String(raw)); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (!host || PRIVATE_HOST.test(host)) return false;
  if (host.startsWith('[') || IPV4.test(host)) return false; // no IP literals (loopback, link-local, metadata)
  const allow = String(env?.ARCHIVE_HOST_ALLOWLIST || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allow.length) return allow.some((suffix) => host === suffix || host.endsWith('.' + suffix));
  return true;
}

function fileTooLarge(maxBytes) {
  const err = new Error('file too large (>' + Math.round(maxBytes / 1048576) + 'MB)');
  err.status = 413;
  return err;
}

/** Wrap a byte stream so it aborts once it exceeds maxBytes. */
export function limitStream(body, maxBytes) {
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) { controller.close(); return; }
      total += value.byteLength;
      if (total > maxBytes) {
        controller.error(fileTooLarge(maxBytes));
        try { await reader.cancel(); } catch { /* already gone */ }
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

/**
 * Store a byte stream in R2 without holding all of it in memory.
 *
 * R2 put requires a known length on Workers. With one (`length > 0` and
 * FixedLengthStream available) the bytes are piped straight through;
 * otherwise they are buffered one fixed-size part at a time and sent as a
 * multipart upload, which is also how an oversized stream is cut off early
 * instead of after the fact.
 */
export async function putStream(bucket, key, body, length, maxBytes, options) {
  if (length > 0 && typeof FixedLengthStream !== 'undefined') {
    const stream = new FixedLengthStream(length);
    await Promise.all([bucket.put(key, stream.readable, options), body.pipeTo(stream.writable)]);
    return { key, size: length };
  }
  const partSize = 8 * 1024 * 1024;
  const reader = body.getReader();
  const parts = [];
  let buffer = new Uint8Array(Math.min(maxBytes, partSize)), used = 0, total = 0;
  let upload;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw fileTooLarge(maxBytes);
      for (let offset = 0; offset < value.byteLength;) {
        if (used === buffer.length) {
          upload ??= await bucket.createMultipartUpload(key, options);
          parts.push(await upload.uploadPart(parts.length + 1, buffer));
          used = 0;
        }
        const n = Math.min(value.byteLength - offset, buffer.length - used);
        buffer.set(value.subarray(offset, offset + n), used);
        used += n; offset += n;
      }
    }
    if (!total) throw new Error('upstream returned an empty file');
    if (upload) {
      parts.push(await upload.uploadPart(parts.length + 1, buffer.subarray(0, used)));
      await upload.complete(parts);
    } else {
      await bucket.put(key, buffer.subarray(0, used), options);
    }
    return { key, size: total };
  } catch (e) {
    if (upload) await upload.abort().catch(() => {});
    await reader.cancel().catch(() => {});
    throw e;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Stream an upstream object into R2, then confirm it landed non-empty.
 * Shared by every provider's output archiver so there is exactly one place
 * that knows the key naming scheme, the size cap and the zero-size check.
 */
export async function archiveUrl(env, { url, provider, model, jobId, index = 0, maxBytes = 250 * 1024 * 1024 }) {
  if (!env.MEDIA) throw new Error('R2 not configured (MEDIA binding)');
  if (!isAllowedArchiveUrl(url, env)) throw new Error('refusing to fetch a non-public or disallowed URL');
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 120000);
  try {
    let current = url;
    let up;
    for (let hop = 0; hop <= 4; hop++) {
      if (!isAllowedArchiveUrl(current, env)) throw new Error('refusing to follow a disallowed redirect');
      up = await fetch(current, {
        signal: ctrl.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: 'image/avif,image/webp,image/apng,image/*,video/*,audio/*,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      if (up.status < 300 || up.status >= 400) break;
      const location = up.headers.get('location');
      await up.body?.cancel();
      if (!location || hop === 4) throw new Error('invalid or excessive archive redirects');
      current = new URL(location, current).href;
    }
    if (!up.ok || !up.body) throw new Error('fetch HTTP ' + up.status);
    const len = Number(up.headers.get('content-length') || 0);
    if (len > maxBytes) throw fileTooLarge(maxBytes);
    const ct = (up.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const ext = extFor(ct, url);
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    const day = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
    const stamp = `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
    const slug = String(model || 'output').split('/').pop().replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 60) || 'output';
    const hash = jobId ? new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(jobId))) : null;
    const job = hash && Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
    const key = job ? `${provider}/jobs/${job}/${index}.${ext}` : `${provider}/${day}/${slug}-${stamp}-${crypto.randomUUID()}.${ext}`;
    const knownLength = !up.headers.get('content-encoding') || up.headers.get('content-encoding') === 'identity';
    await putStream(env.MEDIA, key, up.body, knownLength && Number.isSafeInteger(len) ? len : 0, maxBytes, { httpMetadata: { contentType: ct } });
    const head = await env.MEDIA.head(key);
    if (!head || !head.size) throw new Error('R2 put succeeded but object has zero size');
    return { key, size: head.size, contentType: ct };
  } finally {
    clearTimeout(to);
  }
}

const CT_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg',
};
const ALLOWED_EXT = new Set(['mp4', 'webm', 'mov', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'mp3', 'wav', 'ogg', 'safetensors']);

export function extFor(contentType, url = '') {
  const known = CT_EXT[contentType];
  if (known) return known;
  const m = String(url).split('?')[0].match(/\.([a-z0-9]{2,5})$/i);
  return m && ALLOWED_EXT.has(m[1].toLowerCase()) ? m[1].toLowerCase() : 'bin';
}

const EXT_CONTENT_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
  glb: 'model/gltf-binary', safetensors: 'application/octet-stream',
};

export function guessContentType(key, stored) {
  if (stored && stored !== 'application/octet-stream') return stored;
  const m = String(key || '').split('?')[0].match(/\.([a-z0-9]{2,5})$/i);
  return (m && EXT_CONTENT_TYPES[m[1].toLowerCase()]) || stored || 'application/octet-stream';
}

/** Parse a Range header against a size. Returns {start,end} | 'invalid' | null. */
export function parseRange(range, size) {
  if (!range) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
  if (!m) return null;
  let start = m[1] === '' ? null : parseInt(m[1], 10);
  let end = m[2] === '' ? null : parseInt(m[2], 10);
  if (start === null && end === null) return 'invalid';
  if (start === null) { start = Math.max(0, size - end); end = size - 1; }
  else if (end === null) end = size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

/** Serve an R2 object with HTTP range support so <video>/<audio> can seek. */
export async function serveR2Object(env, key, request) {
  if (!env.MEDIA) return json({ error: 'R2 not configured' }, 500);
  const head = await env.MEDIA.head(key);
  if (!head) return json({ error: 'not found' }, 404);
  const ct = guessContentType(key, head.httpMetadata?.contentType);
  const etag = head.httpEtag || `"${head.size}-${new Date(head.uploaded || 0).getTime()}"`;
  const base = {
    'Content-Type': ct,
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Cache-Control': 'private, max-age=86400',
  };
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: base });

  const range = request.headers.get('range');
  const parsed = parseRange(range, head.size);
  if (parsed === 'invalid') {
    return new Response('Requested Range Not Satisfiable', { status: 416, headers: { ...base, 'Content-Range': `bytes */${head.size}` } });
  }
  if (parsed) {
    const { start, end } = parsed;
    const ranged = await env.MEDIA.get(key, { range: { offset: start, length: end - start + 1 } });
    if (ranged) {
      return new Response(ranged.body, {
        status: 206,
        headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${head.size}`, 'Content-Length': String(end - start + 1) },
      });
    }
    return json({ error: 'not found' }, 404);
  }
  const obj = await env.MEDIA.get(key);
  if (!obj) return json({ error: 'not found' }, 404);
  return new Response(obj.body, { headers: { ...base, 'Content-Length': String(head.size) } });
}

/** Decode a path segment; null when it is not valid percent-encoding. */
export function safeDecode(s) {
  try { return decodeURIComponent(String(s)); } catch { return null; }
}

export const MAX_JSON_BYTES = 1048576; // 1 MB

/**
 * Read a JSON body, or return null (callers answer 400 Invalid JSON).
 * Throws an error with `.status = 413` when the body is over `maxBytes`.
 * The cap is on bytes, not characters: a UTF-8 body can be up to four times
 * the length of its decoded string.
 */
export async function readJson(request, maxBytes = MAX_JSON_BYTES) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    const err = new Error(`Request body too large (${maxBytes} byte cap)`);
    err.status = 413;
    throw err;
  }
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > maxBytes) {
    const err = new Error(`Request body too large (${maxBytes} byte cap)`);
    err.status = 413;
    throw err;
  }
  const text = new TextDecoder().decode(bytes);
  if (!text.trim()) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** Clamp an int query param. */
export function intParam(v, fallback, min, max) {
  const n = parseInt(v ?? '', 10);
  const x = Number.isFinite(n) ? n : fallback;
  return Math.min(Math.max(x, min), max);
}
