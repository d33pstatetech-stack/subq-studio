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
 *
 * Verified pairs come from the central verification list installed with
 * `setCentralVerified`; everything else is a heuristic. (There used to be a
 * fourth `confirmed` argument for a baked per-provider list that was always
 * empty — evidence is derived from real runs, never from a hard-coded list.)
 */
export function tierFor(model: any, lora: any, app: App): Tier {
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
  // 2. heuristics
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

/** The adapter reference to write into the model's LoRA parameter for a provider. */
export function insertFormat(app: App, entry: any): { format: string; value: string; note: string } | null {
  const explicit = String(entry?.formats?.[app] || entry?.[`file_url_${app}`] || '').trim()
  if (explicit) return { format: 'provider', value: explicit, note: `Saved reference for ${appLabel(app)}.` }
  const fileUrl = String(entry?.file_url || entry?.resolved_url || '').trim()
  if (!fileUrl) return null
  return { format: 'file-url', value: fileUrl, note: 'Direct weight file. Check that this model supports the LoRA’s base model.' }
}

export function appLabel(app: App): string {
  return app === 'muapi' ? 'MuAPI' : app === 'wavespeed' ? 'WaveSpeed' : 'Replicate'
}
