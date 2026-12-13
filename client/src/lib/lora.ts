/**
 * LoRA ↔ model compatibility, one classifier for all three providers.
 *
 * Tiers:
 *   verified (green): the pair completed a real run (central verifications or
 *     the baked confirmed list), matched on NORMALISED names.
 *   likely (yellow): same family + pipeline, tolerating minor version drift.
 *   no (red): family mismatch, pipeline mismatch, or a major version gap
 *     (wan 2.x vs 3.x, FLUX.1 vs FLUX.2). Hidden unless "show all" is on.
 */

export type App = 'muapi' | 'replicate' | 'wavespeed'
export type Tier = 'verified' | 'likely' | 'no' | null

/** Lowercase, then collapse every run of `.`, `-`, `_` and whitespace into one space. */
export function normName(s: unknown): string {
  return String(s ?? '').toLowerCase().replace(/[.\-_\s]+/g, ' ').trim()
}

// ── central verifications (installed from GET /api/loras/verifications) ──
let centralVerified: Set<string> | null = null

function verifiedKey(modelId: string, loraId: string) {
  return `${normName(modelId)}|${normName(loraId)}`
}

export function setCentralVerified(pairs: { lora: string; model: string }[] | null) {
  centralVerified = pairs ? new Set(pairs.filter((p) => p && p.lora && p.model).map((p) => verifiedKey(p.model, p.lora))) : null
}

/** Narrow shared verification rows to one provider's own runs. */
export function providerVerifiedPairs(rows: { app: string; lora_id: string; model_id: string }[] | null, app: App) {
  if (!Array.isArray(rows)) return []
  return rows.filter((v) => v && v.app === app && v.lora_id && v.model_id).map((v) => ({ lora: String(v.lora_id), model: String(v.model_id) }))
}

// ── family ladder ──
const FLUX_GEN = /\bflux\s?v?([123])(?![0-9])/

function familyOf(raw: string): string | null {
  const s = normName(raw)
  if (!s) return null
  if (s.includes('flux')) {
    const m = FLUX_GEN.exec(s)
    return m ? `FLUX.${m[1]}` : 'FLUX.1'
  }
  if (s.includes('qwen')) return 'Qwen-Image'
  if (s.includes('krea')) return 'Krea'
  if (/wan\s?2\s?1/.test(s)) return 'Wan 2.1'
  if (/wan\s?2\s?2/.test(s)) return 'Wan 2.2'
  if (s.includes('wan')) return 'Wan (other)'
  return null
}

export function loraFamily(l: { base_model?: string }): string {
  return familyOf(String(l?.base_model || '')) || 'Other / unstamped'
}

function modelString(m: any): string {
  return [m?.id, m?.name, m?.family, m?.base_model].filter(Boolean).join(' ')
}

export function modelFamily(m: any): string | null {
  return m ? familyOf(modelString(m)) : null
}

export function modelIsVideo(m: any): boolean {
  return /video/i.test([m?.group_of, m?.group, m?.category].filter(Boolean).join(' '))
}

function parseVer(s: string): [number, number] | null {
  const m = /(\d+)(?:[.\s](\d+))?/.exec(s)
  return m ? [Number(m[1]), Number(m[2] || 0)] : null
}

function familyOk(a: string | null, b: string | null): boolean {
  if (!a || !b) return true
  if (a === b) return true
  const [fa, fb] = [a.split(' ')[0], b.split(' ')[0]]
  return fa === fb
}

export function versionGap(a: string | null, b: string | null): boolean {
  if (!a || !b) return false
  const va = parseVer(a), vb = parseVer(b)
  if (!va || !vb) return false
  return va[0] !== vb[0]
}

/**
 * Classify one LoRA against one model for one provider.
 * `confirmed` is the baked per-provider confirmed list (model ids and lora ids).
 */
export function tierFor(
  model: any,
  lora: any,
  app: App,
  confirmed: { model: string; loras: string[]; apps: App[] }[] = [],
): Tier {
  if (!model || !lora) return null
  const mId = String(model.id || '')
  const lId = String(lora.id || lora.repo || lora.name || '')
  if (!mId || !lId) return null

  // 1. central verifications outrank every heuristic
  if (centralVerified && centralVerified.size) {
    if (centralVerified.has(verifiedKey(mId, lId))) return 'verified'
    if (/^civitai:/i.test(lId)) {
      const n = lId.replace(/^civitai:/i, '')
      for (const k of centralVerified) if (k.startsWith(normName(mId) + '|') && k.includes(n)) return 'verified'
    }
  }
  // 2. baked confirmed runs for this provider
  for (const row of confirmed) {
    if (!row.apps.includes(app)) continue
    if (normName(row.model) !== normName(mId)) continue
    if (row.loras.some((x) => normName(x) === normName(lId))) return 'verified'
    if (/^civitai:/i.test(lId)) {
      const n = lId.replace(/^civitai:/i, '')
      if (row.loras.some((x) => x.includes(n))) return 'verified'
    }
  }
  // 3. heuristics
  const mFam = modelFamily(model)
  const lFam = familyOf(String(lora.base_model || '')) || familyOf(lora.name || '')
  const mVideo = modelIsVideo(model)
  const lVideo = /video/i.test(String(lora.pipeline || ''))
  if (!familyOk(mFam, lFam)) return 'no'
  if (mFam && lFam && versionGap(mFam, lFam)) return 'no'
  if (lora.pipeline && mVideo !== lVideo) return 'no'
  // same family, or the model has no family signal but the pipeline agrees
  return mFam && lFam ? 'likely' : 'likely'
}

/** The text to insert into a LoRA field for a provider. */
export function insertFormat(app: App, entry: any): { format: string; value: string; note: string } | null {
  const repo = repoOf(entry)
  const fileUrl = String(entry?.file_url || entry?.resolved_url || '').trim()
  const isCivitai = /civitai/i.test(repo) || /civitai/i.test(String(entry?.repo_url || ''))
  const isHfRepo = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)

  if (app === 'replicate') {
    if (fileUrl) return { format: 'file-url', value: fileUrl, note: 'Replicate needs a direct file URL. Verified working.' }
    if (isCivitai) return { format: 'file-url', value: repo, note: 'Replicate needs the CivitAI download URL, not the model page. Resolve it first.' }
    if (isHfRepo) return { format: 'file-url', value: `https://huggingface.co/${repo}/resolve/main/UNKNOWN.safetensors`, note: 'Replicate needs a full file URL. Replace UNKNOWN.safetensors with the real filename.' }
    return null
  }
  if (isHfRepo) return { format: 'repo', value: repo, note: `Verified working on ${appLabel(app)} for public HuggingFace repos.` }
  if (fileUrl) return { format: 'file-url', value: fileUrl, note: `Verified working on ${appLabel(app)} as a direct file URL.` }
  if (repo) return { format: 'file-url', value: repo, note: 'A model page is not a weight file. Resolve it first so a download URL is available.' }
  return null
}

function repoOf(entry: any): string {
  const u = String(entry?.repo_url || entry?.file_url || '')
  if (u) {
    if (/civitai/i.test(u) && /\/api\/download\//i.test(u)) return u
    return u.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  }
  return String(entry?.id || '').replace(/^civitai:/, '')
}

export function appLabel(app: App): string {
  return app === 'muapi' ? 'MuAPI' : app === 'wavespeed' ? 'WaveSpeed' : 'Replicate'
}
