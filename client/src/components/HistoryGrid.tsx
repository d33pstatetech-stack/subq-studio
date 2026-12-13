import { useState } from 'react'
import type { Run } from '../lib/types'
import { Badge, EmptyState, IconButton, ProviderBadge, Skeleton, Stars } from '../ui/primitives'
import Icon from '../ui/Icon'
import { deleteRun, rateRun } from '../lib/api'
import { fmtRelative, mediaKind, parseJson } from '../lib/format'
import { cn } from '../ui/primitives'
import { outputMedia } from './ResultsPane'

const STATUS_TONE: Record<string, string> = {
  succeeded: 'pass', completed: 'pass', processing: 'info', queued: 'neutral',
  submitted: 'neutral', failed: 'crit', canceled: 'warn', save_failed: 'warn', starting: 'info',
}

export default function HistoryGrid({ runs, loading, onChanged, compact }: { runs: Run[]; loading?: boolean; onChanged: () => void; compact?: boolean }) {
  const [busy, setBusy] = useState<number | null>(null)
  const [openId, setOpenId] = useState<number | null>(null)

  if (loading) {
    return <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-52" />)}</div>
  }
  if (!runs.length) {
    return <EmptyState icon="clock" title="No runs yet">Every generation is logged here with its prompt, rating and archived outputs.</EmptyState>
  }

  return (
    <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]">
      {runs.map((r) => {
        const outputs = parseJson<string[]>(r.output_urls_json, [])
        const r2 = parseJson<string[]>(r.r2_keys_json, [])
        const first = outputs[0]
        const open = openId === r.id
        return (
          <article key={r.id} className="panel group flex flex-col overflow-hidden transition-shadow hover:shadow-e2">
            <button className="relative aspect-[4/3] w-full overflow-hidden bg-s0" onClick={() => setOpenId(open ? null : r.id)} aria-label="Open output">
              {first ? (
                mediaKind(first) === 'image'
                  ? <img src={first} alt="" loading="lazy" className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.02]" />
                  : <span className="grid size-full place-items-center text-t3"><Icon name={mediaKind(first) === 'video' ? 'video' : 'audio'} size={28} /></span>
              ) : (
                <span className="grid size-full place-items-center text-t3"><Icon name={r.status === 'failed' ? 'alert' : 'clock'} size={26} /></span>
              )}
              <span className="absolute top-2 left-2"><ProviderBadge provider={r.provider} /></span>
              <span className="absolute top-2 right-2"><Badge tone={STATUS_TONE[r.status] || 'neutral'}>{r.status}</Badge></span>
              {outputs.length > 1 ? <span className="absolute right-2 bottom-2 rounded bg-black/60 px-1.5 py-0.5 text-micro text-white">{outputs.length} outputs</span> : null}
            </button>
            <div className="flex flex-1 flex-col gap-1.5 p-2.5">
              <p className="truncate text-fine font-semibold text-t1" title={r.model}>{r.model.split('/').pop() || r.model}</p>
              <p className="line-clamp-2 min-h-8 text-micro text-t3">{promptOf(r.input_preview) || 'no prompt recorded'}</p>
              <div className="mt-auto flex items-center justify-between gap-2">
                <Stars value={r.rating} size={13} onChange={async (v) => { await rateRun(r.id, v).catch(() => {}); onChanged() }} />
                <span className="text-micro text-t3">{fmtRelative(r.created_at)}</span>
              </div>
            </div>
            {open ? (
              <div className="flex flex-col gap-2 border-t border-line p-2.5">
                <div className="grid grid-cols-2 gap-1.5">
                  {outputs.slice(0, 4).map((o, i) => (
                    <div key={o + i} className="overflow-hidden rounded-lg border border-line bg-s0">{outputMedia(o, 'aspect-square object-cover')}</div>
                  ))}
                </div>
                <div className="flex items-center gap-1">
                  <span className="min-w-0 flex-1 truncate font-mono text-micro text-t3" title={r.external_job_id}>{r.external_job_id || 'no job id'}</span>
                  {r2.length ? <Badge tone="pass"><Icon name="cloud" size={10} /> {r2.length}</Badge> : null}
                  <IconButton icon="trash" label="Delete run and archived files" disabled={busy === r.id}
                    onClick={async () => {
                      if (!window.confirm('Delete this run and its archived files?')) return
                      setBusy(r.id)
                      try { await deleteRun(r.id); onChanged() } finally { setBusy(null) }
                    }} className="hover:text-crit" />
                </div>
              </div>
            ) : null}
          </article>
        )
      })}
    </div>
  )
}

function promptOf(inputPreview: string): string {
  const o = parseJson<Record<string, unknown>>(inputPreview, {})
  return String(o.prompt || (o.input as any)?.prompt || '')
}
