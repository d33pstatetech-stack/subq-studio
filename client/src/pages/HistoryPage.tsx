import { useCallback, useEffect, useState } from 'react'
import { fetchEnhancements, fetchRuns, fetchStats } from '../lib/api'
import HistoryGrid from '../components/HistoryGrid'
import { Badge, Button, EmptyState, Input, Segmented, Skeleton, Stars } from '../ui/primitives'
import Icon from '../ui/Icon'
import { fmtRelative } from '../lib/format'
import type { Enhancement, Run, RunStats } from '../lib/types'
import { useDebounced } from '../lib/hooks'

export default function HistoryPage() {
  const [tab, setTab] = useState<'runs' | 'enhancements'>('runs')
  const [runs, setRuns] = useState<Run[]>([])
  const [enhancements, setEnhancements] = useState<Enhancement[]>([])
  const [stats, setStats] = useState<RunStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [provider, setProvider] = useState('all')
  const [order, setOrder] = useState<'newest' | 'top'>('newest')
  const [q, setQ] = useState('')
  const debouncedQ = useDebounced(q, 300)

  const load = useCallback(() => {
    setLoading(true)
    const query: Record<string, string> = { limit: '60', order }
    if (provider !== 'all') query.provider = provider
    if (debouncedQ) query.model_like = debouncedQ
    Promise.all([
      fetchRuns(query).then((r) => setRuns(r.runs)).catch(() => setRuns([])),
      fetchEnhancements({ limit: '60', ...(debouncedQ ? { model_like: debouncedQ } : {}) }).then((r) => setEnhancements(r.enhancements)).catch(() => setEnhancements([])),
      fetchStats().then(setStats).catch(() => setStats(null)),
    ]).finally(() => setLoading(false))
  }, [provider, order, debouncedQ])

  useEffect(load, [load])

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented value={tab} onChange={setTab} options={[{ value: 'runs', label: 'Runs', icon: 'play' }, { value: 'enhancements', label: 'Enhancements', icon: 'sparkles' }]} />
        {tab === 'runs' ? (
          <>
            <Segmented size="sm" value={provider} onChange={setProvider} options={[{ value: 'all', label: 'All' }, { value: 'muapi', label: 'MuAPI' }, { value: 'replicate', label: 'Replicate' }, { value: 'wavespeed', label: 'WaveSpeed' }]} />
            <Segmented size="sm" value={order} onChange={setOrder} options={[{ value: 'newest', label: 'Newest' }, { value: 'top', label: 'Top rated' }]} />
          </>
        ) : null}
        <div className="relative ml-auto w-full min-w-40 sm:w-64">
          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-t3"><Icon name="search" size={14} /></span>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by model…" className="h-9 pl-8 text-micro" />
        </div>
        <Button size="sm" variant="ghost" onClick={load} aria-label="Refresh"><Icon name="refresh" size={14} /></Button>
      </div>

      {stats ? (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            { k: 'Runs', v: stats.runs.toLocaleString() },
            { k: 'Archived', v: stats.with_r2.toLocaleString() },
            { k: 'Avg rating', v: stats.avg_rating != null ? stats.avg_rating.toFixed(2) : '—' },
            { k: 'Enhancements', v: stats.enhancements.toLocaleString() },
          ].map((s) => (
            <div key={s.k} className="panel px-3 py-2">
              <p className="text-micro text-t3">{s.k}</p>
              <p className="text-h3 font-bold tabular-nums text-t1">{s.v}</p>
            </div>
          ))}
        </div>
      ) : null}

      {tab === 'runs' ? (
        <HistoryGrid runs={runs} loading={loading} onChanged={load} />
      ) : loading ? (
        <div className="flex flex-col gap-2">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-20" />)}</div>
      ) : enhancements.length === 0 ? (
        <EmptyState icon="sparkles" title="No enhancements yet">Enhanced prompts are saved here with the provider that produced them.</EmptyState>
      ) : (
        <div className="flex flex-col gap-2">
          {enhancements.map((e) => (
            <details key={e.id} className="panel group px-3 py-2.5">
              <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-fine">
                <Badge tone="accent">{e.kind}</Badge>
                <span className="truncate font-semibold text-t1">{e.target_model || 'unknown model'}</span>
                <span className="text-micro text-t3">{e.llm_provider.replace(/^https?:\/\//, '').split('/')[0]} · {e.llm_model}</span>
                <span className="ml-auto text-micro text-t3">{fmtRelative(e.created_at)}</span>
              </summary>
              <div className="mt-2 grid gap-2 md:grid-cols-2">
                <div className="rounded-lg bg-s2 p-2.5">
                  <p className="mb-1 text-micro font-bold tracking-wider text-t3 uppercase">Raw</p>
                  <p className="text-micro whitespace-pre-wrap text-t2">{e.raw_prompt}</p>
                </div>
                <div className="rounded-lg border border-accent/20 bg-accent/5 p-2.5">
                  <p className="mb-1 flex items-center gap-1 text-micro font-bold tracking-wider text-accent-soft uppercase">Enhanced
                    <button className="ml-auto text-t3 hover:text-t1" aria-label="Copy" onClick={() => navigator.clipboard?.writeText(e.enhanced_prompt)}><Icon name="copy" size={12} /></button>
                  </p>
                  <p className="text-micro whitespace-pre-wrap text-t2">{e.enhanced_prompt}</p>
                </div>
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  )
}
