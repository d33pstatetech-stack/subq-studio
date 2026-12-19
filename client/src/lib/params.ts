/**
 * Parameter classification shared by the form widgets, the pipeline queue and
 * the LoRA picker. One rule per concept, imported everywhere it is needed.
 */
import type { ParamSchema, ParamSpec } from './types'

export type ParamType = 'image' | 'image_array' | 'select' | 'range' | 'number' | 'boolean' | 'string'

export function getParamType(name: string, spec: ParamSpec = {} as ParamSpec): ParamType {
  if (name === 'image_url' || (name.includes('image') && spec.format === 'uri')) return 'image'
  if (name === 'images_list' || (name.includes('image') && spec.type === 'array')) return 'image_array'
  if (name === 'last_image' || name === 'image' || name === 'mask') return 'image'
  if (/(_image|_images|_mask)$/.test(name) && !/(size|data|seed|count|search|autofix)$/.test(name) && spec.type !== 'boolean' && spec.type !== 'number') {
    return spec.type === 'array' ? 'image_array' : 'image'
  }
  if (spec.options && spec.options.length > 0) return 'select'
  if (spec.type === 'number' && spec.min !== undefined && spec.max !== undefined) return 'range'
  if (isScaleParam(name, spec)) return 'range'
  if (spec.type === 'number') return 'number'
  if (spec.type === 'boolean') return 'boolean'
  return 'string'
}

export function isScaleParam(name: string, spec: ParamSpec = {} as ParamSpec): boolean {
  const t = String(spec?.type || '').toLowerCase()
  if (t !== 'number' && t !== 'integer') return false
  const n = String(name || '').toLowerCase()
  return /lora|adapter/.test(n) && /scale|strength/.test(n)
}

export function sliderBounds(name: string, spec: ParamSpec) {
  const lo = spec.min
  const hi = spec.max
  if (lo !== undefined && hi !== undefined && Number(hi) > Number(lo)) return { min: Number(lo), max: Number(hi), step: rangeStep(spec) }
  if (isScaleParam(name, spec)) return { min: 0, max: 2, step: 0.05 }
  return null
}

export function rangeStep(spec: ParamSpec): number {
  if (spec.step !== undefined && spec.step !== null) return Number(spec.step)
  const t = String(spec?.type || '').toLowerCase()
  if (t === 'integer') return 1
  const lo = Number(spec.min), hi = Number(spec.max)
  if (!(hi > lo) || !isFinite(hi - lo)) return 1
  const raw = (hi - lo) / 100
  const mag = 10 ** Math.floor(Math.log10(raw))
  const norm = raw / mag
  return (norm >= 5 ? 5 : norm >= 2 ? 2 : 1) * mag
}

/** True for an adapter INPUT (weights path), not an adapter STRENGTH. */
export function isLoraParam(name: string, spec: ParamSpec = {} as ParamSpec): boolean {
  const n = String(name || '').toLowerCase()
  const t = String(spec?.type || '').toLowerCase()
  if (t === 'number' || t === 'integer' || t === 'boolean') return false
  if (n === 'extra_lora' || n === 'extra_lora_weights' || /(^|_)replicate_weights$/.test(n)) return true
  if (/lora_weights|_lora_url$/.test(n)) return true
  if (/scale|strength|weight|multiplier/.test(n)) return false
  if (/lora|loras|adapter/.test(n)) return true
  if (t === 'array') {
    const items = JSON.stringify(spec?.items ?? {})
    if (/\$ref/i.test(items) && /lora/i.test(items)) return true
  }
  return false
}

export function mediaKindOf(url: string): 'image' | 'video' | 'audio' | 'file' {
  const u = String(url || '').split('?')[0].toLowerCase()
  if (/\.(mp4|webm|mov|m4v)$/.test(u) || u.includes('video')) return 'video'
  if (/\.(mp3|wav|ogg|m4a|flac)$/.test(u) || u.includes('audio')) return 'audio'
  if (/\.(png|jpe?g|webp|gif|avif|svg|bmp)$/.test(u) || u.startsWith('data:image')) return 'image'
  return 'file'
}

/**
 * The parameter a pipeline stage should receive the previous stage's output
 * in: the media input that best matches the source asset's kind. Returns null
 * when the model accepts no media input at all.
 */
export function pickInputParam(schema: ParamSchema, sourceUrl: string): string | null {
  const kind = mediaKindOf(sourceUrl)
  let best: { name: string; score: number } | null = null
  for (const [name, spec] of Object.entries(schema.params || {})) {
    const t = getParamType(name, spec)
    const n = name.toLowerCase()
    const nameKind = /video/.test(n) ? 'video' : /audio/.test(n) ? 'audio' : /image|mask/.test(n) ? 'image' : null
    let score = 0
    if (nameKind === kind) score += 10
    if (t === 'image' && kind === 'image') score += 5
    if (t === 'image_array' && kind === 'image') score += 3
    if (/^(image_url|image|input_image|images_list|image_list|mask_url|video_url|audio_url)$/.test(n)) score += 3
    if (spec.required) score += 1
    if (!best || score > best.score) best = { name, score }
  }
  return best && best.score > 0 ? best.name : null
}

/* ── LoRA attachment ──
   A LoRA must land in the model's adapter parameter (lora_list, extra_lora,
   lora_weights…), never in the prompt text: providers ignore a HuggingFace
   URL inside a prompt, so appending it there silently does nothing. */

/** The model's adapter-weights parameter, or null when it has none. */
export function loraParamOf(schema: ParamSchema): string | null {
  for (const [name, spec] of Object.entries(schema.params || {})) {
    if (isLoraParam(name, spec)) return name
  }
  return null
}

/**
 * Set or append a LoRA value in the params object. Array-shaped parameters
 * (muapi's lora_list, images_list-style) accumulate; single-value parameters
 * are replaced, matching how the form edits them. The server's
 * normalizeLoraItems coerces whatever shape ends up here.
 */
export function applyLoraValue(params: Record<string, unknown>, name: string, value: string, { append = true } = {}): Record<string, unknown> {
  const cur = params[name]
  if (append && Array.isArray(cur)) {
    // Append as the string; the server's normalizeLoraItems accepts strings,
    // objects and arrays alike.
    return { ...params, [name]: [...cur, value] }
  }
  if (append && typeof cur === 'string' && cur.trim()) {
    return { ...params, [name]: `${cur}\n${value}` }
  }
  return { ...params, [name]: value }
}
