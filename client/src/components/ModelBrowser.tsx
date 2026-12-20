import type { Model, ProviderId, ProviderInfo } from '../lib/types'
import { Badge, Button, EmptyState, IconButton, Input, ProviderBadge, Segmented, Skeleton } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { fmtMoney } from '../lib/format'

const GROUP_ICON: Record<string, string> = { image: 'image', video: 'video', audio: 'audio', '3d': 'cube', text: 'text' }

export interface ModelFilters {
  provider: 'all' | ProviderId
  group: string
  category: string
}

/**
 * The catalog list. Filtering, searching and paging happen on the server, so
 * this component only renders the page it was given and asks for more.
 */
export default function ModelBrowser({
  models, total, providers, loading, selectedKey, onSelect, onSync, syncing, query, setQuery,
  filters, setFilters, categories, hasMore, loadingMore, onLoadMore, compact,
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
  filters: ModelFilters
  setFilters: (f: ModelFilters | ((p: ModelFilters) => ModelFilters)) => void
  categories: string[]
  hasMore: boolean
  loadingMore?: boolean
  onLoadMore: () => void
  /** A sheet has no fixed height to fill; the list scrolls on its own. */
  compact?: boolean
}) {
  const configured = providers.filter((p) => p.configured).map((p) => p.id)
  const filtered = filters.provider !== 'all' || filters.group !== 'all' || filters.category !== 'all' || !!query.trim()

  return (
    <div className="flex min-h-0 flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-t3"><Icon name="search" size={15} /></span>
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search models, families…"
            className="pl-8" aria-label="Search models" type="search" />
        </div>
        <IconButton icon="refresh" label="Sync catalog from providers" onClick={onSync} disabled={syncing} className={cn(syncing && 'animate-[spin_1s_linear_infinite]')} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Segmented size="sm" value={filters.provider} label="Filter by provider"
          onChange={(provider) => setFilters((f) => ({ ...f, provider, category: 'all' }))}
          options={[{ value: 'all' as const, label: 'All' }, ...providers.map((p) => ({ value: p.id, label: p.label }))]} />
        <Segmented size="sm" value={filters.group} label="Filter by modality"
          onChange={(group) => setFilters((f) => ({ ...f, group, category: 'all' }))}
          options={[{ value: 'all', label: 'Any' }, { value: 'image', label: 'Image', icon: 'image' }, { value: 'video', label: 'Video', icon: 'video' }, { value: 'audio', label: 'Audio', icon: 'audio' }, { value: '3d', label: '3D', icon: 'cube' }]} />
      </div>
      <div className="flex items-center gap-2">
        <select value={filters.category} onChange={(e) => setFilters((f) => ({ ...f, category: e.target.value }))} aria-label="Filter by category"
          className="well h-8 w-full px-2 text-micro text-t2 select-chevron appearance-none pr-7">
          {['all', ...categories.filter((c) => c && c !== 'all')].map((c) => <option key={c} value={c}>{c === 'all' ? 'All categories' : c}</option>)}
        </select>
        <span className="shrink-0 text-micro text-t3" aria-live="polite">{models.length.toLocaleString()}{total > models.length ? ` / ${total.toLocaleString()}` : ''}</span>
      </div>

      <div className={cn('-mr-1 flex min-h-0 flex-col gap-1 overflow-y-auto pr-1', compact ? 'max-h-[60dvh]' : 'flex-1')}
        role="listbox" aria-label="Models">
        {loading ? (
          Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-14 w-full" />)
        ) : models.length === 0 ? (
          <EmptyState icon="search" title="No models match">
            {filtered ? 'Loosen the filters or the search.' : 'Sync the catalog if a provider is empty.'}
          </EmptyState>
        ) : models.map((m) => {
          const key = `${m.provider}:${m.id}`
          const active = key === selectedKey
          return (
            <button key={key} role="option" aria-selected={active} onClick={() => onSelect(m)}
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
        {hasMore ? (
          <Button size="sm" variant="ghost" onClick={onLoadMore} loading={loadingMore} className="mt-1 w-full">
            Load more · {models.length.toLocaleString()} of {total.toLocaleString()}
          </Button>
        ) : null}
      </div>
      {total ? (
        <p className="text-micro text-t3">
          {total.toLocaleString()} models in the catalog · {configured.length ? `keys: ${configured.join(', ')}` : 'no provider keys configured'}
        </p>
      ) : null}
    </div>
  )
}
