/**
 * Shared plumbing for every subq-studio route.
 *
 * Nothing here knows about a specific provider. Provider differences live in
 * src/lib/providers.js; routes live in src/routes/.
 */

export function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...extra },
  });
}

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Prefer, Range, Cf-Access-Jwt-Assertion',
};

export function withCors(res) {
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
}

/**
 * Cloudflare Access gate. Localhost bypasses for development, exactly like the
 * previous four workers. In production Access intercepts before the Worker is
 * reached; the JWT assertion check here is defense in depth for API clients.
 */
export function isAccessAuthenticated(request) {
  const url = new URL(request.url);
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return true;
  const jwt = request.headers.get('Cf-Access-Jwt-Assertion');
  const email = request.headers.get('Cf-Access-Authenticated-User-Email');
  return !!(jwt || email);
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

export async function updateRun(env, provider, jobId, patch) {
  if (!env.DB || !jobId) return;
  try {
    const sets = [], vals = [];
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(patch.status); }
    if (patch.output_urls !== undefined) { sets.push('output_urls_json = ?'); vals.push(truncJson(patch.output_urls)); }
    if (patch.r2_keys !== undefined) { sets.push('r2_keys_json = ?'); vals.push(truncJson(patch.r2_keys)); }
    if (!sets.length) return;
    sets.push(`updated_at = datetime('now')`);
    await env.DB.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE provider = ? AND external_job_id = ?`).bind(...vals, provider, jobId).run();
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

/**
 * Stream an upstream object into R2, then confirm it landed non-empty.
 * Shared by every provider's output archiver so there is exactly one place
 * that knows the key naming scheme, the size cap and the zero-size check.
 */
export async function archiveUrl(env, { url, provider, model, jobId, index = 0, maxBytes = 250 * 1024 * 1024 }) {
  if (!env.MEDIA) throw new Error('R2 not configured (MEDIA binding)');
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 120000);
  try {
    const up = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        // CDNs 403 the Worker's default signature as a bot; mirror a browser.
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/*,video/*,audio/*,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    if (!up.ok || !up.body) throw new Error('fetch HTTP ' + up.status);
    const len = Number(up.headers.get('content-length') || 0);
    if (len > maxBytes) throw new Error('file too large (>' + Math.round(maxBytes / 1048576) + 'MB)');
    const ct = (up.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const ext = extFor(ct, url);
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    const day = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
    const stamp = `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
    const slug = String(model || 'output').split('/').pop().replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 60) || 'output';
    const job = String(jobId || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
    const key = `${provider}/${day}/${slug}-${stamp}${job ? '-' + job.slice(0, 8) : ''}-${index}.${ext}`;
    await env.MEDIA.put(key, up.body, { httpMetadata: { contentType: ct } });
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

/** Serve an R2 object with HTTP range support so <video>/<audio> can seek. */
export async function serveR2Object(env, key, request) {
  const obj = await env.MEDIA.get(key);
  if (!obj) return json({ error: 'not found' }, 404);
  const ct = guessContentType(key, obj.httpMetadata?.contentType);
  const range = request.headers.get('range');
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      const size = obj.size;
      let start = m[1] === '' ? null : parseInt(m[1], 10);
      let end = m[2] === '' ? null : parseInt(m[2], 10);
      if (start === null && end !== null) { start = Math.max(0, size - end); end = size - 1; }
      else if (start !== null && end === null) { end = size - 1; }
      if (start !== null && end !== null && Number.isFinite(start) && Number.isFinite(end) && start <= end && start < size) {
        end = Math.min(end, size - 1);
        const ranged = await env.MEDIA.get(key, { range: { offset: start, length: end - start + 1 } });
        if (ranged) {
          return new Response(ranged.body, {
            status: 206,
            headers: {
              'Content-Type': ct, 'Accept-Ranges': 'bytes',
              'Content-Range': `bytes ${start}-${end}/${size}`,
              'Content-Length': String(end - start + 1),
            },
          });
        }
      }
      return new Response('Requested Range Not Satisfiable', { status: 416, headers: { 'Content-Range': 'bytes */' + obj.size } });
    }
  }
  return new Response(obj.body, {
    headers: { 'Content-Type': ct, 'Accept-Ranges': 'bytes', 'Content-Length': String(obj.size), 'Cache-Control': 'public, max-age=86400' },
  });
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

/** Read a JSON body, or return null (callers answer 400 Invalid JSON). */
export async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}

/** Clamp an int query param. */
export function intParam(v, fallback, min, max) {
  const n = parseInt(v ?? '', 10);
  const x = Number.isFinite(n) ? n : fallback;
  return Math.min(Math.max(x, min), max);
}
