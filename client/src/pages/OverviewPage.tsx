import { useCallback, useEffect, useState } from 'react'
import { fetchBalances, fetchHealth, fetchOverview, setManualBalance } from '../lib/api'
import type { Balance, Overview, RunStats } from '../lib/types'
import { Badge, Banner, Button, Field, Input, Modal, PageHeader, ProviderBadge, Skeleton, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { fmtMoney } from '../lib/format'

export default function OverviewPage({ onNavigate }: { onNavigate: (page: string) => void }) {
  const { toast } = useToast()
  const [overview, setOverview] = useState<Overview | null>(null)
  const [balances, setBalances] = useState<Record<string, Balance>>({})
  const [health, setHealth] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [manualFor, setManualFor] = useState<string | null>(null)
  const [manualValue, setManualValue] = useState('')
  const [manualError, setManualError] = useState<string | null>(null)
  // /api/overview already carries the shared aggregates: one request, not two.
  const stats: RunStats | null = overview?.stats ?? null

  const load = useCallback((refresh = false) => {
    if (refresh) setRefreshing(true); else setLoading(true)
    Promise.all([
      fetchOverview().then(setOverview).catch(() => setOverview(null)),
      fetchBalances(refresh).then((r) => setBalances(r.balances)).catch(() => setBalances({})),
      fetchHealth().then(setHealth).catch(() => setHealth(null)),
    ]).finally(() => { setLoading(false); setRefreshing(false) })
  }, [])
  useEffect(() => { load() }, [load])

  async function saveManual() {
    if (!manualFor) return
    const trimmed = manualValue.trim()
    const value = trimmed === '' ? null : Number(trimmed)
    if (value !== null && !Number.isFinite(value)) { setManualError('Enter a number, or leave empty to clear it.'); return }
    setManualError(null)
    try {
      await setManualBalance(manualFor, value)
      toast('Balance saved', 'success', manualFor)
      setManualFor(null); setManualValue('')
      load(true)
    } catch (e) {
      toast('Save failed', 'error', (e as Error).message)
    }
  }

  // A partial payload (an older Worker, a truncated response) must not blank the page.
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString() : '—')
  const tiles: { k: string; v: string; go?: string }[] = [
    { k: 'Runs', v: count(stats?.runs), go: 'history' },
    { k: 'Archived files', v: count(stats?.with_r2), go: 'files' },
    { k: 'Enhancements', v: count(stats?.enhancements), go: 'history' },
    { k: 'LoRAs', v: count(stats?.loras), go: 'loras' },
    { k: 'Avg rating', v: typeof stats?.avg_rating === 'number' ? stats.avg_rating.toFixed(2) : '—' },
    { k: 'Recorded spend', v: typeof stats?.spend?.total_usd === 'number' ? fmtMoney(stats.spend.total_usd, 'USD') : '—' },
  ]

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4">
      <PageHeader icon="grid" title="Overview" description="Provider balances, studio totals and quick links."
        actions={<Button size="sm" variant="secondary" loading={refreshing} onClick={() => load(true)}><Icon name="refresh" size={13} /> Refresh balances</Button>} />

      {health?.auth?.mode === 'unconfigured' ? (
        <Banner tone="crit" title="The API gate is not configured" action={<Button size="sm" variant="ghost" onClick={() => onNavigate('settings')}>Settings</Button>}>
          Set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD, or AUTH_MODE=open for an unprotected LAN deployment.
        </Banner>
      ) : null}

      <section className="flex flex-col gap-2" aria-labelledby="overview-providers">
        <h2 id="overview-providers" className="text-h3 font-bold text-t1">Providers</h2>
        {loading && !overview ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-busy="true">
            <span className="sr-only">Loading providers…</span>
            {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-32" />)}
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {(overview?.providers || []).map((p) => {
              const b = balances[p.id]
              const manual = b?.manual?.value
              const live = b?.balance
              return (
                <article key={p.id} className="panel flex flex-col gap-2 p-3" aria-label={`${p.label} provider`}>
                  <header className="flex items-center gap-2">
                    <ProviderBadge provider={p.id} />
                    <span className="text-fine font-bold text-t1">{p.label}</span>
                    <Badge tone={p.configured ? 'pass' : 'warn'} className="ml-auto">{p.configured ? 'key set' : 'no key'}</Badge>
                  </header>
                  <div className="flex flex-wrap items-end gap-2">
                    {live != null ? (
                      <p className="text-h2 font-bold tabular-nums text-t1">
                        {fmtMoney(live, b?.currency === 'USD' ? 'USD' : undefined)}
                        {b?.currency && b.currency !== 'USD' ? <span className="ml-1 text-micro font-normal text-t3">{b.currency}</span> : null}
                      </p>
                    ) : manual != null ? (
                      <p className="text-h2 font-bold tabular-nums text-t1">{fmtMoney(manual, 'USD')} <span className="text-micro font-normal text-t3">manual</span></p>
                    ) : (
                      <p className="text-fine text-t3">{b?.error || b?.hint || (b?.source === 'unconfigured' ? 'Not configured' : 'No balance API')}</p>
                    )}
                    {b?.cached ? <Badge tone="neutral">cached</Badge> : null}
                  </div>
                  <footer className="mt-auto flex flex-wrap items-center gap-1.5">
                    <Button size="sm" variant="secondary" onClick={() => onNavigate('generate')}><Icon name="play" size={12} /> Generate</Button>
                    {p.id === 'replicate' ? (
                      <Button size="sm" variant="ghost" onClick={() => { setManualFor(p.id); setManualValue(String(manual ?? '')); setManualError(null) }}>
                        <Icon name="text" size={12} /> Manual balance
                      </Button>
                    ) : null}
                    {b?.billingUrl ? (
                      <a href={b.billingUrl} target="_blank" rel="noreferrer"
                        className="ml-auto inline-flex items-center gap-1 text-micro text-info hover:underline">
                        Billing <Icon name="external" size={11} />
                      </a>
                    ) : null}
                  </footer>
                </article>
              )
            })}
          </div>
        )}
      </section>

      <section className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="panel flex flex-col gap-3 p-3">
          <h2 className="flex items-center gap-2 text-h3 font-bold text-t1"><Icon name="grid" size={16} /> Studio</h2>
          <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {tiles.map((t) => (
              <li key={t.k}>
                {t.go ? (
                  <button type="button" onClick={() => onNavigate(t.go!)}
                    className="flex h-full w-full flex-col gap-0.5 rounded-xl border border-line bg-s2 px-3 py-2.5 text-left transition-colors hover:border-line2 focus-visible:border-accent">
                    <span className="text-micro text-t3">{t.k}</span>
                    <span className="text-h3 font-bold tabular-nums text-t1">{t.v}</span>
                  </button>
                ) : (
                  <div className="flex h-full w-full flex-col gap-0.5 rounded-xl border border-line bg-s2 px-3 py-2.5">
                    <span className="text-micro text-t3">{t.k}</span>
                    <span className="text-h3 font-bold tabular-nums text-t1">{t.v}</span>
                  </div>
                )}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-1.5 text-micro text-t3">
            <Badge tone={health?.has_r2 ? 'pass' : 'warn'} icon="cloud">R2 {health?.has_r2 ? 'bound' : 'missing'}</Badge>
            <Badge tone="neutral" icon="grid">{health?.models ?? 0} models</Badge>
            {health?.synced_at ? <span className="ml-auto">Last catalog sync {health.synced_at}</span> : null}
          </div>
          {stats?.spend?.by_provider?.length ? (
            <div className="flex flex-col gap-1 border-t border-line pt-2">
              <h3 className="text-micro font-bold tracking-wider text-t3 uppercase">Spend by provider</h3>
              <ul className="flex flex-col gap-0.5 text-micro">
                {stats.spend.by_provider.map((s) => (
                  <li key={s.provider} className="flex items-center gap-2">
                    <ProviderBadge provider={s.provider} />
                    <span className="ml-auto tabular-nums text-t2">{fmtMoney(s.usd, 'USD')}</span>
                    <span className="w-16 text-right tabular-nums text-t3">{s.c} runs</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        <div className="panel flex flex-col gap-3 p-3">
          <h2 className="flex items-center gap-2 text-h3 font-bold text-t1"><Icon name="link" size={16} /> Billing &amp; docs</h2>
          <ul className="flex flex-col gap-1">
            {(overview?.links || []).map((l) => (
              <li key={l.id}>
                <a href={l.url} target="_blank" rel="noreferrer"
                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-fine text-t2 hover:bg-s2 hover:text-t1">
                  <Icon name="external" size={13} className="text-t3" /> {l.title}
                </a>
              </li>
            ))}
          </ul>
          {stats?.top_rated_models?.length ? (
            <div className="flex flex-col gap-1">
              <h3 className="text-micro font-bold tracking-wider text-t3 uppercase">Top rated models</h3>
              <ul className="flex flex-col gap-1">
                {stats.top_rated_models.slice(0, 5).map((m) => (
                  <li key={m.model} className="flex items-center gap-2 text-micro">
                    <span className="truncate text-t2" title={m.model}>{m.model.split('/').pop()}</span>
                    <span className="ml-auto shrink-0 text-warn" aria-label={`${m.avg.toFixed(1)} stars`}>{'★'.repeat(Math.round(m.avg))}</span>
                    <span className="shrink-0 text-t3">{m.c} runs</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </section>

      <Modal open={!!manualFor} onClose={() => setManualFor(null)} title={`Manual balance · ${manualFor ?? ''}`}
        footer={<>
          <Button variant="ghost" onClick={() => setManualFor(null)}>Cancel</Button>
          <Button variant="primary" onClick={saveManual}>Save</Button>
        </>}>
        <Field label="Balance (USD)" hint="from the billing page" error={manualError} description="Replicate has no public balance API. Leave empty to clear.">
          <Input type="number" step="0.01" value={manualValue} onChange={(e) => setManualValue(e.target.value)} placeholder="e.g. 42.50" inputMode="decimal" />
        </Field>
      </Modal>
    </div>
  )
}
