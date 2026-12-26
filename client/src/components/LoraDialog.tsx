import { useEffect, useMemo, useState } from 'react'
import type { Lora, Model, ProviderId, ResolveResult } from '../lib/types'
import { deleteCustomLora, fetchCustomLoras, fetchLibrary, fetchVerifications, renameCustomLora, resolveLoraUrl, saveCustomLora } from '../lib/api'
import { insertFormat, normName, providerVerifiedPairs, setCentralVerified, tierFor } from '../lib/lora'
import { Badge, Button, EmptyState, Field, IconButton, Input, Modal, ProviderBadge, Segmented, Spinner, Textarea, useConfirm, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'

const TIER_UI = {
  verified: { label: 'Verified', tone: 'pass', icon: 'check' },
  likely: { label: 'Likely', tone: 'warn', icon: 'dot' },
  no: { label: 'Unlikely', tone: 'crit', icon: 'x' },
} as const

export default function LoraDialog({ open, onClose, model, loraParam, onInsert }: {
  open: boolean
  onClose: () => void
  model: Model | null
  /** The model's LoRA parameter, when it declares one. */
  loraParam?: string | null
  onInsert: (value: string, entry: Lora) => void
}) {
  const { toast } = useToast()
  const confirm = useConfirm()
  const [library, setLibrary] = useState<Lora[]>([])
  const [verified, setVerified] = useState<{ lora_id: string; model_id: string; app: string }[]>([])
  const [loading, setLoading] = useState(false)
  const [q, setQ] = useState('')
  const [tab, setTab] = useState<'library' | 'custom' | 'add'>('library')
  const [nsfw, setNsfw] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [selected, setSelected] = useState<Lora | null>(null)
  const [renameTarget, setRenameTarget] = useState<Lora | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renaming, setRenaming] = useState(false)

  // add-from-URL
  const [url, setUrl] = useState('')
  const [resolving, setResolving] = useState(false)
  const [resolved, setResolved] = useState<ResolveResult | null>(null)
  const [candidate, setCandidate] = useState<number>(0)
  const [error, setError] = useState<string | null>(null)

  const app: ProviderId = model?.provider || 'muapi'

  async function load() {
    setLoading(true)
    try {
      const [lib, cus, verifs] = await Promise.all([fetchLibrary(), fetchCustomLoras(), fetchVerifications().catch(() => ({ verifications: [] }))])
      setCentralVerified(providerVerifiedPairs(verifs.verifications as any, app))
      setVerified((verifs.verifications as any) || [])
      const merged: Lora[] = [
        ...(lib.loras || []).map((l) => ({ ...l, custom: false })),
        ...(cus.loras || []).map((l) => ({ ...l, custom: true })),
      ]
      setLibrary(merged)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    if (!open) return
    setSelected(null)
    setRenameTarget(null)
    setError(null)
    load()
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => {
    const query = q.trim().toLowerCase()
    return library
      // "Mine" is the user's own adapters; "Library" is the seeded central one.
      .filter((l) => (tab === 'custom' ? !!l.custom : !l.custom))
      .filter((l) => (nsfw ? true : !l.nsfw))
      .map((l) => ({ l, tier: tierFor(model, l, app) }))
      .filter(({ l, tier }) => (showAll || tier !== 'no') && (!query || `${l.name} ${l.repo || ''} ${l.base_model || ''}`.toLowerCase().includes(query)))
      .sort((a, b) => {
        const rank = (t: string | null) => (t === 'verified' ? 0 : t === 'likely' ? 1 : 2)
        return rank(a.tier) - rank(b.tier) || a.l.name.localeCompare(b.l.name)
      })
  }, [library, q, nsfw, showAll, model, app, tab])

  /** The models this adapter has really run on, for the row's link line. */
  const provenOn = (l: Lora) => [...new Set(verified
    .filter((v) => normName(v.lora_id) === normName(l.id) || normName(v.lora_id) === normName(l.repo || ''))
    .map((v) => v.model_id))]

  async function doResolve() {
    if (!url.trim()) return
    setResolving(true); setError(null); setResolved(null); setCandidate(0)
    try {
      const r = await resolveLoraUrl(url.trim())
      setResolved(r)
      if (r.warnings?.length) toast('Resolved with warnings', 'info', r.warnings.join(' · '))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setResolving(false)
    }
  }

  async function saveResolved() {
    if (!resolved) return
    const file = resolved.candidates[candidate]
    if (!file) return
    try {
      const entry = {
        source: resolved.source, repo: resolved.repo, name: resolved.name, file: file.file,
        repo_url: resolved.repo_url, file_url: file.file_url, base_model: resolved.base_model,
        pipeline: resolved.pipeline, triggers: resolved.triggers, formats: resolved.formats,
        version_note: resolved.version_note || '', nsfw: resolved.nsfw,
      }
      const saved = await saveCustomLora(entry as any)
      toast(saved.deduplicated ? 'Already in your library' : 'LoRA saved', 'success', resolved.name)
      setResolved(null); setUrl(''); setTab('custom')
      await load()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  async function removeCustom(l: Lora) {
    if (!l.customId) return
    const ok = await confirm({
      title: 'Delete this adapter?',
      description: `"${l.name}" is removed from your custom LoRAs. The central library is not affected.`,
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!ok) return
    try {
      await deleteCustomLora(l.customId)
      toast('Adapter deleted', 'success', l.name)
      if (selected?.customId === l.customId) setSelected(null)
      await load()
    } catch (e) {
      toast('Delete failed', 'error', (e as Error).message)
    }
  }

  function rename(l: Lora) {
    if (!l.customId) return
    setRenameTarget(l)
    setRenameValue(l.name)
  }

  async function saveRename() {
    if (!renameTarget?.customId) return
    const name = renameValue.trim()
    if (!name) return
    if (name === renameTarget.name) { setRenameTarget(null); return }
    setRenaming(true)
    try {
      await renameCustomLora(renameTarget.customId, name)
      toast('Adapter renamed', 'success', name)
      setRenameTarget(null)
      await load()
    } catch (e) {
      toast('Rename failed', 'error', (e as Error).message)
    } finally {
      setRenaming(false)
    }
  }

  function insert(l: Lora) {
    const fmt = insertFormat(app, l)
    if (!fmt) { toast('Nothing to insert', 'error', 'This LoRA has no usable file URL.'); return }
    onInsert(fmt.value, l)
    onClose()
  }

  return (
    <>
    <Modal open={open} onClose={onClose} title="LoRA library" wide
      footer={selected ? <>
        <span className="mr-auto min-w-0 flex-1 wrap-anywhere text-micro text-t3">{selected.name}</span>
        <Button variant="ghost" onClick={() => setSelected(null)}>Back</Button>
        <Button variant="primary" onClick={() => insert(selected)}><Icon name="plus" size={14} /> Add to model</Button>
      </> : undefined}>
      <div className="flex flex-col gap-3">
        {/* The link this dialog is part of: which model, and where the adapter will be written. */}
        {model ? (
          <div className="rounded-xl border border-line bg-s2 p-2.5">
            <p className="flex flex-wrap items-center gap-1.5 text-micro text-t3">
              Adapting <ProviderBadge provider={app} className="!py-0" />
            </p>
            <p className="wrap-anywhere text-fine font-semibold text-t1">{model.name}</p>
            {loraParam ? (
              <p className="text-micro text-t2">A chosen adapter is written to the model’s <code className="font-mono text-t1">{loraParam}</code> input.</p>
            ) : (
              <p className="text-micro text-warn">This model declares no LoRA input, so a chosen reference is appended to the prompt instead of a parameter.</p>
            )}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Segmented value={tab} onChange={setTab} label="LoRA sources" options={[
            { value: 'library', label: 'Library', icon: 'palette' },
            { value: 'custom', label: 'Mine', icon: 'star' },
            { value: 'add', label: 'Add from URL', icon: 'link' },
          ]} />
          {tab !== 'add' ? (
            <div className="relative min-w-40 flex-1">
              <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-t3"><Icon name="search" size={14} /></span>
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search adapters…" aria-label="Search adapters" type="search" className="h-9 pl-8 text-micro" />
            </div>
          ) : null}
        </div>

        {tab === 'add' ? (
          <div className="flex flex-col gap-3">
            <Field label="HuggingFace or CivitAI URL" hint="model page, file URL, or civitai:ID@VERSION">
              <div className="flex gap-2">
                <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://huggingface.co/owner/repo" onKeyDown={(e) => e.key === 'Enter' && doResolve()} />
                <Button variant="primary" onClick={doResolve} loading={resolving} disabled={!url.trim()}>Resolve</Button>
              </div>
            </Field>
            {error ? <p className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-micro text-crit">{error}</p> : null}
            {resolved ? (
              <div className="flex flex-col gap-3 rounded-xl border border-line bg-s2 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-fine font-bold text-t1">{resolved.name}</span>
                  <Badge tone={resolved.source === 'hf' ? 'info' : 'warn'}>{resolved.source}</Badge>
                  {resolved.base_model ? <Badge tone="neutral">{resolved.base_model}</Badge> : null}
                  {resolved.nsfw ? <Badge tone="crit">NSFW</Badge> : null}
                  {resolved.triggers.length ? <Badge tone="accent">trigger: {resolved.triggers[0]}</Badge> : null}
                </div>
                <div className="flex flex-col gap-1.5">
                  {resolved.candidates.map((c, i) => (
                    <label key={c.file} className={cn('flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-micro', candidate === i ? 'border-accent/50 bg-accent/10' : 'border-line hover:bg-s3')}>
                      <input type="radio" name="candidate" checked={candidate === i} onChange={() => setCandidate(i)} className="accent-accent" />
                      <span className="min-w-0 flex-1 wrap-anywhere font-mono text-t2">{c.file}</span>
                      {c.recommended ? <Badge tone="pass">recommended</Badge> : null}
                    </label>
                  ))}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <a href={resolved.repo_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-micro text-info hover:underline"><Icon name="external" size={12} /> {resolved.repo_url}</a>
                  <Button variant="primary" size="sm" onClick={saveResolved}><Icon name="plus" size={13} /> Save to library</Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : loading ? (
          <div className="grid place-items-center py-12"><Spinner /></div>
        ) : rows.length === 0 ? (
          <EmptyState icon="palette" title={tab === 'custom' ? 'No custom adapters yet' : 'Library is empty'}>
            {tab === 'custom' ? 'Add one from a HuggingFace or CivitAI URL.' : 'Seed the central library in D1, or add adapters from URL.'}
          </EmptyState>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1.5 text-micro text-t3"><input type="checkbox" checked={nsfw} onChange={(e) => setNsfw(e.target.checked)} className="accent-accent" /> Show NSFW</label>
              <label className="flex items-center gap-1.5 text-micro text-t3"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} className="accent-accent" /> Show incompatible</label>
            </div>
            <p className="text-micro text-t3">
              <span className="text-pass">Verified</span>: a finished run used this adapter with this model.{' '}
              <span className="text-warn">Likely</span>: same base family and pipeline.{' '}
              <span className="text-crit">Unlikely</span>: another family, or a version gap.
            </p>
            <div className="flex max-h-[46dvh] flex-col gap-1 overflow-y-auto pr-1">
              {rows.map(({ l, tier }) => {
                const t = tier ? TIER_UI[tier] : null
                const proven = provenOn(l)
                const intended = String(l[`${app}_model` as 'muapi_model'] || '').trim()
                return (
                  <div key={l.id + String(l.customId || '')}
                    className={cn('flex items-start gap-2 rounded-lg border px-2.5 py-2', selected?.id === l.id ? 'border-accent/50 bg-accent/10' : 'border-line hover:bg-s2')}>
                    <button type="button" aria-pressed={selected?.id === l.id} className="flex min-w-0 flex-1 items-start gap-2 text-left" onClick={() => setSelected(l)}>
                      <span className="min-w-0">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="wrap-anywhere text-fine font-semibold text-t1">{l.name}</span>
                          {l.nsfw ? <Badge tone="crit" className="!px-1 !py-0">NSFW</Badge> : null}
                          {l.custom ? <Badge tone="accent" className="!px-1 !py-0">custom</Badge> : null}
                        </span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-micro text-t3">
                          <span className="wrap-anywhere">{l.base_model || 'unstamped'}</span>
                          {t ? <Badge tone={t.tone} className="shrink-0"><Icon name={t.icon} size={10} /> {t.label}</Badge> : null}
                        </span>
                        {proven.length ? <span className="mt-0.5 block wrap-anywhere text-micro text-t3">ran on {proven.join(', ')}</span> : null}
                        {intended && intended !== model?.id && !proven.includes(intended) ? <span className="mt-0.5 block wrap-anywhere text-micro text-t3">meant for {intended}</span> : null}
                      </span>
                    </button>
                    {l.custom ? (
                      <>
                        <IconButton icon="text" label="Rename" onClick={() => rename(l)} />
                        <IconButton icon="trash" label="Delete" onClick={() => removeCustom(l)} className="hover:text-crit" />
                      </>
                    ) : null}
                    <IconButton icon="plus" label="Insert" onClick={() => insert(l)} />
                  </div>
                )
              })}
            </div>
          </>
        )}
        {error && tab !== 'add' ? <p role="alert" className="text-micro text-crit">{error}</p> : null}
      </div>
    </Modal>
    <Modal open={!!renameTarget} onClose={() => setRenameTarget(null)} title="Rename adapter"
      footer={<>
        <Button variant="ghost" onClick={() => setRenameTarget(null)}>Cancel</Button>
        <Button variant="primary" onClick={saveRename} loading={renaming} disabled={!renameValue.trim()}>Save</Button>
      </>}>
      <Field label="Name" required>
        <Input value={renameValue} onChange={(e) => setRenameValue(e.target.value)} maxLength={200}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveRename() } }} />
      </Field>
    </Modal>
    </>
  )
}
