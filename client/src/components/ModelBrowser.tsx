import { useMemo, useState } from 'react'
import type { Model, ProviderId, ProviderInfo } from '../lib/types'
import { Badge, EmptyState, IconButton, Input, ProviderBadge, Segmented, Skeleton } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { fmtMoney } from '../lib/format'

const GROUP_ICON: Record<string, string> = { image: 'image', video: 'video', audio: 'audio', '3d': 'cube', text: 'text' }

export default function ModelBrowser({
  models, total, providers, loading, selectedKey, onSelect, onSync, syncing, query, setQuery,
}: {
  models: Model[]
  total: number
  providers: ProviderInfo[]
  loading: boolean
  selectedKey: string | null
  onSelect: (m: Model) => void
  onSync: () => void
  syncing: boolean
  query: string
  setQuery: (q: string) => void
}) {
  const [providerFilter, setProviderFilter] = useState<'all' | ProviderId>('all')
  const [groupFilter, setGroupFilter] = useState('all')
  const [categoryFilter, setCategoryFilter] = useState('all')

  const categories = useMemo(() => ['all', ...new Set(models.map((m) => m.category).filter(Boolean))], [models])
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return models.filter((m) =>
      (providerFilter === 'all' || m.provider === providerFilter) &&
      (groupFilter === 'all' || m.group_of === groupFilter) &&
      (categoryFilter === 'all' || m.category === categoryFilter) &&
      (!q || `${m.name} ${m.id} ${m.family || ''} ${m.description || ''}`.toLowerCase().includes(q)),
    )
  }, [models, providerFilter, groupFilter, categoryFilter, query])
  const shown = visible.slice(0, 300)
  const configured = providers.filter((p) => p.configured).map((p) => p.id)

  return (
    <div className="flex min-h-0 flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-t3"><Icon name="search" size={15} /></span>
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search models, families…" className="pl-8" aria-label="Search models" />
        </div>
        <IconButton icon="refresh" label="Sync catalog from providers" onClick={onSync} disabled={syncing} className={cn(syncing && 'animate-[spin_1s_linear_infinite]')} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Segmented size="sm" value={providerFilter} onChange={setProviderFilter}
          options={[{ value: 'all', label: 'All' }, ...providers.map((p) => ({ value: p.id, label: p.label }))]} />
        <Segmented size="sm" value={groupFilter} onChange={setGroupFilter}
          options={[{ value: 'all', label: 'Any' }, { value: 'image', label: 'Image', icon: 'image' }, { value: 'video', label: 'Video', icon: 'video' }, { value: 'audio', label: 'Audio', icon: 'audio' }, { value: '3d', label: '3D', icon: 'cube' }]} />
      </div>
      <div className="flex items-center gap-2">
        <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} aria-label="Filter by category"
          className="well h-8 w-full px-2 text-micro text-t2">
          {categories.map((c) => <option key={c} value={c}>{c === 'all' ? 'All categories' : c}</option>)}
        </select>
        <span className="shrink-0 text-micro text-t3">{visible.length.toLocaleString()}</span>
      </div>

      <div className="-mr-1 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pr-1">
        {loading ? (
          Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-14 w-full" />)
        ) : shown.length === 0 ? (
          <EmptyState icon="search" title="No models match">Loosen the filters, or sync the catalog if a provider is empty.</EmptyState>
        ) : shown.map((m) => {
          const key = `${m.provider}:${m.id}`
          const active = key === selectedKey
          return (
            <button key={key} onClick={() => onSelect(m)}
              className={cn('group flex w-full items-start gap-2.5 rounded-xl border px-2.5 py-2 text-left transition-colors',
                active ? 'border-accent/50 bg-accent/10' : 'border-transparent hover:border-line hover:bg-s2')}>
              <span className={cn('mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg border',
                active ? 'border-accent/40 bg-accent/15 text-accent-soft' : 'border-line bg-s2 text-t3 group-hover:text-t2')}>
                <Icon name={GROUP_ICON[m.group_of || ''] || 'text'} size={14} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-fine font-semibold text-t1">{m.name}</span>
                  {m.run_count > 0 ? <Badge tone="neutral" className="shrink-0">{m.run_count}</Badge> : null}
                </span>
                <span className="mt-0.5 flex items-center gap-1.5 text-micro text-t3">
                  <ProviderBadge provider={m.provider} className="!py-0" />
                  <span className="truncate">{m.family || m.category || 'model'}</span>
                  {m.cost ? <span className="ml-auto shrink-0 tabular-nums">{fmtMoney(m.cost, m.cost_currency)}</span> : null}
                </span>
              </span>
            </button>
          )
        })}
        {visible.length > shown.length ? (
          <p className="py-2 text-center text-micro text-t3">{shown.length} of {visible.length.toLocaleString()} shown. Refine the search.</p>
        ) : null}
      </div>
      {total ? <p className="text-micro text-t3">{total.toLocaleString()} models in the catalog · {configured.length ? `keys: ${configured.join(', ')}` : 'no provider keys configured'}</p> : null}
    </div>
  )
}
