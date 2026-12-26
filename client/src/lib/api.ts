/**
 * The client's whole backend surface. One module, one base path.
 * Every function throws a readable Error on failure.
 */
import type {
  Balance, Enhancement, LlmConfig, Lora, Model, ModelDetail, Overview, ParamSchema,
  Prediction, ProviderId, ProviderInfo, ResolveResult, Run, RunStats, StorageListing, SubmitResult,
} from './types'
import { parseJson, storageKeyFromUrl } from './format'

/** A non-2xx answer. `status` lets callers tell a rate limit from a failure. */
export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) },
  })
  const text = await res.text()
  let data: any = {}
  try { data = text ? JSON.parse(text) : {} } catch { data = { _raw: text } }
  if (!res.ok) {
    const msg = errText(data.message) || errText(data.error) || errText(data.detail) || `Request failed (${res.status})`
    throw new ApiError(msg, res.status)
  }
  return data as T
}

/** Copy text, reporting whether the clipboard accepted it (it can be denied). */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard?.writeText) return false
    await navigator.clipboard.writeText(text)
    return true
  } catch { return false }
}

export function errText(v: any): string {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map((x) => errText(x)).filter(Boolean).join('; ')
  if (typeof v === 'object') return errText(v.message ?? v.error ?? v.detail ?? v.msg)
  return String(v)
}

const get = <T>(p: string) => call<T>(p)
const post = <T>(p: string, body?: unknown) => call<T>(p, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })
const put = <T>(p: string, body: unknown) => call<T>(p, { method: 'PUT', body: JSON.stringify(body) })
const patch = <T>(p: string, body: unknown) => call<T>(p, { method: 'PATCH', body: JSON.stringify(body) })
const del = <T>(p: string) => call<T>(p, { method: 'DELETE' })

/* ── catalog ── */
export const fetchProviders = () => get<{ providers: ProviderInfo[] }>('/api/providers')
export const fetchModels = (q: Record<string, string> = {}) =>
  get<{ models: Model[]; total: number }>('/api/models?' + new URLSearchParams(q))
export const fetchModel = (provider: ProviderId, id: string) =>
  get<ModelDetail>(`/api/models/${provider}/${encodeURIComponent(id)}`)
export const fetchCategories = (filters: { provider?: string; group?: string } = {}) => {
  const query = new URLSearchParams()
  if (filters.provider) query.set('provider', filters.provider)
  if (filters.group) query.set('group', filters.group)
  return get<{ categories: { v: string; c: number }[] }>(`/api/categories?${query}`)
}
export const syncCatalog = (provider?: ProviderId) => post<any>('/api/sync', provider ? { provider } : {})

/* ── generation ── */

/**
 * Storage references are kept as `r2://<key>` in the form and resolved to a
 * fresh provider URL at submit time, so a presigned link can never expire
 * between picking a file and generating.
 */
const R2_REF = /^r2:\/\/(.+)$/i

export const r2Ref = (key: string) => `r2://${key}`
// A plain boolean, not a type predicate: narrowing `string` by `v is string`
// leaves `never` in the else branch and breaks downstream `.length` access.
export function isR2Ref(v: unknown): boolean {
  return typeof v === 'string' && R2_REF.test(v.trim())
}
export function r2RefKey(v: string): string {
  const raw = v.trim().replace(R2_REF, '$1')
  try { return decodeURIComponent(raw) } catch { return raw }
}

async function resolveValue(v: unknown, provider: ProviderId): Promise<unknown> {
  if (typeof v === 'string') {
    const key = storageKeyFromUrl(v) ?? (isR2Ref(v) ? r2RefKey(v) : null)
    if (!key) return v
    const { url } = await storageResolve(key, provider)
    return url
  }
  if (Array.isArray(v)) return Promise.all(v.map((x) => resolveValue(x, provider)))
  if (v && typeof v === 'object') {
    return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([key, value]) => [key, await resolveValue(value, provider)])))
  }
  return v
}

/** Replace every `r2://<key>` in a params object with a URL the provider can fetch. */
export async function resolveMediaParams(params: Record<string, unknown>, provider: ProviderId): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(params || {})) out[k] = await resolveValue(v, provider)
  return out
}

export async function generate(body: { provider: ProviderId; modelId: string; params: Record<string, unknown>; prompt?: string; enhancementId?: number | null }) {
  const params = await resolveMediaParams(body.params || {}, body.provider)
  return post<SubmitResult>('/api/generate', { ...body, params })
}

export const pollPrediction = (provider: ProviderId, id: string) =>
  get<Prediction>(`/api/predictions/${provider}/${encodeURIComponent(id)}`)
export const cancelPrediction = (provider: ProviderId, id: string) =>
  post<any>(`/api/predictions/${provider}/${encodeURIComponent(id)}/cancel`)
export const saveOutputs = (provider: ProviderId, urls: string[], model: string, jobId: string) =>
  post<{ saved: { key: string; size: number; contentType: string; index: number }[]; errors: { url: string; error: string }[] }>('/api/outputs/save', { provider, urls, model, jobId })
export const estimate = (provider: ProviderId, modelId: string, params: Record<string, unknown>) =>
  post<{ estimatedCost?: number; currency?: string; source?: string }>('/api/estimate', { provider, modelId, params })

/* ── history ── */
export const fetchRuns = (q: Record<string, string> = {}) =>
  get<{ runs: Run[]; total: number }>('/api/history/runs?' + new URLSearchParams(q))
export const deleteRun = (id: number) => del<{ ok: boolean; r2Deleted: number; r2Errors: string[] }>(`/api/history/runs/${id}`)
export const rateRun = (id: number, rating: number | null) => post<{ ok: boolean }>('/api/history/rate', { id, rating })
/** Rate a run the client only knows by its provider job id (a fresh generation). */
export const rateRunByJob = (provider: ProviderId, externalJobId: string, rating: number | null) =>
  post<{ ok: boolean }>('/api/history/rate', { provider, external_job_id: externalJobId, rating })
export const noteRun = (id: number, notes: string) => patch<{ ok: boolean }>(`/api/history/runs/${id}`, { notes })
export const fetchEnhancements = (q: Record<string, string> = {}) =>
  get<{ enhancements: Enhancement[]; total: number }>('/api/history/enhancements?' + new URLSearchParams(q))
export const fetchStats = () => get<RunStats>('/api/history/stats')
export const fetchModelStats = (provider?: ProviderId) =>
  get<{ model: string; provider: string; runs: number; avg_rating: number | null }[]>('/api/history/model-stats' + (provider ? `?provider=${provider}` : ''))

/* ── archived assets ── */

/**
 * Provider URLs expire (Replicate deletes outputs about an hour later), an R2
 * key does not: always prefer the archived copy when one exists.
 */
export function assetUrl(o: { r2Keys?: (string | null)[] | null; urls?: string[] | null; index?: number }): { url: string; archived: boolean } | null {
  const i = Math.max(0, o.index ?? 0)
  const key = o.r2Keys?.[i]
  if (key) return { url: storageFileUrl(key), archived: true }
  const url = o.urls?.[i]
  return url ? { url, archived: false } : null
}

/** Every displayable asset of a history row, archived copies first. */
export function runAssets(run: { output_urls_json?: string | null; r2_keys_json?: string | null }): { url: string; archived: boolean }[] {
  const urls = parseJson<string[]>(run.output_urls_json, [])
  const keys = parseJson<string[]>(run.r2_keys_json, [])
  const n = Math.max(urls.length, keys.length)
  const out: { url: string; archived: boolean }[] = []
  for (let i = 0; i < n; i++) {
    const a = assetUrl({ r2Keys: keys, urls, index: i })
    if (a) out.push(a)
  }
  return out
}

/* ── pipeline upscalers ── */
export const fetchUpscalers = (provider?: ProviderId) =>
  get<{ upscalers: import('./types').UpscalerModel[] }>('/api/upscalers' + (provider ? `?provider=${provider}` : ''))

/* ── enhance ── */

const REFUSAL_OPENERS = [
  "i'm sorry", 'i am sorry', 'sorry, but', 'i apologize', 'i apologise',
  'i cannot', 'i can not', "i can't", 'i cant', "i won't", 'i will not',
  "i'm not able to", 'i am not able to', "i'm unable to", 'i am unable to',
  'i must decline', 'i have to decline', 'i must refuse', 'i cannot assist',
  "i can't assist", 'i cannot help', "i can't help", 'i cannot provide',
  "i can't provide", 'i cannot fulfill', "i can't fulfill", 'i cannot comply',
  "i can't comply", 'i do not feel comfortable', "i don't feel comfortable",
  'i must inform you', 'as an ai language model', "i'm an ai", 'i am an ai',
]

/** Client-side mirror of the Worker's refusal guard (src/lib/enhancer.js). */
export function looksLikeRefusal(text: string): boolean {
  const norm = String(text || '').trim().toLowerCase().replace(/[\u2018\u2019]/g, "'")
  if (!norm) return false
  const head = norm.slice(0, 60).replace(/^[\s"'`*_>(\[-]+/, '')
  const opener = REFUSAL_OPENERS.find((p) => head.includes(p))
  if (!opener) return false
  // A refusal quoted inside the answer ("the prompt says 'I cannot…'") is fine.
  return !/["'\u201c\u201d]/.test(norm.slice(0, norm.indexOf(opener)))
}

function rejectMessage(reason: string): string {
  if (reason === 'refusal') return 'The enhancer refused to rewrite this prompt. Nothing was saved.'
  if (reason === 'too_short') return 'The enhancer returned something too short to be a prompt. Nothing was saved.'
  if (reason === 'empty') return 'The enhancer returned an empty response.'
  return `The enhancer rejected its own answer (${reason}). Nothing was saved.`
}

/** The enhancer answered with something that is not a prompt. */
export class EnhanceRejectedError extends Error {
  reason: string
  constructor(reason: string) {
    super(rejectMessage(reason))
    this.name = 'EnhanceRejectedError'
    this.reason = reason
  }
}

export async function streamEnhance(
  body: { rawPrompt: string; provider?: ProviderId; modelId: string; params?: Record<string, unknown>; modality?: string },
  onToken: (text: string) => void,
  signal?: AbortSignal,
): Promise<{ text: string; providerUsed: string; modelUsed: string; historyId: number | null }> {
  const res = await fetch('/api/enhance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const j = await res.json().catch(() => ({}))
    let msg = errText(j.message) || errText(j.error) || `Enhance failed (${res.status})`
    if (Array.isArray(j.providersTried) && j.providersTried.length) msg += ` [tried: ${j.providersTried.join(' | ')}]`
    throw new Error(msg)
  }
  let full = ''
  let providerUsed = res.headers.get('X-Provider-Used') || ''
  let modelUsed = res.headers.get('X-Model-Used') || ''
  let historyId: number | null = null
  let rejected: string | null = null
  let suppressed = false
  const ct = res.headers.get('content-type') || ''
  if (ct.includes('text/event-stream') && res.body) {
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const d = line.slice(5).trim()
        if (d === '[DONE]' || !d) continue
        try {
          const j = JSON.parse(d)
          // The guard fires after the text has already been streamed: drop it.
          if (j.refinement_rejected) {
            rejected = String(j.refinement_rejected)
            full = ''
            onToken('')
            continue
          }
          if (j.history_id != null) { historyId = j.history_id; continue }
          const delta = j.choices?.[0]?.delta?.content || ''
          if (!delta) continue
          full += delta
          // Never paint a refusal as if it were a prompt, not even mid-stream.
          if (!suppressed && looksLikeRefusal(full)) { suppressed = true; onToken(''); continue }
          if (!suppressed) onToken(full)
        } catch { /* partial chunk */ }
      }
    }
  } else {
    const data = await res.json()
    if (data.refinement_rejected) throw new EnhanceRejectedError(String(data.refinement_rejected))
    full = data.enhanced || data.optimized_prompt || ''
    historyId = data.history_id ?? null
    providerUsed = data.providerUsed || providerUsed
    modelUsed = data.modelUsed || modelUsed
  }
  if (rejected) throw new EnhanceRejectedError(rejected)
  if (suppressed || looksLikeRefusal(full)) throw new EnhanceRejectedError('refusal')
  if (!full) throw new Error('Empty LLM response')
  return { text: full, providerUsed, modelUsed, historyId }
}

export const fetchLlmConfig = () => get<{ config: LlmConfig }>('/api/llm-config')
export const saveLlmConfig = (config: LlmConfig) => put<{ ok: boolean; config: LlmConfig }>('/api/llm-config', { config })
export interface LlmTestResult { ok: boolean; error?: string; latency_ms?: number; providerUsed?: string; model?: string; actualModel?: string; content?: string; status?: number }
export const testLlmProvider = (index: number, provider: LlmConfig['providers'][number]) =>
  post<LlmTestResult>('/api/llm-config/test', { index, provider })

/* ── loras ── */
export const resolveLoraUrl = (url: string) => post<ResolveResult>('/api/lora/resolve', { url })
export const fetchLibrary = () => get<{ loras: Lora[] }>('/api/loras/library')
export const fetchVerifications = () => get<{ verifications: { lora_id: string; model_id: string; app: string; job_id?: string; ran_at?: string }[] }>('/api/loras/verifications')
export const fetchEvidence = () => get<any>('/api/loras/evidence')
export const fetchCustomLoras = () => get<{ loras: Lora[] }>('/api/loras/custom')
export const saveCustomLora = (entry: Partial<Lora> & { triggers?: string[] }) => post<{ ok: boolean; lora: Lora; deduplicated: boolean }>('/api/loras/custom', entry)
export const renameCustomLora = (id: number, name: string) => patch<{ ok: boolean; lora: Lora }>(`/api/loras/custom/${id}`, { name })
export const deleteCustomLora = (id: number) => del<{ ok: boolean }>(`/api/loras/custom/${id}`)

/* ── storage ── */
/** The Worker's upload ceiling; a bigger file is refused before any bytes are sent. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024
export const UPLOAD_LIMIT_MESSAGE = 'Files over 100 MB cannot be uploaded through the studio. Compress or split the file first.'
export const storageList = (q: Record<string, string> = {}, signal?: AbortSignal) =>
  call<StorageListing>('/api/storage/list?' + new URLSearchParams(q), { signal })
export const storageUsage = () => get<{ objects: number; bytes: number; freeTierBytes: number; updatedAt: string }>('/api/storage/usage')
export const storageResolve = (key: string, provider: ProviderId) => post<{ url: string; via: string; expiresIn?: number }>('/api/storage/resolve', { key, provider })
export const storageDelete = (key: string) => del<{ ok: boolean }>('/api/storage/object?key=' + encodeURIComponent(key))
export const storageUpload = (key: string, file: Blob) =>
  call<{ ok: boolean; key: string; size: number }>('/api/storage/upload?key=' + encodeURIComponent(key), {
    method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' },
  })
export const storageFileUrl = (key: string) => '/api/storage/file?key=' + encodeURIComponent(key)

/* ── balances / overview ── */
export const fetchBalances = (refresh = false) => get<{ balances: Record<string, Balance> }>('/api/balance' + (refresh ? '?refresh=1' : ''))
export const setManualBalance = (provider: string, value: number | null, note = '') => put<{ ok: boolean }>(`/api/balance/${provider}`, { value, note })
export const fetchOverview = () => get<Overview>('/api/overview')
export const fetchHealth = () => get<any>('/api/health')

/* ── schema helper: the model's stored parameter schema ── */
export function schemaOf(detail: ModelDetail | null): ParamSchema {
  return detail?.paramSchema || { params: {}, defaults: {} }
}
