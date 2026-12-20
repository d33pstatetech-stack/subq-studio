import { useEffect, useId, useRef, useState } from 'react'
import type { ParamSchema, ParamSpec, ProviderId } from '../lib/types'
import { isR2Ref, r2Ref, r2RefKey, storageFileUrl, storageList, storageUpload } from '../lib/api'
import { getParamType, isLoraParam, sliderBounds } from '../lib/params'
import { Badge, Button, Field, IconButton, Input, Modal, Select, Spinner, Textarea, Toggle } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { isDataUri, mediaKind, shortAssetName } from '../lib/format'

const LORA_FIELD = isLoraParam

/** What an entry in a media field can be. */
type Ref = { kind: 'url'; url: string } | { kind: 'r2'; key: string } | { kind: 'data'; raw: string; size: number }

function toRef(v: unknown): Ref | null {
  const s = String(v ?? '').trim()
  if (!s) return null
  if (isR2Ref(s)) return { kind: 'r2', key: r2RefKey(s) }
  if (isDataUri(s)) return { kind: 'data', raw: s, size: s.length }
  return { kind: 'url', url: s }
}

function refValue(r: Ref): string {
  return r.kind === 'r2' ? r2Ref(r.key) : r.kind === 'url' ? r.url : r.raw
}

/* ─────────── media input: upload → R2, paste a URL, or pick from storage ─────────── */

/**
 * Storage picks are kept as `r2://<key>` references — the key is the source of
 * truth and the provider URL is resolved when the run is submitted, so a
 * presigned link can never expire between picking a file and generating.
 */
function MediaInput({ value, onChange, provider, multiple, label }: {
  value: unknown
  onChange: (v: unknown) => void
  provider: ProviderId
  multiple?: boolean
  label: string
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const refs = (multiple ? (Array.isArray(value) ? value : value ? [value] : []) : (value ? [value] : []))
    .map(toRef)
    .filter((r): r is Ref => !!r)

  const commit = (next: Ref[]) => onChange(multiple ? next.map(refValue).filter(Boolean) : (refValue(next[0] ?? { kind: 'url', url: '' }) || ''))

  async function upload(files: FileList | null) {
    const f = files?.[0]
    if (!f) return
    setBusy(true); setError(null)
    try {
      const key = `uploads/${new Date().toISOString().slice(0, 10)}/${Date.now()}-${f.name.replace(/[^a-z0-9._-]+/gi, '-').slice(0, 80)}`
      await storageUpload(key, f)
      commit(multiple ? [...refs, { kind: 'r2', key }] : [{ kind: 'r2', key }])
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const setAt = (i: number, r: Ref) => {
    const next = [...refs]
    next[i] = r
    commit(next)
  }

  const addDraft = () => {
    const v = draft.trim()
    if (!v) return
    commit(multiple ? [...refs, { kind: 'url', url: v }] : [{ kind: 'url', url: v }])
    setDraft('')
  }

  return (
    <div className="flex flex-col gap-1.5">
      {refs.map((r, i) => (
        <div key={`${i}-${r.kind}-${r.kind === 'r2' ? r.key : r.kind === 'url' ? r.url : 'data'}`} className="flex items-center gap-2">
          {r.kind === 'data' ? (
            <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-line bg-s2 text-t3"><Icon name="file" size={15} /></span>
          ) : (
            <Preview src={r.kind === 'r2' ? storageFileUrl(r.key) : r.url} />
          )}
          {r.kind === 'url' ? (
            <Input value={r.url} onChange={(e) => setAt(i, { kind: 'url', url: e.target.value })} placeholder="https://…"
              aria-label={`${label} URL ${i + 1}`} className="h-9 flex-1 font-mono text-micro" />
          ) : r.kind === 'r2' ? (
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-mono text-micro text-t2" title={r.key}>{r.key}</span>
              <span className="text-micro text-t3">stored in R2 · resolved to a fresh URL when you generate</span>
            </span>
          ) : (
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-micro text-t2">Inline data URI</span>
              <span className="text-micro text-t3">{Math.round(r.size / 1024).toLocaleString()} KB · never shown or edited as text</span>
            </span>
          )}
          <IconButton icon="x" label={`Remove ${label} ${i + 1}`} onClick={() => commit(refs.filter((_, j) => j !== i))} />
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-1.5">
        <input ref={fileRef} type="file" accept="image/*,video/*,audio/*" className="hidden" onChange={(e) => upload(e.target.files)} />
        <Button size="sm" variant="subtle" onClick={() => fileRef.current?.click()} disabled={busy} loading={busy}>
          <Icon name="upload" size={13} /> Upload
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setPickerOpen(true)}><Icon name="cloud" size={13} /> Storage</Button>
        {(multiple || !refs.length) ? (
          <div className="flex min-w-40 flex-1 items-center gap-1">
            <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="or paste a URL…" aria-label={`Paste a ${label} URL`}
              className="h-8 flex-1 text-micro"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addDraft() } }} />
            {draft.trim() ? <IconButton icon="plus" label="Add this URL" onClick={addDraft} /> : null}
          </div>
        ) : null}
      </div>
      {error ? <p role="alert" className="text-micro text-crit">{error}</p> : null}
      <StoragePicker open={pickerOpen} onClose={() => setPickerOpen(false)} label={label}
        onPick={(key) => { commit(multiple ? [...refs, { kind: 'r2', key }] : [{ kind: 'r2', key }]); setPickerOpen(false) }} />
    </div>
  )
}

function Preview({ src }: { src: string }) {
  const kind = mediaKind(src)
  if (kind === 'image') return <img src={src} alt="" className="size-10 shrink-0 rounded-lg border border-line object-cover" />
  return (
    <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-line bg-s2 text-t3">
      <Icon name={kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : 'file'} size={15} />
    </span>
  )
}

function StoragePicker({ open, onClose, onPick, label }: { open: boolean; onClose: () => void; onPick: (key: string) => void; label: string }) {
  const [prefix, setPrefix] = useState('')
  const [objects, setObjects] = useState<{ key: string; size: number }[]>([])
  const [folders, setFolders] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setLoading(true); setError(null)
    storageList({ prefix })
      .then((r) => { setObjects(r.objects); setFolders(r.folders); setCursor(r.truncated ? r.cursor : null) })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false))
  }, [open, prefix])

  const crumbs = prefix.split('/').filter(Boolean)

  return (
    <Modal open={open} onClose={onClose} title={`Pick ${label} from storage`} wide>
      <div className="flex flex-col gap-3">
        <nav className="flex min-w-0 items-center gap-1 overflow-x-auto text-micro" aria-label="Storage folders">
          <button type="button" className="shrink-0 rounded px-1.5 py-1 font-semibold text-t2 hover:bg-s2 hover:text-t1" onClick={() => setPrefix('')}>root</button>
          {crumbs.map((c, i) => (
            <span key={i} className="flex items-center gap-1">
              <Icon name="chevronRight" size={12} className="text-t3" />
              <button type="button" className="max-w-40 truncate rounded px-1.5 py-1 text-t2 hover:bg-s2 hover:text-t1"
                onClick={() => setPrefix(crumbs.slice(0, i + 1).join('/') + '/')}>{c}</button>
            </span>
          ))}
        </nav>
        {error ? <p role="alert" className="text-micro text-crit">{error}</p> : null}
        {loading ? <div className="grid place-items-center py-10"><Spinner /></div> : (
          <div className="max-h-80 overflow-y-auto rounded-xl border border-line">
            {folders.map((f) => (
              <button key={f} type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-fine text-t2 hover:bg-s2" onClick={() => setPrefix(f)}>
                <Icon name="folder" size={14} className="text-warn" /> {f.slice(prefix.length)}
              </button>
            ))}
            {objects.map((o) => {
              const kind = mediaKind(o.key)
              return (
                <button key={o.key} type="button" onClick={() => onPick(o.key)}
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-s2">
                  {kind === 'image'
                    ? <img src={storageFileUrl(o.key)} alt="" loading="lazy" className="size-8 shrink-0 rounded border border-line object-cover" />
                    : <span className="grid size-8 shrink-0 place-items-center rounded border border-line bg-s2 text-t3"><Icon name={kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : 'file'} size={13} /></span>}
                  <span className="min-w-0 flex-1 truncate font-mono text-micro text-t2">{o.key.slice(prefix.length) || shortAssetName(o.key)}</span>
                  <Badge tone="neutral">{(o.size / 1024 / 1024).toFixed(1)} MB</Badge>
                </button>
              )
            })}
            {!folders.length && !objects.length ? <p className="px-3 py-6 text-center text-micro text-t3">Empty folder.</p> : null}
          </div>
        )}
        {cursor ? <p className="text-center text-micro text-t3">More objects exist in this folder; open a subfolder to narrow it.</p> : null}
      </div>
    </Modal>
  )
}

/* ─────────── the form ─────────── */

export default function ParamForm({ schema, params, onChange, provider, showPrompt, errors }: {
  schema: ParamSchema
  params: Record<string, unknown>
  onChange: (name: string, value: unknown) => void
  provider: ProviderId
  /** Render the model's own `prompt` parameter (the composer owns it otherwise). */
  showPrompt?: boolean
  /** Inline messages per parameter name; rendered by Field with aria-invalid. */
  errors?: Record<string, string>
}) {
  const entries = Object.entries(schema.params || {})
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const advancedId = useId()

  if (!entries.length) {
    return (
      <p className="rounded-xl border border-dashed border-line px-3 py-6 text-center text-micro text-t3">
        This model publishes no parameter schema. The prompt is sent as-is.
      </p>
    )
  }

  // Primary = required or prompt/lora-ish; everything else folds under Advanced.
  const primary = entries.filter(([n, s]) => s.required || n === 'prompt' || LORA_FIELD(n, s) || n === 'aspect_ratio' || n === 'resolution' || n === 'duration')
  const advanced = entries.filter(([n, s]) => !primary.some(([p]) => p === n))

  const render = ([name, spec]: [string, ParamSpec]) => {
    const v = params[name] ?? spec.default ?? ''
    const type = getParamType(name, spec)
    const label = spec.title || name.replace(/_/g, ' ')
    const error = errors?.[name]

    if (name === 'prompt') {
      if (!showPrompt) return null // the composer owns the prompt
      return (
        <Field key={name} label={label} required={spec.required} error={error} description={spec.description}>
          <Textarea rows={3} value={String(v)} onChange={(e) => onChange(name, e.target.value)} placeholder="What should this stage do?" />
        </Field>
      )
    }

    if (LORA_FIELD(name, spec)) {
      return (
        <Field key={name} label={label} group required={spec.required} error={error}
          description="Adapter weights: a repo (owner/name), a file URL, or a JSON list of {path, scale} entries.">
          <LoraField value={v} onChange={(x) => onChange(name, x)} provider={provider} label={label} />
        </Field>
      )
    }

    switch (type) {
      case 'select':
        return (
          <Field key={name} label={label} required={spec.required} error={error} description={spec.description}>
            <Select value={String(v)} onChange={(e) => onChange(name, e.target.value)}>
              {!spec.required ? <option value="">(default)</option> : null}
              {(spec.options || []).map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
            </Select>
          </Field>
        )
      case 'boolean':
        return <BooleanField key={name} name={name} label={label} spec={spec} value={v} onChange={(x) => onChange(name, x)} error={error} />
      case 'range': {
        const bounds = sliderBounds(name, spec)
        if (!bounds) return (
          <Field key={name} label={label} required={spec.required} error={error} description={spec.description}>
            <Input type="number" min={spec.min} max={spec.max} value={String(v)} onChange={(e) => onChange(name, e.target.value)} />
          </Field>
        )
        const num = Number(v === '' ? bounds.min : v)
        return (
          <Field key={name} label={label} hint={String(num)} error={error} description={spec.description}>
            <input type="range" min={bounds.min} max={bounds.max} step={bounds.step} value={Number.isFinite(num) ? num : bounds.min}
              onChange={(e) => onChange(name, Number(e.target.value))} className="h-2 w-full accent-accent" />
          </Field>
        )
      }
      case 'number':
        return (
          <Field key={name} label={label} required={spec.required} error={error} description={spec.description}>
            <Input type="number" min={spec.min} max={spec.max} value={String(v)} onChange={(e) => onChange(name, e.target.value)} />
          </Field>
        )
      case 'image':
        return (
          <Field key={name} label={label} group required={spec.required} error={error} description={spec.description}>
            <MediaInput value={v} onChange={(x) => onChange(name, x)} provider={provider} label={label} />
          </Field>
        )
      case 'image_array':
        return (
          <Field key={name} label={label} group required={spec.required} error={error} description={spec.description}>
            <MediaInput value={v} onChange={(x) => onChange(name, x)} provider={provider} multiple label={label} />
          </Field>
        )
      default:
        return (
          <Field key={name} label={label} required={spec.required} error={error} description={spec.description}>
            {String(spec.description || '').length > 90
              ? <Textarea rows={3} value={String(v)} onChange={(e) => onChange(name, e.target.value)} />
              : <Input value={String(v)} onChange={(e) => onChange(name, e.target.value)} placeholder={spec.format === 'uri' ? 'https://…' : ''} />}
          </Field>
        )
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {primary.map(render)}
      {advanced.length ? (
        <div className="rounded-xl border border-line">
          <button type="button" onClick={() => setAdvancedOpen((x) => !x)} aria-expanded={advancedOpen} aria-controls={advancedId}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-micro font-semibold text-t3 hover:text-t2">
            <Icon name={advancedOpen ? 'chevronDown' : 'chevronRight'} size={13} />
            Advanced · {advanced.length} parameter{advanced.length > 1 ? 's' : ''}
          </button>
          {advancedOpen ? <div id={advancedId} className="flex flex-col gap-3 border-t border-line p-3">{advanced.map(render)}</div> : null}
        </div>
      ) : null}
    </div>
  )
}

function BooleanField({ name, label, spec, value, onChange, error }: {
  name: string; label: string; spec: ParamSpec; value: unknown; onChange: (v: boolean) => void; error?: string
}) {
  const id = useId()
  return (
    <div className={cn('flex items-center justify-between gap-3 rounded-xl border bg-s1 px-3 py-2.5', error ? 'border-crit/40' : 'border-line')}>
      <div className="min-w-0">
        <p id={`${id}-label`} className="text-fine font-semibold text-t2 capitalize">{label}</p>
        {spec.description ? <p id={`${id}-desc`} className="mt-0.5 line-clamp-2 text-micro text-t3">{spec.description}</p> : null}
        {error ? <p role="alert" className="mt-0.5 text-micro text-crit">{error}</p> : null}
      </div>
      <Toggle checked={value === true || value === 'true' || value === 1} onChange={onChange} label={label}
        describedBy={spec.description ? `${id}-desc` : undefined} />
    </div>
  )
}

/** LoRA-weight fields: a list of {path, scale} entries, or one plain reference. */
function LoraField({ value, onChange, provider, label }: { value: unknown; onChange: (v: unknown) => void; provider: ProviderId; label: string }) {
  const serialize = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? '', null, 2))
  const [text, setText] = useState(() => serialize(value))
  const last = useRef(value)
  // Only re-read the field when the value changed from the outside (the LoRA
  // dialog appending an entry), never in response to our own keystrokes.
  useEffect(() => {
    if (value === last.current) return
    last.current = value
    setText(serialize(value))
  }, [value])

  const jsonMode = Array.isArray(value) || (typeof value === 'object' && value !== null) || (typeof value === 'string' && /^[[{]/.test(value.trim()))

  if (jsonMode) {
    // lora_list objects are edited as JSON text; normalization happens server-side.
    return (
      <Textarea rows={4} value={text} aria-label={`${label} entries (JSON)`} className="font-mono text-micro"
        onChange={(e) => {
          const t = e.target.value
          setText(t)
          let next: unknown = t
          try { next = JSON.parse(t) } catch { /* keep the raw text until it parses */ }
          last.current = next
          onChange(next)
        }} />
    )
  }
  return (
    <div className="flex flex-col gap-1.5">
      <Input value={String(value ?? '')} onChange={(e) => { last.current = e.target.value; onChange(e.target.value) }} aria-label={`${label} reference`}
        placeholder="https://huggingface.co/…/resolve/main/….safetensors or owner/repo" className="font-mono text-micro" />
      <MediaInput value={value} onChange={onChange} provider={provider} label={label} />
    </div>
  )
}
