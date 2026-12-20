/**
 * Catalog sync: fetch a provider's live model list and rebuild its rows in
 * the shared `models` + `model_params` tables.
 *
 * Each provider returns a different shape; the normalisation below produces
 * one row shape:
 *   { id, name, description, category, family, group_of, cost, cost_currency,
 *     dynamic_pricing, endpoint, estimate_endpoint, playground_url,
 *     llms_txt_url, version_id, run_count, is_official, schema, defaults }
 */
import { json } from './http.js';

// ─────────────────────────── shared classification ───────────────────────────
const STRIP_SUFFIXES = [
  '-text-to-image', '-text-to-video', '-image-to-video', '-image-to-image',
  '-text-to-3d', '-text-to-audio', '-reference-to-video', '-reference-to-image',
  '-t2i', '-t2v', '-i2v', '-i2i', '-t2a', '-image', '-video', '-audio',
];

export function inferGroupOf(category) {
  if (!category) return null;
  const c = String(category).toLowerCase();
  // Classify by output, not by the media consumed (e.g. image-to-3d).
  const output = c.trim().split(/[\s_-]+to[\s_-]+/).at(-1);
  if (output.includes('3d')) return '3d';
  if (output.includes('video')) return 'video';
  if (output.includes('image')) return 'image';
  if (/audio|music|speech|sound|voice/.test(output)) return 'audio';
  if (/text|llm/.test(output)) return 'text';
  return 'other';
}

const TASK_CATEGORIES = {
  'text-to-image': 'Text to Image', 'image-to-image': 'Image to Image', 'reference-to-image': 'Reference to Image',
  'text-to-video': 'Text to Video', 'image-to-video': 'Image to Video', 'video-to-video': 'Video to Video',
  'reference-to-video': 'Reference to Video', 'audio-to-video': 'Audio to Video',
  'text-to-audio': 'Text to Audio', 'video-to-audio': 'Video to Audio', 'audio-to-audio': 'Audio to Audio',
  'text-to-speech': 'Text to Speech', 'speech-to-text': 'Speech to Text', 'speech-to-speech': 'Speech to Speech',
  'text-to-3d': 'Text to 3D', 'image-to-3d': 'Image to 3D', 'image-to-text': 'Image to Text',
  'video-to-text': 'Video to Text', 'text-to-text': 'Text to Text',
};
const taskCategory = (value) => TASK_CATEGORIES[String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-')];

function namedTask(id) {
  for (const [task, category] of Object.entries(TASK_CATEGORIES)) {
    if (new RegExp(`(^|[/_-])${task}(?=$|[/_-])`, 'i').test(id)) return category;
  }
  const short = String(id).match(/(?:^|[/_-])(i2v|t2v|i2i|t2i)(?=$|[/_-])/i)?.[1].toLowerCase();
  return { i2v: 'Image to Video', t2v: 'Text to Video', i2i: 'Image to Image', t2i: 'Text to Image' }[short] || null;
}

const TAG_TO_CATEGORY = {
  'Image: Text-to-Image': 'Text to Image',
  'Image: Edit & Reference': 'Image to Image',
  'Image: Enhance': 'Image to Image',
  'Video: Text-to-Video': 'Text to Video',
  'Video: Image-to-Video': 'Image to Video',
  'Video: Edit & Effects': 'Video to Video',
  'Video: Lipsync': 'Audio to Video',
  'Video: Avatars': 'Audio to Video',
  'Video: Storyboard': 'Text to Video',
  Audio: 'Text to Audio',
  '3D Generation': 'Text to 3D',
  'LLM / Multimodal': 'Text to Text',
  API: 'Other',
  Utilities: 'Other',
  'Creative Agent': 'Other',
  Account: 'Other',
  Other: 'Other',
};

// ─────────────────────────── MuAPI ───────────────────────────
function mapType(t) {
  return { string: 'string', integer: 'number', number: 'number', boolean: 'boolean', array: 'array', object: 'object' }[t] || t || 'string';
}
function resolveRef(ref, schemas) {
  if (!ref || !ref.startsWith('#/components/schemas/')) return null;
  return schemas[ref.replace('#/components/schemas/', '')] || null;
}
function extractProperty(name, prop, schemas, requiredFields) {
  const r = { type: 'string' };
  if (prop.$ref) {
    const resolved = resolveRef(prop.$ref, schemas);
    r.type = 'object'; r.$ref = prop.$ref.replace('#/components/schemas/', '');
    if (resolved && resolved.title) r.title = resolved.title;
  } else if (prop.anyOf) {
    const nonNull = prop.anyOf.find((p) => p.type !== 'null');
    if (nonNull) {
      if (nonNull.$ref) { r.type = 'object'; r.$ref = nonNull.$ref.replace('#/components/schemas/', ''); }
      else {
        r.type = mapType(nonNull.type);
        if (nonNull.format) r.format = nonNull.format;
        if (nonNull.enum) r.options = nonNull.enum;
        if (nonNull.minimum !== undefined) r.min = nonNull.minimum;
        if (nonNull.maximum !== undefined) r.max = nonNull.maximum;
      }
    }
    r.nullable = true;
  } else if (prop.allOf) {
    const merged = prop.allOf.find((p) => p.$ref || p.type);
    if (merged) return extractProperty(name, merged, schemas, requiredFields);
  } else {
    r.type = mapType(prop.type);
    if (prop.format) r.format = prop.format;
    if (prop.enum) r.options = prop.enum;
    if (prop.minimum !== undefined) r.min = prop.minimum;
    if (prop.maximum !== undefined) r.max = prop.maximum;
    if (prop.items) {
      r.items = {};
      if (prop.items.$ref) r.items.$ref = prop.items.$ref.replace('#/components/schemas/', '');
      else if (prop.items.type) r.items.type = mapType(prop.items.type);
    }
  }
  if (requiredFields.includes(name)) r.required = true;
  if (prop.default !== undefined) r.default = prop.default;
  if (prop.title) r.title = prop.title;
  if (prop.description) r.description = prop.description;
  return r;
}
function extractMuapiSchema(pathItem, schemas) {
  const post = pathItem && pathItem.post;
  if (!post || !post.requestBody) return null;
  const content = post.requestBody.content;
  if (!content || !content['application/json']) return null;
  let s = content['application/json'].schema;
  if (!s) return null;
  if (s.$ref) { const r = resolveRef(s.$ref, schemas); if (!r) return null; s = r; }
  const requiredFields = s.required || [];
  const params = {}; const defaults = {};
  for (const [n, p] of Object.entries(s.properties || {})) {
    if (n === 'webhook_url') continue;
    const spec = extractProperty(n, p, schemas, requiredFields);
    params[n] = spec;
    if (spec.default !== undefined) defaults[n] = spec.default;
  }
  return { params, defaults };
}
function buildOpenAPILookup(paths) {
  const lookup = {};
  for (const key of Object.keys(paths)) {
    if (!key.startsWith('/api/v1/') || !paths[key].post) continue;
    const slug = key.replace('/api/v1/', '');
    lookup[slug] = key;
    for (const sfx of STRIP_SUFFIXES) {
      if (slug.endsWith(sfx)) {
        const stripped = slug.slice(0, -sfx.length);
        if (!lookup[stripped]) lookup[stripped] = key;
      }
    }
  }
  return lookup;
}
export function normalizeMuapiCatalog(catalog, spec) {
  const schemas = (spec.components && spec.components.schemas) || {};
  const paths = spec.paths || {};
  const lookup = buildOpenAPILookup(paths);
  const out = [];
  for (const m of catalog.models || []) {
    const name = m.name;
    if (!name || m.is_enabled === false || m.is_enabled === 0 || m.is_coming_soon === true) continue;
    const openAPIPath = (paths[m.endpoint]?.post ? m.endpoint : lookup[name]) || null;
    const pathItem = openAPIPath ? paths[openAPIPath] : null;
    const tagCategory = TAG_TO_CATEGORY[pathItem?.post?.tags?.[0]];
    const upstreamGroup = inferGroupOf(m.group_of);
    const category = taskCategory(m.category) || namedTask(name)
      || (tagCategory !== 'Other' ? tagCategory : null)
      || ({ image: 'Image', video: 'Video', audio: 'Audio', text: 'Text', '3d': '3D' }[upstreamGroup]) || 'Other';
    const groupOf = inferGroupOf(category);
    const schemaResult = pathItem ? extractMuapiSchema(pathItem, schemas) : null;
    out.push({
      id: name, name,
      description: ((pathItem?.post?.description) || m.description || '').slice(0, 500),
      category, family: m.family || null, group_of: groupOf,
      cost: m.cost || 0, cost_currency: m.cost_currency || 'USD', dynamic_pricing: m.dynamic_pricing ? 1 : 0,
      endpoint: openAPIPath || m.endpoint, estimate_endpoint: m.estimate_endpoint || null,
      playground_url: `https://muapi.ai/playground/${name}`,
      llms_txt_url: `https://muapi.ai/playground/${name}/llms.txt`,
      schema: schemaResult?.params || {}, defaults: schemaResult?.defaults || {},
    });
  }
  return out;
}

// ─────────────────────────── WaveSpeed ───────────────────────────
function wsCategoryFor(type, id) {
  const t = String(type || '').toLowerCase();
  const task = taskCategory(t);
  if (task) return task;
  if (['training', 'content-moderation'].includes(t)) return t === 'training' ? 'Training' : 'Other';
  if (t === 'image') return namedTask(id) || (/edit/i.test(id) ? 'Image to Image' : 'Text to Image');
  if (t === 'video') return namedTask(id) || 'Text to Video';
  if (t === 'audio') return 'Text to Audio';
  if (t === '3d') return 'Text to 3D';
  if (['digital-human', 'motion-control'].includes(t)) return 'Image to Video';
  if (t === 'lyrics-generation') return 'Text to Text';
  if (t === 'upscale-image') return 'Image Upscale';
  if (t === 'upscale-video') return 'Video Upscale';
  const group = inferGroupOf(t);
  if (group !== 'other') return t.split('-').map((part) => part === '3d' ? '3D' : part[0].toUpperCase() + part.slice(1)).join(' ');
  return namedTask(id) || 'Other';
}
function wsFamilyFor(id) {
  const parts = String(id || '').split('/');
  if (parts.length < 2) return null;
  // wavespeed-ai/wan-2.2/t2v -> "wan-2.2": the family is the second segment,
  // whatever task segment (t2v/i2v/…) follows it.
  return parts[1] || null;
}
function wsNormalizeProp(p, required, name) {
  const t = String(p.type || 'string').toLowerCase();
  const r = { type: t === 'integer' ? 'number' : (t || 'string') };
  if (Array.isArray(p.enum)) r.options = p.enum;
  if (Array.isArray(required) && required.includes(name)) r.required = true;
  if (p.default !== undefined) r.default = p.default;
  if (p.title) r.title = p.title;
  if (p.description) r.description = String(p.description).slice(0, 500);
  if (p.format) r.format = p.format;
  if (p.minimum !== undefined) r.min = p.minimum;
  if (p.maximum !== undefined) r.max = p.maximum;
  return r;
}
export function normalizeWavespeedCatalog(catalog) {
  const items = Array.isArray(catalog.data) ? catalog.data : [];
  const out = [];
  for (const m of items) {
    const id = m.model_id || '';
    if (!id) continue;
    const category = wsCategoryFor(m.type, id);
    const groupOf = inferGroupOf(category);
    const apiPath = (((m.api_schema || {}).api_schemas) || []).map((s) => s.api_path).find((p) => p && p.startsWith('/api/v3/')) || `/api/v3/${id}`;
    const schemas = (((m.api_schema || {}).api_schemas) || []).filter((s) => s && s.request_schema && s.request_schema.properties);
    const props = schemas[0]?.request_schema?.properties || {};
    const required = schemas[0]?.request_schema?.required || [];
    const params = {}; const defaults = {};
    for (const [n, p] of Object.entries(props)) {
      const spec = wsNormalizeProp(p, required, n);
      params[n] = spec;
      if (spec.default !== undefined) defaults[n] = spec.default;
    }
    out.push({
      id, name: m.name || id, description: String(m.description || '').slice(0, 500),
      category, family: wsFamilyFor(id), group_of: groupOf,
      cost: typeof m.base_price === 'number' ? m.base_price : 0, cost_currency: 'USD', dynamic_pricing: 1,
      endpoint: apiPath, estimate_endpoint: null, playground_url: null, llms_txt_url: null,
      schema: params, defaults,
    });
  }
  return out;
}

// ─────────────────────────── Replicate ───────────────────────────
const COLLECTION_GROUP = {
  'text-to-image': 'image', 'sketch-to-image': 'image', 'super-resolution': 'image', 'ai-image-restoration': 'image',
  'remove-backgrounds': 'image', 'image-editing': 'image', 'generate-anime': 'image', 'ai-face-generator': 'image',
  flux: 'image', 'flux-fine-tunes': 'image', 'flux-kontext-fine-tunes': 'image', 'qwen-image-fine-tunes': 'image',
  'text-to-video': 'video', 'image-to-video': 'video', 'video-editing': 'video', 'ai-enhance-videos': 'video', lipsync: 'video', 'wan-video': 'video',
  'text-to-speech': 'audio', 'speech-to-text': 'audio', 'sing-with-voices': 'audio', 'ai-music-generation': 'audio',
  'generate-emoji': 'image', 'face-swap': 'image', 'control-net': 'image', '3d-models': '3d',
  'language-models': 'text',
};
const NAME_RULES = [
  [/^text-to-image$|t2i|text2image|text-to-image/i, 'image'],
  [/image-to-image|i2i|img2img|depth|upscale|upscal|restore|inpaint|outpaint|background-remove|bg-removal|photo-restor|super-resolution/i, 'image'],
  [/flux|sdxl|stable-diffusion|qwen-image|recraft|ideogram|photomaker|flux-kontext|nano-banana|imagen|seedream|hidream|gpt-image|dall|midjourney|krea/i, 'image'],
  [/image-to-video|i2v|text-to-video|t2v|video-to-video|animate|wan-|kling|seedance|hailuo|minimax|luma|veo|ltx|runway|pika|hunyuan|moviepy|stable-video|mochi/i, 'video'],
  [/lipsync|talking-head|avatar/i, 'video'],
  [/text-to-speech|tts|speech|stt|whisper|voice-clone|speech-to-text|transcri/i, 'audio'],
  [/music|musicgen|audio-gen|sound-effects|suno|udio/i, 'audio'],
  [/^3d|3d-model|tripo|mesh|threed|voxel|hunyuan3d|triposr/i, '3d'],
  [/chat-?gpt|llama|mistral|llm|qwen\d|text-generation|qwen2|qwen3/i, 'text'],
];
function groupFromReplicate(name, collections) {
  const task = namedTask(name);
  if (task) return inferGroupOf(task);
  const groups = new Set(collections.map((c) => COLLECTION_GROUP[c]).filter(Boolean));
  if (groups.size === 1) return groups.values().next().value;
  // Prefer a specific family match over generic LoRA naming and network order.
  for (const [re, g] of NAME_RULES) if (re.test(name) && (!groups.size || groups.has(g))) return g;
  if (groups.size) return [...groups].sort()[0];
  return 'other';
}
/** Replicate's openapi_schema -> our {type, options, required, default} shape. */
export function replicateInputSchema(latestVersion) {
  const schema = latestVersion?.openapi_schema;
  const components = schema?.components?.schemas || {};
  const inputRef = schema?.components?.schemas?.Input;
  const input = inputRef || (schema?.paths?.['/predictions']?.post?.requestBody?.content?.['application/json']?.schema?.properties?.input) || components.Input;
  if (!input || !input.properties) return { params: {}, defaults: {} };
  const required = input.required || [];
  const params = {}; const defaults = {};
  for (const [n, p] of Object.entries(input.properties)) {
    const t = String(p.type || (p.anyOf ? (p.anyOf.find((x) => x.type && x.type !== 'null') || {}).type : '') || 'string').toLowerCase();
    const spec = { type: t === 'integer' ? 'number' : t };
    if (Array.isArray(p.enum)) spec.options = p.enum;
    if (required.includes(n)) spec.required = true;
    if (p.default !== undefined) spec.default = p.default;
    if (p.title) spec.title = p.title;
    if (p.description) spec.description = String(p.description).slice(0, 500);
    const concrete = p.type ? p : p.anyOf?.find((choice) => choice.type === t) || p;
    if (concrete.format) spec.format = concrete.format;
    if (concrete.items?.type) spec.items = { type: mapType(concrete.items.type) };
    if (p.minimum !== undefined) spec.min = p.minimum;
    if (p.maximum !== undefined) spec.max = p.maximum;
    params[n] = spec;
    if (spec.default !== undefined) defaults[n] = spec.default;
  }
  return { params, defaults };
}
/** One Replicate model record (from /v1/models/{owner}/{name}) -> catalog row. */
export function normalizeReplicateModel(m, collections = []) {
  const name = m.name ? `${m.owner}/${m.name}` : String(m.url || '').replace('https://api.replicate.com/v1/models/', '');
  const latest = m.latest_version || null;
  const { params, defaults } = replicateInputSchema(latest);
  const ownerTask = /^d33pstatetech-stack\/aznten(?:_replicate|-flux\.1-dev-replicate)$/i.test(name) ? 'Text to Image' : null;
  const group = ownerTask ? inferGroupOf(ownerTask) : groupFromReplicate(name, collections);
  const tasks = [...new Set(collections.map(taskCategory).filter((c) => c && inferGroupOf(c) === group))];
  const category = ownerTask || namedTask(name) || (tasks.length === 1 ? tasks[0] : group.charAt(0).toUpperCase() + group.slice(1));
  return {
    id: name, name,
    description: String(m.description || '').slice(0, 500),
    category,
    family: null, group_of: group,
    cost: 0, cost_currency: 'USD', dynamic_pricing: 0,
    endpoint: '', estimate_endpoint: null,
    playground_url: m.url || `https://replicate.com/${name}`,
    llms_txt_url: null,
    version_id: latest?.id || null,
    run_count: m.run_count || 0, is_official: m.is_official ? 1 : 0,
    schema: params, defaults,
  };
}

// ─────────────────────────── write to D1 ───────────────────────────

/** D1's batch() is atomic but bounded; above this we chunk and signal instead. */
const ATOMIC_MAX_STATEMENTS = 100;
const ATOMIC_MAX_BYTES = 400_000;
const CHUNK = 50;

function sqlNow() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function safeParse(text) {
  try { const v = JSON.parse(text || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

/**
 * Upsert the per-provider sync signal.
 * state: 'syncing' | 'ok' | 'failed' | 'unknown'.
 * `detail` may carry { error, progress, synced_at, total_models }.
 * Falls back to the pre-0002 column set so an un-migrated database still works.
 */
export async function setSyncState(env, provider, state, detail = {}) {
  const DB = env && env.DB;
  if (!DB) return false;
  const payload = detail || {};
  const detailJson = JSON.stringify(payload).slice(0, 4000);
  const error = payload.error ? String(payload.error).slice(0, 500) : null;
  const lastSync = payload.synced_at || null;
  const total = Number.isFinite(Number(payload.total_models)) ? Number(payload.total_models) : null;
  try {
    await DB.prepare(
      `INSERT INTO catalog_meta (provider, last_sync, total_models, detail_json, sync_state, sync_error)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         last_sync = COALESCE(excluded.last_sync, catalog_meta.last_sync),
         total_models = COALESCE(excluded.total_models, catalog_meta.total_models),
         detail_json = excluded.detail_json,
         sync_state = excluded.sync_state,
         sync_error = excluded.sync_error`
    ).bind(provider, lastSync, total, detailJson, state, error).run();
    return true;
  } catch {
    try {
      await DB.prepare(
        "INSERT OR REPLACE INTO catalog_meta (provider, last_sync, total_models, detail_json) VALUES (?, COALESCE(?, datetime('now')), ?, ?)"
      ).bind(provider, lastSync, total ?? 0, detailJson).run();
    } catch { /* best effort */ }
    return false;
  }
}

/** The catalog signal for one provider (or all of them). Never throws. */
export async function readCatalogMeta(env, provider = null) {
  const DB = env && env.DB;
  if (!DB) return [];
  const shape = (r, state) => ({
    provider: r.provider,
    state: state || r.sync_state || 'unknown',
    last_sync: r.last_sync || null,
    total_models: r.total_models ?? 0,
    error: r.sync_error || null,
    detail: safeParse(r.detail_json),
  });
  const query = async (cols) => {
    const sql = `SELECT ${cols} FROM catalog_meta${provider ? ' WHERE provider = ?' : ''} ORDER BY provider`;
    const stmt = DB.prepare(sql);
    const { results } = await (provider ? stmt.bind(provider) : stmt).all();
    return results || [];
  };
  try {
    return (await query('provider, last_sync, total_models, detail_json, sync_state, sync_error')).map((r) => shape(r));
  } catch {
    try {
      return (await query('provider, last_sync, total_models, detail_json')).map((r) => shape(r, 'unknown'));
    } catch { return []; }
  }
}

/**
 * Replace one provider's catalog rows.
 *
 * When the payload fits a single D1 batch (which is atomic), the deletes and
 * every insert go in one call: the catalog is never partially replaced. Larger
 * catalogs are chunked, and `catalog_meta.sync_state` carries the signal
 * ('syncing' → 'ok' / 'failed') that `/api/models`, `/api/catalog/status` and
 * `/api/health` surface, so a partial write is always detectable.
 */
export async function writeCatalog(env, provider, rows, detail = {}) {
  const DB = env.DB;
  const prev = await DB.prepare('SELECT COUNT(*) AS c FROM models WHERE provider = ?').bind(provider).first();
  const previous = prev ? prev.c : 0;
  const statements = [
    DB.prepare('DELETE FROM model_params WHERE provider = ?').bind(provider),
    DB.prepare('DELETE FROM models WHERE provider = ?').bind(provider),
  ];
  let withParams = 0;
  let bytes = 0;
  for (const r of rows) {
    statements.push(DB.prepare(
      'INSERT INTO models (provider, id, name, description, category, family, group_of, cost, cost_currency, dynamic_pricing, endpoint, estimate_endpoint, playground_url, llms_txt_url, version_id, run_count, is_official) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      provider, r.id, r.name, r.description || '', r.category || '', r.family || null, r.group_of || null,
      r.cost || 0, r.cost_currency || 'USD', r.dynamic_pricing ? 1 : 0, r.endpoint || '', r.estimate_endpoint || null,
      r.playground_url || null, r.llms_txt_url || null, r.version_id || null, r.run_count || 0, r.is_official ? 1 : 0,
    ));
    bytes += JSON.stringify(r).length;
    if (r.schema && Object.keys(r.schema).length) {
      statements.push(DB.prepare('INSERT INTO model_params (provider, model_id, schema_json, defaults_json) VALUES (?, ?, ?, ?)')
        .bind(provider, r.id, JSON.stringify(r.schema), JSON.stringify(r.defaults || {})));
      withParams++;
    }
  }
  const atomic = statements.length <= ATOMIC_MAX_STATEMENTS && bytes <= ATOMIC_MAX_BYTES;
  try {
    if (atomic) {
      await DB.batch(statements);
    } else {
      for (let i = 0; i < statements.length; i += CHUNK) await DB.batch(statements.slice(i, i + CHUNK));
    }
  } catch (e) {
    await setSyncState(env, provider, 'failed', { error: String((e && e.message) || e) });
    throw e;
  }
  await setSyncState(env, provider, 'ok', { ...detail, synced_at: sqlNow(), total_models: rows.length, with_params: withParams });
  return { total: rows.length, with_params: withParams, added: rows.length - previous, previous, atomic };
}

/**
 * Sync one provider's catalog through its adapter. The adapter owns every
 * upstream difference (pagination, concurrency, caps, normalisation); this
 * function only records the signal and writes the rows.
 *
 * extra: { extraModels, maxModels, concurrency, onProgress }
 */
export async function syncProvider(env, provider, extra = {}) {
  const started = Date.now();
  if (!provider || typeof provider.syncCatalog !== 'function' || typeof provider.normalizeCatalog !== 'function') {
    return json({ error: 'unknown provider' }, 404);
  }
  const startedAt = new Date(started).toISOString();
  await setSyncState(env, provider.id, 'syncing', { started_at: startedAt });

  let res, rows;
  try {
    res = await provider.syncCatalog(env, {
      extraModels: extra.extraModels,
      maxModels: extra.maxModels,
      concurrency: extra.concurrency,
    });
    if (!res.ok) throw new Error(res.error);
    rows = provider.normalizeCatalog(res);
    if (!rows.length) throw new Error('Upstream returned no models; the existing catalog was kept.');
  } catch (e) {
    const error = String(e?.message || e);
    await setSyncState(env, provider.id, 'failed', { error, started_at: startedAt });
    return json({ error, sync_state: 'failed', provider: provider.id }, 502);
  }

  let stats;
  try {
    stats = await writeCatalog(env, provider.id, rows, {
      truncated: !!res.truncated, scanned: res.scanned ?? rows.length,
      missing: res.missing ?? 0, max_models: res.maxModels ?? null,
    });
  } catch (e) {
    const error = 'Catalog write failed: ' + String(e?.message || e);
    await setSyncState(env, provider.id, 'failed', { error, started_at: startedAt });
    return json({ error, sync_state: 'failed', provider: provider.id }, 500);
  }
  return json({
    ok: true,
    provider: provider.id,
    ...stats,
    sync_state: 'ok',
    truncated: !!res.truncated,
    scanned: res.scanned ?? rows.length,
    missing: res.missing ?? 0,
    max_models: res.maxModels ?? null,
    took_ms: Date.now() - started,
    synced_at: new Date().toISOString(),
  });
}
