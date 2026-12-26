import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fetchEnhancements, fetchRuns, fetchStats } from '../lib/api'
import HistoryGrid, { promptOf } from '../components/HistoryGrid'
import UpscaleDialog from '../components/UpscaleDialog'
import {
  Badge, Banner, Button, CopyButton, EmptyState, IconButton, Input, PageHeader, Segmented, Select, Skeleton, TabPanel, useToast,
} from '../ui/primitives'
import Icon from '../ui/Icon'
import { fmtRelative } from '../lib/format'
import type { Enhancement, Run, RunStats } from '../lib/types'
import { useDebounced } from '../lib/hooks'
import { useRoute } from '../lib/router'

const PAGE = 24
const TABS = 'history-tabs'

const PROVIDERS = [
  { value: 'all', label: 'All' }, { value: 'muapi', label: 'MuAPI' },
  { value: 'replicate', label: 'Replicate' }, { value: 'wavespeed', label: 'WaveSpeed' },
]
const ORDERS: { value: 'newest' | 'top'; label: string }[] = [{ value: 'newest', label: 'Newest' }, { value: 'top', label: 'Top rated' }]
const STATUSES = [
  { value: 'all', label: 'Any status' }, { value: 'completed', label: 'Completed' },
  { value: 'processing', label: 'Processing' }, { value: 'queued', label: 'Queued' },
  { value: 'submitted', label: 'Submitted' }, { value: 'failed', label: 'Failed' },
  { value: 'canceled', label: 'Canceled' },
]
const RATINGS = [
  { value: 'all', label: 'Any rating' }, { value: 'rated', label: 'Rated' }, { value: 'unrated', label: 'Unrated' },
  { value: '5', label: '5★ and up' }, { value: '4', label: '4★ and up' }, { value: '3', label: '3★ and up' },
]

/** D1 stores 'YYYY-MM-DD HH:MM:SS' in UTC, so a day comparison is a prefix compare. */
function withinRange(created: string, from: string, to: string) {
  const day = String(created || '').slice(0, 10)
  if (!day) return true
  if (from && day < from) return false
  if (to && day > to) return false
  return true
}

export default function HistoryPage() {
  const { toast } = useToast()
  const { navigate } = useRoute()
  const [tab, setTab] = useState<'runs' | 'enhancements'>('runs')
  const [runs, setRuns] = useState<Run[]>([])
  const [total, setTotal] = useState(0)
  const [enhancements, setEnhancements] = useState<Enhancement[]>([])
  const [enhLoading, setEnhLoading] = useState(false)
  const [stats, setStats] = useState<RunStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [provider, setProvider] = useState('all')
  const [order, setOrder] = useState<'newest' | 'top'>('newest')
  const [status, setStatus] = useState('all')
  const [rating, setRating] = useState('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [q, setQ] = useState('')
  const [upscaleFor, setUpscaleFor] = useState<string | null>(null)
  const debouncedQ = useDebounced(q, 300)

  const reqId = useRef(0)
  const runsRef = useRef<Run[]>([])
  useEffect(() => { runsRef.current = runs }, [runs])

  const query = useCallback((limit: number, offset: number) => {
    const out: Record<string, string> = { limit: String(limit), offset: String(offset), order }
    if (provider !== 'all') out.provider = provider
    if (status !== 'all') out.status = status
    if (rating === 'rated') out.rated = '1'
    else if (rating === 'unrated') out.unrated = '1'
    else if (rating !== 'all') out.min_rating = rating
    // Ignored by a Worker that does not support them yet; the same range is
    // applied below so the list is correct either way.
    if (from) out.since = `${from} 00:00:00`
    if (to) out.until = `${to} 23:59:59`
    if (debouncedQ) out.model_like = debouncedQ
    return out
  }, [provider, order, status, rating, from, to, debouncedQ])

  const load = useCallback(async (limit = PAGE) => {
    const id = ++reqId.current
    setLoading(true); setError(null)
    try {
      const r = await fetchRuns(query(limit, 0))
      if (id !== reqId.current) return
      setRuns(r.runs); setTotal(r.total)
    } catch (e) {
      if (id !== reqId.current) return
      setRuns([]); setTotal(0); setError((e as Error).message)
    } finally {
      if (id === reqId.current) setLoading(false)
    }
  }, [query])

  const loadMore = useCallback(async () => {
    const id = reqId.current
    setLoadingMore(true)
    try {
      const r = await fetchRuns(query(PAGE, runsRef.current.length))
      if (id !== reqId.current) return
      setRuns((prev) => [...prev, ...r.runs]); setTotal(r.total)
    } catch (e) {
      toast('Could not load more runs', 'error', (e as Error).message)
    } finally {
      if (id === reqId.current) setLoadingMore(false)
    }
  }, [query, toast])

  const loadStats = useCallback(() => {
    fetchStats().then(setStats).catch(() => setStats(null))
  }, [])

  useEffect(() => { load() }, [load])
  useEffect(loadStats, [loadStats])

  useEffect(() => {
    if (tab !== 'enhancements') return
    let live = true
    setEnhLoading(true)
    fetchEnhancements({ limit: '60', ...(debouncedQ ? { model_like: debouncedQ } : {}) })
      .then((r) => { if (live) setEnhancements(r.enhancements) })
      .catch(() => { if (live) setEnhancements([]) })
      .finally(() => { if (live) setEnhLoading(false) })
    return () => { live = false }
  }, [tab, debouncedQ])

  const visible = useMemo(
    () => (from || to ? runs.filter((r) => withinRange(r.created_at, from, to)) : runs),
    [runs, from, to],
  )
  const filtered = provider !== 'all' || status !== 'all' || rating !== 'all' || !!from || !!to || !!debouncedQ
  const hasMore = runs.length < total

  function clearFilters() {
    setProvider('all'); setStatus('all'); setRating('all'); setFrom(''); setTo(''); setQ('')
  }

  /** Re-run without touching GeneratePage: it restores its draft and last model from localStorage. */
  function rerun(r: Run) {
    const prompt = promptOf(r)
    try {
      if (prompt) localStorage.setItem('studio.prompt', JSON.stringify(prompt))
      localStorage.setItem('studio.lastModel', JSON.stringify(`${r.provider}:${r.model}`))
    } catch { /* storage unavailable */ }
    toast('Sent to the composer', 'info', prompt
      ? 'Prompt and model are pre-filled — review them before generating.'
      : 'The model is pre-selected; this run had no prompt.')
    navigate('generate')
  }

  const refresh = () => { load(Math.max(PAGE, runsRef.current.length)); loadStats() }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <PageHeader icon="clock" title="History" description="Every run and every enhanced prompt, with ratings, notes and archived outputs."
        actions={<IconButton icon="refresh" label="Refresh history" onClick={refresh} />} />

      <div className="flex flex-wrap items-center gap-2">
        <Segmented role="tablist" id={TABS} value={tab} onChange={setTab} label="History views"
          options={[{ value: 'runs', label: 'Runs', icon: 'play' }, { value: 'enhancements', label: 'Enhancements', icon: 'sparkles' }]} />
        {tab === 'runs' ? (
          <>
            <Segmented size="sm" value={provider} onChange={setProvider} options={PROVIDERS} label="Provider" />
            <Segmented size="sm" value={order} onChange={setOrder} options={ORDERS} label="Sort order" />
            <Select aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value)} className="h-9 w-auto text-micro">
              {STATUSES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </Select>
            <Select aria-label="Filter by rating" value={rating} onChange={(e) => setRating(e.target.value)} className="h-9 w-auto text-micro">
              {RATINGS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </Select>
            <Input type="date" aria-label="From date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-9 w-auto text-micro" />
            <Input type="date" aria-label="To date" value={to} onChange={(e) => setTo(e.target.value)} className="h-9 w-auto text-micro" />
            {filtered ? <Button size="sm" variant="ghost" onClick={clearFilters}><Icon name="x" size={13} /> Clear filters</Button> : null}
          </>
        ) : null}
        <div className="relative ml-auto w-full min-w-40 sm:w-64">
          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-t3"><Icon name="search" size={14} /></span>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by model…" aria-label="Filter by model" className="h-9 pl-8 text-micro" />
        </div>
      </div>

      {error ? <Banner tone="crit" title="Could not load history" action={<Button size="sm" variant="ghost" onClick={() => load()}>Retry</Button>}>{error}</Banner> : null}

      {stats ? (
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            { k: 'Runs', v: stats.runs.toLocaleString() },
            { k: 'Archived', v: stats.with_r2.toLocaleString() },
            { k: 'Avg rating', v: stats.avg_rating != null ? stats.avg_rating.toFixed(2) : '—' },
            { k: 'Enhancements', v: stats.enhancements.toLocaleString() },
          ].map((s) => (
            <div key={s.k} className="panel px-3 py-2">
              <dt className="text-micro text-t3">{s.k}</dt>
              <dd className="text-h3 font-bold tabular-nums text-t1">{s.v}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {tab === 'runs' ? (
        <TabPanel id={TABS} value="runs">
          <HistoryGrid
            runs={visible}
            loading={loading}
            onChanged={() => load(Math.max(PAGE, runsRef.current.length))}
            onRerun={rerun}
            onUpscale={(url) => setUpscaleFor(url)}
            emptyAction={filtered
              ? <Button size="sm" variant="secondary" onClick={clearFilters}>Clear filters</Button>
              : <Button size="sm" variant="primary" onClick={() => navigate('generate')}><Icon name="play" size={13} /> Generate something</Button>}
            emptyTitle={filtered ? 'No runs match these filters' : 'No runs yet'}
            emptyDescription={filtered ? 'Loosen or clear the filters above to see more runs.' : undefined}
          />
          {!loading && runs.length ? (
            <div className="flex flex-wrap items-center justify-center gap-3 py-1">
              <p className="text-micro text-t3">
                Showing {visible.length.toLocaleString()} of {total.toLocaleString()} run{total === 1 ? '' : 's'}
                {visible.length !== runs.length ? ' (date filter applied to the loaded runs)' : ''}
              </p>
              {hasMore ? (
                <Button size="sm" variant="secondary" onClick={loadMore} loading={loadingMore}>
                  Load {Math.min(PAGE, total - runs.length)} more
                </Button>
              ) : null}
            </div>
          ) : null}
        </TabPanel>
      ) : (
        <TabPanel id={TABS} value="enhancements">
          {enhLoading ? (
            <div aria-busy="true" className="flex flex-col gap-2">
              <span className="sr-only">Loading enhancements…</span>
              {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-20" />)}
            </div>
          ) : enhancements.length === 0 ? (
            <EmptyState icon="sparkles" title="No enhancements yet"
              action={<Button size="sm" variant="primary" onClick={() => navigate('generate')}><Icon name="play" size={13} /> Open the composer</Button>}>
              Enhanced prompts are saved here with the provider that produced them.
            </EmptyState>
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
                      <p className="mb-1 flex items-center gap-1 text-micro font-bold tracking-wider text-accent-soft uppercase">
                        Enhanced
                        <CopyButton text={e.enhanced_prompt} label="Copy enhanced prompt" className="ml-auto" />
                      </p>
                      <p className="text-micro whitespace-pre-wrap text-t2">{e.enhanced_prompt}</p>
                    </div>
                  </div>
                </details>
              ))}
            </div>
          )}
        </TabPanel>
      )}

      <UpscaleDialog open={!!upscaleFor} sourceUrl={upscaleFor} onClose={() => setUpscaleFor(null)} />
    </div>
  )
}
