import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Lora, Model, ModelDetail, Prediction, ProviderId, ProviderInfo, Run } from '../lib/types'
import {
  ApiError, cancelPrediction, copyToClipboard, estimate, fetchCategories, fetchModel, fetchModels, fetchProviders, fetchRuns,
  generate, pollPrediction, rateRunByJob, runAssets, saveOutputs, streamEnhance, syncCatalog,
} from '../lib/api'
import ModelBrowser, { type ModelFilters } from '../components/ModelBrowser'
import ParamForm from '../components/ParamForm'
import {
  loraParamOf, normalizeLoraEntries, findInputParam, parameterErrors, submissionParams, withLoraEntry, withoutLoraEntry,
} from '../lib/params'
import LoraDialog from '../components/LoraDialog'
import UpscaleDialog from '../components/UpscaleDialog'
import ResultsPane, { type RunState } from '../components/ResultsPane'
import { Badge, Button, CopyButton, IconButton, Modal, ProviderBadge, Segmented, Spinner, Textarea, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { isAbortError, pollUntil, useDebounced, useHotkey, usePersistentState } from '../lib/hooks'
import { fmtBytes, fmtMoney, mediaKind, parseJson, shortAssetName, stableStringify } from '../lib/format'
import { cn } from '../ui/primitives'

const EMPTY_RUN: RunState = { phase: 'idle', submitted: null, prediction: null, startedAt: null, error: null, elapsedMs: null }
const PAGE_SIZE = 60
const DEFAULT_FILTERS: ModelFilters = { provider: 'all', group: 'all', category: 'all' }
const CANCELED = '__canceled_by_user__'
const ACTIVE_RUN_KEY = 'studio.activeGeneration'

function restoreRun(): RunState {
  try {
    const run = parseJson<RunState>(sessionStorage.getItem(ACTIVE_RUN_KEY), EMPTY_RUN)
    if (run?.submitted?.requestId) return { ...run, phase: 'polling' }
  } catch { /* storage unavailable */ }
  return EMPTY_RUN
}

function rememberRun(run: RunState | null) {
  try {
    if (run?.submitted) {
      const { raw: _raw, ...submitted } = run.submitted
      sessionStorage.setItem(ACTIVE_RUN_KEY, JSON.stringify({ ...run, submitted }))
    }
    else sessionStorage.removeItem(ACTIVE_RUN_KEY)
  } catch { /* storage unavailable */ }
}

interface RecentOutput { id: number; model: string; url: string; archived: boolean }

export default function GeneratePage() {
  const { toast } = useToast()
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const [models, setModels] = useState<Model[]>([])
  const [total, setTotal] = useState(0)
  const [loadingModels, setLoadingModels] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [query, setQuery] = usePersistentState('studio.modelQuery', '')
  const [filters, setFilters] = useState<ModelFilters>(DEFAULT_FILTERS)
  const [categories, setCategories] = useState<string[]>([])
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [selected, setSelected] = useState<Model | null>(null)
  const [detail, setDetail] = useState<ModelDetail | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [params, setParams] = useState<Record<string, unknown>>({})
  const [prompt, setPrompt] = usePersistentState('studio.prompt', '')
  const [tab, setTab] = useState<'prompt' | 'params'>('prompt')
  const [enhancing, setEnhancing] = useState(false)
  const [enhanced, setEnhanced] = useState('')
  const [enhanceMeta, setEnhanceMeta] = useState<string | null>(null)
  const [enhancementId, setEnhancementId] = useState<number | null>(null)
  const [loraOpen, setLoraOpen] = useState(false)
  const [upscaleFor, setUpscaleFor] = useState<string | null>(null)
  const [pinned, setPinned] = usePersistentState<{ name: string; value: string }[]>('studio.pinnedLoras', [])
  const [run, setRun] = useState<RunState>(restoreRun)
  const [rating, setRating] = useState<number | null>(null)
  const [archived, setArchived] = useState<(string | null)[] | null>(null)
  const [quote, setQuote] = useState<{ key: string; cost: number; source?: string } | null>(null)
  const [showPayload, setShowPayload] = useState(false)
  const [recent, setRecent] = useState<RecentOutput[]>([])
  const abortRef = useRef<AbortController | null>(null)
  const pollAbortRef = useRef<AbortController | null>(null)
  const genSeq = useRef(0)
  const quoteCache = useRef(new Map<string, { cost: number; source?: string }>())
  const offsetRef = useRef(0)
  const reqSeq = useRef(0)
  const restoreTried = useRef<string | null>(null)
  const detailSeq = useRef(0)

  const provider: ProviderId = selected?.provider || 'muapi'
  const debouncedQuery = useDebounced(query, 250)

  /* ── providers ── */
  useEffect(() => {
    fetchProviders().then((r) => setProviders(r.providers)).catch(() => {})
  }, [])

  /* ── catalog: server-side search, filters and paging ── */
  const loadModels = useCallback(async (append = false) => {
    const id = ++reqSeq.current
    if (append) setLoadingMore(true); else setLoadingModels(true)
    const q: Record<string, string> = {
      limit: String(PAGE_SIZE),
      offset: String(append ? offsetRef.current : 0),
    }
    if (filters.provider !== 'all') q.provider = filters.provider
    if (filters.group !== 'all') q.group = filters.group
    if (filters.category !== 'all') q.category = filters.category
    const text = debouncedQuery.trim()
    if (text) q.q = text
    try {
      const r = await fetchModels(q)
      if (id !== reqSeq.current) return
      setModels((prev) => (append ? [...prev, ...r.models] : r.models))
      setTotal(r.total)
      offsetRef.current = (append ? offsetRef.current : 0) + r.models.length
    } catch (e) {
      if (id !== reqSeq.current) return
      if (!append) { setModels([]); setTotal(0) }
      toast('Could not load the catalog', 'error', (e as Error).message)
    } finally {
      if (id === reqSeq.current) { setLoadingModels(false); setLoadingMore(false) }
    }
  }, [filters, debouncedQuery, toast])

  useEffect(() => { void loadModels(false) }, [loadModels])

  useEffect(() => {
    let live = true
    fetchCategories({ provider: filters.provider === 'all' ? undefined : filters.provider, group: filters.group === 'all' ? undefined : filters.group })
      .then((r) => { if (live) setCategories((r.categories || []).map((c) => c.v).filter(Boolean)) })
      .catch(() => { if (live) setCategories([]) })
    return () => { live = false }
  }, [filters.provider, filters.group, catalogRevision])

  /* ── recent outputs for quick reuse (archived copies preferred) ── */
  const loadRecent = useCallback(() => {
    fetchRuns({ limit: '12', with_outputs: '1' })
      .then((r) => {
        const list: RecentOutput[] = []
        for (const row of r.runs as Run[]) {
          const a = runAssets(row)[0]
          if (a) list.push({ id: row.id, model: row.model, url: a.url, archived: a.archived })
        }
        setRecent(list)
      })
      .catch(() => {})
  }, [])
  useEffect(() => { if (run.phase === 'done') loadRecent() }, [run.phase, loadRecent])

  /* ── select model ── */
  const selectModel = useCallback(async (m: Model) => {
    const seq = ++detailSeq.current
    setSelected(m)
    setDetail(null)
    setParams({})
    setLoadingDetail(true)
    setTab('prompt')
    setEnhanced(''); setEnhanceMeta(null); setEnhancementId(null)
    setPinned([])
    setPickerOpen(false)
    try {
      const d = await fetchModel(m.provider, m.id)
      if (seq !== detailSeq.current) return
      setDetail(d)
      setParams({ ...(d.paramSchema.defaults || {}) })
    } catch (e) {
      if (seq === detailSeq.current) toast('Schema unavailable', 'error', (e as Error).message)
    } finally {
      if (seq === detailSeq.current) setLoadingDetail(false)
    }
  }, [toast, setPinned])

  /* ── restore the last model on load ── */
  const [lastKey, setLastKey] = usePersistentState<string | null>('studio.lastModel', null)
  useEffect(() => {
    if (!lastKey || selected || !models.length) return
    if (restoreTried.current === lastKey) return
    restoreTried.current = lastKey
    const [p, ...rest] = lastKey.split(':')
    const id = rest.join(':')
    const m = models.find((x) => x.provider === p && x.id === id)
    if (m) { void selectModel(m); return }
    // The saved model is not on the first catalog page: fetch it directly.
    if (!p || !id) return
    const seq = ++detailSeq.current
    fetchModel(p as ProviderId, id)
      .then((d) => {
        if (seq !== detailSeq.current) return
        setSelected(d.model)
        setDetail(d)
        setParams({ ...(d.paramSchema.defaults || {}) })
      })
      .catch(() => { /* the saved model no longer exists */ })
  }, [models, lastKey, selected, selectModel])
  useEffect(() => { if (selected) setLastKey(`${selected.provider}:${selected.id}`) }, [selected, setLastKey])

  /* ── hotkeys: focus search, Ctrl/Cmd+Enter to generate ── */
  const focusSearch = useCallback(() => {
    const el = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]')
    if (el) { el.focus(); el.select(); return }
    setPickerOpen(true)
    setTimeout(() => document.querySelector<HTMLInputElement>('input[aria-label="Search models"]')?.focus(), 60)
  }, [])
  useHotkey({ key: 'k', meta: true }, focusSearch)

  const canGenerateRef = useRef(false)

  /* ── actions ── */
  async function doSync() {
    setSyncing(true)
    try {
      // Separate requests give each provider its own Worker subrequest budget.
      const targets = ['muapi', 'replicate', 'wavespeed'] as const
      const results = await Promise.allSettled(targets.map((target) => syncCatalog(target)))
      const describe = (result: PromiseSettledResult<any>, index: number) => {
        const name = targets[index]
        if (result.status === 'fulfilled') return `${name}: ${result.value.total ?? '?'} models`
        const reason = result.reason
        // The two-hour cooldown keeps the shared D1 quota safe: a provider
        // inside it still has a fresh catalog, so this is not a failure.
        if (reason instanceof ApiError && reason.status === 429) return `${name}: already fresh (${reason.message.replace(/\.$/, '')})`
        return `${name}: ${(reason as Error).message}`
      }
      const failed = results.filter((result) => result.status === 'rejected' && !(result.reason instanceof ApiError && result.reason.status === 429)).length
      const summary = results.map(describe).join(' · ')
      if (failed === targets.length) toast('Catalog sync failed', 'error', summary)
      else if (failed) toast('Catalog partially refreshed', 'error', summary)
      else if (results.some((result) => result.status === 'rejected')) toast('Catalog is already fresh', 'info', summary)
      else toast('Catalog synced', 'success', summary)
      setCatalogRevision((revision) => revision + 1)
      void loadModels(false)
    } catch (e) {
      toast('Sync failed', 'error', (e as Error).message)
    } finally {
      setSyncing(false)
    }
  }

  async function doEnhance() {
    if (!selected) { toast('Pick a model first', 'error'); return }
    if (!prompt.trim()) { toast('Write a rough prompt first', 'error', 'The enhancer rewrites what you give it.'); return }
    abortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac
    setEnhancing(true); setEnhanced(''); setEnhanceMeta(null); setEnhancementId(null)
    try {
      const r = await streamEnhance({
        rawPrompt: prompt, provider: selected.provider, modelId: selected.id, params,
        modality: selected.group_of === 'video' ? 'video' : selected.group_of === 'image' ? 'image' : undefined,
      }, setEnhanced, ac.signal)
      setEnhanceMeta(`${r.providerUsed.replace(/^https?:\/\//, '').split('/')[0]} · ${r.modelUsed} · ${r.text.length} chars`)
      setEnhancementId(r.historyId)
    } catch (e) {
      if ((e as Error).name === 'AbortError') return
      // A refused enhancement must not leave its text on screen as if it were a prompt.
      setEnhanced(''); setEnhancementId(null); setEnhanceMeta(null)
      toast('Enhance failed', 'error', (e as Error).message)
    } finally {
      setEnhancing(false)
    }
  }

  function stopEnhance() {
    abortRef.current?.abort()
    setEnhancing(false)
  }

  async function doGenerate() {
    if (!canGenerateRef.current || !selected || !detail) return
    canGenerateRef.current = false
    const seq = ++genSeq.current
    setArchived(null)
    setRating(null)
    setRun({ ...EMPTY_RUN, phase: 'submitting', startedAt: Date.now() })
    try {
      const promptField = detail.paramSchema.params.prompt
      const res = await generate({ provider: selected.provider, modelId: selected.id, params: requestParams,
        prompt: promptField || !Object.keys(detail.paramSchema.params).length ? prompt : undefined, enhancementId })
      if (!res.requestId) throw new Error('The provider did not return a job ID. Check provider history before retrying.')
      if (seq !== genSeq.current) return
      const pending: RunState = { phase: 'polling', submitted: res, prediction: null, startedAt: Date.now(), error: null, elapsedMs: null }
      rememberRun(pending)
      setRun(pending)
    } catch (e) {
      if (seq !== genSeq.current) return
      setRun({ ...EMPTY_RUN, phase: 'error', error: (e as Error).message, startedAt: Date.now() })
      toast('Generation failed', 'error', (e as Error).message)
    }
  }

  async function doCancel() {
    const submitted = run.submitted
    if (!submitted || run.phase !== 'polling') return
    try {
      const canceled = await cancelPrediction(submitted.provider, submitted.requestId)
      if (canceled.status !== 'canceled') throw new Error('The provider did not confirm cancellation.')
      if (restoreRun().submitted?.requestId === submitted.requestId) rememberRun(null)
      setRun((r) => r.phase === 'polling' && r.submitted?.requestId === submitted.requestId ? {
        ...r, phase: 'canceled', error: null,
        elapsedMs: r.startedAt ? Date.now() - r.startedAt : null,
      } : r)
    } catch (e) {
      toast('Cancel failed', 'error', (e as Error).message)
    }
  }

  /* ── poll loop: backoff, timeout, failure cap, pause while hidden ── */
  useEffect(() => {
    if (run.phase !== 'polling' || !run.submitted) return
    const { provider: p, requestId } = run.submitted
    const ac = new AbortController()
    pollAbortRef.current = ac
    let terminalFailure = false
    void pollUntil<Prediction>({
      poll: () => pollPrediction(p, requestId),
      isDone: (pred) => pred.status === 'completed',
      failure: (pred) => {
        terminalFailure = pred.status === 'canceled' || pred.status === 'failed'
        if (pred.status === 'canceled') return CANCELED
        if (pred.status === 'failed') return pred.error || 'Generation failed'
        return null
      },
      onUpdate: (pred) => setRun((cur) => (cur.submitted?.requestId === requestId ? { ...cur, prediction: pred } : cur)),
      onDone: (pred) => {
        if (restoreRun().submitted?.requestId === requestId) rememberRun(null)
        setRun((cur) => (cur.submitted?.requestId !== requestId ? cur : {
          ...cur, prediction: pred, phase: 'done',
          elapsedMs: cur.startedAt ? Date.now() - cur.startedAt : null,
        }))
        if (pred.outputs.length) toast('Generation complete', 'success', `${pred.outputs.length} output${pred.outputs.length === 1 ? '' : 's'}`)
      },
      onError: (message) => {
        if (terminalFailure && restoreRun().submitted?.requestId === requestId) rememberRun(null)
        const canceled = message === CANCELED
        setRun((cur) => (cur.submitted?.requestId !== requestId ? cur : {
          ...cur, phase: canceled ? 'canceled' : 'error',
          error: canceled ? null : message,
          elapsedMs: cur.startedAt ? Date.now() - cur.startedAt : null,
        }))
      },
      signal: ac.signal,
    }).catch((e) => {
      if (isAbortError(e)) return
      setRun((cur) => (cur.submitted?.requestId === requestId ? { ...cur, phase: 'error', error: (e as Error).message || 'Polling failed' } : cur))
    })
    return () => {
      ac.abort()
      if (pollAbortRef.current === ac) pollAbortRef.current = null
    }
  }, [run.phase, run.submitted?.requestId, run.submitted?.provider, toast]) // eslint-disable-line react-hooks/exhaustive-deps

  // The Worker writes to R2 in the background; observe history without
  // redownloading the provider assets or requiring a manual save.
  useEffect(() => {
    if (run.phase !== 'done' || !run.submitted || !run.prediction?.outputs.length) return
    const { provider, requestId } = run.submitted
    const totalOutputs = run.prediction.outputs.length
    let live = true
    let timer: ReturnType<typeof setTimeout>
    let attempts = 0
    async function check() {
      attempts++
      try {
        const { runs } = await fetchRuns({ provider, external_job_id: requestId, limit: '1' })
        if (!live) return
        const keys = parseJson<(string | null)[]>(runs[0]?.r2_keys_json, [])
        if (keys.some(Boolean)) setArchived((previous) => Array.from({ length: totalOutputs }, (_, i) => keys[i] || previous?.[i] || null))
        if (keys.filter(Boolean).length >= totalOutputs) { loadRecent(); return }
      } catch { /* The manual save remains available. */ }
      if (live && attempts < 8) timer = setTimeout(check, Math.min(25_000, 2000 * attempts))
    }
    void check()
    return () => { live = false; clearTimeout(timer) }
  }, [run.phase, run.submitted, run.prediction, loadRecent])

  async function doSave() {
    const seq = genSeq.current
    const outputs = run.prediction?.outputs || []
    if (!run.submitted || !outputs.length) return
    try {
      const r = await saveOutputs(run.submitted.provider, outputs, run.submitted.model, run.submitted.requestId)
      if (seq !== genSeq.current) return
      if (r.saved.length) setArchived((previous) => {
        const keys = [...(previous || [])]
        for (const saved of r.saved) keys[saved.index] = saved.key
        return keys
      })
      loadRecent()
      if (r.errors.length) toast('Some files were not archived', 'error', r.errors.map((x) => x.error).join('; ').slice(0, 300))
      else toast('Archived to R2', 'success', `${r.saved.length} file${r.saved.length === 1 ? '' : 's'} · ${fmtBytes(r.saved.reduce((n, s) => n + s.size, 0))}`)
    } catch (e) {
      toast('Archive failed', 'error', (e as Error).message)
    }
  }

  async function doRate(value: number | null) {
    const previous = rating
    setRating(value)
    if (!run.submitted) return
    try {
      await rateRunByJob(run.submitted.provider, run.submitted.requestId, value)
    } catch (e) {
      setRating(previous)
      toast('Could not save the rating', 'error', (e as Error).message)
    }
  }

  /* ── media inputs ── */
  function useAsInput(url: string) {
    const target = detail ? findInputParam(detail.paramSchema, url) : null
    if (target) {
      setParams((p) => {
        const current = p[target.name]
        if (target.multiple) {
          const list = Array.isArray(current) ? current : current ? [current] : []
          return { ...p, [target.name]: list.includes(url) ? list : [...list, url] }
        }
        return { ...p, [target.name]: url }
      })
      setTab('params')
      toast(target.multiple ? 'Added as input' : 'Set as input', 'success', target.name)
      return
    }
    void copyToClipboard(url).then((copied) => toast(
      copied ? 'URL copied' : 'Could not copy',
      copied ? 'info' : 'error',
      copied ? 'This model accepts no media input of that kind, so the URL is on your clipboard.' : 'This model accepts no media input of that kind, and the clipboard was unavailable.',
    ))
  }

  const errors = useMemo(() => parameterErrors(detail?.paramSchema, { ...params, prompt: prompt.trim() }), [detail, params, prompt])
  const parameterErrorNames = Object.keys(errors).filter((name) => name !== 'prompt')
  const requestParams = useMemo(() => {
    const draft = { ...params }
    delete draft.prompt // the composer sends its prompt separately
    return submissionParams(detail?.paramSchema, draft)
  }, [detail, params])
  const paramsJson = stableStringify(requestParams)
  const debouncedParams = useDebounced(paramsJson, 600)

  /* ── cost estimate: cached, debounced, only when the server has a live quote ── */
  const liveEstimate = !!selected?.dynamic_pricing && !!detail?.model?.estimate_endpoint && !parameterErrorNames.length
  useEffect(() => {
    if (!selected || !liveEstimate || paramsJson !== debouncedParams) return
    const key = `${selected.provider}:${selected.id}|${debouncedParams}`
    const hit = quoteCache.current.get(key)
    if (hit) { setQuote({ key, cost: hit.cost, source: hit.source }); return }
    let live = true
    let parsed: Record<string, unknown> = {}
    try { parsed = JSON.parse(debouncedParams) as Record<string, unknown> } catch { parsed = {} }
    estimate(selected.provider, selected.id, parsed).then((r) => {
      if (r.estimatedCost == null) return
      const entry = { cost: Number(r.estimatedCost), source: r.source }
      quoteCache.current.set(key, entry)
      if (live) setQuote({ key, ...entry })
    }).catch(() => {})
    return () => { live = false }
  }, [selected, debouncedParams, liveEstimate, paramsJson])
  const quoteKey = selected ? `${selected.provider}:${selected.id}|${paramsJson}` : ''
  const cost = quote?.key === quoteKey ? quote.cost : selected?.cost || 0
  const costStale = liveEstimate && quote?.key !== quoteKey

  /* ── LoRA parameter binding ── */
  const loraTarget = useMemo(() => loraParamOf(detail?.paramSchema), [detail])
  const loraEntries = useMemo(
    () => (loraTarget ? normalizeLoraEntries(params[loraTarget.name]) : []),
    [loraTarget, params],
  )
  const activeLoras = loraEntries.map((e) => ({
    value: e.path,
    name: pinned.find((p) => p.value === e.path)?.name || shortAssetName(e.path) || e.path,
  }))

  function addLora(value: string, entry: Lora) {
    if (loraTarget) {
      setParams((p) => ({ ...p, [loraTarget.name]: withLoraEntry(p[loraTarget.name], value, 1, loraTarget.multiple, loraTarget.spec.items?.type === 'string') }))
      setPinned((xs) => (xs.some((x) => x.value === value) ? xs : [...xs, { name: entry.name, value }]))
      toast('LoRA added', 'success', `${entry.name} → ${loraTarget.name}`)
    } else {
      setPrompt((p) => `${p}${p ? '\n' : ''}${value}`)
      toast('Added to the prompt', 'info', 'This model declares no LoRA parameter, so the reference was appended to the prompt.')
    }
  }

  function removeLora(value: string) {
    if (!loraTarget) return
    setParams((p) => ({ ...p, [loraTarget.name]: withoutLoraEntry(p[loraTarget.name], value, loraTarget.multiple, loraTarget.spec.items?.type === 'string') }))
    setPinned((xs) => xs.filter((x) => x.value !== value))
  }

  /* ── request preview ── */
  const payloadPreview = useMemo(
    () => JSON.stringify({ provider, modelId: selected?.id, prompt: prompt.slice(0, 200), ...requestParams }, null, 2),
    [provider, selected, prompt, requestParams],
  )

  const schemaReady = !!selected && detail?.model.id === selected.id && detail.model.provider === selected.provider
  const needsPrompt = !detail || !Object.keys(detail.paramSchema.params).length || !!detail.paramSchema.params.prompt?.required
  const resumable = run.phase === 'error' && !!run.submitted && restoreRun().submitted?.requestId === run.submitted.requestId
  const canGenerate = !resumable && schemaReady && (!needsPrompt || !!prompt.trim()) && !Object.keys(errors).length && run.phase !== 'polling' && run.phase !== 'submitting'
  canGenerateRef.current = canGenerate
  const busy = run.phase === 'polling' || run.phase === 'submitting'
  // Generate stays disabled (a click spends money), so say what is missing.
  const blockedReason = busy ? null
    : resumable ? 'Resume the interrupted check first.'
    : !selected ? 'Pick a model to start.'
    : !schemaReady ? (loadingDetail ? 'Loading the model parameters…' : 'The model schema is unavailable. Pick the model again.')
    : parameterErrorNames.length ? `Fix ${parameterErrorNames.length} parameter${parameterErrorNames.length > 1 ? 's' : ''} first.`
    : errors.prompt ? (prompt.trim() ? `Prompt: ${errors.prompt}` : 'Write a prompt first.')
    : null

  useHotkey({ key: 'Enter', meta: true }, () => { if (canGenerateRef.current) void doGenerate() })

  const hasMore = models.length < total
  const renderBrowser = (compact?: boolean) => (
    <ModelBrowser
      compact={compact}
      models={models} total={total} providers={providers} loading={loadingModels}
      selectedKey={selected ? `${selected.provider}:${selected.id}` : null}
      onSelect={(m) => void selectModel(m)} onSync={doSync} syncing={syncing}
      query={query} setQuery={setQuery} filters={filters} setFilters={setFilters}
      categories={categories} hasMore={hasMore} loadingMore={loadingMore}
      onLoadMore={() => void loadModels(true)}
    />
  )

  return (
    // Below xl the page scrolls: every panel keeps its natural height. Only the
    // three-column studio at xl is pinned to the viewport with its own scrollers.
    <div className="grid gap-3 lg:grid-cols-[minmax(240px,300px)_minmax(0,1fr)] xl:min-h-0 xl:flex-1 xl:grid-cols-[minmax(220px,280px)_minmax(360px,1fr)_minmax(280px,380px)]">
      {/* ── model browser (persistent from lg up) ── */}
      <aside className="panel hidden flex-col p-3 lg:sticky lg:top-0 lg:flex lg:h-[calc(100dvh-5.5rem)] lg:self-start xl:static xl:col-span-1 xl:h-auto xl:min-h-0 xl:self-stretch" aria-label="Models">
        <h2 className="mb-2 flex items-center gap-2 text-micro font-bold tracking-wider text-t3 uppercase"><Icon name="grid" size={13} /> Models</h2>
        {renderBrowser()}
      </aside>

      {/* ── composer ── */}
      <section className="flex min-w-0 flex-col gap-3 xl:min-h-0" aria-label="Composer">
        {/* selected model header */}
        <div className="panel flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
          {selected ? (
            <>
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent/15 text-accent-soft ring-1 ring-accent/30">
                <Icon name={selected.group_of === 'video' ? 'video' : selected.group_of === 'audio' ? 'audio' : selected.group_of === '3d' ? 'cube' : 'image'} />
              </span>
              <div className="min-w-0 flex-[1_1_12rem]">
                <p className="wrap-anywhere text-fine font-semibold text-t1">{selected.name}</p>
                <p className="wrap-anywhere text-micro text-t3">{selected.category}{selected.family ? ` · ${selected.family}` : ''}</p>
              </div>
              <ProviderBadge provider={selected.provider} />
              {selected.cost ? <Badge tone="neutral">{fmtMoney(selected.cost, selected.cost_currency)}</Badge> : null}
              <IconButton icon="external" label="Open provider page" className="hidden sm:grid"
                onClick={() => selected.playground_url && window.open(selected.playground_url, '_blank', 'noopener')}
                disabled={!selected.playground_url} />
              <Button size="sm" variant="secondary" className="lg:hidden" onClick={() => setPickerOpen(true)}>
                <Icon name="grid" size={13} /> Change model
              </Button>
            </>
          ) : (
            <>
              <p className="flex min-w-0 flex-1 items-center gap-2 text-fine text-t3">
                <Icon name="grid" size={15} /> Pick a model to start.
              </p>
              <Button size="sm" variant="primary" className="lg:hidden" onClick={() => setPickerOpen(true)}>
                <Icon name="grid" size={13} /> Choose a model
              </Button>
            </>
          )}
        </div>

        {/* prompt / params */}
        <div className="panel flex flex-col gap-3 p-3 xl:min-h-0">
          <div className="flex flex-wrap items-center gap-2">
            <Segmented value={tab} onChange={setTab} label="Composer sections" options={[{ value: 'prompt', label: 'Prompt', icon: 'text' }, { value: 'params', label: 'Parameters', icon: 'settings' }]} />
            <span className="ml-auto text-micro text-t3" aria-live="polite">
              {parameterErrorNames.length ? <span className="text-warn">{parameterErrorNames.length} to fix</span> : selected?.dynamic_pricing ? 'price scales with params' : ''}
            </span>
          </div>

          {tab === 'prompt' ? (
            <div className="flex min-h-0 flex-col gap-2">
              <Textarea rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Describe what you want to generate…"
                minLength={detail?.paramSchema.params.prompt?.minLength} maxLength={detail?.paramSchema.params.prompt?.maxLength}
                className="min-h-32 resize-y" aria-label="Prompt" aria-required={needsPrompt}
                aria-invalid={!!prompt.trim() && !!errors.prompt} aria-describedby={prompt.trim() && errors.prompt ? 'generation-prompt-error' : undefined} />
              {prompt.trim() && errors.prompt ? <p id="generation-prompt-error" role="alert" className="text-micro text-crit">{errors.prompt}</p> : null}
              <div className="flex flex-wrap items-center gap-1.5">
                {/* Generate is the one primary action; Enhance is a helper on the way there. */}
                <Button size="sm" variant="secondary" onClick={doEnhance} disabled={enhancing || !selected} loading={enhancing}>
                  <Icon name="sparkles" size={13} /> Enhance
                </Button>
                {enhancing ? <Button size="sm" variant="ghost" onClick={stopEnhance}><Icon name="stop" size={12} /> Stop</Button> : null}
                <Button size="sm" variant="secondary" onClick={() => setLoraOpen(true)} disabled={!selected}>
                  <Icon name="palette" size={13} /> LoRA {activeLoras.length ? `· ${activeLoras.length}` : ''}
                </Button>
                {loraTarget && activeLoras.length ? (
                  <span className="text-micro text-t3">→ {loraTarget.name}</span>
                ) : null}
                {activeLoras.map((l) => (
                  <span key={l.value} className="inline-flex items-center gap-1 rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-micro text-accent-soft" title={l.value}>
                    <Icon name="palette" size={10} /> {l.name.slice(0, 30)}
                    <button type="button" onClick={() => removeLora(l.value)} aria-label={`Remove ${l.name}`}
                      className="grid size-4 place-items-center rounded hover:bg-accent/20"><Icon name="x" size={10} /></button>
                  </span>
                ))}
                <span className="ml-auto text-micro text-t3">{prompt.length} chars</span>
              </div>

              {enhanced || enhancing || enhanceMeta ? (
                <div className="rounded-xl border border-accent/25 bg-accent/5 p-2.5">
                  <div className="flex items-center gap-2">
                    <p className="text-micro font-bold tracking-wider text-accent-soft uppercase">Enhanced</p>
                    {enhanceMeta ? <span className="truncate text-micro text-t3">{enhanceMeta}</span> : enhancing ? <Spinner size={12} className="text-accent-soft" /> : null}
                    <span className="ml-auto flex items-center gap-1">
                      {enhancementId ? <Badge tone="accent">saved #{enhancementId}</Badge> : null}
                      <CopyButton text={enhanced} label="Copy enhanced prompt" />
                      <IconButton icon="check" label="Use enhanced prompt" disabled={!enhanced.trim()}
                        onClick={() => { setPrompt(enhanced); setEnhanced('') }} />
                    </span>
                  </div>
                  <p className="mt-1.5 max-h-48 overflow-y-auto text-fine whitespace-pre-wrap text-t2" aria-live="polite">
                    {enhanced}{enhancing ? <span className="ml-0.5 inline-block h-3.5 w-1 animate-[pulse-dot_1s_infinite] bg-accent-soft align-text-bottom" /> : null}
                  </p>
                </div>
              ) : null}

              {/* recent outputs for quick reuse */}
              {recent.length ? (
                <div className="flex flex-col gap-1.5">
                  <p className="text-micro font-semibold text-t3">Recent outputs</p>
                  <div className="flex gap-2 overflow-x-auto pb-1">
                    {recent.slice(0, 10).map((r) => (
                      <button key={r.id} type="button" onClick={() => useAsInput(r.url)}
                        title={`${r.model.split('/').pop()} · use as input`} aria-label={`Use ${r.model.split('/').pop()} output as input`}
                        className="relative size-14 shrink-0 overflow-hidden rounded-lg border border-line hover:border-accent/50">
                        {mediaKind(r.url) === 'image'
                          ? <img src={r.url} alt="" loading="lazy" className="size-full object-cover" />
                          : <span className="grid size-full place-items-center text-t3"><Icon name={mediaKind(r.url) === 'video' ? 'video' : mediaKind(r.url) === 'audio' ? 'audio' : 'file'} size={14} /></span>}
                        {r.archived ? <span className="absolute right-0.5 bottom-0.5 rounded bg-black/60 p-0.5 text-pass"><Icon name="cloud" size={9} /></span> : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            loadingDetail ? <div className="grid place-items-center py-10" aria-busy="true"><Spinner /><span className="sr-only">Loading parameters…</span></div>
              : detail ? <div className="pr-1 xl:min-h-0 xl:overflow-y-auto">
                  <ParamForm schema={detail.paramSchema} params={params}
                    errors={errors}
                    onChange={(name, value) => setParams((p) => ({ ...p, [name]: value }))} />
                </div>
              : <p className="py-6 text-center text-micro text-t3">Select a model to see its parameters.</p>
          )}

          {/* generate bar */}
          <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
            <div className="min-w-0">
              <p className="text-micro text-t3">Estimated cost</p>
              <p className={cn('text-fine font-bold tabular-nums', costStale ? 'text-t3' : 'text-t1')}>
                {selected ? fmtMoney(cost, selected.cost_currency) : '—'} {costStale ? <span className="text-micro font-normal text-t3">updating…</span> : null}
              </p>
            </div>
            <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setShowPayload((x) => !x)} aria-expanded={showPayload}>
              <Icon name={showPayload ? 'chevronDown' : 'chevronRight'} size={12} /> Request preview
            </Button>
            {busy
              ? <Button variant="danger" onClick={doCancel}><Icon name="stop" size={13} /> Stop</Button>
              : <Button variant="primary" size="lg" onClick={doGenerate} disabled={!canGenerate}
                  aria-describedby={blockedReason ? 'generate-blocked' : undefined}
                  title="Generate (Ctrl/⌘ + Enter)">
                  <Icon name="play" size={13} /> Generate
                </Button>}
          </div>
          {blockedReason ? <p id="generate-blocked" className="text-micro text-t3" aria-live="polite">{blockedReason}</p> : null}
          {tab === 'prompt' && parameterErrorNames.length ? (
            <Button variant="ghost" size="sm" className="self-start text-warn" onClick={() => setTab('params')}>
              Review parameters ({parameterErrorNames.length} to fix)
            </Button>
          ) : null}
          {showPayload ? (
            <div className="flex flex-col gap-1">
              <p className="text-micro text-t3">Your inputs, before the server coerces types and applies schema defaults.</p>
              <pre className="max-h-40 overflow-auto rounded-lg bg-s0 p-2 font-mono text-micro text-t3">{payloadPreview}</pre>
            </div>
          ) : null}
        </div>
      </section>

      {/* ── results ── */}
      <aside className="min-w-0 lg:col-start-2 xl:col-span-1 xl:col-start-auto xl:min-h-0 xl:sticky xl:top-0 xl:self-start">
        <ResultsPane run={run} provider={run.submitted?.provider || provider}
          onSave={doSave} onCancel={doCancel} onUseAsInput={useAsInput}
          onResume={resumable ? () => setRun((r) => ({ ...r, phase: 'polling', error: null })) : undefined}
          onUpscale={(u) => setUpscaleFor(u)}
          onRate={doRate} rating={rating}
          archived={archived} />
      </aside>

      {/* model picker for small screens */}
      <Modal open={pickerOpen} onClose={() => setPickerOpen(false)} title="Models" sheet>
        {renderBrowser(true)}
      </Modal>

      <UpscaleDialog open={!!upscaleFor} sourceUrl={upscaleFor} onClose={() => setUpscaleFor(null)} />

      <LoraDialog open={loraOpen} onClose={() => setLoraOpen(false)} model={selected} loraParam={loraTarget?.name ?? null}
        onInsert={addLora} />
    </div>
  )
}
