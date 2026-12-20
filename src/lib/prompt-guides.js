/**
 * Prompt Atlas guide resolution.
 *
 * Maps a model (id + family) onto a row in `prompt_guides` and returns the
 * condensed enhancer_md block for injection into the enhance system prompt.
 * Two rules: an exact version wins, and anything unmatched gets nothing (a
 * wrong guide is worse than no guide).
 */

const FAMILY_RULES = [
  ['krea-2', /krea/i],
  ['qwen-image', /qwen[-_. ]?image|qwen3[-_.]?image|text-to-image-2512/i],
  ['z-image', /z[-_. ]?image/i],
  ['sdxl', /sdxl|stable[-_. ]?diffusion[-_. ]?xl/i],
  ['flux', /flux/i],
  ['wan', /^wan|wan\d|wavespeed-ai\/wan/i],
  ['seedance', /seedance/i],
  ['ltx', /\bltx/i],
  ['kling', /kling/i],
  ['veo', /veo/i],
];

const EXCLUDE_PATTERNS = [
  /lora[-_.]?trainer/i, /video[-_.]?upscaler/i, /watermark[-_.]?remover/i,
  /-avatar-/i, /motion[-_.]?control/i, /speech[-_.]?to[-_.]?video/i, /lipsync/i,
  /-character$/i, /\bpulid\b/i, /\bredux\b/i,
];

const FAMILY_MODALITY = {
  flux: 'image', 'krea-2': 'image', 'qwen-image': 'image', sdxl: 'image', 'z-image': 'image',
  wan: 'video', seedance: 'video', ltx: 'video', kling: 'video', veo: 'video',
};

const VERSION_RULES = {
  flux: (hay) => {
    if (/klein/.test(hay)) return 1;
    if (/flux[-_. ]?2/.test(hay)) return null;
    if (/flux[-_. ]?3|flux\.?3/.test(hay)) return null;
    return 0;
  },
  'krea-2': (hay) => (/turbo/.test(hay) ? 1 : 0),
  'qwen-image': (hay) => (/[-_. ]3(?:\.\d+)?(?:[-_. ]|$)/.test(hay) ? 1 : 0),
  wan: (hay) => {
    const m = /wan[-_. ]?(\d)(?:\.(\d))?/i.exec(hay);
    if (!m) return 0;
    const key = m[2] !== undefined ? `${m[1]}.${m[2]}` : m[1];
    const tab = { '2.1': 0, '2.2': 1, '2.5': 2, '2.6': 3, '2.7': 4, '3.0': 5, '3': 5 }[key];
    return tab === undefined ? null : tab;
  },
  seedance: (hay) => (/[-_. ]2\.5(?:[-_. ]|$)/.test(hay) ? 1 : 0),
  ltx: (hay) => (/[-_. ]2\.5(?:[-_. ]|$)/.test(hay) ? 1 : 0),
  kling: (hay) => (/[-_. ]3(?:\.\d+)?(?:[-_. ]|$)/.test(hay) ? 1 : 0),
  veo: (hay) => {
    if (/[-_. ]3\.1(?:[-_. ]|$)/.test(hay)) return 2;
    if (/[-_. ]3(?:[^0-9.]|$)/.test(hay)) return 1;
    return 0;
  },
};

export function isExcludedModel(modelId) {
  const id = String(modelId || '');
  if (!id.trim()) return true;
  return EXCLUDE_PATTERNS.some((re) => re.test(id));
}

export function resolveGuideFamily(modelId, family, modality) {
  if (isExcludedModel(modelId)) return null;
  const hay = `${modelId || ''} ${family || ''}`;
  if (!hay.trim()) return null;
  const want = modality === 'video' || modality === 'image' ? modality : null;
  const ok = (name) => !want || FAMILY_MODALITY[name] === want;
  for (const [name, re] of FAMILY_RULES) if (ok(name) && family && re.test(family)) return name;
  for (const [name, re] of FAMILY_RULES) if (ok(name) && re.test(modelId || '')) return name;
  return null;
}

/** e.g. "flux/1", or null when no guide applies. */
export function resolveGuideKey(modelId, family, modality) {
  const fam = resolveGuideFamily(modelId, family, modality);
  if (!fam) return null;
  const hay = `${modelId || ''} ${family || ''}`;
  const tab = VERSION_RULES[fam] ? VERSION_RULES[fam](hay) : 0;
  return tab === null || tab === undefined ? null : `${fam}/${tab}`;
}

/**
 * Look a guide up in D1 for a model. Returns {guideKey, block} or null.
 * Cached per isolate with a TTL: the table is static between seeds, but an
 * unbounded cache never noticed a re-seed (and grew with every model id seen).
 */
const GUIDE_TTL_MS = 5 * 60 * 1000;
const GUIDE_CACHE_MAX = 500;
const _guideCache = new Map(); // cacheKey -> { at, guide }

export function clearPromptGuideCache() { _guideCache.clear(); }

export async function getPromptGuide(env, model) {
  if (env.GUIDE_INJECTION === '0' || env.GUIDE_INJECTION === 'false') return null;
  if (!env.DB || !model) return null;
  const modality = model.group_of === 'video' || model.group_of === 'image' ? model.group_of : null;
  const cacheKey = `${model.id}::${model.family || ''}::${modality || ''}`;
  const hit = _guideCache.get(cacheKey);
  if (hit && Date.now() - hit.at < GUIDE_TTL_MS) return hit.guide;
  let guide = null;
  try {
    const key = modality ? resolveGuideKey(model.id, model.family || '', modality) : null;
    if (key) {
      const row = await env.DB.prepare('SELECT enhancer_md FROM prompt_guides WHERE guide_key = ?').bind(`${modality}/${key}`).first();
      if (row && row.enhancer_md) guide = { guideKey: `${modality}/${key}`, block: row.enhancer_md };
    }
  } catch { guide = null; }
  if (_guideCache.size >= GUIDE_CACHE_MAX) {
    // Drop expired entries first, then the oldest insertion.
    const now = Date.now();
    for (const [k, v] of _guideCache) if (now - v.at >= GUIDE_TTL_MS) _guideCache.delete(k);
    if (_guideCache.size >= GUIDE_CACHE_MAX) _guideCache.delete(_guideCache.keys().next().value);
  }
  _guideCache.set(cacheKey, { at: Date.now(), guide });
  return guide;
}
