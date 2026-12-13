import { useEffect, useRef, useState } from 'react'
import type { ParamSchema, ParamSpec, ProviderId } from '../lib/types'
import { storageFileUrl, storageList, storageResolve, storageUpload } from '../lib/api'
import { Badge, Button, Field, IconButton, Input, Modal, Select, Spinner, Textarea, Toggle } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { mediaKind } from '../lib/format'

/* ─────────── param classification (one copy, all providers) ─────────── */
export type ParamType = 'image' | 'image_array' | 'select' | 'range' | 'number' | 'boolean' | 'string'

export function getParamType(name: string, spec: ParamSpec = {} as ParamSpec): ParamType {
  if (name === 'image_url' || (name.includes('image') && spec.format === 'uri')) return 'image'
  if (name === 'images_list' || (name.includes('image') && spec.type === 'array')) return 'image_array'
  if (name === 'last_image' || name === 'image' || name === 'mask') return 'image'
  if (/(_image|_images|_mask)$/.test(name) && !/(size|data|seed|count|search|autofix)$/.test(name) && spec.type !== 'boolean' && spec.type !== 'number') {
    return spec.type === 'array' ? 'image_array' : 'image'
  }
  if (spec.options && spec.options.length > 0) return 'select'
  if (spec.type === 'number' && spec.min !== undefined && spec.max !== undefined) return 'range'
  if (isScaleParam(name, spec)) return 'range'
  if (spec.type === 'number') return 'number'
  if (spec.type === 'boolean') return 'boolean'
  return 'string'
}

export function isScaleParam(name: string, spec: ParamSpec = {} as ParamSpec): boolean {
  const t = String(spec?.type || '').toLowerCase()
  if (t !== 'number' && t !== 'integer') return false
  const n = String(name || '').toLowerCase()
  return /lora|adapter/.test(n) && /scale|strength/.test(n)
}

export function sliderBounds(name: string, spec: ParamSpec) {
  const lo = spec.min
  const hi = spec.max
  if (lo !== undefined && hi !== undefined && Number(hi) > Number(lo)) return { min: Number(lo), max: Number(hi), step: rangeStep(spec) }
  if (isScaleParam(name, spec)) return { min: 0, max: 2, step: 0.05 }
  return null
}

export function rangeStep(spec: ParamSpec): number {
  if (spec.step !== undefined && spec.step !== null) return Number(spec.step)
  const t = String(spec?.type || '').toLowerCase()
  if (t === 'integer') return 1
  const lo = Number(spec.min), hi = Number(spec.max)
  if (!(hi > lo) || !isFinite(hi - lo)) return 1
  const raw = (hi - lo) / 100
  const mag = 10 ** Math.floor(Math.log10(raw))
  const norm = raw / mag
  return (norm >= 5 ? 5 : norm >= 2 ? 2 : 1) * mag
}

/** True for an adapter INPUT (weights path), not an adapter STRENGTH. */
export function isLoraParam(name: string, spec: ParamSpec = {} as ParamSpec): boolean {
  const n = String(name || '').toLowerCase()
  const t = String(spec?.type || '').toLowerCase()
  if (t === 'number' || t === 'integer' || t === 'boolean') return false
  if (n === 'extra_lora' || n === 'extra_lora_weights' || /(^|_)replicate_weights$/.test(n)) return true
  if (/lora_weights|_lora_url$/.test(n)) return true
  if (/scale|strength|weight|multiplier/.test(n)) return false
  if (/lora|loras|adapter/.test(n)) return true
  if (t === 'array') {
    const items = JSON.stringify(spec?.items ?? {})
    if (/\$ref/i.test(items) && /lora/i.test(items)) return true
  }
  return false
}

const LORA_FIELD = isLoraParam as (n: string, s: ParamSpec) => boolean

/* ─────────── media input: upload → R2 → provider URL, or paste, or pick ─────────── */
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
  const fileRef = useRef<HTMLInputElement>(null)
  const urls: string[] = multiple ? (Array.isArray(value) ? (value as string[]) : value ? [String(value)] : []) : (value ? [String(value)] : [])

  async function upload(files: FileList | null) {
    const f = files?.[0]
    if (!f) return
    setBusy(true); setError(null)
    try {
      const key = `uploads/${new Date().toISOString().slice(0, 10)}/${Date.now()}-${f.name.replace(/[^a-z0-9._-]+/gi, '-').slice(0, 80)}`
      await storageUpload(key, f)
      const { url } = await storageResolve(key, provider)
      onChange(multiple ? [...urls, url] : url)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const setAt = (i: number, v: string) => {
    const next = [...urls]; next[i] = v
    onChange(multiple ? next.filter(Boolean) : v)
  }

  return (
    <div className="flex flex-col gap-1.5">
      {urls.map((u, i) => (
        <div key={`${i}-${u.slice(0, 40)}`} className="flex items-center gap-2">
          {mediaKind(u) === 'image'
            ? <img src={u} alt="" className="size-10 shrink-0 rounded-lg border border-line object-cover" />
            : <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-line bg-s2 text-t3"><Icon name={mediaKind(u) === 'video' ? 'video' : 'file'} size={15} /></span>}
          <Input value={u} onChange={(e) => setAt(i, e.target.value)} placeholder="https://…" className="h-9 flex-1 font-mono text-micro" />
          <IconButton icon="x" label="Remove" onClick={() => onChange(multiple ? urls.filter((_, j) => j !== i) : '')} />
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-1.5">
        <input ref={fileRef} type="file" accept="image/*,video/*,audio/*" className="hidden" onChange={(e) => upload(e.target.files)} />
        <Button size="sm" variant="subtle" onClick={() => fileRef.current?.click()} disabled={busy} loading={busy}>
          <Icon name="upload" size={13} /> Upload
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setPickerOpen(true)}><Icon name="cloud" size={13} /> Storage</Button>
        {(multiple || !urls.length) ? (
          <Input placeholder="or paste a URL…" className="h-8 min-w-40 flex-1 text-micro"
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return
              const v = (e.target as HTMLInputElement).value.trim()
              if (!v) return
              onChange(multiple ? [...urls, v] : v)
              ;(e.target as HTMLInputElement).value = ''
            }} />
        ) : null}
      </div>
      {error ? <p className="text-micro text-crit">{error}</p> : null}
      <StoragePicker open={pickerOpen} onClose={() => setPickerOpen(false)} provider={provider} label={label}
        onPick={(url) => { onChange(multiple ? [...urls, url] : url); setPickerOpen(false) }} />
    </div>
  )
}

function StoragePicker({ open, onClose, provider, onPick, label }: { open: boolean; onClose: () => void; provider: ProviderId; onPick: (url: string) => void; label: string }) {
  const [prefix, setPrefix] = useState('')
  const [objects, setObjects] = useState<{ key: string; size: number }[]>([])
  const [folders, setFolders] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [resolving, setResolving] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setLoading(true); setError(null)
    storageList({ prefix })
      .then((r) => { setObjects(r.objects); setFolders(r.folders) })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false))
  }, [open, prefix])

  async function pick(key: string) {
    setResolving(key)
    try {
      const { url } = await storageResolve(key, provider)
      onPick(url)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setResolving(null)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title={`Pick ${label} from storage`} wide>
      <div className="flex flex-col gap-3">
        <Input value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="prefix/ (folder path)" className="font-mono text-micro" />
        {error ? <p className="text-micro text-crit">{error}</p> : null}
        {loading ? <div className="grid place-items-center py-10"><Spinner /></div> : (
          <div className="max-h-80 overflow-y-auto rounded-xl border border-line">
            {prefix ? (
              <button className="flex w-full items-center gap-2 px-3 py-2 text-left text-fine text-t2 hover:bg-s2" onClick={() => setPrefix(prefix.replace(/[^/]+\/?$/, ''))}>
                <Icon name="folder" size={14} /> ..
              </button>
            ) : null}
            {folders.map((f) => (
              <button key={f} className="flex w-full items-center gap-2 px-3 py-2 text-left text-fine text-t2 hover:bg-s2" onClick={() => setPrefix(f)}>
                <Icon name="folder" size={14} className="text-warn" /> {f.slice(prefix.length)}
              </button>
            ))}
            {objects.map((o) => {
              const kind = mediaKind(o.key)
              return (
                <button key={o.key} disabled={!!resolving} onClick={() => pick(o.key)}
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-s2 disabled:opacity-50">
                  {kind === 'image'
                    ? <img src={storageFileUrl(o.key)} alt="" loading="lazy" className="size-8 shrink-0 rounded border border-line object-cover" />
                    : <span className="grid size-8 shrink-0 place-items-center rounded border border-line bg-s2 text-t3"><Icon name={kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : 'file'} size={13} /></span>}
                  <span className="min-w-0 flex-1 truncate font-mono text-micro text-t2">{o.key.slice(prefix.length)}</span>
                  {resolving === o.key ? <Spinner size={13} /> : <Badge tone="neutral">{(o.size / 1024 / 1024).toFixed(1)} MB</Badge>}
                </button>
              )
            })}
            {!folders.length && !objects.length ? <p className="px-3 py-6 text-center text-micro text-t3">Empty folder.</p> : null}
          </div>
        )}
      </div>
    </Modal>
  )
}

/* ─────────── the form ─────────── */
export default function ParamForm({ schema, params, onChange, provider }: {
  schema: ParamSchema
  params: Record<string, unknown>
  onChange: (name: string, value: unknown) => void
  provider: ProviderId
}) {
  const entries = Object.entries(schema.params || {})
  const [advancedOpen, setAdvancedOpen] = useState(false)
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
    if (name === 'prompt') return null // the composer owns the prompt
    if (LORA_FIELD(name, spec)) {
      return (
        <Field key={name} label={label} hint="LoRA weights">
          <MediaInputProvider value={v} onChange={(x) => onChange(name, x)} provider={provider} label={label} />
        </Field>
      )
    }
    switch (type) {
      case 'select':
        return (
          <Field key={name} label={label} required={spec.required} hint={spec.description ? undefined : undefined}>
            <Select value={String(v)} onChange={(e) => onChange(name, e.target.value)}>
              {!spec.required ? <option value="">(default)</option> : null}
              {(spec.options || []).map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
            </Select>
            {spec.description ? <ParamHint text={spec.description} /> : null}
          </Field>
        )
      case 'boolean':
        return (
          <div key={name} className="flex items-center justify-between gap-3 rounded-xl border border-line bg-s1 px-3 py-2.5">
            <div className="min-w-0">
              <p className="text-fine font-semibold text-t2 capitalize">{label}</p>
              {spec.description ? <p className="mt-0.5 line-clamp-2 text-micro text-t3">{spec.description}</p> : null}
            </div>
            <Toggle checked={v === true || v === 'true' || v === 1} onChange={(x) => onChange(name, x)} label={label} />
          </div>
        )
      case 'range': {
        const bounds = sliderBounds(name, spec)
        if (!bounds) break
        const num = Number(v === '' ? bounds.min : v)
        return (
          <Field key={name} label={label} hint={String(num)}>
            <input type="range" min={bounds.min} max={bounds.max} step={bounds.step} value={num}
              onChange={(e) => onChange(name, Number(e.target.value))} className="h-2 w-full accent-accent" />
          </Field>
        )
      }
      case 'number':
        return (
          <Field key={name} label={label} required={spec.required}>
            <Input type="number" min={spec.min} max={spec.max} value={String(v)} onChange={(e) => onChange(name, e.target.value)} />
          </Field>
        )
      case 'image':
        return (
          <Field key={name} label={label} required={spec.required}>
            <MediaInput value={v} onChange={(x) => onChange(name, x)} provider={provider} label={label} />
          </Field>
        )
      case 'image_array':
        return (
          <Field key={name} label={label} required={spec.required}>
            <MediaInput value={v} onChange={(x) => onChange(name, x)} provider={provider} multiple label={label} />
          </Field>
        )
      default:
        return (
          <Field key={name} label={label} required={spec.required}>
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
          <button onClick={() => setAdvancedOpen((x) => !x)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-micro font-semibold text-t3 hover:text-t2">
            <Icon name={advancedOpen ? 'chevronDown' : 'chevronRight'} size={13} />
            Advanced · {advanced.length} parameter{advanced.length > 1 ? 's' : ''}
          </button>
          {advancedOpen ? <div className="flex flex-col gap-3 border-t border-line p-3">{advanced.map(render)}</div> : null}
        </div>
      ) : null}
    </div>
  )
}

function ParamHint({ text }: { text: string }) {
  return <p className="line-clamp-2 text-micro text-t3">{text}</p>
}

/** LoRA-weight fields share the media input's URL mechanics. */
function MediaInputProvider({ value, onChange, provider, label }: { value: unknown; onChange: (v: unknown) => void; provider: ProviderId; label: string }) {
  if (Array.isArray(value) || (typeof value === 'object' && value !== null)) {
    // lora_list objects are edited as JSON text; normalize happens server-side.
    return <Textarea rows={3} value={JSON.stringify(value, null, 2)} onChange={(e) => {
      try { onChange(JSON.parse(e.target.value)) } catch { onChange(e.target.value) }
    }} className="font-mono text-micro" />
  }
  return (
    <div className={cn('flex flex-col gap-1.5')}>
      <Input value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}
        placeholder="https://huggingface.co/…/resolve/main/….safetensors or owner/repo" className="font-mono text-micro" />
      <MediaInput value={value} onChange={onChange} provider={provider} label={label} />
    </div>
  )
}
