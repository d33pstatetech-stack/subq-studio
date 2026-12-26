import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchCustomLoras, fetchEvidence, fetchLibrary, fetchVerifications, copyToClipboard } from '../lib/api'
import type { Lora } from '../lib/types'
import { Badge, Button, EmptyState, Input, PageHeader, ProviderBadge, Segmented, Skeleton, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { normName } from '../lib/lora'
import { useRoute } from '../lib/router'

const PROVIDER_FIELDS = [
  { app: 'muapi', field: 'muapi_model', label: 'MuAPI' },
  { app: 'replicate', field: 'replicate_model', label: 'Replicate' },
  { app: 'wavespeed', field: 'wavespeed_model', label: 'WaveSpeed' },
] as const

export default function LorasPage() {
  const { toast } = useToast()
  const { navigate } = useRoute()
  const [library, setLibrary] = useState<Lora[]>([])
  const [custom, setCustom] = useState<Lora[]>([])
  const [verifs, setVerifs] = useState<{ lora_id: string; model_id: string; app: string }[]>([])
  const [evidence, setEvidence] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [q, setQ] = useState('')
  const [tab, setTab] = useState<'library' | 'custom' | 'evidence'>('library')

  const load = useCallback(() => {
    setLoading(true)
    Promise.all([
      fetchLibrary().then((r) => setLibrary(r.loras)).catch(() => setLibrary([])),
      fetchCustomLoras().then((r) => setCustom(r.loras)).catch(() => setCustom([])),
      fetchVerifications().then((r) => setVerifs(r.verifications)).catch(() => setVerifs([])),
      fetchEvidence().then(setEvidence).catch(() => setEvidence(null)),
    ]).finally(() => setLoading(false))
  }, [])
  useEffect(load, [load])

  const rows = useMemo(() => {
    const list = tab === 'custom' ? custom : library
    const query = q.trim().toLowerCase()
    return query ? list.filter((l) => `${l.name} ${l.repo || ''} ${l.base_model || ''}`.toLowerCase().includes(query)) : list
  }, [tab, library, custom, q])

  const verifiedFor = (l: Lora) => verifs.filter((v) => normName(v.lora_id) === normName(l.id) || normName(v.lora_id) === normName(l.repo || ''))

  /** The composer restores the last model from localStorage, so a model link needs no route parameter. */
  function openInGenerate(app: string, modelId: string) {
    try { localStorage.setItem('studio.lastModel', JSON.stringify(`${app}:${modelId}`)) } catch { /* storage unavailable */ }
    toast('Model selected in the composer', 'info', 'Attach this adapter from the LoRA dialog, or review an earlier run in History.')
    navigate('generate')
  }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <PageHeader icon="palette" title="LoRAs" description="The central library, your own adapters, and the model pairs that real runs have proven."
        actions={<Button size="sm" variant="ghost" onClick={load} aria-label="Refresh adapters"><Icon name="refresh" size={14} /> Refresh</Button>} />

      <div className="flex flex-wrap items-center gap-2">
        <Segmented value={tab} onChange={setTab} label="LoRA views" options={[
          { value: 'library', label: `Library (${library.length})`, icon: 'palette' },
          { value: 'custom', label: `Mine (${custom.length})`, icon: 'star' },
          { value: 'evidence', label: 'Evidence', icon: 'bolt' },
        ]} />
        {tab !== 'evidence' ? (
          <div className="relative ml-auto w-full min-w-40 sm:w-64">
            <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-t3"><Icon name="search" size={14} /></span>
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search adapters…" aria-label="Search adapters" type="search" className="h-9 pl-8 text-micro" />
          </div>
        ) : null}
      </div>

      {loading ? <div className="flex flex-col gap-2">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-14" />)}</div>
        : tab === 'evidence' ? (
          <EvidencePanel evidence={evidence} />
        ) : rows.length === 0 ? (
          <EmptyState icon="palette" title={tab === 'custom' ? 'No custom adapters yet' : 'The central library is empty'}>
            Add adapters from a HuggingFace or CivitAI URL in the Generate → LoRA dialog, or seed `lora_library` in D1.
          </EmptyState>
        ) : (
          <div className="flex flex-col gap-1.5">
            {rows.map((l) => {
              const v = verifiedFor(l)
              const targets = PROVIDER_FIELDS
                .map(({ app, field, label }) => ({ app, label, model: String(l[field] || '').trim() }))
                .filter((t) => t.model)
              return (
                <div key={l.id + String(l.customId || '')} className="panel flex items-start gap-2.5 px-3 py-2">
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-s2 text-t3"><Icon name="palette" size={14} /></span>
                  <div className="min-w-0 flex-1">
                    {/* Names and repos wrap in full: an adapter is identified by them. */}
                    <p className="flex flex-wrap items-center gap-1.5 text-fine font-semibold text-t1">
                      <span className="wrap-anywhere">{l.name}</span>
                      {l.nsfw ? <Badge tone="crit">NSFW</Badge> : null}
                      {l.custom ? <Badge tone="accent">custom</Badge> : null}
                    </p>
                    <p className="wrap-anywhere text-micro text-t3">{l.repo || l.id} · {l.base_model || 'unstamped'}</p>
                    {l.triggers?.length ? <p className="wrap-anywhere text-micro text-t3">trigger: {l.triggers.join(', ')}</p> : null}
                    <details className="mt-1">
                      <summary className="cursor-pointer text-micro text-t2">
                        Models and weights{targets.length || v.length ? ` · ${targets.length + v.length} linked` : ''}
                      </summary>
                      <div className="mt-1.5 flex flex-col gap-2 rounded-lg bg-s2 p-2">
                        {targets.length ? (
                          <div className="flex flex-col gap-1">
                            <p className="text-micro font-bold tracking-wider text-t3 uppercase">Intended model</p>
                            <ul className="flex flex-col gap-1">
                              {targets.map((t) => (
                                <li key={t.app} className="flex flex-wrap items-center gap-2 text-micro">
                                  <ProviderBadge provider={t.app} className="!py-0" />
                                  <span className="min-w-0 flex-1 wrap-anywhere text-t2">{t.model}</span>
                                  <Button size="sm" variant="ghost" onClick={() => openInGenerate(t.app, t.model)}>
                                    <Icon name="play" size={12} /> Open in Generate
                                  </Button>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        <div className="flex flex-col gap-1">
                          <p className="text-micro font-bold tracking-wider text-t3 uppercase">Proven by a run</p>
                          {v.length ? (
                            <ul className="flex flex-col gap-1">
                              {v.map((row) => (
                                <li key={`${row.app}:${row.model_id}`} className="flex flex-wrap items-center gap-2 text-micro">
                                  <ProviderBadge provider={row.app} className="!py-0" />
                                  <span className="min-w-0 flex-1 wrap-anywhere text-t2">{row.model_id}</span>
                                  <Button size="sm" variant="ghost" onClick={() => openInGenerate(row.app, row.model_id)}>
                                    <Icon name="play" size={12} /> Open in Generate
                                  </Button>
                                </li>
                              ))}
                            </ul>
                          ) : <p className="text-micro text-t3">No recorded run with this adapter yet.</p>}
                        </div>
                        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-micro">
                          <dt className="text-t3">Base model</dt><dd className="wrap-anywhere text-t2">{l.base_model || 'unstamped'}</dd>
                          <dt className="text-t3">Pipeline</dt><dd className="text-t2">{l.pipeline || 'text-to-image'}</dd>
                          {l.file ? (<><dt className="text-t3">Weights</dt><dd className="wrap-anywhere font-mono text-t2">{l.file}</dd></>) : null}
                          {l.repo_url ? (<><dt className="text-t3">Source</dt><dd className="wrap-anywhere"><a href={l.repo_url} target="_blank" rel="noreferrer" className="text-info hover:underline">{l.repo_url}</a></dd></>) : null}
                          {l.note ? (<><dt className="text-t3">Note</dt><dd className="wrap-anywhere text-t2">{l.note}</dd></>) : null}
                        </dl>
                      </div>
                    </details>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {[...new Set(v.map((x) => x.app))].slice(0, 3).map((app) => <ProviderBadge key={app} provider={app} />)}
                    {v.length ? <Badge tone="pass"><Icon name="check" size={10} /> {v.length}</Badge> : null}
                    <Button size="sm" variant="ghost" aria-label={`Copy the file URL for ${l.name}`} onClick={async () => {
                      const url = l.file_url || l.formats?.muapi || ''
                      if (!url) { toast('No file URL', 'error', 'This adapter has no weight file URL stored.'); return }
                      const copied = await copyToClipboard(url)
                      toast(copied ? 'Copied' : 'Could not copy', copied ? 'success' : 'error', url)
                    }}>
                      <Icon name="copy" size={13} />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
    </div>
  )
}

function EvidencePanel({ evidence }: { evidence: any }) {
  if (!evidence) return <EmptyState icon="bolt" title="No evidence data yet">Rate runs 4–5★ and the proven LoRA ↔ model pairs appear here.</EmptyState>
  const pairs: any[] = Array.isArray(evidence.pairs) ? evidence.pairs : []
  const scanned = evidence.scanned || {}
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[
          { k: 'Rated 4★+', v: Number(scanned.runs_rated_4_plus ?? 0).toLocaleString() },
          { k: 'With LoRAs', v: Number(scanned.runs_with_loras ?? 0).toLocaleString() },
          { k: 'Refs resolved', v: `${scanned.refs_resolved ?? 0}/${scanned.refs_seen ?? 0}` },
          { k: 'Proven pairs', v: `${scanned.pairs_green ?? 0}/${scanned.pairs ?? 0}` },
        ].map((s) => (
          <div key={s.k} className="panel px-3 py-2">
            <p className="text-micro text-t3">{s.k}</p>
            <p className="text-h3 font-bold tabular-nums text-t1">{s.v}</p>
          </div>
        ))}
      </div>
      <p className="text-micro text-t3">
        Green needs {evidence.min_runs} runs at 4★+, with either {evidence.min_solo} solo run or 3+ runs averaging 4.5★.
        Evidence is derived from ratings, never guessed.
      </p>
      {pairs.length === 0 ? <EmptyState icon="bolt" title="No proven pairs yet" /> : (
        <div className="flex flex-col gap-1.5">
          {pairs.map((p) => (
            <div key={`${p.lora_id}-${p.model}`} className="panel flex items-start gap-2.5 px-3 py-2">
              <span className={p.green ? 'text-pass' : 'text-t3'}><Icon name={p.green ? 'check' : 'dot'} size={15} /></span>
              <div className="min-w-0 flex-1">
                <p className="wrap-anywhere text-fine font-semibold text-t1">{p.lora_id}</p>
                <p className="wrap-anywhere text-micro text-t3">on {p.model}</p>
              </div>
              <Badge tone="neutral" className="shrink-0">{p.runs} runs</Badge>
              <Badge tone="warn" className="shrink-0">{Number(p.avg_rating ?? 0).toFixed(2)}★</Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
