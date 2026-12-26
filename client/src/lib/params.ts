/**
 * Parameter classification shared by the form widgets, the pipeline queue and
 * the LoRA picker. One rule per concept, imported everywhere it is needed.
 */
import type { ParamOption, ParamSchema, ParamSpec } from './types'
import { mediaKind, stableStringify } from './format'

export type ParamType = 'image' | 'image_array' | 'select' | 'select_array' | 'range' | 'number' | 'boolean' | 'json' | 'string'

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
  if (t === 'boolean' || t === 'number' || t === 'integer' || spec.options?.length) return false
  if (t === 'array' && spec.items?.type && spec.items.type !== 'string') return false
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
  if (spec.options?.length) return 'select'
  if (spec.type === 'array' && spec.items?.options?.length) return 'select_array'
  if (isMediaParam(name, spec)) return spec.type === 'array' ? 'image_array' : 'image'
  if (['number', 'integer'].includes(spec.type)) {
    if (spec.min !== undefined && spec.max !== undefined) return 'range'
    return 'number'
  }
  if (spec.type === 'boolean') return 'boolean'
  if (spec.type === 'object' || spec.type === 'array') return 'json'
  const branches = spec.anyOf?.length ? spec.anyOf : spec.oneOf?.length ? spec.oneOf : null
  if (branches) {
    // A union that can hold a list or an object has to be edited as JSON;
    // one that is only scalars is a plain field.
    const types = branches.map((b) => String(b?.type || '').toLowerCase())
    if (types.some((t) => t === 'array' || t === 'object' || t === 'any' || !t)) return 'json'
    if (types.every((t) => t === 'number' || t === 'integer')) return 'number'
  }
  return 'string'
}

/** A UI-only nudge when the provider accepts unrestricted decimal values. */
export function numericInputStep(spec: ParamSpec): number {
  return spec.multipleOf ?? spec.step ?? (spec.type === 'integer' || spec.integer ? 1 : 0.01)
}

/** A slider is only useful for a small, discrete set of legal stops. */
export function sliderBounds(spec: ParamSpec) {
  const { min, max } = spec
  const integer = spec.type === 'integer' || spec.integer
  const step = spec.multipleOf ?? spec.step ?? (integer ? 1 : undefined)
  if (min == null || max == null || !Number.isFinite(max - min) || max <= min || !step || step < 0 || (max - min) / step > 100) return null
  if (spec.exclusiveMinimum === true || typeof spec.exclusiveMinimum === 'number' || spec.exclusiveMaximum === true || typeof spec.exclusiveMaximum === 'number') return null
  if (spec.multipleOf != null && Math.abs(min / spec.multipleOf - Math.round(min / spec.multipleOf)) > 1e-8) return null
  if (integer && (!Number.isInteger(min) || !Number.isInteger(step))) return null
  return { min, max, step }
}

/* ───────────────────────── submission constraints ───────────────────────── */

/** Match old persisted string-valued selections without confusing typed choices. */
export function optionIndex(options: ParamOption[], value: unknown): number {
  const exact = options.findIndex((option) => Object.is(option, value))
  if (exact !== -1 || typeof value !== 'string' || value === '') return exact
  return options.findIndex((option) => option !== null && String(option) === value)
}

function parsedValue(value: unknown, spec: Partial<ParamSpec>): unknown {
  const unionKey = spec.anyOf?.length ? 'anyOf' : spec.oneOf?.length ? 'oneOf' : null
  if (unionKey) {
    const branches = spec[unionKey]!
    // Keep a value that already fits a branch; otherwise use the first branch
    // it can be read as. Mirrors the Worker's coerceValue.
    for (const branch of branches) if (valueError(value, branch) === null) return value
    for (const branch of branches) {
      const candidate = parsedValue(value, branch)
      if (valueError(candidate, branch) === null) return candidate
    }
    return value
  }
  if (spec.options?.length) {
    const index = optionIndex(spec.options, value)
    if (index >= 0) return spec.options[index]
  }
  if (spec.type === 'boolean') {
    if (value === 'true' || value === '1' || value === 1) return true
    if (value === 'false' || value === '0' || value === 0) return false
  }
  if (typeof value === 'string' && value.trim()) {
    if (spec.type === 'number' || spec.type === 'integer') return Number(value)
    if (spec.type === 'array' || spec.type === 'object') {
      try { value = JSON.parse(value) } catch { /* Validate the unparsed draft. */ }
    }
  }
  if (spec.type === 'array' && Array.isArray(value) && spec.items) {
    const items = spec.items
    return value.map((item) => parsedValue(item, items))
  }
  if (spec.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, property]) => {
      const shape = spec.properties?.[key] ?? spec.additionalProperties
      return [key, typeof shape === 'object' ? parsedValue(property, shape) : property]
    }))
  }
  return value
}

function absent(value: unknown, spec: Partial<ParamSpec>): boolean {
  return value === undefined || (value === null && !spec.nullable && !spec.options?.includes(null)) ||
    (value === '' && !spec.options?.includes(''))
}

function uriError(value: string, media: boolean) {
  try {
    const { protocol, hostname, pathname } = new URL(value)
    if (!media) return null
    if (protocol === 'r2:' && (hostname || pathname)) return null
    if (/^https?:\/\//i.test(value) && (protocol === 'https:' || protocol === 'http:') && hostname) return null
    if (protocol === 'data:' && pathname.includes(',')) return null
  } catch { /* Fall through to the actionable error. */ }
  return media ? 'Use an HTTP(S) URL, upload a file, or pick one from storage.' : 'Enter a valid URL.'
}

function valueError(value: unknown, spec: Partial<ParamSpec>, media = false): string | null {
  if (absent(value, spec)) return spec.required ? 'This parameter is required.' : null
  // Union branches the catalog kept (anyOf / oneOf): the value must fit them
  // exactly, the same way the Worker re-checks it before submitting.
  const unionKey = spec.anyOf?.length ? 'anyOf' : spec.oneOf?.length ? 'oneOf' : null
  if (unionKey) {
    const branchErrors = spec[unionKey]!.map((branch) => valueError(value, branch, media))
    const passCount = branchErrors.filter((error) => error === null).length
    if (unionKey === 'anyOf' && passCount === 0) {
      return branchErrors[0] || 'Value does not match any allowed schema.'
    }
    if (unionKey === 'oneOf' && passCount !== 1) {
      return passCount === 0
        ? (branchErrors[0] || 'Value does not match any allowed schema.')
        : 'Value matches multiple mutually exclusive schemas.'
    }
  }
  if (spec.options?.length && optionIndex(spec.options, value) === -1) return 'Choose one of the available options.'
  if (value === null && (spec.nullable || spec.options?.includes(null))) return null
  const typed = parsedValue(value, spec)
  if (spec.type === 'number' || spec.type === 'integer') {
    if (typeof typed !== 'number' || !Number.isFinite(typed)) return 'Enter a number.'
    if ((spec.type === 'integer' || spec.integer) && !Number.isInteger(typed)) return 'Enter a whole number.'
    const min = typeof spec.exclusiveMinimum === 'number' ? spec.exclusiveMinimum : spec.min
    const max = typeof spec.exclusiveMaximum === 'number' ? spec.exclusiveMaximum : spec.max
    const strictMin = !!spec.exclusiveMinimum || spec.exclusiveMinimum === 0
    const strictMax = !!spec.exclusiveMaximum || spec.exclusiveMaximum === 0
    if (min !== undefined && (typed < min || (strictMin && typed === min))) return `Enter a number ${strictMin ? 'greater than' : 'at least'} ${min}.`
    if (max !== undefined && (typed > max || (strictMax && typed === max))) return `Enter a number ${strictMax ? 'less than' : 'at most'} ${max}.`
    const unit = spec.multipleOf ?? spec.step
    if (unit && unit > 0) {
      const ratio = (typed - (spec.multipleOf == null ? spec.min ?? 0 : 0)) / unit
      if (Math.abs(ratio - Math.round(ratio)) > 1e-8) return spec.multipleOf != null
        ? `Enter a multiple of ${unit}.` : `Use increments of ${unit}${spec.min != null ? ` from ${spec.min}` : ''}.`
    }
  }
  if (spec.type === 'boolean' && typeof typed !== 'boolean') return 'Choose on or off.'
  if (spec.type === 'array') {
    if (!Array.isArray(typed)) return 'Enter a JSON list, such as ["value"].'
    const min = spec.minItems ?? (spec.required ? 1 : 0)
    if (typed.length < min) return `Add at least ${min} ${min === 1 ? 'entry' : 'entries'}.`
    if (spec.maxItems != null && typed.length > spec.maxItems) return `Use at most ${spec.maxItems} entries.`
    if (spec.uniqueItems && new Set(typed.map(stableStringify)).size < typed.length) return 'Remove duplicate entries.'
    if (spec.items || media) {
      for (const [i, item] of typed.entries()) {
        const error = valueError(item, { ...(media ? { type: 'string' } : {}), ...spec.items, required: true }, media)
        if (error) return `Entry ${i + 1}: ${error}`
      }
    }
  }
  if (spec.type === 'object') {
    if (typed === null || typeof typed !== 'object' || Array.isArray(typed)) return 'Enter a JSON object, such as {"key": "value"}.'
    const object = typed as Record<string, unknown>
    for (const [key, property] of Object.entries(spec.properties ?? {})) {
      const error = valueError(Object.hasOwn(object, key) ? object[key] : undefined, property)
      if (error) return `${key}: ${error}`
    }
    for (const [key, property] of Object.entries(object)) {
      if (Object.hasOwn(spec.properties ?? {}, key)) continue
      if (spec.additionalProperties === false) return `Remove the unsupported property ${key}.`
      if (typeof spec.additionalProperties === 'object') {
        const error = valueError(property, spec.additionalProperties)
        if (error) return `${key}: ${error}`
      }
    }
  }
  if (spec.type === 'string' || media && spec.type !== 'array') {
    if (typeof typed !== 'string') return 'Enter text.'
    if (spec.required && !typed.trim() && !spec.options?.includes('')) return 'This parameter is required.'
    const length = [...typed].length
    if (spec.minLength != null && length < spec.minLength) return `Enter at least ${spec.minLength} characters.`
    if (spec.maxLength != null && length > spec.maxLength) return `Enter at most ${spec.maxLength} characters.`
    if (spec.pattern) {
      try { if (!new RegExp(spec.pattern, 'u').test(typed)) return `Match the required pattern: ${spec.pattern}` } catch { /* Invalid provider pattern. */ }
    }
    if (media || spec.format === 'uri' || spec.format === 'url') return uriError(typed, media)
  }
  return null
}

export function parameterErrors(schema: ParamSchema | null | undefined, params: Record<string, unknown>): Record<string, string> {
  const errors: [string, string][] = []
  for (const [name, spec] of Object.entries(schema?.params ?? {})) {
    const value = Object.hasOwn(params, name) ? params[name] : spec.default
    const error = valueError(value, spec, isMediaParam(name, spec) && !isLoraParam(name, spec) && !spec.options?.length)
    if (error) errors.push([name, error])
  }
  return Object.fromEntries(errors)
}

/** Convert validated drafts to wire types; leave optional omissions out. */
export function submissionParams(schema: ParamSchema | null | undefined, params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).flatMap(([name, value]) => {
    const spec = schema?.params[name]
    if (!spec) return [[name, value]]
    if (absent(value, spec)) return []
    return [[name, parsedValue(value, spec)]]
  }))
}

/* ───────────────────────── LoRA parameters ───────────────────────── */

/** True for an adapter INPUT (weights path), not an adapter STRENGTH. */
export function isLoraParam(name: string, spec: ParamSpec = {} as ParamSpec): boolean {
  const n = String(name || '').toLowerCase()
  const t = String(spec?.type || '').toLowerCase()
  if (t === 'number' || t === 'integer' || t === 'boolean' || spec.options?.length) return false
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
export function withLoraEntry(current: unknown, path: string, scale = 1, multiple = true, pathsOnly = false): unknown {
  const p = fixLoraPath(path)
  if (!p) return current
  const s = Number.isFinite(Number(scale)) ? Number(scale) : 1
  if (!multiple) return p
  const list = normalizeLoraEntries(current)
  if (!list.some((e) => e.path === p)) list.push({ path: p, scale: s })
  return pathsOnly ? list.map((item) => item.path) : list
}

/** Remove one entry; an empty list becomes '' so the Worker drops the key. */
export function withoutLoraEntry(current: unknown, path: string, multiple = true, pathsOnly = false): unknown {
  const p = fixLoraPath(path)
  if (!multiple) return String(current ?? '').trim() === p ? '' : current
  const list = normalizeLoraEntries(current).filter((e) => e.path !== p)
  return list.length ? (pathsOnly ? list.map((item) => item.path) : list) : ''
}
