/**
 * LoRA library: URL resolution, custom LoRAs, central library and the
 * rating-derived evidence that decides which adapters are proven.
 *
 * This merges the dashboard's resolver/evidence code with the three apps'
 * custom-LoRA and library routes. There is one identity rule (normName) and
 * one evidence rule, shared here instead of copied four times.
 */

const LORA_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** The one normalisation behind every LoRA identity comparison. */
export function normName(s) {
  return String(s ?? '').toLowerCase().replace(/[.\-_\s]+/g, ' ').trim();
}

async function fetchJsonUpstream(url, env, timeoutMs = 25000) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { 'User-Agent': LORA_UA, Accept: 'application/json' };
    if (/huggingface\.co/.test(url) && env.HUGGINGFACE_API_KEY) headers.Authorization = `Bearer ${env.HUGGINGFACE_API_KEY}`;
    if (/civitai\.com/.test(url) && env.CIVITAI_API_KEY) headers.Authorization = `Bearer ${env.CIVITAI_API_KEY}`;
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if ((res.status === 401 || res.status === 403) && headers.Authorization) {
      // Retry anonymously: distinguishes nonexistent (404) from gated (still denied).
      const anon = await fetch(url, { headers: { 'User-Agent': LORA_UA, Accept: 'application/json' }, signal: ctrl.signal });
      if (anon.status === 404) throw new Error('Not found upstream — check the URL');
      if (anon.ok) return await anon.json();
      throw new Error('Upstream denied access (private/gated repo — check visibility or token)');
    }
    if (res.status === 401 || res.status === 403) throw new Error('Upstream denied access (private/gated repo — check visibility or token)');
    if (res.status === 404) throw new Error('Not found upstream — check the URL');
    if (!res.ok) throw new Error(`Upstream HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(to);
  }
}

function civitaiBaseToFamily(baseModel) {
  const b = String(baseModel || '');
  if (/^flux/i.test(b)) return 'black-forest-labs/FLUX.1-dev';
  if (/^qwen/i.test(b)) return 'Qwen-Image';
  if (/^wan/i.test(b)) return 'Wan';
  if (/^hunyuan/i.test(b)) return 'HunyuanVideo';
  if (/^ltx/i.test(b)) return 'LTX-Video';
  if (/^sdxl/i.test(b)) return 'stabilityai/stable-diffusion-xl-base-1.0';
  if (/^pony/i.test(b)) return 'Pony Diffusion';
  if (/^sd ?1/i.test(b)) return 'stable-diffusion-v1-5';
  return b || '';
}

async function resolveHuggingFace(owner, repo, env) {
  const data = await fetchJsonUpstream(`https://huggingface.co/api/models/${owner}/${repo}`, env);
  if (data.disabled) throw new Error('Repo is disabled upstream');
  const sibs = Array.isArray(data.siblings) ? data.siblings.map((s) => s.rfilename).filter(Boolean) : [];
  const rootSf = sibs.filter((f) => !f.includes('/') && /\.safetensors$/i.test(f) && !/-0+\d+-of-/i.test(f));
  if (!rootSf.length) throw new Error('No .safetensors weights found in this repo');
  const ranked = [...rootSf].sort((a, b) => ((/lora/i.test(b) ? 1 : 0) - (/lora/i.test(a) ? 1 : 0)) || a.localeCompare(b));
  const card = data.cardData || {};
  const baseModel = card.base_model || (Array.isArray(data.tags) ? (data.tags.find((t) => String(t).startsWith('base_model:')) || '').slice(11) : '') || '';
  const trig = card.instance_prompt;
  const triggers = Array.isArray(trig) ? trig.map(String) : trig ? [String(trig)] : [];
  const pipeline = /video/i.test(String(data.pipeline_tag || '')) ? 'video-generation' : 'text-to-image';
  const warnings = [];
  if (data.private) warnings.push('Private repo — resolution used the server HF token; generation hosts fetch the file URL directly.');
  if (data.gated) warnings.push('Gated repo — generation hosts may be denied unless access was granted.');
  if (!/lora/i.test((data.tags || []).join(' ')) && !rootSf.some((f) => /lora/i.test(f))) warnings.push('Not stamped as a LoRA upstream — verify the weights before use.');
  const repoUrl = `https://huggingface.co/${owner}/${repo}`;
  const candidates = ranked.slice(0, 6).map((file, i) => ({ file, file_url: `${repoUrl}/resolve/main/${file}`, recommended: i === 0 }));
  const pick = candidates[0];
  return {
    source: 'hf', repo: `${owner}/${repo}`, name: repo, base_model: baseModel, pipeline, triggers,
    private: !!data.private, nsfw: false,
    candidates, file: candidates.length === 1 ? pick.file : null,
    file_url: candidates.length === 1 ? pick.file_url : null, repo_url: repoUrl,
    formats: candidates.length === 1 ? { muapi: pick.file_url, replicate: pick.file_url, wavespeed: pick.file_url } : {},
    warnings,
  };
}

async function resolveCivitai(modelId, versionId, env) {
  const data = await fetchJsonUpstream(`https://civitai.com/api/v1/models/${modelId}`, env);
  if (data.type && data.type !== 'LORA') throw new Error(`Upstream type is ${data.type}, not a LoRA`);
  const versions = Array.isArray(data.modelVersions) ? data.modelVersions.filter((v) => v.status === 'Published' || v.status === undefined) : [];
  if (!versions.length) throw new Error('No published versions found');
  const ver = versionId ? versions.find((v) => String(v.id) === String(versionId)) : versions[0];
  if (!ver) throw new Error(`Version ${versionId} not found on this model`);
  const files = Array.isArray(ver.files) ? ver.files : [];
  const weights = files.filter((f) => f.type === 'Model' && /\.safetensors$/i.test(f.name || ''));
  if (!weights.length) throw new Error('No .safetensors model file on this version');
  const primary = weights.find((f) => f.primary) || weights[0];
  const warnings = [];
  if (data.nsfw) warnings.push('Flagged NSFW upstream — belongs in the NSFW picker.');
  const fileUrl = primary.downloadUrl;
  return {
    source: 'civitai', repo: String(data.id), name: data.name || `civitai-${data.id}`, nsfw: !!data.nsfw,
    base_model: civitaiBaseToFamily(ver.baseModel || (data.baseModels && data.baseModels[0]) || data.baseModel),
    pipeline: /video/i.test(ver.baseModel || '') ? 'video-generation' : 'text-to-image',
    triggers: Array.isArray(ver.trainedWords) ? ver.trainedWords.map(String) : [],
    candidates: [{ file: primary.name, file_url: fileUrl, recommended: true }],
    file: primary.name, file_url: fileUrl, repo_url: `https://civitai.com/models/${data.id}`,
    formats: { muapi: `civitai:${data.id}@${ver.id}`, replicate: fileUrl, wavespeed: fileUrl },
    version_note: `${ver.name || ''} (version ${ver.id})`.slice(0, 200),
    warnings,
  };
}

/** Resolve an HF/CivitAI model-card URL (or civitai:ID[@VER]) to LoRA file(s). */
export async function resolveLoraUrl(url, env) {
  const u = String(url || '').trim();
  let m = u.match(/huggingface\.co\/([^/\s?#]+)\/([^/\s?#]+)/i);
  if (m) return resolveHuggingFace(m[1], m[2].replace(/\/$/, ''), env);
  m = u.match(/civitai\.com\/models\/(\d+)/i);
  if (m) {
    let ver = null;
    try { ver = new URL(u).searchParams.get('modelVersionId'); } catch { /* ignore */ }
    return resolveCivitai(m[1], ver, env);
  }
  m = u.match(/^civitai:(\d+)(?:@(\d+))?$/i);
  if (m) return resolveCivitai(m[1], m[2] || null, env);
  throw new Error('URL must be a huggingface.co/{owner}/{repo} or civitai.com/models/{id} link (civitai:ID[@VERSION] also works)');
}

/** D1 row → the entry shape the picker consumes. */
export function customLoraToEntry(row) {
  let triggers = [];
  let formats = {};
  try { triggers = JSON.parse(row.triggers_json || '[]'); } catch { /* keep */ }
  try { formats = JSON.parse(row.formats_json || '{}'); } catch { /* keep */ }
  return {
    id: `custom:${row.id}`, customId: row.id, custom: true, nsfw: !!row.nsfw,
    source: row.source, name: row.name, file: row.file || '',
    repo_url: row.repo_url || '', file_url: row.file_url || '',
    base_model: row.base_model || '', pipeline: row.pipeline || 'text-to-image',
    private: false, instance_prompt: Array.isArray(triggers) && triggers.length ? triggers[0] : '',
    triggers: Array.isArray(triggers) ? triggers : [],
    formats, note: row.version_note ? `Custom · ${row.version_note}` : 'Custom added from URL',
    suggested_target: '',
  };
}

// ─────────────────────────── Evidence from runs ───────────────────────────
// Why not a join: runs.loras_json is whatever was scraped out of the provider
// input, never a lora_library.id. Every reference is normalised into candidate
// keys and matched against the library the same way. An unknown reference is
// skipped, never guessed at.
export const EVIDENCE_MIN_RUNS = 2;
export const EVIDENCE_MIN_SOLO = 1;
export const EVIDENCE_MIN_STRONG_RUNS = 3;
export const EVIDENCE_MIN_STRONG_AVG = 4.5;

export function evIsGreen(runs, solo, avg) {
  if (runs < EVIDENCE_MIN_RUNS) return false;
  if (solo >= EVIDENCE_MIN_SOLO) return true;
  return runs >= EVIDENCE_MIN_STRONG_RUNS && avg >= EVIDENCE_MIN_STRONG_AVG;
}

function evModelId(model) {
  return String(model || '').replace(/:[0-9a-f]{32,}$/i, '').trim();
}

function evModelLeaf(model) {
  const parts = evModelId(model).split('/');
  const leaf = parts[parts.length - 1] || '';
  return normName(leaf).replace(/([a-z])(\d)/g, '$1 $2');
}

function evRefKeys(ref) {
  const raw = String(ref ?? '').trim();
  if (!raw) return [];
  const keys = [];
  const add = (s) => { const k = normName(s); if (k && !keys.includes(k)) keys.push(k); };
  add(raw);
  const bare = raw.replace(/^https?:\/\//i, '');
  const hf = /^huggingface\.co\/([^/]+)\/([^/]+)(?:\/(?:resolve|blob)\/[^/]*\/([^/?#]+))?/i.exec(bare);
  if (hf) { add(`${hf[1]}/${hf[2]}`); if (hf[3]) add(hf[3]); }
  const civ = /civitai\.com\/api\/download\/models\/(\d+)/i.exec(bare);
  if (civ) add(`civitai:${civ[1]}`);
  const civPage = /civitai\.com\/models\/(\d+)/i.exec(bare);
  if (civPage) add(`civitai:${civPage[1]}`);
  const civShort = /^civitai:(\d+)/i.exec(raw);
  if (civShort) add(`civitai:${civShort[1]}`);
  return keys;
}

function evRefStrings(v, out = [], depth = 0) {
  if (v == null || depth > 4) return out;
  if (typeof v === 'string') { if (v.trim()) out.push(v); return out; }
  if (Array.isArray(v)) { for (const x of v) evRefStrings(x, out, depth + 1); return out; }
  if (typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (/scale|weight|strength/i.test(k) && typeof x === 'number') continue;
      evRefStrings(x, out, depth + 1);
    }
  }
  return out;
}

function evHasOutput(row) {
  const empty = (v) => !v || /^(\[\]|\{\}|null|"")$/.test(String(v).trim());
  return !empty(row.output_urls_json) || !empty(row.r2_keys_json);
}

function evIsFinished(status) {
  return !/fail|cancel|error/i.test(String(status || ''));
}

async function evAll(hdb, sql) {
  try {
    const r = await hdb.prepare(sql).all();
    return r.results || [];
  } catch (e) {
    if (/no such table/i.test(String((e && e.message) || e))) return [];
    throw e;
  }
}

async function evAllBound(hdb, sql, params = []) {
  try {
    const r = await hdb.prepare(sql).bind(...params).all();
    return r.results || [];
  } catch (e) {
    if (/no such (table|column)/i.test(String((e && e.message) || e))) return [];
    throw e;
  }
}

async function evFirst(hdb, sql) {
  try {
    return await hdb.prepare(sql).first();
  } catch (e) {
    if (/no such (table|column)/i.test(String((e && e.message) || e))) return null;
    throw e;
  }
}

/**
 * Evidence is derived from every 4★+ run, which used to mean loading the whole
 * set into a Worker. It is now paged (only rows that actually carry a LoRA
 * reference are fetched), hard-capped, and cached per isolate for a moment.
 */
const EVIDENCE_PAGE = 200;
const EVIDENCE_MAX_RUNS = 5000;
const EVIDENCE_TTL_MS = 30 * 1000;
const _evidenceCache = new WeakMap(); // D1 binding -> { at, value }

export async function buildLoraEvidence(hdb, opts = {}) {
  const cached = _evidenceCache.get(hdb);
  if (!opts.fresh && cached && Date.now() - cached.at < EVIDENCE_TTL_MS) return cached.value;

  const [lib, cus, ratedRow] = await Promise.all([
    evAll(hdb, 'SELECT id, repo, file, file_url, file_url_muapi, file_url_replicate, file_url_wavespeed FROM lora_library'),
    evAll(hdb, 'SELECT id, source, repo, file, repo_url, file_url FROM custom_loras'),
    evFirst(hdb, 'SELECT COUNT(*) AS c FROM runs WHERE rating >= 4'),
  ]);
  const alias = new Map();
  const claim = (key, id) => {
    const k = normName(key);
    if (!k) return;
    const prev = alias.get(k);
    if (prev === undefined) alias.set(k, id);
    else if (prev !== id) alias.set(k, null); // poisoned: never resolve to a guess
  };
  for (const r of lib) {
    const id = String(r.id || r.repo || '');
    if (!id) continue;
    for (const k of [r.id, r.repo, r.file, r.file_url, r.file_url_muapi, r.file_url_replicate, r.file_url_wavespeed]) claim(k, id);
  }
  for (const r of cus) {
    const id = `custom:${r.id}`;
    for (const k of [r.repo, r.file, r.repo_url, r.file_url]) claim(k, id);
    if (r.source === 'civitai' && r.repo) claim(`civitai:${r.repo}`, id);
  }
  const exact = new Map();
  const leaf = new Map();
  const bucket = (map, key, rating, solo, modelNorm) => {
    const b = map.get(key) || { runs: 0, sum: 0, solo: 0, models: new Set() };
    b.runs += 1; b.sum += rating; if (solo) b.solo += 1;
    if (modelNorm) b.models.add(modelNorm);
    map.set(key, b);
  };
  let scanned = Number(ratedRow && ratedRow.c) || 0;
  let withLora = 0, produced = 0, refs = 0, refsResolved = 0;
  let offset = 0;
  let truncated = false;
  for (;;) {
    const page = await evAllBound(
      hdb,
      `SELECT id, model, loras_json, rating, status, output_urls_json, r2_keys_json
         FROM runs
        WHERE rating >= 4 AND loras_json IS NOT NULL AND loras_json NOT IN ('{}', 'null', '[]', '')
        ORDER BY id DESC LIMIT ? OFFSET ?`,
      [EVIDENCE_PAGE, offset],
    );
    if (!page.length) break;
    for (const r of page) {
      if (withLora >= EVIDENCE_MAX_RUNS) { truncated = true; break; }
      withLora += 1;
      if (!(Number(r.rating) >= 4)) continue;
      if (!evHasOutput(r) || !evIsFinished(r.status)) continue;
      produced += 1;
      let blob = null;
      try { blob = JSON.parse(r.loras_json); } catch { blob = null; }
      if (!blob) continue;
      const strings = evRefStrings(blob);
      if (!strings.length) continue;
      const modelId = evModelId(r.model);
      const modelNorm = normName(modelId);
      const modelLeaf = evModelLeaf(modelId);
      const ids = new Set();
      for (const ref of strings) {
        refs += 1;
        const hit = evRefKeys(ref).map((k) => alias.get(k)).find((x) => x != null);
        if (hit) { ids.add(hit); refsResolved += 1; }
      }
      const solo = ids.size === 1;
      for (const id of ids) {
        const nid = normName(id);
        if (!nid) continue;
        bucket(exact, `${nid}\t${modelNorm}`, Number(r.rating), solo, modelNorm);
        if (modelLeaf) bucket(leaf, `${nid}\t${modelLeaf}`, Number(r.rating), solo, modelNorm);
      }
    }
    if (truncated) break;
    offset += page.length;
    if (page.length < EVIDENCE_PAGE) break;
  }
  const pairs = [...exact.entries()].map(([key, b]) => {
    const [lora_id, model] = key.split('\t');
    return {
      lora_id, model, runs: b.runs, solo_runs: b.solo,
      avg_rating: Math.round((b.sum / b.runs) * 100) / 100,
      green: evIsGreen(b.runs, b.solo, b.sum / b.runs),
    };
  }).sort((a, b) => b.runs - a.runs || a.lora_id.localeCompare(b.lora_id));
  const norm = [...leaf.entries()].map(([key, b]) => {
    const [lora_id, model_leaf] = key.split('\t');
    return {
      lora_id, model_leaf, models: [...b.models].sort(), runs: b.runs, solo_runs: b.solo,
      avg_rating: Math.round((b.sum / b.runs) * 100) / 100,
      green: evIsGreen(b.runs, b.solo, b.sum / b.runs),
    };
  }).sort((a, b) => b.runs - a.runs || a.lora_id.localeCompare(b.lora_id));
  const value = {
    min_runs: EVIDENCE_MIN_RUNS, min_solo: EVIDENCE_MIN_SOLO, pairs, norm,
    scanned: {
      runs_rated_4_plus: scanned, runs_with_loras: withLora, runs_produced_output: produced,
      refs_seen: refs, refs_resolved: refsResolved,
      pairs: pairs.length, pairs_green: pairs.filter((p) => p.green).length,
      truncated,
    },
  };
  _evidenceCache.set(hdb, { at: Date.now(), value });
  return value;
}
