import { useEffect, useId, useRef, useState } from 'react'
import type { ParamOption, ParamSchema, ParamSpec } from '../lib/types'
import { MAX_UPLOAD_BYTES, UPLOAD_LIMIT_MESSAGE, isR2Ref, r2Ref, r2RefKey, storageFileUrl, storageList, storageUpload } from '../lib/api'
import { getParamType, isLoraParam, mediaParamKind, numericInputStep, optionIndex, sliderBounds } from '../lib/params'
import { Badge, Button, Field, IconButton, Input, Modal, Select, Spinner, Textarea, Toggle } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { isDataUri, mediaKind, shortAssetName } from '../lib/format'

const LORA_FIELD = isLoraParam

const optionLabel = (value: ParamOption): string => (value === null ? 'Null' : typeof value === 'string' && value === '' ? 'Empty string' : String(value))

function optionTokens(options: ParamOption[]) {
  const values = options.map(String)
  return values.includes('') || new Set(values).size !== options.length ? options.map((_, i) => String(i)) : values
}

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
function MediaInput({ value, onChange, multiple, label, maxItems, accept }: {
  value: unknown
  onChange: (v: unknown) => void
  multiple?: boolean
  label: string
  maxItems?: number
  accept?: string
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const refs = (multiple ? (Array.isArray(value) ? value : value ? [value] : []) : (value ? [value] : []))
    .map(toRef)
    .filter((r): r is Ref => !!r)

  const atLimit = multiple && maxItems != null && refs.length >= maxItems
  const commit = (next: Ref[]) => {
    const values = next.map(refValue).filter(Boolean)
    onChange(multiple ? (values.length ? values : undefined) : values[0] ?? '')
  }

  async function upload(files: FileList | null) {
    const f = files?.[0]
    if (!f) return
    if (f.size > MAX_UPLOAD_BYTES) { setError(UPLOAD_LIMIT_MESSAGE); if (fileRef.current) fileRef.current.value = ''; return }
    setBusy(true); setError(null)
    try {
      const key = `uploads/${new Date().toISOString().slice(0, 10)}/${Date.now()}-${f.name.replace(/[^a-z0-9._-]+/gi, '-').slice(0, 80)}`
      const saved = await storageUpload(key, f)
      commit(multiple ? [...refs, { kind: 'r2', key: saved.key }] : [{ kind: 'r2', key: saved.key }])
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
    if (!v || atLimit) return
    commit(multiple ? [...refs, { kind: 'url', url: v }] : [{ kind: 'url', url: v }])
    setDraft('')
  }

  return (
    <div className="flex flex-col gap-1.5">
      {refs.map((r, i) => (
        <div key={`${i}-${r.kind}`} className="flex items-center gap-2">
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
        <input ref={fileRef} type="file" accept={accept} className="hidden" onChange={(e) => upload(e.target.files)} />
        <Button size="sm" variant="subtle" onClick={() => fileRef.current?.click()} disabled={busy || atLimit} loading={busy}>
          <Icon name="upload" size={13} /> Upload
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setPickerOpen(true)} disabled={busy || atLimit}><Icon name="cloud" size={13} /> Storage</Button>
        {!atLimit && (multiple || !refs.length) ? (
          <div className="flex min-w-40 flex-1 items-center gap-1">
            <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="or paste a URL…" aria-label={`Paste a ${label} URL`}
              className="h-8 flex-1 text-micro"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addDraft() } }} />
            {draft.trim() ? <IconButton icon="plus" label="Add this URL" onClick={addDraft} /> : null}
          </div>
        ) : null}
      </div>
      {atLimit ? <p className="text-micro text-t3">Limit of {maxItems} reached.</p> : null}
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
              <button type="button" className="max-w-40 truncate rounded px-1.5 py-1 text-t2 hover:bg-s2 hover:text-t1" title={c}
                onClick={() => setPrefix(crumbs.slice(0, i + 1).join('/') + '/')}>{c}</button>
            </span>
          ))}
        </nav>
        {error ? <p role="alert" className="text-micro text-crit">{error}</p> : null}
        {loading ? <div className="grid place-items-center py-10"><Spinner /></div> : (
          <div className="max-h-80 overflow-y-auto rounded-xl border border-line">
            {folders.map((f) => (
              <button key={f} type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-fine text-t2 hover:bg-s2" title={f} onClick={() => setPrefix(f)}>
                <Icon name="folder" size={14} className="text-warn" /> {f.slice(prefix.length)}
              </button>
            ))}
            {objects.map((o) => {
              const kind = mediaKind(o.key)
              return (
                <button key={o.key} type="button" onClick={() => onPick(o.key)} title={o.key}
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

export default function ParamForm({ schema, params, onChange, showPrompt, errors }: {
  schema: ParamSchema
  params: Record<string, unknown>
  onChange: (name: string, value: unknown) => void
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
        No parameter schema is available for this model. Check the provider page for supported inputs.
      </p>
    )
  }

  // Primary = required or prompt/lora-ish; everything else folds under Advanced.
  const primary = entries.filter(([n, s]) => s.required || n === 'prompt' || LORA_FIELD(n, s) ||
    /^(aspect_ratio|resolution|duration)$/.test(n) || (s.options?.length && /(?:^|_)(model|version|variant)$/.test(n)))
  const advanced = entries.filter(([n]) => !primary.some(([p]) => p === n))
  const advancedErrors = advanced.filter(([name]) => errors?.[name]).length

  const render = ([name, spec]: [string, ParamSpec]) => {
    const value = Object.hasOwn(params, name) ? params[name] : spec.default
    const v = value ?? ''
    const type = getParamType(name, spec)
    const label = spec.title || name.replace(/_/g, ' ')
    const error = errors?.[name]

    if (name === 'prompt' && !showPrompt) return null // the composer owns the prompt

    if (name === 'prompt' && type === 'string') {
      return (
        <Field key={name} label={label} required={spec.required} error={error} description={spec.description}>
          <Textarea rows={3} minLength={spec.minLength} maxLength={spec.maxLength} value={String(v)}
            onChange={(e) => onChange(name, e.target.value)} placeholder="What should this stage do?" />
        </Field>
      )
    }

    if (type !== 'select' && type !== 'select_array' && LORA_FIELD(name, spec)) {
      return (
        <Field key={name} label={label} group required={spec.required} error={error}
          description={spec.description || (spec.type === 'array' ? 'Choose weights with the LoRA picker or edit the JSON list.' : 'Use a repo (owner/name) or a file URL.')}>
          <LoraField value={v} onChange={(x) => onChange(name, x)} label={label} structured={spec.type === 'array' || spec.type === 'object'} />
        </Field>
      )
    }

    switch (type) {
      case 'select': {
        const options = spec.options ?? []
        const index = optionIndex(options, value)
        const tokens = optionTokens(options)
        const chosen = index >= 0 ? optionLabel(options[index]) : ''
        // A native select clips a long value and its hover help is not reachable
        // by keyboard, so a long choice (a model or variant name) is also
        // written out in full underneath.
        const longest = options.reduce<number>((n, o) => Math.max(n, optionLabel(o).length), 0)
        return (
          <div key={name} className="flex flex-col gap-1.5">
            <Field label={label} required={spec.required} error={error} description={spec.description}>
              <Select value={tokens[index] ?? ''} title={chosen || undefined} onChange={(e) => onChange(name, options[tokens.indexOf(e.target.value)])}>
                {!spec.required || index < 0 ? <option value="" disabled={spec.required}>{spec.required ? 'Choose an option' : 'Use model default'}</option> : null}
                {options.map((o, i) => <option key={tokens[i]} value={tokens[i]}>{optionLabel(o)}</option>)}
              </Select>
            </Field>
            {longest > 28 && chosen ? <p aria-hidden="true" className="text-micro break-all text-t3">{chosen}</p> : null}
          </div>
        )
      }
      case 'select_array': {
        const options = spec.items?.options ?? []
        const tokens = optionTokens(options)
        const list: unknown[] = Array.isArray(v) ? v : []
        const available = options.map((_, i) => i).filter((i) => !spec.uniqueItems || !list.some((item) => optionIndex(options, item) === i))
        const atLimit = spec.maxItems != null && list.length >= spec.maxItems
        return (
          <Field key={name} label={label} group required={spec.required} error={error} description={spec.description}>
            {list.length ? <ul className="flex flex-col gap-1">
              {list.map((item, i) => {
                const index = optionIndex(options, item)
                return (
                  <li key={i} className="flex min-w-0 items-center justify-between gap-2 text-micro text-t2">
                    <span className="wrap-anywhere">{index < 0 ? String(item) : optionLabel(options[index])}</span>
                    <IconButton icon="x" label={`Remove ${label} entry ${i + 1}`}
                      onClick={() => onChange(name, list.length === 1 ? undefined : list.filter((_, j) => j !== i))} />
                  </li>
                )
              })}
            </ul> : null}
            <Select aria-label={`Add to ${label}`} value="" disabled={atLimit || !available.length}
              onChange={(e) => { const i = tokens.indexOf(e.target.value); if (i >= 0) onChange(name, [...list, options[i]]) }}>
              <option value="" disabled>{atLimit ? `Limit of ${spec.maxItems} reached` : !available.length ? 'All options added' : 'Add an option'}</option>
              {available.map((i) => <option key={tokens[i]} value={tokens[i]}>{optionLabel(options[i])}</option>)}
            </Select>
          </Field>
        )
      }
      case 'boolean':
        if (typeof spec.default === 'boolean' || /^(true|false|0|1)$/.test(String(spec.default))) {
          return <BooleanField key={name} label={label} spec={spec} value={v} onChange={(x) => onChange(name, x)} error={error} />
        }
        return (
          <Field key={name} label={label} required={spec.required} error={error} description={spec.description}>
            <Select value={v === 1 || v === '1' ? 'true' : v === 0 || v === '0' ? 'false' : String(v)}
              onChange={(e) => onChange(name, e.target.value === '' ? undefined : e.target.value === 'true')}>
              <option value="" disabled={spec.required}>{spec.required ? 'Choose on or off' : 'Use model default'}</option>
              <option value="true">On</option>
              <option value="false">Off</option>
            </Select>
          </Field>
        )
      case 'range':
      case 'number': {
        const bounds = type === 'range' ? sliderBounds(spec) : null
        if (bounds && typeof value === 'number' && !error) {
          return (
            <Field key={name} label={label} required={spec.required} hint={String(value)} error={error} description={spec.description}>
              <input type="range" min={bounds.min} max={bounds.max} step={bounds.step} value={value}
                onChange={(e) => onChange(name, e.target.valueAsNumber)} className="h-2 w-full accent-accent" />
            </Field>
          )
        }
        const lower = typeof spec.exclusiveMinimum === 'number' ? `Above ${spec.exclusiveMinimum}`
          : spec.min == null ? null : `${spec.exclusiveMinimum ? 'Above' : 'Min'} ${spec.min}`
        const upper = typeof spec.exclusiveMaximum === 'number' ? `Below ${spec.exclusiveMaximum}`
          : spec.max == null ? null : `${spec.exclusiveMaximum ? 'Below' : 'Max'} ${spec.max}`
        const hint = [lower, upper].filter(Boolean).join(' · ')
        return (
          <Field key={name} label={label} required={spec.required} hint={hint} error={error} description={spec.description}>
            <Input type="number" min={spec.min} max={spec.max} step={numericInputStep(spec)}
              inputMode={spec.type === 'integer' || spec.integer ? 'numeric' : 'decimal'}
              value={String(v)} onChange={(e) => onChange(name, e.target.value)} />
          </Field>
        )
      }
      case 'image':
      case 'image_array': {
        const kind = mediaParamKind(name)
        return (
          <Field key={name} label={label} group required={spec.required} error={error} description={spec.description}>
            <MediaInput value={v} onChange={(x) => onChange(name, x)} accept={kind === 'file' ? undefined : `${kind}/*`}
              multiple={type === 'image_array'} maxItems={spec.maxItems} label={label} />
          </Field>
        )
      }
      case 'json':
        return (
          <Field key={name} label={label} hint={spec.type === 'array' ? 'JSON list' : 'JSON object'}
            required={spec.required} error={error} description={spec.description}>
            <Textarea rows={3} className="font-mono text-micro" value={typeof v === 'string' ? v : JSON.stringify(v, null, 2)}
              onChange={(e) => onChange(name, e.target.value)} />
          </Field>
        )
      default:
        return (
          <Field key={name} label={label} required={spec.required} error={error} description={spec.description}>
            {String(spec.description || '').length > 90 && !spec.pattern && !spec.format
              ? <Textarea rows={3} minLength={spec.minLength} maxLength={spec.maxLength} value={String(v)} onChange={(e) => onChange(name, e.target.value)} />
              : <Input type={spec.format === 'uri' || spec.format === 'url' ? 'url' : 'text'} minLength={spec.minLength} maxLength={spec.maxLength}
                  pattern={spec.pattern} value={String(v)} onChange={(e) => onChange(name, e.target.value)} placeholder={spec.format === 'uri' ? 'https://…' : ''} />}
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
            {advancedErrors ? <span className="ml-auto text-warn">{advancedErrors} to fix</span> : null}
          </button>
          {advancedOpen ? <div id={advancedId} className="flex flex-col gap-3 border-t border-line p-3">{advanced.map(render)}</div> : null}
        </div>
      ) : null}
    </div>
  )
}

function BooleanField({ label, spec, value, onChange, error }: {
  label: string; spec: ParamSpec; value: unknown; onChange: (v: boolean) => void; error?: string
}) {
  const id = useId()
  return (
    <div className={cn('flex items-center justify-between gap-3 rounded-xl border bg-s1 px-3 py-2.5', error ? 'border-crit/40' : 'border-line')}>
      <div className="min-w-0">
        <p id={`${id}-label`} className="text-fine font-semibold text-t2 capitalize">{label}</p>
        {spec.description ? <p id={`${id}-desc`} className="mt-0.5 wrap-anywhere text-micro text-t3">{spec.description}</p> : null}
        {error ? <p id={`${id}-error`} role="alert" className="mt-0.5 text-micro text-crit">{error}</p> : null}
      </div>
      <Toggle checked={value === true || value === 'true' || value === 1 || value === '1'} onChange={onChange} label={label}
        describedBy={[spec.description && `${id}-desc`, error && `${id}-error`].filter(Boolean).join(' ') || undefined} />
    </div>
  )
}

/** LoRA-weight fields: a list of {path, scale} entries, or one plain reference. */
function LoraField({ value, onChange, label, structured }: { value: unknown; onChange: (v: unknown) => void; label: string; structured: boolean }) {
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

  const jsonMode = structured || Array.isArray(value) || (typeof value === 'object' && value !== null) || (typeof value === 'string' && /^[[{]/.test(value.trim()))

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
      <MediaInput value={value} onChange={onChange} label={label} accept=".safetensors,.pt,.bin,.tar,.zip" />
    </div>
  )
}
