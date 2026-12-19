import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Model, ModelDetail, ProviderId, ProviderInfo, Run } from '../lib/types'
import {
  estimate, fetchModel, fetchModels, fetchProviders, fetchRuns,
  rateRunByJob, saveOutputs, storageFileUrl, streamEnhance, syncCatalog,
} from '../lib/api'
import ModelBrowser from '../components/ModelBrowser'
import ParamForm from '../components/ParamForm'
import { applyLoraValue, getParamType, loraParamOf } from '../lib/params'
import LoraDialog from '../components/LoraDialog'
import UpscaleDialog from '../components/UpscaleDialog'
import ResultsPane from '../components/ResultsPane'
import { useGeneration } from '../hooks/useGeneration'
import { Badge, Button, Field, IconButton, Input, ProviderBadge, Segmented, Spinner, Textarea, Tip, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { useDebounced, useHotkey, usePersistentState } from '../lib/hooks'
import { fmtBytes, fmtMoney } from '../lib/format'
import { cn } from '../ui/primitives'

export default function GeneratePage() {
  const { toast } = useToast()
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const [models, setModels] = useState<Model[]>([])
  const [total, setTotal] = useState(0)
  const [loadingModels, setLoadingModels] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [query, setQuery] = usePersistentState('studio.modelQuery', '')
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
  const { state: run, submit: submitGeneration, cancel: cancelGeneration } = useGeneration({
    onError: (m) => toast('Generation failed', 'error', m),
  })
  const [archived, setArchived] = useState<string[] | null>(null)
  const [quote, setQuote] = useState<{ key: string; cost: number; source?: string } | null>(null)
  const [showPayload, setShowPayload] = useState(false)
  const [recent, setRecent] = useState<Pick<Run, 'id' | 'model' | 'provider' | 'output_urls_json' | 'r2_keys_json'>[]>([])
  const abortRef = useRef<AbortController | null>(null)

  const provider: ProviderId = selected?.provider || 'muapi'

  /* ── providers + models ── */
  useEffect(() => {
    fetchProviders().then((r) => setProviders(r.providers)).catch(() => {})
  }, [])
  const loadModels = useCallback(() => {
    setLoadingModels(true)
    fetchModels({ limit: '2000' })
      .then((r) => { setModels(r.models); setTotal(r.total) })
      .catch((e) => toast('Could not load the catalog', 'error', e.message))
      .finally(() => setLoadingModels(false))
  }, [toast])
  useEffect(loadModels, [loadModels])

  /* ── recent outputs for quick reuse ── */
  const loadRecent = useCallback(() => {
    fetchRuns({ limit: '12', with_outputs: '1' })
      .then((r) => setRecent(r.runs))
      .catch(() => {})
  }, [])
  useEffect(() => { if (run.phase === 'done') loadRecent() }, [run.phase, loadRecent])
  // Announce completion once per run, not on every state change.
  const lastAnnounced = useRef<string | null>(null)
  useEffect(() => {
    if (run.phase === 'done' && run.submitted && lastAnnounced.current !== run.submitted.requestId) {
      lastAnnounced.current = run.submitted.requestId
      toast('Generation complete', 'success', `${run.prediction?.outputs.length ?? 0} output${run.prediction?.outputs.length === 1 ? '' : 's'}`)
    }
  }, [run.phase, run.submitted, run.prediction, toast])

  /* ── select model ── */
  const selectModel = useCallback(async (m: Model) => {
    setSelected(m)
    setDetail(null)
    setLoadingDetail(true)
    setTab('prompt')
    try {
      const d = await fetchModel(m.provider, m.id)
      setDetail(d)
      setParams({ ...(d.paramSchema.defaults || {}) })
    } catch (e) {
      toast('Schema unavailable', 'error', (e as Error).message)
    } finally {
      setLoadingDetail(false)
    }
  }, [toast])

  /* ── restore the last model on load ── */
  const [lastKey, setLastKey] = usePersistentState<string | null>('studio.lastModel', null)
  useEffect(() => {
    if (!lastKey || selected || !models.length) return
    const [p, ...rest] = lastKey.split(':')
    const m = models.find((x) => x.provider === p && x.id === rest.join(':'))
    if (m) selectModel(m)
  }, [models, lastKey, selected, selectModel])
  useEffect(() => { if (selected) setLastKey(`${selected.provider}:${selected.id}`) }, [selected, setLastKey])

  /* ── hotkey: focus search ── */
  useHotkey({ key: 'k', meta: true }, () => document.querySelector<HTMLInputElement>('input[aria-label="Search models"]')?.focus())

  /* ── cost estimate (debounced) ── */
  const debouncedParams = useDebounced(JSON.stringify(params), 400)
  useEffect(() => {
    if (!selected) return
    const key = `${selected.provider}:${selected.id}|${debouncedParams}`
    let live = true
    estimate(selected.provider, selected.id, JSON.parse(debouncedParams)).then((r) => {
      if (live && r.estimatedCost != null) setQuote({ key, cost: Number(r.estimatedCost), source: r.source })
    }).catch(() => {})
    return () => { live = false }
  }, [selected, debouncedParams])
  const quoteKey = selected ? `${selected.provider}:${selected.id}|${debouncedParams}` : ''
  const cost = quote?.key === quoteKey ? quote.cost : selected?.cost || 0
  const costStale = !!selected && quote?.key !== quoteKey

  /* ── actions ── */
  async function doSync() {
    setSyncing(true)
    try {
      const results = await syncCatalog()
      const summary = results?.results
        ? results.results.map((r: any) => `${r.provider}: ${r.body?.total ?? r.body?.error ?? '?'}${r.body?.budget_exhausted ? ' (partial — run sync again)' : ''}`).join(' · ')
        : `${results.total ?? '?'} models`
      toast('Catalog synced', 'success', summary)
      loadModels()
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
      if ((e as Error).name !== 'AbortError') toast('Enhance failed', 'error', (e as Error).message)
    } finally {
      setEnhancing(false)
    }
  }

  function stopEnhance() {
    abortRef.current?.abort()
    setEnhancing(false)
  }

  async function doGenerate() {
    if (!selected) { toast('Pick a model first', 'error'); return }
    if (!prompt.trim()) { toast('Write a prompt first', 'error'); return }
    setArchived(null)
    await submitGeneration({ provider: selected.provider, modelId: selected.id, params, prompt, enhancementId })
  }

  const doCancel = cancelGeneration

  async function doSave() {
    const outputs = run.prediction?.outputs || []
    if (!run.submitted || !outputs.length) return
    try {
      const r = await saveOutputs(run.submitted.provider, outputs, run.submitted.model, run.submitted.requestId)
      setArchived(r.saved.map((s) => s.key))
      if (r.errors.length) toast('Some files were not archived', 'error', r.errors.map((x) => x.error).join('; ').slice(0, 300))
      else toast('Archived to R2', 'success', `${r.saved.length} file${r.saved.length === 1 ? '' : 's'} · ${fmtBytes(r.saved.reduce((n, s) => n + s.size, 0))}`)
    } catch (e) {
      toast('Archive failed', 'error', (e as Error).message)
    }
  }

  function useAsInput(url: string) {
    const imageParam = detail ? Object.entries(detail.paramSchema.params).find(([n, s]) => getParamType(n, s) === 'image') : null
    if (imageParam) {
      setParams((p) => ({ ...p, [imageParam[0]]: url }))
      setTab('params')
      toast('Set as input image', 'success', imageParam[0])
    } else {
      navigator.clipboard?.writeText(url)
      toast('URL copied', 'info', 'This model has no image input, so the URL is on your clipboard.')
    }
  }

  /**
   * Attach a LoRA to the selected model. The value must land in the model's
   * adapter parameter (lora_list / extra_lora / lora_weights…): providers
   * ignore a weights URL pasted into the prompt, so that would silently do
   * nothing. Models without an adapter parameter are refused with a reason.
   */
  function insertLora(value: string, entry: { name: string }) {
    if (!detail) { toast('Pick a model first', 'error'); return }
    const lp = loraParamOf(detail.paramSchema)
    if (!lp) {
      toast('This model has no LoRA input', 'error', `${selected?.name} declares no adapter parameter, so a LoRA cannot be attached.`)
      return
    }
    setParams((p) => applyLoraValue(p, lp, value))
    setPinned((xs) => (xs.some((x) => x.value === value) ? xs : [...xs, { name: entry.name, value }]))
    toast('LoRA attached', 'success', `${entry.name} → ${lp}`)
  }

  /** Removing a pinned LoRA keeps params in sync for the simple cases. */
  function removePinned(name: string) {
    const remaining = pinned.filter((x) => x.name !== name)
    setPinned(remaining)
    const lp = detail ? loraParamOf(detail.paramSchema) : null
    if (!lp) return
    if (remaining.length === 0) setParams((p) => ({ ...p, [lp]: '' }))
    else if (remaining.length === 1) setParams((p) => ({ ...p, [lp]: remaining[0].value }))
    // More than one remains: edit the field directly in Parameters.
  }

  const missingRequired = useMemo(() => {
    if (!detail) return []
    return Object.entries(detail.paramSchema.params)
      .filter(([n, s]) => s.required && n !== 'prompt' && (params[n] == null || params[n] === ''))
      .map(([n, s]) => s.title || n.replace(/_/g, ' '))
  }, [detail, params])

  const payloadPreview = useMemo(
    () => JSON.stringify({ provider, modelId: selected?.id, prompt: prompt.slice(0, 200), ...params }, null, 2),
    [provider, selected, prompt, params],
  )

  const canGenerate = !!selected && !!prompt.trim() && !missingRequired.length && run.phase !== 'polling' && run.phase !== 'submitting'

  return (
    <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(260px,320px)_minmax(0,1fr)] xl:grid-cols-[minmax(260px,320px)_minmax(0,1fr)_minmax(320px,420px)]">
      {/* ── model browser ── */}
      <aside className="panel hidden min-h-0 flex-col p-3 lg:flex">
        <h2 className="mb-2 flex items-center gap-2 text-micro font-bold tracking-wider text-t3 uppercase"><Icon name="grid" size={13} /> Models</h2>
        <ModelBrowser models={models} total={total} providers={providers} loading={loadingModels}
          selectedKey={selected ? `${selected.provider}:${selected.id}` : null}
          onSelect={selectModel} onSync={doSync} syncing={syncing} query={query} setQuery={setQuery} />
      </aside>

      {/* ── composer ── */}
      <section className="flex min-h-0 min-w-0 flex-col gap-3" aria-label="Composer">
        {/* selected model header */}
        <div className="panel flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
          {selected ? (
            <>
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent/15 text-accent-soft ring-1 ring-accent/30">
                <Icon name={selected.group_of === 'video' ? 'video' : selected.group_of === 'audio' ? 'audio' : selected.group_of === '3d' ? 'cube' : 'image'} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-fine font-semibold text-t1">{selected.name}</p>
                <p className="truncate text-micro text-t3">{selected.category}{selected.family ? ` · ${selected.family}` : ''}</p>
              </div>
              <ProviderBadge provider={selected.provider} />
              {selected.cost ? <Badge tone="neutral">{fmtMoney(selected.cost, selected.cost_currency)}</Badge> : null}
              <IconButton icon="external" label="Open provider page" onClick={() => selected.playground_url && window.open(selected.playground_url, '_blank', 'noopener')} disabled={!selected.playground_url} />
            </>
          ) : (
            <p className="flex items-center gap-2 text-fine text-t3"><Icon name="grid" size={15} /> Pick a model from the browser to start.</p>
          )}
        </div>

        {/* prompt / params */}
        <div className="panel flex min-h-0 flex-col gap-3 p-3">
          <div className="flex items-center gap-2">
            <Segmented value={tab} onChange={setTab} options={[{ value: 'prompt', label: 'Prompt', icon: 'text' }, { value: 'params', label: 'Parameters', icon: 'settings' }]} />
            <span className="ml-auto text-micro text-t3">
              {missingRequired.length ? <span className="text-warn">{missingRequired.length} required missing</span> : selected?.dynamic_pricing ? 'price scales with params' : ''}
            </span>
          </div>

          {tab === 'prompt' ? (
            <div className="flex min-h-0 flex-col gap-2">
              <Textarea rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Describe what you want to generate…"
                className="min-h-32 resize-y" aria-label="Prompt" />
              <div className="flex flex-wrap items-center gap-1.5">
                <Button size="sm" variant="primary" onClick={doEnhance} disabled={enhancing || !selected} loading={enhancing}>
                  <Icon name="sparkles" size={13} /> Enhance
                </Button>
                {enhancing ? <Button size="sm" variant="ghost" onClick={stopEnhance}><Icon name="stop" size={12} /> Stop</Button> : null}
                <Button size="sm" variant="secondary" onClick={() => setLoraOpen(true)} disabled={!selected}>
                  <Icon name="palette" size={13} /> LoRA {pinned.length ? `· ${pinned.length}` : ''}
                </Button>
                {pinned.length ? pinned.map((l) => (
                  <span key={l.name} className="inline-flex items-center gap-1 rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-micro text-accent-soft">
                    <Icon name="palette" size={10} /> {l.name.slice(0, 30)}
                    <button onClick={() => removePinned(l.name)} aria-label={`Remove ${l.name}`}><Icon name="x" size={10} /></button>
                  </span>
                )) : null}
                <span className="ml-auto text-micro text-t3">{prompt.length} chars</span>
              </div>

              {enhanced || enhancing || enhanceMeta ? (
                <div className="rounded-xl border border-accent/25 bg-accent/5 p-2.5">
                  <div className="flex items-center gap-2">
                    <p className="text-micro font-bold tracking-wider text-accent-soft uppercase">Enhanced</p>
                    {enhanceMeta ? <span className="truncate text-micro text-t3">{enhanceMeta}</span> : enhancing ? <Spinner size={12} className="text-accent-soft" /> : null}
                    <span className="ml-auto flex items-center gap-1">
                      {enhancementId ? <Badge tone="accent">saved #{enhancementId}</Badge> : null}
                      <IconButton icon="copy" label="Copy enhanced prompt" onClick={() => navigator.clipboard?.writeText(enhanced)} />
                      <Tip text="Replace the prompt with the enhanced text"><IconButton icon="check" label="Use enhanced prompt" onClick={() => { setPrompt(enhanced); setEnhanced('') }} /></Tip>
                    </span>
                  </div>
                  <p className="mt-1.5 max-h-48 overflow-y-auto text-fine whitespace-pre-wrap text-t2">{enhanced}{enhancing ? <span className="ml-0.5 inline-block h-3.5 w-1 animate-[pulse-dot_1s_infinite] bg-accent-soft align-text-bottom" /> : null}</p>
                </div>
              ) : null}

              {/* recent outputs; archived R2 copies are preferred because
                  provider CDN URLs (Replicate's expire within an hour) die */}
              {recent.length ? (
                <div className="flex flex-col gap-1.5">
                  <p className="text-micro font-semibold text-t3">Recent outputs</p>
                  <div className="flex gap-2 overflow-x-auto pb-1">
                    {recent.slice(0, 10).map((r) => {
                      let first = ''
                      let kind: 'image' | 'other' = 'other'
                      try {
                        const r2 = JSON.parse(r.r2_keys_json || '[]')[0] as string | undefined
                        first = (r2 && storageFileUrl(r2)) || (JSON.parse(r.output_urls_json || '[]')[0] as string | undefined) || ''
                        kind = /\.(png|jpe?g|webp|gif)(\?|$)/i.test(first.split('?')[0]) ? 'image' : 'other'
                      } catch { /* skip malformed rows */ }
                      if (!first) return null
                      return (
                        <button key={r.id} onClick={() => useAsInput(first)} title={r.model}
                          className="relative size-14 shrink-0 overflow-hidden rounded-lg border border-line hover:border-accent/50">
                          {kind === 'image' ? <img src={first} alt="" loading="lazy" className="size-full object-cover" /> : <span className="grid size-full place-items-center text-t3"><Icon name="video" size={14} /></span>}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            loadingDetail ? <div className="grid place-items-center py-10"><Spinner /></div>
              : detail ? <div className="min-h-0 overflow-y-auto pr-1">
                  <ParamForm schema={detail.paramSchema} params={params} provider={provider}
                    onChange={(name, value) => setParams((p) => ({ ...p, [name]: value }))} />
                </div>
              : <p className="py-6 text-center text-micro text-t3">Select a model to see its parameters.</p>
          )}

          {/* generate bar */}
          <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
            <div className="min-w-0">
              <p className="text-micro text-t3">Estimated cost</p>
              <p className={cn('text-fine font-bold tabular-nums', costStale ? 'text-t3' : 'text-t1')}>
                {selected ? fmtMoney(cost) : '—'} {costStale ? <span className="text-micro font-normal text-t3">updating…</span> : null}
              </p>
            </div>
            <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setShowPayload((x) => !x)}>
              <Icon name={showPayload ? 'chevronDown' : 'chevronRight'} size={12} /> Payload
            </Button>
            {run.phase === 'polling' || run.phase === 'submitting'
              ? <Button variant="danger" onClick={doCancel}><Icon name="stop" size={13} /> Stop</Button>
              : <Button variant="primary" size="lg" onClick={doGenerate} disabled={!canGenerate}>
                  <Icon name="play" size={13} /> Generate
                </Button>}
          </div>
          {missingRequired.length ? <p className="text-micro text-warn">Required: {missingRequired.join(', ')}</p> : null}
          {showPayload ? <pre className="max-h-40 overflow-auto rounded-lg bg-s0 p-2 font-mono text-micro text-t3">{payloadPreview}</pre> : null}
        </div>
      </section>

      {/* ── results ── */}
      <aside className="min-h-0 xl:sticky xl:top-0 xl:self-start">
        <ResultsPane run={run} provider={run.submitted?.provider || provider}
          onSave={doSave} onCancel={doCancel} onUseAsInput={useAsInput}
          onUpscale={(u) => setUpscaleFor(u)}
          onRate={async (rating) => {
            if (!run.submitted) return
            try {
              await rateRunByJob(run.submitted.provider, run.submitted.requestId, rating)
              toast('Rating saved', 'success', rating ? `${rating}★` : 'cleared')
            } catch (e) {
              toast('Rating failed', 'error', (e as Error).message)
            }
          }}
          archived={archived} />
      </aside>

      <UpscaleDialog open={!!upscaleFor} sourceUrl={upscaleFor} onClose={() => setUpscaleFor(null)} />

      <LoraDialog open={loraOpen} onClose={() => setLoraOpen(false)} model={selected}
        onInsert={insertLora} />
    </div>
  )
}
