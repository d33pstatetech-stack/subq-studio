import { useEffect, useMemo, useState } from 'react'
import type { ProviderId, QueueStage, UpscalerModel } from '../lib/types'
import { fetchModel, fetchUpscalers } from '../lib/api'
import { pickInputParam } from '../lib/params'
import { queue } from '../lib/queue'
import ParamForm from './ParamForm'
import { Badge, Button, EmptyState, IconButton, Input, Modal, ProviderBadge, Segmented, Spinner, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { fmtMoney, mediaKind } from '../lib/format'

/** Used when a stage's schema requires a prompt and the user has not written one. */
const DEFAULT_STAGE_PROMPT = 'enhance details, sharp focus, high quality'

export default function UpscaleDialog({ open, onClose, sourceUrl }: {
  open: boolean
  onClose: () => void
  sourceUrl: string | null
}) {
  const { toast } = useToast()
  const [models, setModels] = useState<UpscalerModel[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [provider, setProvider] = useState<'all' | ProviderId>('all')
  const [stages, setStages] = useState<QueueStage[]>([])
  const [adding, setAdding] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setLoading(true); setError(null); setStages([]); setQ(''); setFormError(null)
    fetchUpscalers()
      .then((r) => setModels(r.upscalers))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false))
  }, [open])

  const visible = useMemo(() => {
    const query = q.trim().toLowerCase()
    return models.filter((m) =>
      (provider === 'all' || m.provider === provider) &&
      (!query || `${m.name} ${m.id} ${m.family || ''} ${m.category}`.toLowerCase().includes(query)))
  }, [models, q, provider])

  async function addStage(m: UpscalerModel) {
    if (!sourceUrl) return
    setAdding(`${m.provider}:${m.id}`)
    try {
      const detail = await fetchModel(m.provider, m.id)
      const inputParam = pickInputParam(detail.paramSchema, sourceUrl)
      if (!inputParam) {
        toast('No matching input', 'error', `${m.name} has no media input for a ${mediaKind(sourceUrl)}.`)
        return
      }
      const schema = detail.paramSchema
      const needsPrompt = !!schema.params?.prompt?.required
      const params = { ...(schema.defaults || {}) }
      delete params.prompt // the stage prompt is sent as `prompt`, not as a param
      setStages((s) => [...s, {
        provider: m.provider, modelId: m.id, modelName: m.name,
        inputParam, params,
        prompt: needsPrompt ? DEFAULT_STAGE_PROMPT : '',
        promptRequired: needsPrompt,
        cost: m.cost, costCurrency: m.cost_currency,
      } satisfies QueueStage])
      setFormError(null)
    } catch (e) {
      toast('Could not load the model', 'error', (e as Error).message)
    } finally {
      setAdding(null)
    }
  }

  function setStageParams(i: number, name: string, value: unknown) {
    setStages((s) => s.map((st, j) => (j === i ? { ...st, params: { ...st.params, [name]: value } } : st)))
  }

  function setStagePrompt(i: number, value: string) {
    setStages((s) => s.map((st, j) => (j === i ? { ...st, prompt: value } : st)))
  }

  function removeStage(i: number) {
    setStages((s) => s.filter((_, j) => j !== i))
  }

  function enqueue() {
    if (!sourceUrl || !stages.length) return
    const missing = stages.findIndex((st) => st.promptRequired && !String(st.prompt || '').trim())
    if (missing >= 0) {
      setFormError(`Stage ${missing + 1} (${stages[missing].modelName}) needs a prompt.`)
      return
    }
    queue.enqueue(sourceUrl, stages)
    toast('Queued', 'success', stages.map((s) => s.modelName).join(' → '))
    onClose()
  }

  const estimate = stages.reduce((n, s) => n + (s.cost || 0), 0)

  return (
    <Modal open={open} onClose={onClose} title="Queue an upscale / enhance pipeline" wide
      footer={<>
        <span className="mr-auto text-micro text-t3">
          {stages.length ? `${stages.length} stage${stages.length > 1 ? 's' : ''}${estimate ? ` · about ${fmtMoney(estimate, stages[0].costCurrency)}` : ''}` : 'pick at least one model'}
        </span>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={enqueue} disabled={!stages.length}><Icon name="bolt" size={14} /> Queue run</Button>
      </>}>
      <div className="flex flex-col gap-3">
        {/* source */}
        <div className="flex items-center gap-2.5 rounded-xl border border-line bg-s2 p-2">
          {sourceUrl && mediaKind(sourceUrl) === 'image'
            ? <img src={sourceUrl} alt="" className="size-12 shrink-0 rounded-lg border border-line object-cover" />
            : <span className="grid size-12 shrink-0 place-items-center rounded-lg border border-line bg-s3 text-t3"><Icon name={mediaKind(sourceUrl || '') === 'video' ? 'video' : 'file'} size={16} /></span>}
          <div className="min-w-0 flex-1">
            <p className="text-micro font-bold tracking-wider text-t3 uppercase">Source</p>
            <p className="truncate font-mono text-micro text-t2">{sourceUrl || 'no output selected'}</p>
          </div>
          <Badge tone="neutral">{mediaKind(sourceUrl || '')}</Badge>
        </div>

        {/* stages picked so far */}
        {stages.length ? (
          <div className="flex flex-col gap-2">
            {stages.map((st, i) => (
              <div key={`${st.provider}:${st.modelId}:${i}`} className="rounded-xl border border-accent/30 bg-accent/5 p-2.5">
                <div className="flex items-center gap-1.5">
                  <Badge tone="accent">{i + 1}</Badge>
                  <span className="truncate text-fine font-semibold text-t1">{st.modelName}</span>
                  <ProviderBadge provider={st.provider} />
                  <span className="text-micro text-t3">→ {st.inputParam}</span>
                  <IconButton icon="x" label={`Remove stage ${i + 1}`} className="ml-auto" onClick={() => removeStage(i)} />
                </div>
                <details className="mt-1.5" open={!!st.promptRequired}>
                  <summary className="cursor-pointer text-micro font-semibold text-t3">
                    Parameters{st.promptRequired ? ' · prompt required' : ''}
                  </summary>
                  <StageParams stage={st} prompt={st.prompt || ''} requiresPrompt={!!st.promptRequired}
                    onChange={(n, v) => setStageParams(i, n, v)} onPrompt={(v) => setStagePrompt(i, v)} />
                </details>
              </div>
            ))}
          </div>
        ) : null}

        {formError ? <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-micro text-crit">{formError}</p> : null}

        {/* picker */}
        <div className="flex flex-wrap items-center gap-2">
          <Segmented size="sm" value={provider} onChange={setProvider} label="Filter by provider"
            options={[{ value: 'all', label: 'All' }, { value: 'muapi', label: 'MuAPI' }, { value: 'replicate', label: 'Replicate' }, { value: 'wavespeed', label: 'WaveSpeed' }]} />
          <div className="relative ml-auto w-full min-w-40 sm:w-56">
            <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-t3"><Icon name="search" size={13} /></span>
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search upscalers, enhancers…" aria-label="Search upscalers" className="h-8 pl-8 text-micro" />
          </div>
        </div>

        {loading ? <div className="grid place-items-center py-8"><Spinner /></div>
          : error ? <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-micro text-crit">{error}</p>
          : visible.length === 0 ? <EmptyState icon="image" title="No upscaler models found">Sync a provider catalog first; models qualify when their schema declares a media input.</EmptyState>
          : (
            <div className="flex max-h-[36dvh] flex-col gap-1 overflow-y-auto pr-1">
              {visible.map((m) => {
                const busy = adding === `${m.provider}:${m.id}`
                return (
                  <button key={`${m.provider}:${m.id}`} onClick={() => addStage(m)} disabled={!!adding}
                    className={cn('flex items-center gap-2 rounded-lg border border-line px-2.5 py-2 text-left hover:border-accent/40 hover:bg-s2 disabled:opacity-60')}>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-fine font-semibold text-t1">{m.name}</span>
                        <ProviderBadge provider={m.provider} />
                        {m.cost ? <span className="text-micro text-t3">{fmtMoney(m.cost, m.cost_currency)}</span> : null}
                      </span>
                      <span className="mt-0.5 flex flex-wrap items-center gap-1 text-micro text-t3">
                        <span className="truncate">{m.family || m.category || 'model'}</span>
                        {m.inputParams.slice(0, 3).map((p) => <Badge key={p.name} tone="neutral" className="!py-0">{p.name}</Badge>)}
                      </span>
                    </span>
                    {busy ? <Spinner size={14} /> : <Icon name="plus" size={15} className="shrink-0 text-t3" />}
                  </button>
                )
              })}
            </div>
          )}
      </div>
    </Modal>
  )
}

function StageParams({ stage, prompt, requiresPrompt, onChange, onPrompt }: {
  stage: QueueStage
  prompt: string
  requiresPrompt: boolean
  onChange: (name: string, value: unknown) => void
  onPrompt: (value: string) => void
}) {
  const [schema, setSchema] = useState<{ params: Record<string, any>; defaults: Record<string, unknown> } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setError(null)
    fetchModel(stage.provider, stage.modelId)
      .then((d) => { if (live) setSchema(d.paramSchema) })
      .catch((e) => { if (live) setError(e.message) })
    return () => { live = false }
  }, [stage.provider, stage.modelId])

  if (error) return <p role="alert" className="py-2 text-micro text-crit">{error}</p>
  if (!schema) return <p className="py-2 text-micro text-t3">Loading parameters…</p>

  // The input parameter is filled by the queue with the previous stage's
  // output, so it is not editable here. The prompt is always offered: some
  // stages require one even when the schema does not advertise it.
  const { [stage.inputParam]: _omitted, ...rest } = schema.params
  const params = rest.prompt ? rest : { ...rest, prompt: { type: 'string', title: 'Prompt' } }
  const promptError = requiresPrompt && !prompt.trim() ? 'This model requires a prompt for the stage.' : undefined

  return (
    <div className="mt-2">
      <ParamForm schema={{ params, defaults: schema.defaults }} params={{ ...stage.params, prompt }}
        provider={stage.provider} showPrompt errors={promptError ? { prompt: promptError } : undefined}
        onChange={(name, value) => (name === 'prompt' ? onPrompt(String(value)) : onChange(name, value))} />
    </div>
  )
}
