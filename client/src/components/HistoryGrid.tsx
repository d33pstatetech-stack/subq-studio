import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Run } from '../lib/types'
import {
  Badge, Button, CopyButton, EmptyState, Field, IconButton, Modal, ProviderBadge, Skeleton, Stars, Textarea,
  cn, useConfirm, useToast,
} from '../ui/primitives'
import Icon from '../ui/Icon'
import { deleteRun, noteRun, rateRun, storageFileUrl } from '../lib/api'
import { fmtRelative, mediaKind, parseJson, titleCase } from '../lib/format'
import { outputMedia } from './ResultsPane'

const STATUS_TONE: Record<string, string> = {
  succeeded: 'pass', completed: 'pass', processing: 'info', queued: 'neutral',
  submitted: 'neutral', failed: 'crit', canceled: 'warn', cancelled: 'warn', save_failed: 'warn', starting: 'info',
}

/** Raw status strings out of D1 are not UI copy. */
const STATUS_LABEL: Record<string, string> = {
  queued: 'Queued', submitted: 'Submitted', starting: 'Starting', processing: 'Processing',
  completed: 'Completed', succeeded: 'Completed', failed: 'Failed', canceled: 'Canceled', cancelled: 'Canceled',
  save_failed: 'Archive failed',
}

export function statusLabel(status: string): string {
  return STATUS_LABEL[status] || titleCase(status || 'unknown')
}

type RunRow = Run & { prompt?: string | null }

/**
 * The prompt as the server extracted it. Older Workers only send a truncated
 * `input_preview`, which frequently fails to parse, so that is the fallback.
 */
export function promptOf(run: Run): string {
  const server = (run as RunRow).prompt
  if (typeof server === 'string' && server.trim()) return server
  const preview = run.input_preview || ''
  const parsed = parseJson<Record<string, unknown>>(preview, null as unknown as Record<string, unknown>)
  if (parsed && typeof parsed === 'object') {
    const nested = (parsed as { input?: { prompt?: unknown } }).input
    const p = parsed.prompt ?? nested?.prompt
    if (typeof p === 'string' && p) return p
  }
  // Truncated JSON: pull the prompt out of the fragment instead of giving up.
  const m = /"prompt"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(preview)
  if (m) {
    try { return JSON.parse(`"${m[1]}"`) as string } catch { return m[1] }
  }
  return ''
}

export interface RunOutput { url: string; archived: boolean; key?: string }

/** Archived copies live in R2 and never expire; provider URLs do. Prefer the archive. */
export function outputsOf(run: Run): RunOutput[] {
  const urls = parseJson<string[]>(run.output_urls_json, [])
  const keys = parseJson<string[]>(run.r2_keys_json, [])
  const out: RunOutput[] = []
  for (let i = 0; i < Math.max(urls.length, keys.length); i++) {
    const key = keys[i]
    if (key) { out.push({ url: storageFileUrl(key), archived: true, key }); continue }
    const url = urls[i]
    if (url) out.push({ url, archived: false })
  }
  return out
}

const modelName = (model: string) => model.split('/').pop() || model

export default function HistoryGrid({ runs, loading, onChanged, emptyAction, emptyTitle, emptyDescription, onRerun, onUpscale }: {
  runs: Run[]
  loading?: boolean
  /** Reload the list (the page keeps its current window size). */
  onChanged: () => void
  emptyAction?: ReactNode
  /** Copy for the empty state; the page supplies it when filters are active. */
  emptyTitle?: string
  emptyDescription?: string
  onRerun?: (run: Run) => void
  onUpscale?: (url: string) => void
}) {
  const { toast } = useToast()
  const confirm = useConfirm()
  const [busy, setBusy] = useState<number | null>(null)
  const [detailId, setDetailId] = useState<number | null>(null)
  const [activeOutput, setActiveOutput] = useState(0)
  const [ratings, setRatings] = useState<Record<number, number | null>>({})
  const [draft, setDraft] = useState('')
  const [savingNotes, setSavingNotes] = useState(false)
  const [focusAfter, setFocusAfter] = useState<number | null | undefined>(undefined)
  const openRefs = useRef(new Map<number, HTMLButtonElement>())
  const gridRef = useRef<HTMLDivElement>(null)

  const detail = detailId == null ? null : runs.find((r) => r.id === detailId) ?? null
  const detailOutputs = detail ? outputsOf(detail) : []
  const active = detailOutputs[Math.min(activeOutput, Math.max(0, detailOutputs.length - 1))]

  // Optimistic ratings are dropped whenever the server list is replaced.
  useEffect(() => { setRatings({}) }, [runs])

  useEffect(() => { setDraft(detail?.notes ?? '') }, [detailId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setActiveOutput(0) }, [detailId])

  // After a destructive action the deleted card is gone: put focus on its
  // neighbour (or the grid) instead of dropping focus on <body>.
  useEffect(() => {
    if (focusAfter === undefined) return
    const el = focusAfter == null ? null : openRefs.current.get(focusAfter)
    ;(el ?? gridRef.current)?.focus()
    setFocusAfter(undefined)
  }, [runs, focusAfter])

  async function rate(run: Run, value: number | null) {
    const previous = ratings[run.id] !== undefined ? ratings[run.id] : run.rating
    setRatings((m) => ({ ...m, [run.id]: value }))
    try {
      await rateRun(run.id, value)
    } catch (e) {
      setRatings((m) => ({ ...m, [run.id]: previous }))
      toast('Could not save the rating', 'error', (e as Error).message)
    }
  }

  async function saveNotes() {
    if (!detail) return
    setSavingNotes(true)
    try {
      await noteRun(detail.id, draft)
      toast('Notes saved', 'success')
      onChanged()
    } catch (e) {
      toast('Could not save notes', 'error', (e as Error).message)
    } finally {
      setSavingNotes(false)
    }
  }

  async function remove(run: Run) {
    const archived = outputsOf(run).filter((asset) => asset.archived).length
    const ok = await confirm({
      title: 'Delete this run?',
      description: archived
        ? `The run and ${archived} archived file${archived > 1 ? 's' : ''} are removed permanently.`
        : 'The run is removed permanently.',
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!ok) return
    setBusy(run.id)
    const i = runs.findIndex((r) => r.id === run.id)
    const next = runs[i + 1] ?? runs[i - 1]
    try {
      await deleteRun(run.id)
      toast('Run deleted', 'success', modelName(run.model))
      setDetailId(null)
      setFocusAfter(next?.id ?? null)
      onChanged()
    } catch (e) {
      toast('Delete failed', 'error', (e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  if (loading) {
    return (
      <div aria-busy="true" className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]">
        <span className="sr-only">Loading runs…</span>
        {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-52" />)}
      </div>
    )
  }
  if (!runs.length) {
    return (
      <EmptyState icon="clock" title={emptyTitle ?? 'No runs yet'} action={emptyAction}>
        {emptyDescription ?? 'Every generation is logged here with its prompt, rating and archived outputs.'}
      </EmptyState>
    )
  }

  return (
    <>
      <div ref={gridRef} tabIndex={-1} className="grid gap-3 outline-none [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]">
        {runs.map((r) => {
          const outputs = outputsOf(r)
          const first = outputs[0]
          const rating = ratings[r.id] !== undefined ? ratings[r.id] : r.rating
          const name = modelName(r.model)
          return (
            <article key={r.id} className="panel group flex flex-col overflow-hidden transition-shadow hover:shadow-e2">
              <button
                ref={(el) => { if (el) openRefs.current.set(r.id, el); else openRefs.current.delete(r.id) }}
                className="relative aspect-[4/3] w-full overflow-hidden bg-s0"
                onClick={() => setDetailId(r.id)}
                aria-label={`Open details for ${name}, ${statusLabel(r.status)}`}
              >
                {first ? (
                  mediaKind(first.url) === 'image'
                    ? <img src={first.url} alt="" loading="lazy" className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.02]" />
                    : <span className="grid size-full place-items-center text-t3"><Icon name={mediaKind(first.url) === 'video' ? 'video' : 'audio'} size={28} /></span>
                ) : (
                  <span className="grid size-full place-items-center text-t3"><Icon name={r.status === 'failed' ? 'alert' : 'clock'} size={26} /></span>
                )}
                <span className="absolute top-2 left-2"><ProviderBadge provider={r.provider} /></span>
                <span className="absolute top-2 right-2"><Badge tone={STATUS_TONE[r.status] || 'neutral'}>{statusLabel(r.status)}</Badge></span>
                {outputs.length > 1 ? <span className="absolute right-2 bottom-2 rounded bg-black/60 px-1.5 py-0.5 text-micro text-white">{outputs.length} outputs</span> : null}
              </button>
              <div className="flex flex-1 flex-col gap-1.5 p-2.5">
                <p className="truncate text-fine font-semibold text-t1" title={r.model}>{name}</p>
                <p className="line-clamp-2 min-h-8 text-micro text-t3">{promptOf(r) || 'No prompt recorded'}</p>
                <div className="flex flex-wrap items-center gap-1">
                  {outputs.some((o) => o.archived)
                    ? <Badge tone="pass" icon="cloud">{outputs.filter((o) => o.archived).length} archived</Badge>
                    : outputs.length ? <Badge tone="warn" icon="alert">Not archived</Badge> : null}
                  {r.notes ? <Badge tone="neutral" icon="text">Note</Badge> : null}
                </div>
                <div className="mt-auto flex items-center justify-between gap-2">
                  <Stars value={rating} size={13} onChange={(v) => rate(r, v)} label={`Rating for ${name}`} />
                  <span className="text-micro text-t3">{fmtRelative(r.created_at)}</span>
                </div>
              </div>
            </article>
          )
        })}
      </div>

      <Modal open={!!detail} onClose={() => setDetailId(null)} title={detail ? modelName(detail.model) : ''} wide
        footer={detail ? (
          <>
            <span className="mr-auto min-w-0 flex-1 break-all text-micro text-t3">{detail.provider} · {detail.model}</span>
            <Button variant="ghost" onClick={() => setDetailId(null)}>Close</Button>
            {onRerun ? (
              <Button variant="secondary" onClick={() => { onRerun(detail); setDetailId(null) }}>
                <Icon name="refresh" size={13} /> Re-run
              </Button>
            ) : null}
          </>
        ) : undefined}>
        {detail ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <ProviderBadge provider={detail.provider} />
              <Badge tone={STATUS_TONE[detail.status] || 'neutral'}>{statusLabel(detail.status)}</Badge>
              {detailOutputs.some((o) => o.archived)
                ? <Badge tone="pass" icon="cloud">{detailOutputs.filter((o) => o.archived).length} archived</Badge>
                : detailOutputs.length ? <Badge tone="warn" icon="alert">Not archived — the provider URL may expire</Badge> : null}
              <Stars className="ml-auto" value={ratings[detail.id] !== undefined ? ratings[detail.id] : detail.rating} onChange={(v) => rate(detail, v)} label="Rating for this run" />
            </div>

            {detailOutputs.length ? (
              <div className="flex flex-col gap-2">
                <div className="grid place-items-center overflow-hidden rounded-xl bg-s0">
                  {active ? outputMedia(active.url, 'max-h-[52dvh]') : null}
                </div>
                {detailOutputs.length > 1 ? (
                  <div className="flex flex-wrap gap-1" role="group" aria-label="Outputs">
                    {detailOutputs.map((o, i) => (
                      <button key={o.url + i} type="button" aria-pressed={i === Math.min(activeOutput, detailOutputs.length - 1)}
                        onClick={() => setActiveOutput(i)}
                        className={cn('rounded-md border px-2 py-1 text-micro font-medium',
                          i === Math.min(activeOutput, detailOutputs.length - 1) ? 'border-accent/50 bg-accent/10 text-accent-soft' : 'border-line text-t3 hover:bg-s2')}>
                        {mediaKind(o.url)} {i + 1}
                      </button>
                    ))}
                  </div>
                ) : null}
                {active ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <a href={active.url} download={active.key ? active.key.split('/').pop() : undefined} target="_blank" rel="noreferrer"
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-s2 px-2.5 text-micro font-semibold text-t1 hover:bg-s3">
                      <Icon name="download" size={13} /> Download
                    </a>
                    <CopyButton text={active.url} label="Copy output URL" />
                    <IconButton icon="external" label="Open output in a new tab" onClick={() => window.open(active.url, '_blank', 'noopener')} />
                    {onUpscale ? (
                      <Button size="sm" variant="secondary" onClick={() => { onUpscale(active.url); setDetailId(null) }}>
                        <Icon name="bolt" size={13} /> Upscale
                      </Button>
                    ) : null}
                    {active.key ? <span className="min-w-0 flex-1 truncate font-mono text-micro text-t3" title={active.key}>{active.key}</span> : null}
                  </div>
                ) : null}
              </div>
            ) : (
              <EmptyState icon={detail.status === 'failed' ? 'alert' : 'clock'} title="No outputs recorded">
                {detail.status === 'failed' ? 'This run failed before it produced an output.' : 'The provider returned no output URLs for this run.'}
              </EmptyState>
            )}

            <section className="flex flex-col gap-1.5">
              <h3 className="flex items-center gap-2 text-micro font-bold tracking-wider text-t3 uppercase">
                Prompt
                {promptOf(detail) ? <CopyButton text={promptOf(detail)} label="Copy prompt" className="ml-auto" /> : null}
              </h3>
              <p className="rounded-xl border border-line bg-s2 p-2.5 text-fine whitespace-pre-wrap text-t2">
                {promptOf(detail) || 'No prompt recorded for this run.'}
              </p>
            </section>

            <section className="flex flex-col gap-1.5">
              <h3 className="text-micro font-bold tracking-wider text-t3 uppercase">Notes</h3>
              <Field label="Notes for this run" description="Saved to the run record; visible to nobody else.">
                <Textarea rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="What worked, what to change next time…" />
              </Field>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="secondary" onClick={saveNotes} loading={savingNotes} disabled={draft === (detail.notes ?? '')}>
                  Save notes
                </Button>
                {draft !== (detail.notes ?? '') ? <span className="text-micro text-warn">Unsaved changes</span> : null}
              </div>
            </section>

            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-micro">
              <dt className="text-t3">Created</dt>
              <dd className="text-t2">{detail.created_at} · {fmtRelative(detail.created_at)}</dd>
              <dt className="text-t3">Job id</dt>
              <dd className="break-all font-mono text-t2">{detail.external_job_id || '—'}</dd>
              <dt className="text-t3">Model</dt>
              <dd className="break-all font-mono text-t2">{detail.model}</dd>
              {detail.cost_hint ? (<><dt className="text-t3">Cost</dt><dd className="break-all font-mono text-t2">{detail.cost_hint}</dd></>) : null}
            </dl>

            <div className="flex items-center gap-2 border-t border-line pt-3">
              <IconButton icon="trash" label="Delete run and archived files" disabled={busy === detail.id} className="hover:text-crit"
                onClick={() => remove(detail)} />
              <span className="text-micro text-t3">Deleting removes the run and its archived files.</span>
            </div>
          </div>
        ) : null}
      </Modal>
    </>
  )
}
