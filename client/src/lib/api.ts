/**
 * The client's whole backend surface. One module, one base path.
 * Every function throws a readable Error on failure.
 */
import type {
  Balance, Enhancement, LlmConfig, Lora, Model, ModelDetail, Overview, ParamSchema,
  Prediction, ProviderId, ProviderInfo, ResolveResult, Run, RunStats, StorageListing, SubmitResult,
} from './types'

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
    throw new Error(msg)
  }
  return data as T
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
export const syncCatalog = (provider?: ProviderId) => post<any>('/api/sync', provider ? { provider } : {})

/* ── generation ── */
export const generate = (body: { provider: ProviderId; modelId: string; params: Record<string, unknown>; prompt?: string; enhancementId?: number | null }) =>
  post<SubmitResult>('/api/generate', body)
export const pollPrediction = (provider: ProviderId, id: string) =>
  get<Prediction>(`/api/predictions/${provider}/${encodeURIComponent(id)}`)
export const cancelPrediction = (provider: ProviderId, id: string) =>
  post<any>(`/api/predictions/${provider}/${encodeURIComponent(id)}/cancel`)
export const saveOutputs = (provider: ProviderId, urls: string[], model: string, jobId: string) =>
  post<{ saved: { key: string; size: number; contentType: string }[]; errors: { url: string; error: string }[] }>('/api/outputs/save', { provider, urls, model, jobId })
export const estimate = (provider: ProviderId, modelId: string, params: Record<string, unknown>) =>
  post<{ estimatedCost?: number; currency?: string; source?: string }>('/api/estimate', { provider, modelId, params })

/* ── history ── */
export const fetchRuns = (q: Record<string, string> = {}) =>
  get<{ runs: Run[]; total: number }>('/api/history/runs?' + new URLSearchParams(q))
export const deleteRun = (id: number) => del<{ ok: boolean; r2Deleted: number; r2Errors: string[] }>(`/api/history/runs/${id}`)
export const rateRun = (id: number, rating: number | null) => post<{ ok: boolean }>('/api/history/rate', { id, rating })
export const rateRunByJob = (provider: string, externalJobId: string, rating: number | null) =>
  post<{ ok: boolean }>('/api/history/rate', { provider, external_job_id: externalJobId, rating })
export const noteRun = (id: number, notes: string) => patch<{ ok: boolean }>(`/api/history/runs/${id}`, { notes })
export const fetchEnhancements = (q: Record<string, string> = {}) =>
  get<{ enhancements: Enhancement[]; total: number }>('/api/history/enhancements?' + new URLSearchParams(q))
export const fetchStats = () => get<RunStats>('/api/history/stats')
export const fetchModelStats = (provider?: ProviderId) =>
  get<{ model: string; provider: string; runs: number; avg_rating: number | null }[]>('/api/history/model-stats' + (provider ? `?provider=${provider}` : ''))

/* ── pipeline upscalers ── */
export const fetchUpscalers = (provider?: ProviderId) =>
  get<{ upscalers: import('./types').UpscalerModel[] }>('/api/upscalers' + (provider ? `?provider=${provider}` : ''))

/* ── enhance ── */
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
          if (j.history_id) { historyId = j.history_id; continue }
          const delta = j.choices?.[0]?.delta?.content || ''
          if (delta) { full += delta; onToken(full) }
        } catch { /* partial chunk */ }
      }
    }
  } else {
    const data = await res.json()
    full = data.enhanced || ''
    historyId = data.history_id ?? null
    providerUsed = data.providerUsed || providerUsed
    modelUsed = data.modelUsed || modelUsed
  }
  if (!full) throw new Error('Empty LLM response')
  return { text: full, providerUsed, modelUsed, historyId }
}

export const fetchLlmConfig = () => get<{ config: LlmConfig }>('/api/llm-config')
export const saveLlmConfig = (config: LlmConfig) => put<{ ok: boolean; config: LlmConfig }>('/api/llm-config', { config })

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
export const storageList = (q: Record<string, string> = {}) =>
  get<StorageListing>('/api/storage/list?' + new URLSearchParams(q))
export const storageUsage = () => get<{ objects: number; bytes: number; freeTierBytes: number; updatedAt: string }>('/api/storage/usage')
export const storageResolve = (key: string, provider: ProviderId) => post<{ url: string; via: string }>('/api/storage/resolve', { key, provider })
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
