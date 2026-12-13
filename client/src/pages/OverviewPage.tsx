import { useCallback, useEffect, useState } from 'react'
import { fetchBalances, fetchHealth, fetchOverview, fetchStats, setManualBalance } from '../lib/api'
import type { Balance, Overview, RunStats } from '../lib/types'
import { Badge, Button, EmptyState, Field, Input, Modal, ProviderBadge, Skeleton, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { fmtMoney } from '../lib/format'

export default function OverviewPage({ onNavigate }: { onNavigate: (page: string) => void }) {
  const { toast } = useToast()
  const [overview, setOverview] = useState<Overview | null>(null)
  const [balances, setBalances] = useState<Record<string, Balance>>({})
  const [stats, setStats] = useState<RunStats | null>(null)
  const [health, setHealth] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [manualFor, setManualFor] = useState<string | null>(null)
  const [manualValue, setManualValue] = useState('')

  const load = useCallback((refresh = false) => {
    setLoading(true)
    Promise.all([
      fetchOverview().then(setOverview).catch(() => setOverview(null)),
      fetchBalances(refresh).then((r) => setBalances(r.balances)).catch(() => setBalances({})),
      fetchStats().then(setStats).catch(() => setStats(null)),
      fetchHealth().then(setHealth).catch(() => setHealth(null)),
    ]).finally(() => setLoading(false))
  }, [])
  useEffect(() => load(), [load])

  async function saveManual() {
    if (!manualFor) return
    try {
      await setManualBalance(manualFor, manualValue === '' ? null : Number(manualValue))
      toast('Balance saved', 'success', manualFor)
      setManualFor(null); setManualValue('')
      load(true)
    } catch (e) {
      toast('Save failed', 'error', (e as Error).message)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-h3 font-bold text-t1">Providers</h2>
          <Button size="sm" variant="ghost" onClick={() => load(true)}><Icon name="refresh" size={13} /> Refresh balances</Button>
        </div>
        {loading && !overview ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-32" />)}</div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {(overview?.providers || []).map((p) => {
              const b = balances[p.id]
              return (
                <article key={p.id} className="panel flex flex-col gap-2 p-3">
                  <header className="flex items-center gap-2">
                    <ProviderBadge provider={p.id} />
                    <span className="text-fine font-bold text-t1">{p.label}</span>
                    <Badge tone={p.configured ? 'pass' : 'warn'} className="ml-auto">{p.configured ? 'key set' : 'no key'}</Badge>
                  </header>
                  <div className="flex items-end gap-2">
                    {b?.balance != null ? (
                      <p className="text-h2 font-bold tabular-nums text-t1">{fmtMoney(b.balance)}</p>
                    ) : b?.manual?.value != null ? (
                      <p className="text-h2 font-bold tabular-nums text-t1">{fmtMoney(b.manual.value)} <span className="text-micro font-normal text-t3">manual</span></p>
                    ) : (
                      <p className="text-fine text-t3">{b?.error || b?.hint || (b?.source === 'unconfigured' ? 'Not configured' : 'No balance API')}</p>
                    )}
                    {b?.cached ? <Badge tone="neutral">cached</Badge> : null}
                  </div>
                  <footer className="mt-auto flex items-center gap-1.5">
                    <Button size="sm" variant="secondary" onClick={() => onNavigate('generate')}><Icon name="play" size={12} /> Generate</Button>
                    {p.id === 'replicate' ? <Button size="sm" variant="ghost" onClick={() => { setManualFor(p.id); setManualValue(String(b?.manual?.value ?? '')) }}><Icon name="text" size={12} /> Manual</Button> : null}
                    {b?.billingUrl ? <a href={b.billingUrl} target="_blank" rel="noreferrer" className="ml-auto text-micro text-info hover:underline">billing</a> : null}
                  </footer>
                </article>
              )
            })}
          </div>
        )}
      </section>

      <section className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="panel flex flex-col gap-2 p-3">
          <h2 className="flex items-center gap-2 text-h3 font-bold text-t1"><Icon name="grid" size={16} /> Studio</h2>
          <dl className="grid grid-cols-2 gap-2">
            {[
              { k: 'Runs', v: stats?.runs, go: 'history' },
              { k: 'Archived files', v: stats?.with_r2, go: 'files' },
              { k: 'Enhancements', v: stats?.enhancements, go: 'history' },
              { k: 'Avg rating', v: stats?.avg_rating ?? '—', go: null },
            ].map((s) => (
              <button key={s.k} disabled={!s.go} onClick={() => s.go && onNavigate(s.go)}
                className="rounded-xl border border-line bg-s2 px-3 py-2.5 text-left disabled:opacity-100 enabled:hover:border-line2">
                <dt className="text-micro text-t3">{s.k}</dt>
                <dd className="text-h3 font-bold tabular-nums text-t1">{typeof s.v === 'number' ? s.v.toLocaleString() : (s.v ?? '—')}</dd>
              </button>
            ))}
          </dl>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-micro text-t3">
            <Badge tone={health?.has_r2 ? 'pass' : 'warn'} icon="cloud">R2 {health?.has_r2 ? 'bound' : 'missing'}</Badge>
            <Badge tone="neutral" icon="grid">{health?.models ?? 0} models</Badge>
            {overview?.storage?.r2 ? <Badge tone="pass">storage ready</Badge> : null}
          </div>
        </div>

        <div className="panel flex flex-col gap-2 p-3">
          <h2 className="flex items-center gap-2 text-h3 font-bold text-t1"><Icon name="link" size={16} /> Billing & docs</h2>
          <ul className="flex flex-col gap-1">
            {(overview?.links || []).map((l) => (
              <li key={l.id}>
                <a href={l.url} target="_blank" rel="noreferrer" className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-fine text-t2 hover:bg-s2 hover:text-t1">
                  <Icon name="external" size={13} className="text-t3" /> {l.title}
                </a>
              </li>
            ))}
          </ul>
          {stats?.top_rated_models?.length ? (
            <>
              <h3 className="mt-2 text-micro font-bold tracking-wider text-t3 uppercase">Top rated models</h3>
              <ul className="flex flex-col gap-1">
                {stats.top_rated_models.slice(0, 5).map((m) => (
                  <li key={m.model} className="flex items-center gap-2 text-micro">
                    <span className="truncate text-t2">{m.model.split('/').pop()}</span>
                    <span className="ml-auto shrink-0 text-warn">{'★'.repeat(Math.round(m.avg))}</span>
                    <span className="shrink-0 text-t3">{m.c} runs</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      </section>

      <Modal open={!!manualFor} onClose={() => setManualFor(null)} title={`Manual balance · ${manualFor ?? ''}`}
        footer={<><Button variant="ghost" onClick={() => setManualFor(null)}>Cancel</Button><Button variant="primary" onClick={saveManual}>Save</Button></>}>
        <Field label="Balance (USD)" hint="from the billing page">
          <Input type="number" step="0.01" value={manualValue} onChange={(e) => setManualValue(e.target.value)} placeholder="e.g. 42.50" />
        </Field>
      </Modal>
    </div>
  )
}
