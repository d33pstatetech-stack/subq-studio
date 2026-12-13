import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchCustomLoras, fetchEvidence, fetchLibrary, fetchVerifications } from '../lib/api'
import type { Lora } from '../lib/types'
import { Badge, Button, EmptyState, Input, ProviderBadge, Segmented, Skeleton, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { normName } from '../lib/lora'

export default function LorasPage() {
  const { toast } = useToast()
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

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented value={tab} onChange={setTab} options={[
          { value: 'library', label: `Library (${library.length})`, icon: 'palette' },
          { value: 'custom', label: `Mine (${custom.length})`, icon: 'star' },
          { value: 'evidence', label: 'Evidence', icon: 'bolt' },
        ]} />
        {tab !== 'evidence' ? (
          <div className="relative ml-auto w-full min-w-40 sm:w-64">
            <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-t3"><Icon name="search" size={14} /></span>
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search adapters…" className="h-9 pl-8 text-micro" />
          </div>
        ) : null}
        <Button size="sm" variant="ghost" onClick={load} aria-label="Refresh"><Icon name="refresh" size={14} /></Button>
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
              return (
                <div key={l.id + String(l.customId || '')} className="panel flex items-center gap-2.5 px-3 py-2">
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-s2 text-t3"><Icon name="palette" size={14} /></span>
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 truncate text-fine font-semibold text-t1">
                      {l.name}
                      {l.nsfw ? <Badge tone="crit">NSFW</Badge> : null}
                      {l.custom ? <Badge tone="accent">custom</Badge> : null}
                    </p>
                    <p className="truncate text-micro text-t3">{l.repo || l.id} · {l.base_model || 'unstamped'}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {[...new Set(v.map((x) => x.app))].slice(0, 3).map((app) => <ProviderBadge key={app} provider={app} />)}
                    {v.length ? <Badge tone="pass"><Icon name="check" size={10} /> {v.length}</Badge> : null}
                  </div>
                  <Button size="sm" variant="ghost" aria-label="Copy file URL" onClick={() => { navigator.clipboard?.writeText(l.file_url || l.formats?.muapi || ''); toast('Copied', 'success', l.file_url || l.formats?.muapi || '') }}>
                    <Icon name="copy" size={13} />
                  </Button>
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
          { k: 'Rated 4★+', v: scanned.runs_rated_4_plus ?? 0 },
          { k: 'With LoRAs', v: scanned.runs_with_loras ?? 0 },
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
            <div key={`${p.lora_id}-${p.model}`} className="panel flex items-center gap-2.5 px-3 py-2">
              <span className={p.green ? 'text-pass' : 'text-t3'}><Icon name={p.green ? 'check' : 'dot'} size={15} /></span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-fine font-semibold text-t1">{p.lora_id}</p>
                <p className="truncate text-micro text-t3">on {p.model}</p>
              </div>
              <Badge tone="neutral">{p.runs} runs</Badge>
              <Badge tone="warn">{p.avg_rating.toFixed(2)}★</Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
