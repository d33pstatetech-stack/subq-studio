/**
 * Parameter classification shared by the form widgets, the pipeline queue and
 * the LoRA picker. One rule per concept, imported everywhere it is needed.
 */
import type { ParamSchema, ParamSpec } from './types'
import { mediaKind } from './format'

export type ParamType = 'image' | 'image_array' | 'select' | 'range' | 'number' | 'boolean' | 'string'

/** The one media classifier lives in format.ts; this is its historical name. */
export const mediaKindOf = mediaKind
export type { MediaKind } from './format'

/* ───────────────────────── media inputs ───────────────────────── */

const MEDIA_NAME = /image|mask|video|audio|media|file/
/**
 * Names that merely mention media but never carry one: a size, a count, a
 * strength, a prompt, a mode… The Worker applies the same idea in
 * `mediaInputParams` (src/lib/params.js); this list is a superset, so the
 * client can never hand a URL to `image_size` or `image_strength`.
 */
const NOT_MEDIA_SUFFIX = /(size|sizes|count|seed|flag|scale|strength|steps|duration|fps|width|height|ratio|prompt|text|style|model|models|format|type|mode|quality|version|multiplier|percent|threshold|index|order|color|colors|background|negative|scheduler|provider|token|key|enable|disable|upscaler|enhancer|interpolation|denoise|guidance|cfg)$/

/** True when this parameter accepts an asset URI (image, video, audio or file). */
export function isMediaParam(name: string, spec: ParamSpec = {} as ParamSpec): boolean {
  const n = String(name || '').toLowerCase()
  const t = String(spec?.type || '').toLowerCase()
  if (t === 'boolean' || t === 'number' || t === 'integer') return false
  if (!MEDIA_NAME.test(n)) return false
  // URI-ish: an explicit uri format, an array of them, or a plain string.
  const uriish = spec?.format === 'uri' || t === 'array' || t === 'string' || !t
  if (!uriish) return false
  return !NOT_MEDIA_SUFFIX.test(n)
}

export function mediaParamKind(name: string): 'image' | 'video' | 'audio' | 'file' {
  const n = String(name || '').toLowerCase()
  return /video/.test(n) ? 'video' : /audio/.test(n) ? 'audio' : /image|mask/.test(n) ? 'image' : 'file'
}

export interface MediaInputParam {
  name: string
  kind: 'image' | 'video' | 'audio' | 'file'
  multiple: boolean
  required: boolean
  spec: ParamSpec
}

/**
 * Every media input a schema declares. Mirrors the Worker's
 * `mediaInputParams` so the client and the server agree on which parameter a
 * pipeline stage may fill with the previous stage's output.
 */
export function mediaInputParams(params: Record<string, ParamSpec> | null | undefined): MediaInputParam[] {
  const out: MediaInputParam[] = []
  for (const [name, spec] of Object.entries(params || {})) {
    if (!spec || typeof spec !== 'object') continue
    if (!isMediaParam(name, spec)) continue
    out.push({
      name,
      kind: mediaParamKind(name),
      multiple: String(spec.type || '').toLowerCase() === 'array',
      required: !!spec.required,
      spec,
    })
  }
  return out
}

/**
 * The parameter that best matches the source asset's kind. Returns null when
 * the model accepts no media input at all — or none that can take this kind.
 */
export function findInputParam(schema: ParamSchema | null | undefined, sourceUrl: string): MediaInputParam | null {
  const kind = mediaKind(sourceUrl)
  let best: { p: MediaInputParam; score: number } | null = null
  for (const p of mediaInputParams(schema?.params || {})) {
    if (kind !== 'file' && p.kind !== 'file' && p.kind !== kind) continue
    let score = 0
    if (p.kind === kind) score += 10
    else if (p.kind === 'file') score += 1 // a generic media input takes anything
    if (/^(image_url|image|input_image|images_list|image_list|mask_url|video_url|audio_url|source_image|input_media|file_url)$/.test(p.name.toLowerCase())) score += 3
    if (p.required) score += 1
    if (!best || score > best.score) best = { p, score }
  }
  return best && best.score > 0 ? best.p : null
}

/** Name-only form of {@link findInputParam}. */
export function pickInputParam(schema: ParamSchema | null | undefined, sourceUrl: string): string | null {
  return findInputParam(schema, sourceUrl)?.name ?? null
}

/* ───────────────────────── widget types ───────────────────────── */

export function getParamType(name: string, spec: ParamSpec = {} as ParamSpec): ParamType {
  if (isMediaParam(name, spec)) return String(spec?.type || '').toLowerCase() === 'array' ? 'image_array' : 'image'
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

/* ───────────────────────── LoRA parameters ───────────────────────── */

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

export interface LoraEntry { path: string; scale: number }

function fixLoraPath(u: unknown): string {
  let s = String(u ?? '').trim()
  // huggingface.co/owner/... without a scheme is rejected upstream.
  if (/^huggingface\.co\//i.test(s)) s = 'https://' + s
  return s
}

/** Mirrors the Worker's `normalizeLoraItems`: any shape in, `[{path, scale}]` out. */
export function normalizeLoraEntries(v: unknown): LoraEntry[] {
  const asArray = (x: unknown): unknown[] => {
    if (Array.isArray(x)) return x
    if (typeof x === 'string') {
      const t = x.trim()
      if (/^[[{]/.test(t)) {
        try {
          const j = JSON.parse(t)
          if (Array.isArray(j)) return j
          if (j && typeof j === 'object') return [j]
        } catch { /* plain text */ }
      }
      return t.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)
    }
    if (x == null || x === '') return []
    return [x]
  }
  return asArray(v)
    .map((el): LoraEntry => {
      if (el && typeof el === 'object') {
        const o = el as Record<string, unknown>
        return { path: fixLoraPath(o.path ?? o.url ?? ''), scale: typeof o.scale === 'number' ? o.scale : 1 }
      }
      return { path: fixLoraPath(el), scale: 1 }
    })
    .filter((o) => o.path)
}

export interface LoraParamTarget { name: string; spec: ParamSpec; multiple: boolean }

/** The parameter a LoRA must be written into, or null when the model has none. */
export function loraParamOf(schema: ParamSchema | null | undefined): LoraParamTarget | null {
  const candidates = Object.entries(schema?.params || {}).filter(([n, s]) => isLoraParam(n, s))
  if (!candidates.length) return null
  const rank = ([n, s]: [string, ParamSpec]) =>
    (String(s?.type || '').toLowerCase() === 'array' ? 0 : /^(lora_list|loras|extra_lora)$/i.test(n) ? 1 : 2)
  candidates.sort((a, b) => rank(a) - rank(b))
  const [name, spec] = candidates[0]
  return { name, spec, multiple: String(spec.type || '').toLowerCase() === 'array' }
}

/** Append (or replace, for single-value params) one normalised LoRA entry. */
export function withLoraEntry(current: unknown, path: string, scale = 1, multiple = true): unknown {
  const p = fixLoraPath(path)
  if (!p) return current
  const s = Number.isFinite(Number(scale)) ? Number(scale) : 1
  if (!multiple) return p
  const list = normalizeLoraEntries(current)
  if (list.some((e) => e.path === p)) return list.map((e) => ({ ...e }))
  return [...list, { path: p, scale: s }]
}

/** Remove one entry; an empty list becomes '' so the Worker drops the key. */
export function withoutLoraEntry(current: unknown, path: string, multiple = true): unknown {
  const p = fixLoraPath(path)
  if (!multiple) return String(current ?? '').trim() === p ? '' : current
  const list = normalizeLoraEntries(current).filter((e) => e.path !== p)
  return list.length ? list : ''
}
