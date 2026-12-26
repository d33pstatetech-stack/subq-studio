import { useEffect, useMemo, useState } from 'react'
import type { Prediction, ProviderId, SubmitResult } from '../lib/types'
import { assetUrl, copyToClipboard } from '../lib/api'
import { Badge, Button, EmptyState, IconButton, Progress, Spinner, Stars, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { fmtDuration, mediaKind } from '../lib/format'

export interface RunState {
  phase: 'idle' | 'submitting' | 'polling' | 'done' | 'error' | 'canceled'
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

export default function ResultsPane({ run, provider, onSave, onCancel, onResume, onUseAsInput, onUpscale, onRate, rating, archived }: {
  run: RunState
  provider: ProviderId
  onSave: () => Promise<void>
  onCancel: () => void
  onResume?: () => void
  onUseAsInput: (url: string) => void
  onUpscale?: (url: string) => void
  onRate?: (rating: number | null) => void
  /** Current rating, owned by the page so it can update optimistically. */
  rating?: number | null
  /** R2 keys, index-aligned with the outputs; preferred over expiring provider URLs. */
  archived: (string | null)[] | null
}) {
  const { toast } = useToast()
  const [saving, setSaving] = useState(false)
  const [tab, setTab] = useState(0)
  const busy = run.phase === 'polling' || run.phase === 'submitting'
  const elapsed = useElapsed(run.startedAt, busy)
  const outputs = run.prediction?.outputs || []

  // An archived copy never expires; the provider URL does.
  const assets = useMemo(
    () => outputs.map((u, i) => assetUrl({ r2Keys: archived, urls: outputs, index: i }) ?? { url: u, archived: false }),
    [outputs, archived],
  )
  const archivedCount = assets.filter((asset) => asset.archived).length
  const allArchived = outputs.length > 0 && archivedCount === outputs.length
  const current = assets[tab] || assets[0]
  const active = current?.url

  const pct = useMemo(() => {
    if (run.phase === 'done') return 100
    if (run.phase === 'error' || run.phase === 'canceled') return 100
    if (run.phase === 'submitting') return 8
    const s = run.prediction?.status
    return s === 'processing' ? 60 : s === 'queued' ? 25 : 40
  }, [run])

  useEffect(() => { setTab(0) }, [run.submitted?.requestId])

  if (run.phase === 'idle') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4">
        <EmptyState icon="image" title="Nothing generated yet">
          Pick a model, write a prompt, and hit Generate. Outputs, history and archive land here.
        </EmptyState>
      </div>
    )
  }

  const canceled = run.phase === 'canceled'
  const tone = run.phase === 'done' ? 'pass' : run.phase === 'error' ? 'crit' : canceled ? 'neutral' : 'accent'
  const title = run.phase === 'submitting' ? 'Submitting…'
    : run.phase === 'polling' ? `Generating · ${run.prediction?.status || 'working'}`
    : run.phase === 'done' ? 'Completed'
    : canceled ? 'Canceled'
    : 'Failed'

  return (
    <div className="flex min-h-0 flex-col gap-3">
      {/* status header */}
      <div className="panel flex items-center gap-2.5 px-3 py-2.5" aria-busy={busy || undefined}>
        <span className={cn('grid size-8 place-items-center rounded-lg border',
          tone === 'pass' ? 'border-pass/30 bg-pass/10 text-pass'
            : tone === 'crit' ? 'border-crit/30 bg-crit/10 text-crit'
            : tone === 'neutral' ? 'border-line bg-s2 text-t2'
            : 'border-accent/30 bg-accent/10 text-accent-soft')}>
          {busy ? <Spinner size={15} /> : <Icon name={run.phase === 'done' ? 'check' : canceled ? 'stop' : 'alert'} size={15} />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-fine font-semibold text-t1">
            {title}
            {provider ? <Badge tone={provider} className="uppercase">{provider}</Badge> : null}
          </p>
          <p className="truncate text-micro text-t3">
            {run.error ? run.error : run.submitted?.requestId ? `id ${run.submitted.requestId}` : 'waiting for the provider'}
            {elapsed ? ` · ${fmtDuration(elapsed)}` : ''}
          </p>
        </div>
        {run.phase === 'polling' ? <Button size="sm" variant="ghost" onClick={onCancel}><Icon name="stop" size={12} /> Stop</Button> : null}
        {onResume ? <Button size="sm" variant="secondary" onClick={onResume}>Resume checking</Button> : null}
      </div>

      {busy ? <Progress value={pct} label="Generation progress" /> : null}

      {/* A poll that is still "processing" can carry a provider problem (rate
          limit, auth). Show it instead of letting a spinner hide it for minutes. */}
      {busy && run.prediction?.error ? (
        <div role="status" className="rounded-xl border border-warn/30 bg-warn/10 px-3 py-2 text-micro text-warn">
          The provider is not answering normally: {run.prediction.error}
        </div>
      ) : null}

      {run.phase === 'error' && run.error ? (
        <div role="alert" className="rounded-xl border border-crit/30 bg-crit/10 px-3 py-2.5 text-micro text-crit">{run.error}</div>
      ) : null}
      {canceled ? (
        <div role="status" className="rounded-xl border border-line bg-s2 px-3 py-2.5 text-micro text-t2">
          {run.error || 'The provider canceled this job. Check provider billing for any charges.'}
        </div>
      ) : null}

      {/* outputs */}
      {outputs.length ? (
        <div className="panel flex flex-col gap-2.5 p-2.5">
          {assets.length > 1 ? (
            <div className="flex flex-wrap gap-1" role="group" aria-label="Outputs">
              {assets.map((a, i) => (
                <button key={`${a.url}-${i}`} onClick={() => setTab(i)} aria-pressed={i === tab}
                  className={cn('rounded-md border px-2 py-1 text-micro font-medium', i === tab ? 'border-accent/50 bg-accent/10 text-accent-soft' : 'border-line text-t3 hover:bg-s2')}>
                  {mediaKind(a.url) === 'video' ? 'video' : mediaKind(a.url) === 'audio' ? 'audio' : 'image'} {i + 1}
                </button>
              ))}
            </div>
          ) : null}
          <div className="grid place-items-center overflow-hidden rounded-lg bg-s0">
            {active ? outputMedia(active, 'max-h-[52dvh]') : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="primary" loading={saving} disabled={!active || allArchived}
              onClick={async () => { setSaving(true); try { await onSave() } finally { setSaving(false) } }}>
              <Icon name="cloud" size={13} /> {allArchived ? 'Archived ✓' : 'Save to storage'}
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
            <IconButton icon="copy" label="Copy URL" onClick={() => {
              if (!active) return
              void copyToClipboard(active).then((copied) => toast(copied ? 'URL copied' : 'Could not copy', copied ? 'success' : 'error', copied ? undefined : 'The clipboard is unavailable in this context.'))
            }} />
            {onRate ? (
              <div className="ml-auto flex items-center gap-1.5">
                <Stars value={rating ?? null} onChange={onRate} label="Rate this run" />
              </div>
            ) : null}
          </div>
          {archivedCount ? (
            <p className="flex items-center gap-1 text-micro text-pass"><Icon name="check" size={12} /> {archivedCount} of {outputs.length} archived to R2</p>
          ) : (
            <p className="flex items-center gap-1 text-micro text-t3">
              <Icon name="cloud" size={12} /> Automatic save is not confirmed yet. You can retry before the provider URL expires.
            </p>
          )}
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
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-micro">
            <dt className="text-t3">endpoint</dt><dd className="break-all text-t2">{run.submitted.endpoint}</dd>
            <dt className="text-t3">model</dt><dd className="break-all text-t2">{run.submitted.model}</dd>
            <dt className="text-t3">cost</dt><dd className="text-t2">{run.submitted.cost ?? run.submitted.base_price ?? '—'}</dd>
          </dl>
        </details>
      ) : null}
    </div>
  )
}
