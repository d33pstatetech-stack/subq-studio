import { useEffect, useMemo, useRef, useState } from 'react'
import type { ParamSchema, ProviderId, QueueStage, UpscalerModel } from '../lib/types'
import { fetchModel, fetchUpscalers } from '../lib/api'
import { parameterErrors, pickInputParam, submissionParams } from '../lib/params'
import { queue } from '../lib/queue'
import ParamForm from './ParamForm'
import { Badge, Button, EmptyState, IconButton, Input, Modal, ProviderBadge, Segmented, Spinner, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { fmtMoney, mediaKind } from '../lib/format'

/** Used when a stage's schema requires a prompt and the user has not written one. */
const DEFAULT_STAGE_PROMPT = 'enhance details, sharp focus, high quality'

/** In-memory draft stage: keeps the fetched schema for editing/validation, never persisted to the queue. */
interface DraftStage extends QueueStage {
  id: number
  schema: ParamSchema
  open: boolean
}

/** Stage schema without the auto-filled media input (filled by the queue at runtime). */
function stageValidationSchema(schema: ParamSchema, inputParam: string): ParamSchema {
  const { [inputParam]: _omitted, ...params } = schema.params || {}
  const { [inputParam]: _omittedDefault, ...defaults } = schema.defaults || {}
  return { params, defaults }
}

/** Form schema: always offers an optional prompt field even when the model omits one. */
function stageFormSchema(schema: ParamSchema, inputParam: string): ParamSchema {
  const base = stageValidationSchema(schema, inputParam)
  return base.params.prompt
    ? base
    : { ...base, params: { ...base.params, prompt: { type: 'string', title: 'Prompt' } } }
}

function stageErrorsOf(stage: DraftStage): Record<string, string> {
  const schema = stageValidationSchema(stage.schema, stage.inputParam)
  const draft: Record<string, unknown> = { ...stage.params, prompt: (stage.prompt || '').trim() }
  delete draft[stage.inputParam]
  const errors = parameterErrors(schema, draft)
  if (stage.promptRequired && !String(stage.prompt || '').trim() && !errors.prompt) {
    errors.prompt = 'This parameter is required.'
  }
  return errors
}

function toQueueStage(stage: DraftStage): QueueStage {
  const schema = stageValidationSchema(stage.schema, stage.inputParam)
  const draft: Record<string, unknown> = { ...stage.params }
  delete draft.prompt // the stage prompt is sent as `prompt`, not as a param
  delete draft[stage.inputParam]
  return {
    provider: stage.provider,
    modelId: stage.modelId,
    modelName: stage.modelName,
    inputParam: stage.inputParam,
    params: submissionParams(schema, draft),
    prompt: (stage.prompt || '').trim(),
    promptRequired: stage.promptRequired,
    cost: stage.cost,
    costCurrency: stage.costCurrency,
  }
}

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
  const [stages, setStages] = useState<DraftStage[]>([])
  const [adding, setAdding] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const stageSeq = useRef(0)
  const sessionSeq = useRef(0)

  useEffect(() => {
    const seq = ++sessionSeq.current
    if (!open) { setAdding(null); return }
    let live = true
    setLoading(true); setError(null); setStages([]); setQ(''); setFormError(null); setAdding(null)
    fetchUpscalers()
      .then((r) => { if (live && sessionSeq.current === seq) setModels(r.upscalers) })
      .catch((e) => { if (live && sessionSeq.current === seq) setError(e.message) })
      .finally(() => { if (live && sessionSeq.current === seq) setLoading(false) })
    return () => { live = false }
  }, [open])

  const visible = useMemo(() => {
    const query = q.trim().toLowerCase()
    return models.filter((m) =>
      (provider === 'all' || m.provider === provider) &&
      (!query || `${m.name} ${m.id} ${m.family || ''} ${m.category}`.toLowerCase().includes(query)))
  }, [models, q, provider])

  const stageErrors = useMemo(() => stages.map(stageErrorsOf), [stages])
  const totalErrors = stageErrors.reduce((n, errs) => n + Object.keys(errs).length, 0)

  async function addStage(m: UpscalerModel) {
    if (!sourceUrl) return
    const seq = sessionSeq.current
    setAdding(`${m.provider}:${m.id}`)
    try {
      const detail = await fetchModel(m.provider, m.id)
      if (sessionSeq.current !== seq) return
      const inputParam = pickInputParam(detail.paramSchema, sourceUrl)
      if (!inputParam) {
        toast('No matching input', 'error', `${m.name} has no media input for a ${mediaKind(sourceUrl)}.`)
        return
      }
      const schema = detail.paramSchema
      const needsPrompt = !!schema.params?.prompt?.required
      const params = { ...(schema.defaults || {}) }
      delete params.prompt // the stage prompt is sent as `prompt`, not as a param
      delete params[inputParam] // filled by the queue with the previous stage's output
      const draft: DraftStage = {
        id: ++stageSeq.current,
        provider: m.provider, modelId: m.id, modelName: m.name,
        inputParam, params,
        prompt: needsPrompt ? DEFAULT_STAGE_PROMPT : '',
        promptRequired: needsPrompt,
        cost: m.cost, costCurrency: m.cost_currency,
        schema,
        open: needsPrompt,
      }
      if (Object.keys(stageErrorsOf(draft)).length) draft.open = true
      setStages((s) => [...s, draft])
      setFormError(null)
    } catch (e) {
      if (sessionSeq.current === seq) toast('Could not load the model', 'error', (e as Error).message)
    } finally {
      if (sessionSeq.current === seq) setAdding(null)
    }
  }

  function setStageParams(i: number, name: string, value: unknown) {
    setStages((s) => s.map((st, j) => (j === i ? { ...st, params: { ...st.params, [name]: value } } : st)))
    setFormError(null)
  }

  function setStagePrompt(i: number, value: string) {
    setStages((s) => s.map((st, j) => (j === i ? { ...st, prompt: value } : st)))
    setFormError(null)
  }

  function toggleStage(i: number) {
    setStages((s) => s.map((st, j) => (j === i ? { ...st, open: !st.open } : st)))
  }

  function removeStage(i: number) {
    setStages((s) => s.filter((_, j) => j !== i))
    setFormError(null)
  }

  function enqueue() {
    if (!sourceUrl || !stages.length) return
    const badIndex = stageErrors.findIndex((errs) => Object.keys(errs).length > 0)
    if (badIndex >= 0) {
      const badStage = stages[badIndex]
      const [field, message] = Object.entries(stageErrors[badIndex])[0]
      const spec = stageFormSchema(badStage.schema, badStage.inputParam).params[field]
      const label = spec?.title || field.replace(/_/g, ' ')
      setStages((s) => s.map((st, j) => (Object.keys(stageErrors[j] || {}).length ? { ...st, open: true } : st)))
      setFormError(`Stage ${badIndex + 1} (${badStage.modelName}) · ${label}: ${message}`)
      return
    }
    const normalized = stages.map(toQueueStage)
    queue.enqueue(sourceUrl, normalized)
    toast('Queued', 'success', normalized.map((s) => s.modelName).join(' → '))
    onClose()
  }

  const estimate = stages.reduce((n, s) => n + (s.cost || 0), 0)

  return (
    <Modal open={open} onClose={onClose} title="Queue an upscale / enhance pipeline" wide
      footer={<>
        <span className="mr-auto min-w-0 text-micro text-t3">
          {stages.length ? (
            <>
              <span className="tabular-nums">{stages.length}</span> stage{stages.length > 1 ? 's' : ''}
              {estimate ? <> · about <span className="tabular-nums">{fmtMoney(estimate, stages[0].costCurrency)}</span></> : null}
              {totalErrors ? <> · <span className="text-warn tabular-nums">{totalErrors} to fix</span></> : null}
            </>
          ) : 'pick at least one model'}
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
          <Badge tone="neutral" className="shrink-0">{mediaKind(sourceUrl || '')}</Badge>
        </div>

        {/* stages picked so far */}
        {stages.length ? (
          <div className="flex flex-col gap-2">
            {stages.map((st, i) => {
              const errors = stageErrors[i] || {}
              const errorCount = Object.keys(errors).length
              return (
                <div key={st.id} data-stage-card="" className="rounded-xl border border-accent/30 bg-accent/5 p-2.5">
                  <div className="flex items-start gap-2">
                    <Badge tone="accent" className="mt-0.5 shrink-0 tabular-nums">{i + 1}</Badge>
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="wrap-anywhere text-fine font-semibold text-t1">{st.modelName}</p>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-micro text-t3">
                        <ProviderBadge provider={st.provider} className="shrink-0 !py-0" />
                        <span className="wrap-anywhere">→ {st.inputParam}</span>
                        {st.cost ? <span className="tabular-nums">{fmtMoney(st.cost, st.costCurrency)}</span> : null}
                      </div>
                    </div>
                    <IconButton icon="x" label={`Remove stage ${i + 1}`} className="shrink-0" onClick={() => removeStage(i)} />
                  </div>
                  <details className="mt-1.5" open={st.open}>
                    <summary onClick={(e) => { e.preventDefault(); toggleStage(i) }}
                      className="cursor-pointer text-micro font-semibold text-t3">
                      Parameters{st.promptRequired ? ' · prompt required' : ''}
                      {errorCount ? <span className="text-warn tabular-nums"> · {errorCount} to fix</span> : null}
                    </summary>
                    <StageParams stage={st} errors={errors}
                      onChange={(n, v) => setStageParams(i, n, v)} onPrompt={(v) => setStagePrompt(i, v)} />
                  </details>
                </div>
              )
            })}
          </div>
        ) : null}

        {formError ? <p role="alert" className="wrap-anywhere rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-micro text-crit">{formError}</p> : null}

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
                  <button key={`${m.provider}:${m.id}`} type="button" data-upscaler-option="" onClick={() => addStage(m)} disabled={!!adding}
                    className={cn('flex w-full shrink-0 items-start gap-2 rounded-lg border border-line px-2.5 py-2 text-left transition-colors hover:border-accent/40 hover:bg-s2 disabled:opacity-60')}>
                    <span className="min-w-0 flex-1 space-y-1">
                      <span className="block wrap-anywhere text-fine font-semibold text-t1">{m.name}</span>
                      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-micro text-t3">
                        <ProviderBadge provider={m.provider} className="shrink-0 !py-0" />
                        <span className="wrap-anywhere">{m.family || m.category || 'model'}</span>
                        {m.inputParams.slice(0, 3).map((p) => (
                          <Badge key={p.name} tone="neutral" className="max-w-full whitespace-normal wrap-anywhere !py-0">{p.name}</Badge>
                        ))}
                        {m.cost ? <span className="ml-auto shrink-0 tabular-nums">{fmtMoney(m.cost, m.cost_currency)}</span> : null}
                      </span>
                    </span>
                    {busy ? <Spinner size={14} className="mt-0.5 shrink-0" /> : <Icon name="plus" size={15} className="mt-0.5 shrink-0 text-t3" />}
                  </button>
                )
              })}
            </div>
          )}
      </div>
    </Modal>
  )
}

function StageParams({ stage, errors, onChange, onPrompt }: {
  stage: DraftStage
  errors: Record<string, string>
  onChange: (name: string, value: unknown) => void
  onPrompt: (value: string) => void
}) {
  // The input parameter is filled by the queue with the previous stage's
  // output, so it is not editable here. The prompt is always offered: some
  // stages require one even when the schema does not advertise it.
  const schema = useMemo(() => stageFormSchema(stage.schema, stage.inputParam), [stage.schema, stage.inputParam])

  return (
    <div className="mt-2">
      <ParamForm schema={schema} params={{ ...stage.params, prompt: stage.prompt || '' }}
        provider={stage.provider} showPrompt errors={errors}
        onChange={(name, value) => (name === 'prompt' ? onPrompt(value == null ? '' : String(value)) : onChange(name, value))} />
    </div>
  )
}
