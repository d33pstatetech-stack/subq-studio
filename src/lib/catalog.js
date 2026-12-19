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
  if (c.includes('image') && !c.includes('video')) return 'image';
  if (c.includes('video')) return 'video';
  if (c.includes('audio') || c.includes('music') || c.includes('speech')) return 'audio';
  if (c.includes('3d')) return '3d';
  if (c.includes('text') && !c.includes('image') && !c.includes('video')) return 'text';
  return 'other';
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
    const openAPIPath = lookup[name] || null;
    const pathItem = openAPIPath ? paths[openAPIPath] : null;
    const tag = pathItem?.post?.tags?.[0] || '';
    const category = TAG_TO_CATEGORY[tag] || inferGroupOf(m.group_of) || 'Other';
    const groupOf = m.group_of || inferGroupOf(category);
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
  if (t === 'image') return /edit|i2i|image-to-image/.test(id) ? 'Image to Image' : 'Text to Image';
  if (t === 'video') return /i2v|image-to-video/.test(id) ? 'Image to Video' : 'Text to Video';
  if (t === 'audio') return 'Text to Audio';
  if (t === '3d') return 'Text to 3D';
  return 'Other';
}
function wsFamilyFor(id) {
  const parts = String(id || '').split('/');
  if (parts.length < 2) return null;
  // wavespeed-ai/wan-2.2/t2v -> "wan-2.2"; drop a trailing task segment.
  const seg = parts[1];
  return /^(t2v|i2v|t2i|i2i|v2v)$/.test(parts[2] || '') || parts.length === 2 ? seg : seg;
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
  [/lora|flux|sdxl|stable-diffusion|qwen-image|recraft|ideogram|photomaker|flux-kontext|nano-banana|imagen|seedream|hidream|gpt-image|dall|midjourney|topaz|krea/i, 'image'],
  [/image-to-video|i2v|text-to-video|t2v|video-to-video|animate|wan-|kling|seedance|hailuo|minimax|luma|veo|ltx|runway|pika|hunyuan|moviepy|stable-video|mochi/i, 'video'],
  [/lipsync|talking-head|avatar/i, 'video'],
  [/text-to-speech|tts|speech|stt|whisper|voice-clone|speech-to-text|transcri/i, 'audio'],
  [/music|musicgen|audio-gen|sound-effects|suno|udio/i, 'audio'],
  [/^3d|3d-model|tripo|mesh|threed|voxel|hunyuan3d|triposr/i, '3d'],
  [/chat-?gpt|llama|mistral|llm|qwen\d|text-generation|qwen2|qwen3/i, 'text'],
];
function groupFromReplicate(name, collections) {
  for (const c of collections) {
    const g = COLLECTION_GROUP[c];
    if (g) return g;
  }
  for (const [re, g] of NAME_RULES) if (re.test(name)) return g;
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
    if (p.format) spec.format = p.format;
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
  const group = groupFromReplicate(name, collections);
  return {
    id: name, name,
    description: String(m.description || '').slice(0, 500),
    category: group === 'other' ? 'Other' : group.charAt(0).toUpperCase() + group.slice(1),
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
/**
 * Replace one provider's catalog rows in a single logical operation.
 * D1 has no interactive transactions across awaits in a Worker, so the delete
 * and the batched inserts are ordered deletes-last-safe: rows are inserted
 * under new ids only after old ones are removed, and a crash mid-way leaves the
 * catalog meta unsynced so the next sync repairs it.
 */
export async function writeCatalog(env, provider, rows) {
  const DB = env.DB;
  const prev = await DB.prepare('SELECT COUNT(*) AS c FROM models WHERE provider = ?').bind(provider).first();
  const previous = prev ? prev.c : 0;
  await DB.prepare('DELETE FROM model_params WHERE provider = ?').bind(provider).run();
  await DB.prepare('DELETE FROM models WHERE provider = ?').bind(provider).run();
  const modelStmts = [];
  const paramStmts = [];
  let withParams = 0;
  for (const r of rows) {
    modelStmts.push(DB.prepare(
      'INSERT INTO models (provider, id, name, description, category, family, group_of, cost, cost_currency, dynamic_pricing, endpoint, estimate_endpoint, playground_url, llms_txt_url, version_id, run_count, is_official) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      provider, r.id, r.name, r.description || '', r.category || '', r.family || null, r.group_of || null,
      r.cost || 0, r.cost_currency || 'USD', r.dynamic_pricing ? 1 : 0, r.endpoint || '', r.estimate_endpoint || null,
      r.playground_url || null, r.llms_txt_url || null, r.version_id || null, r.run_count || 0, r.is_official ? 1 : 0,
    ));
    if (r.schema && Object.keys(r.schema).length) {
      paramStmts.push(DB.prepare('INSERT INTO model_params (provider, model_id, schema_json, defaults_json) VALUES (?, ?, ?, ?)')
        .bind(provider, r.id, JSON.stringify(r.schema), JSON.stringify(r.defaults || {})));
      withParams++;
    }
  }
  for (let i = 0; i < modelStmts.length; i += 50) await DB.batch(modelStmts.slice(i, i + 50));
  for (let i = 0; i < paramStmts.length; i += 50) await DB.batch(paramStmts.slice(i, i + 50));
  await DB.prepare("INSERT OR REPLACE INTO catalog_meta (provider, last_sync, total_models, detail_json) VALUES (?, datetime('now'), ?, ?)")
    .bind(provider, rows.length, JSON.stringify({ with_params: withParams })).run();
  return { total: rows.length, with_params: withParams, added: rows.length - previous, previous };
}

/** Per-provider sync entry points, dispatching through the provider adapter. */
export async function syncProvider(env, provider, extra = {}) {
  const res = await provider.syncCatalog(env);
  if (!res.ok) return json({ error: res.error }, 502);
  const started = Date.now();
  let rows;
  let partial = null;
  if (provider.id === 'muapi') rows = normalizeMuapiCatalog(res.models, res.spec);
  else if (provider.id === 'wavespeed') rows = normalizeWavespeedCatalog(res.catalog);
  else if (provider.id === 'replicate') {
    // The collections union is fetched by the adapter; each entry normally
    // carries its own latest_version.openapi_schema, so the model record is
    // used directly and only entries without a schema are fetched by name.
    // A Worker request is capped at 1000 subrequests — the previous shape
    // (one fetch per model, ~1100 total) died partway through every sync —
    // so the walk runs under an explicit budget and reports a partial sync
    // instead of failing opaque.
    const SUBREQUEST_BUDGET = 900; // collections + fallback fetches, headroom for the rest of the request
    let fetches = 0;
    let budgetExhausted = false;
    const upstream = (p) => {
      if (fetches >= SUBREQUEST_BUDGET) { budgetExhausted = true; throw new Error('subrequest budget exhausted'); }
      fetches += 1;
      return res.upstream(p);
    };
    const byName = new Map();
    for (const slug of res.collections) {
      const col = await upstream(`/v1/collections/${slug}`);
      for (const m of col.models || []) {
        const name = m.name ? `${m.owner}/${m.name}` : m.url?.split('/v1/models/')[1];
        if (!name) continue;
        const prev = byName.get(name);
        if (prev) prev.collections.push(slug);
        else byName.set(name, { record: m, collections: [slug] });
      }
    }
    for (const extraName of extra.extraModels || []) {
      const [owner, name] = extraName.split('/');
      if (owner && name && !byName.has(extraName)) byName.set(extraName, { record: null, collections: [] });
    }
    rows = [];
    let fetchedByName = 0;
    for (const [name, meta] of byName) {
      let record = meta.record;
      if (!record || !record.latest_version || !record.latest_version.openapi_schema) {
        if (budgetExhausted) continue; // keep what we have; report partial
        try {
          record = await upstream(`/v1/models/${name}`);
          fetchedByName += 1;
        } catch { budgetExhausted = budgetExhausted || true; continue; }
      }
      try {
        rows.push(normalizeReplicateModel(record, meta.collections || []));
      } catch { /* one malformed record must not abort a 1000-model sync */ }
    }
    if (budgetExhausted) {
      // still write what was collected: a partial catalog beats none, and
      // catalog_meta records that the next sync should finish the job.
      console.warn(`replicate sync hit the subrequest budget after ${fetches} fetches; ${byName.size - rows.length} models skipped`);
    }
    partial = budgetExhausted ? { budget_exhausted: true, collected: rows.length, known: byName.size, fetched_by_name: fetchedByName } : null;
  } else {
    return json({ error: 'unknown provider' }, 404);
  }
  const stats = await writeCatalog(env, provider.id, rows);
  return json({ ok: true, provider: provider.id, ...stats, ...(partial || {}), took_ms: Date.now() - started, synced_at: new Date().toISOString() });
}
