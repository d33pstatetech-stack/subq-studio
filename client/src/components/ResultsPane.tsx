import { useEffect, useMemo, useState } from 'react'
import type { Prediction, ProviderId, SubmitResult } from '../lib/types'
import { Badge, Button, EmptyState, IconButton, Progress, Spinner, Stars, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { fmtDuration, mediaKind } from '../lib/format'

export interface RunState {
  phase: 'idle' | 'submitting' | 'polling' | 'done' | 'error'
  submitted: SubmitResult | null
  prediction: Prediction | null
  startedAt: number | null
  error: string | null
  elapsedMs: number | null
}

export function useElapsed(startedAt: number | null, active: boolean): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!active || !startedAt) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [active, startedAt])
  return startedAt ? Math.max(0, now - startedAt) : 0
}

export function outputMedia(url: string, className = '') {
  const kind = mediaKind(url)
  if (kind === 'video') return <video src={url} controls playsInline className={cn('w-full rounded-lg', className)} />
  if (kind === 'audio') return <audio src={url} controls className={cn('w-full', className)} />
  if (kind === 'image') return <img src={url} alt="Generated output" loading="lazy" className={cn('w-full rounded-lg object-contain', className)} />
  return <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-info underline">Open file <Icon name="external" size={12} /></a>
}

export default function ResultsPane({ run, provider, onSave, onCancel, onUseAsInput, onUpscale, onRate, archived }: {
  run: RunState
  provider: ProviderId
  onSave: () => Promise<void>
  onCancel: () => void
  onUseAsInput: (url: string) => void
  onUpscale?: (url: string) => void
  onRate?: (rating: number | null) => void
  archived: string[] | null
}) {
  const { toast } = useToast()
  const [saving, setSaving] = useState(false)
  const [tab, setTab] = useState(0)
  const elapsed = useElapsed(run.startedAt, run.phase === 'polling' || run.phase === 'submitting')
  const outputs = run.prediction?.outputs || []
  const active = outputs[tab] || outputs[0]

  const pct = useMemo(() => {
    if (run.phase === 'done') return 100
    if (run.phase === 'error') return 100
    if (run.phase === 'submitting') return 8
    const s = run.prediction?.status
    return s === 'processing' ? 60 : s === 'queued' ? 25 : 40
  }, [run])

  if (run.phase === 'idle') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4">
        <EmptyState icon="image" title="Nothing generated yet">
          Pick a model, write a prompt, and hit Generate. Outputs, history and archive land here.
        </EmptyState>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      {/* status header */}
      <div className="panel flex items-center gap-2.5 px-3 py-2.5">
        <span className={cn('grid size-8 place-items-center rounded-lg border',
          run.phase === 'done' ? 'border-pass/30 bg-pass/10 text-pass' :
          run.phase === 'error' ? 'border-crit/30 bg-crit/10 text-crit' : 'border-accent/30 bg-accent/10 text-accent-soft')}>
          {run.phase === 'polling' || run.phase === 'submitting' ? <Spinner size={15} /> : <Icon name={run.phase === 'done' ? 'check' : 'alert'} size={15} />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-fine font-semibold text-t1">
            {run.phase === 'submitting' ? 'Submitting…' : run.phase === 'polling' ? `Generating · ${run.prediction?.status || 'working'}` : run.phase === 'done' ? 'Completed' : 'Failed'}
            {provider ? <Badge tone={provider} className="uppercase">{provider}</Badge> : null}
          </p>
          <p className="truncate text-micro text-t3">
            {run.error ? run.error : run.submitted?.requestId ? `id ${run.submitted.requestId}` : 'waiting for the provider'}
            {elapsed ? ` · ${fmtDuration(elapsed)}` : ''}
          </p>
        </div>
        {run.phase === 'polling' || run.phase === 'submitting' ? <Button size="sm" variant="ghost" onClick={onCancel}><Icon name="stop" size={12} /> Stop</Button> : null}
      </div>

      {(run.phase === 'polling' || run.phase === 'submitting') ? <Progress value={pct} /> : null}

      {run.phase === 'error' && run.error ? (
        <div className="rounded-xl border border-crit/30 bg-crit/10 px-3 py-2.5 text-micro text-crit">{run.error}</div>
      ) : null}

      {/* outputs */}
      {outputs.length ? (
        <div className="panel flex flex-col gap-2.5 p-2.5">
          {outputs.length > 1 ? (
            <div className="flex flex-wrap gap-1">
              {outputs.map((o, i) => (
                <button key={o} onClick={() => setTab(i)}
                  className={cn('rounded-md border px-2 py-1 text-micro font-medium', i === tab ? 'border-accent/50 bg-accent/10 text-accent-soft' : 'border-line text-t3 hover:bg-s2')}>
                  {mediaKind(o) === 'video' ? 'video' : mediaKind(o) === 'audio' ? 'audio' : 'image'} {i + 1}
                </button>
              ))}
            </div>
          ) : null}
          <div className="grid place-items-center overflow-hidden rounded-lg bg-s0">
            {active ? outputMedia(active, 'max-h-[52dvh]') : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="primary" loading={saving} disabled={!active}
              onClick={async () => { setSaving(true); try { await onSave() } finally { setSaving(false) } }}>
              <Icon name="cloud" size={13} /> {archived?.length ? 'Archived ✓' : 'Save to storage'}
            </Button>
            <Button size="sm" variant="secondary" disabled={!active} onClick={() => active && onUseAsInput(active)}>
              <Icon name="refresh" size={13} /> Use as input
            </Button>
            {onUpscale ? (
              <Button size="sm" variant="secondary" disabled={!active} onClick={() => active && onUpscale(active)}>
                <Icon name="bolt" size={13} /> Upscale
              </Button>
            ) : null}
            <IconButton icon="external" label="Open in new tab" onClick={() => active && window.open(active, '_blank', 'noopener')} />
            <IconButton icon="copy" label="Copy URL" onClick={() => { if (active) { navigator.clipboard?.writeText(active); toast('URL copied') } }} />
            {onRate ? <div className="ml-auto"><Stars value={null} onChange={onRate} /></div> : null}
          </div>
          {archived?.length ? (
            <p className="flex items-center gap-1 text-micro text-pass"><Icon name="check" size={12} /> {archived.length} file{archived.length > 1 ? 's' : ''} archived to R2</p>
          ) : null}
        </div>
      ) : run.phase === 'done' ? (
        <div className="rounded-xl border border-warn/30 bg-warn/10 px-3 py-2.5 text-micro text-warn">
          The provider reported success but returned no output URLs. Check the raw response in History.
        </div>
      ) : null}

      {/* payload peek */}
      {run.submitted?.endpoint ? (
        <details className="rounded-xl border border-line bg-s1 px-3 py-2">
          <summary className="cursor-pointer text-micro font-semibold text-t3">Request details</summary>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-micro">
            <dt className="text-t3">endpoint</dt><dd className="truncate text-t2">{run.submitted.endpoint}</dd>
            <dt className="text-t3">model</dt><dd className="truncate text-t2">{run.submitted.model}</dd>
            <dt className="text-t3">cost</dt><dd className="text-t2">{run.submitted.cost ?? run.submitted.base_price ?? '—'}</dd>
          </dl>
        </details>
      ) : null}
    </div>
  )
}
