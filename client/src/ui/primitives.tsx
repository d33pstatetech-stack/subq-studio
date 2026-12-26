import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import {
  cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useId, useMemo, useRef, useState,
  type ReactNode, type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import Icon from './Icon'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/* ───────────────────────── Button ───────────────────────── */
type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'subtle'
type ButtonSize = 'sm' | 'md' | 'lg'

const BTN_VARIANT: Record<ButtonVariant, string> = {
  // accent-fill (#5b4bd6) keeps white text at 6.1:1; the lighter accent is for borders and glows.
  primary: 'bg-accent-fill text-white hover:bg-accent-deep border border-transparent shadow-e1',
  secondary: 'bg-s2 text-t1 border border-line hover:bg-s3 hover:border-line2',
  ghost: 'bg-transparent text-t2 border border-transparent hover:bg-s2 hover:text-t1',
  danger: 'bg-crit/15 text-crit border border-crit/30 hover:bg-crit/25',
  subtle: 'bg-s3 text-t1 border border-line hover:border-line2',
}
const BTN_SIZE: Record<ButtonSize, string> = {
  sm: 'h-8 px-2.5 text-micro gap-1.5 rounded-lg',
  md: 'h-10 px-4 text-fine gap-2 rounded-xl',
  lg: 'h-11 px-5 text-fine gap-2 rounded-xl',
}

export function Button({
  variant = 'secondary', size = 'md', className, loading, children, type, disabled, ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant
  size?: ButtonSize
  loading?: boolean
  /** React 19 passes `ref` as a normal prop; it reaches the <button> through the spread. */
  ref?: React.Ref<HTMLButtonElement>
}) {
  return (
    <button
      type={type ?? 'button'}
      aria-busy={loading || undefined}
      disabled={disabled || loading}
      className={cn('inline-flex items-center justify-center font-semibold transition-colors disabled:opacity-45 disabled:pointer-events-none select-none', BTN_VARIANT[variant], BTN_SIZE[size], className)}
      {...props}
    >
      {loading ? <Spinner size={14} /> : null}
      {children}
    </button>
  )
}

export function IconButton({ icon, label, className, active, type, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; label: string; active?: boolean }) {
  return (
    <button
      type={type ?? 'button'}
      aria-label={label}
      title={label}
      className={cn('hit hit-area grid size-9 shrink-0 place-items-center rounded-lg border border-transparent text-t2 transition-colors hover:bg-s2 hover:text-t1 disabled:opacity-40', active && 'bg-s2 text-t1 border-line', className)}
      {...props}
    >
      <Icon name={icon} size={16} />
    </button>
  )
}

/* ───────────────────────── Badge / Pill ───────────────────────── */
const BADGE_TONE: Record<string, string> = {
  neutral: 'bg-s3 text-t2 border-line',
  accent: 'bg-accent/15 text-accent-soft border-accent/30',
  pass: 'bg-pass/10 text-pass border-pass/25',
  warn: 'bg-warn/10 text-warn border-warn/25',
  crit: 'bg-crit/10 text-crit border-crit/25',
  info: 'bg-info/10 text-info border-info/25',
  muapi: 'bg-muapi/10 text-muapi border-muapi/25',
  replicate: 'bg-replicate/10 text-replicate border-replicate/25',
  wavespeed: 'bg-wavespeed/10 text-wavespeed border-wavespeed/25',
}

export function Badge({ tone = 'neutral', className, children, icon }: { tone?: keyof typeof BADGE_TONE | string; className?: string; children: ReactNode; icon?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-micro font-medium whitespace-nowrap', BADGE_TONE[tone] || BADGE_TONE.neutral, className)}>
      {icon ? <Icon name={icon} size={11} /> : null}
      {children}
    </span>
  )
}

export function ProviderBadge({ provider, className }: { provider: string; className?: string }) {
  return <Badge tone={provider} className={cn('uppercase tracking-wide', className)}>{provider}</Badge>
}

/* ───────────────────────── Form controls ───────────────────────── */

const CONTROL = 'well w-full px-3 py-2 text-fine text-t1 placeholder:text-t3 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50'

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(CONTROL, 'h-10', className)} {...props} />
}

export function Textarea({ className, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(CONTROL, 'resize-y leading-relaxed', className)} {...props} />
}

export function Select({ className, children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cn(CONTROL, 'h-10 appearance-none pr-8 select-chevron', className)} {...props}>{children}</select>
}

export function Toggle({ checked, onChange, label, disabled, describedBy }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; describedBy?: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} aria-describedby={describedBy} disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn('hit hit-area relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border transition-colors', checked ? 'bg-accent-fill border-accent-fill' : 'bg-s3 border-line', disabled && 'opacity-40')}>
      <span className={cn('absolute top-0.5 size-4.5 rounded-full bg-white shadow-e1 transition-transform', checked ? 'translate-x-4.5' : 'translate-x-0.5')} />
    </button>
  )
}

export function Checkbox({ checked, onChange, label, disabled, indeterminate, hideLabel, className }: {
  checked: boolean
  onChange: (v: boolean) => void
  label: string
  disabled?: boolean
  /** Renders `aria-checked="mixed"` (a partially selected "select all"). */
  indeterminate?: boolean
  /** Keep the accessible name, drop the visible text (icon-only checkboxes). */
  hideLabel?: boolean
  className?: string
}) {
  return (
    <button type="button" role="checkbox" aria-checked={indeterminate ? 'mixed' : checked} disabled={disabled} onClick={() => onChange(!checked)}
      className={cn('hit hit-area flex items-center gap-2 text-fine text-t2 hover:text-t1 disabled:opacity-50', className)}>
      <span className={cn('grid size-4.5 shrink-0 place-items-center rounded border', checked || indeterminate ? 'bg-accent-fill border-accent-fill text-white' : 'border-line2 bg-s3')}>
        {indeterminate ? <Icon name="minus" size={12} /> : checked ? <Icon name="check" size={12} /> : null}
      </span>
      {hideLabel ? <span className="sr-only">{label}</span> : label}
    </button>
  )
}

/* Controls that render a single native element and accept `id`, so a <label>
   can point at them. Anything else (a div of inputs, a custom widget) is a
   group and must never sit inside a label. */
const SIMPLE_CONTROLS = new Set<unknown>([Input, Select, Textarea])
const NATIVE_CONTROLS = new Set(['input', 'select', 'textarea'])
function isSimpleControl(child: React.ReactElement): boolean {
  return typeof child.type === 'string' ? NATIVE_CONTROLS.has(child.type) : SIMPLE_CONTROLS.has(child.type)
}

/**
 * A labelled control.
 * - Simple control (Input/Select/Textarea/native input): a real `<label for>`
 *   paired with the control, which is cloned with the id, `aria-describedby`
 *   and `aria-invalid`.
 * - Anything else (a wrapper div, several children, a custom widget): the
 *   label becomes a heading and the control area becomes a labelled group.
 *   Wrapping a composite control in a <label> is invalid and swallows clicks.
 * - `group`: a fieldset/legend, for composite controls that belong together.
 */
export function Field({
  label, hint, children, required, className, group, error, description,
}: {
  label: string
  hint?: ReactNode
  children: ReactNode
  required?: boolean
  className?: string
  group?: boolean
  error?: string | null
  description?: ReactNode
}) {
  const id = useId()
  const labelId = `${id}-label`
  const hintId = `${id}-hint`
  const errId = `${id}-err`
  const descId = `${id}-desc`
  const childId = isValidElement(children) ? (children.props as { id?: string }).id : undefined
  const controlId = childId ?? id
  const describedBy = [hint ? hintId : null, description ? descId : null, error ? errId : null].filter(Boolean).join(' ') || undefined
  const simple = isValidElement(children) && !group && isSimpleControl(children as React.ReactElement)

  const labelNode = (
    <>
      {label}
      {required ? <span className="text-crit" aria-hidden="true">*</span> : null}
      {required ? <span className="sr-only"> (required)</span> : null}
      {hint ? <span id={hintId} className="ml-auto font-normal text-t3">{hint}</span> : null}
    </>
  )

  let control: ReactNode = children
  if (simple) {
    control = cloneElement(children as React.ReactElement<Record<string, unknown>>, {
      id: controlId,
      'aria-describedby': describedBy,
      'aria-required': required || undefined,
      'aria-invalid': error ? true : undefined,
    })
  } else if (!group && isValidElement(children)) {
    // One element that is not a labelable control: label the element itself.
    const own = children.props as { role?: string; 'aria-describedby'?: string; 'aria-labelledby'?: string }
    control = cloneElement(children as React.ReactElement<Record<string, unknown>>, {
      role: own.role ?? 'group',
      'aria-labelledby': own['aria-labelledby'] ?? labelId,
      'aria-describedby': own['aria-describedby'] ?? describedBy,
    })
  } else if (!group) {
    control = <div role="group" aria-labelledby={labelId} aria-describedby={describedBy}>{children}</div>
  }

  if (group) {
    return (
      <fieldset className={cn('flex min-w-0 flex-col gap-1.5 border-0 p-0', className)} aria-describedby={describedBy}>
        <legend className="mb-1.5 flex w-full items-baseline gap-1.5 text-micro font-semibold text-t2">{labelNode}</legend>
        {control}
        {description ? <p id={descId} className="text-micro text-t3">{description}</p> : null}
        {error ? <p id={errId} role="alert" className="text-micro text-crit">{error}</p> : null}
      </fieldset>
    )
  }

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {simple ? (
        <label htmlFor={controlId} className="flex items-baseline gap-1.5 text-micro font-semibold text-t2">{labelNode}</label>
      ) : (
        <span id={labelId} className="flex items-baseline gap-1.5 text-micro font-semibold text-t2">{labelNode}</span>
      )}
      {control}
      {description ? <p id={descId} className="text-micro text-t3">{description}</p> : null}
      {error ? <p id={errId} role="alert" className="text-micro text-crit">{error}</p> : null}
    </div>
  )
}

/**
 * A segmented control.
 * `role="tablist"` is for real tabs (it pairs with TabPanel and selects on
 * arrow keys); the default `group` is for filters, which are toggle buttons.
 */
export function Segmented<T extends string>({
  value, onChange, options, size = 'md', className, role = 'group', label, id,
}: {
  value: T
  onChange: (v: T) => void
  options: { value: T; label: string; icon?: string }[]
  size?: 'sm' | 'md'
  className?: string
  role?: 'tablist' | 'group'
  label?: string
  /** Required for `tablist`: wires `aria-controls` to the matching TabPanel. */
  id?: string
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const isTab = role === 'tablist'
  const onKeyDown = (e: React.KeyboardEvent, i: number) => {
    const last = options.length - 1
    let next: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = i === last ? 0 : i + 1
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = i === 0 ? last : i - 1
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = last
    if (next === null) return
    e.preventDefault()
    refs.current[next]?.focus()
    if (isTab) onChange(options[next].value)
  }
  return (
    <div className={cn('inline-flex items-center gap-0.5 rounded-xl border border-line bg-s1 p-0.5', className)}
      role={isTab ? 'tablist' : 'group'} aria-label={label}>
      {options.map((o, i) => {
        const selected = value === o.value
        return (
          <button key={o.value} ref={(el) => { refs.current[i] = el }} type="button"
            id={isTab && id ? `${id}-tab-${o.value}` : undefined}
            aria-controls={isTab && id ? `${id}-panel-${o.value}` : undefined}
            role={isTab ? 'tab' : undefined}
            aria-selected={isTab ? selected : undefined}
            aria-pressed={isTab ? undefined : selected}
            tabIndex={selected || (!options.some((x) => x.value === value) && i === 0) ? 0 : -1}
            onKeyDown={(e) => onKeyDown(e, i)}
            onClick={() => onChange(o.value)}
            className={cn('inline-flex items-center gap-1.5 rounded-[10px] font-semibold transition-colors',
              size === 'sm' ? 'h-7 px-2 text-micro' : 'h-8.5 px-3 text-fine',
              selected ? 'bg-s3 text-t1 shadow-e1' : 'text-t3 hover:text-t2')}>
            {o.icon ? <Icon name={o.icon} size={13} /> : null}
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

/** The panel a `role="tablist"` Segmented controls. */
export function TabPanel({ id, value, className, children }: { id: string; value: string; className?: string; children: ReactNode }) {
  return (
    <div role="tabpanel" id={`${id}-panel-${value}`} aria-labelledby={`${id}-tab-${value}`} className={cn('flex min-h-0 flex-col gap-3', className)}>
      {children}
    </div>
  )
}

/* ───────────────────────── Feedback ───────────────────────── */
export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn('animate-[spin_0.8s_linear_infinite]', className)} aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.2" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  )
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('skeleton', className)} aria-hidden="true" />
}

export function EmptyState({ icon = 'info', title, children, action }: { icon?: string; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line px-6 py-10 text-center">
      <span className="grid size-10 place-items-center rounded-full bg-s2 text-t3"><Icon name={icon} size={18} /></span>
      <p className="text-fine font-semibold text-t2">{title}</p>
      {children ? <div className="max-w-md text-micro text-t3">{children}</div> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  )
}

export function Progress({ value, className, label = 'Progress' }: { value: number; className?: string; label?: string }) {
  const pct = Math.max(0, Math.min(100, value))
  return (
    <div className={cn('h-1.5 w-full overflow-hidden rounded-full bg-s3', className)} role="progressbar"
      aria-label={label} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}
      aria-valuetext={`${Math.round(pct)}%`}>
      <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${pct}%` }} />
    </div>
  )
}

/** A 1–5 star rating as a radiogroup: arrow keys move and select, and the value can be cleared. */
export function Stars({ value, onChange, size = 15, readOnly, label = 'Rating', className }: { value: number | null; onChange?: (v: number | null) => void; size?: number; readOnly?: boolean; label?: string; className?: string }) {
  const [hover, setHover] = useState<number | null>(null)
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const shown = hover ?? value ?? 0
  const onKeyDown = (e: React.KeyboardEvent, n: number) => {
    if (readOnly) return
    let next: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = Math.min(5, n + 1)
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = Math.max(1, n - 1)
    else if (e.key === 'Home') next = 1
    else if (e.key === 'End') next = 5
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); onChange?.(null); return }
    if (next === null) return
    e.preventDefault()
    onChange?.(next)
    refs.current[next - 1]?.focus()
  }
  return (
    <div className={cn('inline-flex items-center gap-0.5', className)}>
      <div className="inline-flex items-center gap-0.5" role="radiogroup" aria-label={label} onMouseLeave={() => setHover(null)}>
        {[1, 2, 3, 4, 5].map((n) => (
          <button key={n} ref={(el) => { refs.current[n - 1] = el }} type="button" role="radio"
            aria-checked={value === n}
            aria-label={`${n} star${n > 1 ? 's' : ''}`}
            disabled={readOnly}
            tabIndex={readOnly ? -1 : value === n || (value == null && n === 1) ? 0 : -1}
            onMouseEnter={() => !readOnly && setHover(n)}
            onKeyDown={(e) => onKeyDown(e, n)}
            onClick={(e) => { e.stopPropagation(); if (!readOnly) onChange?.(value === n ? null : n) }}
            className={cn('hit hit-area transition-colors', readOnly ? 'cursor-default' : 'cursor-pointer', n <= shown ? 'text-warn' : 'text-line2 hover:text-warn/60')}>
            <Icon name="star" size={size} />
          </button>
        ))}
      </div>
      {/* Clearing is always discoverable: the control is present, disabled until there is a rating. */}
      {!readOnly ? (
        <button type="button" onClick={(e) => { e.stopPropagation(); onChange?.(null) }} aria-label="Clear rating" disabled={value == null}
          className="hit hit-area ml-0.5 grid place-items-center rounded text-t3 hover:text-t1 disabled:opacity-30 disabled:hover:text-t3">
          <Icon name="x" size={11} />
        </button>
      ) : null}
    </div>
  )
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={cn('rounded border border-line bg-s2 px-1.5 py-0.5 font-mono text-[11px] text-t3', className)}>{children}</kbd>
}

/** A tooltip that also works from the keyboard and closes on Escape. */
export function Tip({ text, children }: { text: string; children: ReactNode }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const trigger = isValidElement(children)
    ? cloneElement(children as React.ReactElement<Record<string, unknown>>, { 'aria-describedby': id })
    : children
  return (
    <span className="relative inline-flex"
      onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
      onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false) }}>
      {trigger}
      <span role="tooltip" id={id} aria-hidden={!open}
        className={cn('pointer-events-none absolute bottom-full left-1/2 z-40 mb-1.5 -translate-x-1/2 rounded-md border border-line bg-s2 px-2 py-1 text-micro whitespace-nowrap text-t2 shadow-e2 transition-opacity', open ? 'opacity-100' : 'opacity-0')}>
        {text}
      </span>
    </span>
  )
}

export function Banner({ tone = 'info', icon, title, children, action }: { tone?: 'info' | 'warn' | 'crit' | 'pass'; icon?: string; title: string; children?: ReactNode; action?: ReactNode }) {
  const toneCls = tone === 'crit' ? 'border-crit/30 bg-crit/10 text-crit' : tone === 'warn' ? 'border-warn/30 bg-warn/10 text-warn' : tone === 'pass' ? 'border-pass/30 bg-pass/10 text-pass' : 'border-info/30 bg-info/10 text-info'
  return (
    <div role={tone === 'crit' ? 'alert' : 'status'} className={cn('flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-micro', toneCls)}>
      <Icon name={icon || (tone === 'crit' ? 'alert' : tone === 'warn' ? 'alert' : tone === 'pass' ? 'check' : 'info')} size={14} />
      <span className="font-semibold">{title}</span>
      {children ? <span className="text-t2">{children}</span> : null}
      {action ? <span className="ml-auto">{action}</span> : null}
    </div>
  )
}

/** Page title block: the one <h1> of a page, with its actions. */
export function PageHeader({ title, description, actions, icon }: { title: string; description?: ReactNode; actions?: ReactNode; icon?: string }) {
  return (
    <header className="flex flex-wrap items-start gap-3">
      {icon ? <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-accent/15 text-accent-soft"><Icon name={icon} size={17} /></span> : null}
      <div className="min-w-0 flex-1">
        <h1 className="text-h2 font-bold tracking-tight text-t1">{title}</h1>
        {description ? <p className="mt-0.5 text-micro text-t3">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-1.5">{actions}</div> : null}
    </header>
  )
}

/* ───────────────────────── Dialogs ───────────────────────── */

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'

interface DialogEntry { token: symbol; layer: HTMLElement | null }
const dialogStack: DialogEntry[] = []
const savedBackground = new Map<HTMLElement, { inert: string | null; hidden: string | null }>()

/**
 * Everything that is not the topmost dialog becomes inert and hidden from
 * assistive tech, so a dialog is a real modal: neither Tab nor a screen
 * reader can leave it.
 */
function syncBackground() {
  if (typeof document === 'undefined') return
  const top = dialogStack.length ? dialogStack[dialogStack.length - 1].layer : null
  for (const node of [...document.body.children]) {
    if (!(node instanceof HTMLElement)) continue
    // With no dialog open nothing is background, so everything is restored.
    const isTop = !top || node === top || node.contains(top)
    const saved = savedBackground.get(node)
    if (isTop) {
      if (saved) {
        if (saved.inert === null) node.removeAttribute('inert'); else node.setAttribute('inert', saved.inert)
        if (saved.hidden === null) node.removeAttribute('aria-hidden'); else node.setAttribute('aria-hidden', saved.hidden)
        savedBackground.delete(node)
      }
    } else {
      if (!saved) savedBackground.set(node, { inert: node.getAttribute('inert'), hidden: node.getAttribute('aria-hidden') })
      node.setAttribute('inert', '')
      node.setAttribute('aria-hidden', 'true')
    }
  }
}

/**
 * Focus management shared by every dialog: trap Tab inside, close on Escape
 * (only the topmost dialog reacts), lock the page scroll, make the rest of the
 * page inert and hand focus back to whatever opened it.
 */
function useDialog(open: boolean, onClose: () => void, ref: RefObject<HTMLDivElement | null>, layerRef: RefObject<HTMLDivElement | null>, initialFocus?: RefObject<HTMLElement | null>) {
  const token = useRef<symbol>(Symbol('dialog'))
  const previous = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  useEffect(() => { onCloseRef.current = onClose })
  useEffect(() => {
    if (!open) return
    const me = token.current
    previous.current = document.activeElement as HTMLElement | null
    dialogStack.push({ token: me, layer: layerRef.current })
    syncBackground()
    const el = ref.current
    const focusables = () => (el ? [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => (typeof n.checkVisibility === 'function' ? n.checkVisibility() : true)) : [])
    const first = focusables()[0]
    const target = initialFocus?.current ?? first ?? el
    target?.focus?.()

    const onKey = (e: KeyboardEvent) => {
      if (dialogStack[dialogStack.length - 1]?.token !== me) return
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCloseRef.current(); return }
      if (e.key !== 'Tab') return
      const list = focusables()
      const active = document.activeElement as HTMLElement | null
      if (!list.length) { e.preventDefault(); el?.focus?.(); return }
      const idx = active ? list.indexOf(active) : -1
      if (e.shiftKey) {
        if (idx <= 0) { e.preventDefault(); list[list.length - 1].focus() }
      } else if (idx === -1 || idx === list.length - 1) {
        e.preventDefault(); list[0].focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = prevOverflow
      const at = dialogStack.findIndex((d) => d.token === me)
      if (at >= 0) dialogStack.splice(at, 1)
      syncBackground()
      previous.current?.focus?.()
    }
    // `onClose` is read through a ref: an inline arrow must not re-run this
    // effect (that would re-steal focus on every parent render).
  }, [open, ref, layerRef, initialFocus])
}

export function Modal({ open, onClose, title, children, footer, wide, sheet, initialFocus }: {
  open: boolean
  onClose: () => void
  title: ReactNode
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
  /** Bottom sheet on small screens, side panel from `sm` up. */
  sheet?: boolean
  /** Element to focus when the dialog opens (defaults to the first focusable). */
  initialFocus?: RefObject<HTMLElement | null>
}) {
  const ref = useRef<HTMLDivElement>(null)
  const layerRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useDialog(open, onClose, ref, layerRef, initialFocus)
  if (!open) return null
  const node = (
    <div ref={layerRef} data-dialog-layer="" className={cn('fixed inset-0 z-50 flex justify-center', sheet ? 'items-end sm:items-stretch sm:justify-end' : 'items-end sm:items-center')}>
      <div className="absolute inset-0 bg-black/65 backdrop-blur-[2px] animate-[fade_0.18s_ease-out]" onClick={onClose} aria-hidden="true" />
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className={cn('relative flex w-full flex-col overflow-hidden border border-line bg-s1 shadow-e3 outline-none animate-[rise_0.22s_cubic-bezier(0.2,0.9,0.3,1)]',
          sheet
            ? 'max-h-[88dvh] rounded-t-2xl sm:h-full sm:max-h-none sm:w-[min(30rem,100%)] sm:rounded-none sm:border-y-0 sm:border-r-0'
            : cn('max-h-[88dvh] rounded-t-2xl sm:rounded-2xl', wide ? 'sm:max-w-3xl' : 'sm:max-w-lg'))}>
        <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
          <h2 id={titleId} className="text-h3 font-bold text-t1">{title}</h2>
          <IconButton icon="x" label="Close" onClick={onClose} />
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
        {footer ? <footer className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">{footer}</footer> : null}
      </div>
    </div>
  )
  return typeof document === 'undefined' ? node : createPortal(node, document.body)
}

/* ───────────────────────── Confirmation ───────────────────────── */

export interface ConfirmOptions {
  title: string
  description?: string
  confirmLabel?: string
  cancelLabel?: string
  destructive?: boolean
}

type ConfirmFn = (o: ConfirmOptions) => Promise<boolean>
const ConfirmCtx = createContext<ConfirmFn | null>(null)

/** In-app confirmation. Falls back to window.confirm when no provider is mounted. */
export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmCtx)
  return useCallback((o: ConfirmOptions) => (ctx ? ctx(o) : Promise.resolve(typeof window !== 'undefined' && window.confirm(o.description || o.title))), [ctx])
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ o: ConfirmOptions; resolve: (v: boolean) => void } | null>(null)
  const pending = useRef<{ o: ConfirmOptions; resolve: (v: boolean) => void } | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirm = useCallback<ConfirmFn>((o) => new Promise<boolean>((resolve) => {
    const entry = { o, resolve }
    pending.current = entry
    setState(entry)
  }), [])
  const close = useCallback((v: boolean) => {
    const entry = pending.current
    pending.current = null
    setState(null)
    entry?.resolve(v)
  }, [])
  const value = useMemo(() => confirm, [confirm])
  return (
    <ConfirmCtx.Provider value={value}>
      {children}
      <Modal open={!!state} onClose={() => close(false)} title={state?.o.title ?? ''} initialFocus={cancelRef}>
        {state?.o.description ? <p className="text-fine text-t2">{state.o.description}</p> : null}
        <div className="mt-4 flex justify-end gap-2">
          <Button ref={cancelRef} variant="ghost" onClick={() => close(false)}>{state?.o.cancelLabel ?? 'Cancel'}</Button>
          <Button variant={state?.o.destructive ? 'danger' : 'primary'} onClick={() => close(true)}>{state?.o.confirmLabel ?? 'Confirm'}</Button>
        </div>
      </Modal>
    </ConfirmCtx.Provider>
  )
}

/* ───────────────────────── Toasts ───────────────────────── */
interface ToastMsg { id: number; tone: 'success' | 'error' | 'info'; title: string; detail?: string }
const ToastCtx = createContext<{ toast: (title: string, tone?: ToastMsg['tone'], detail?: string) => void }>({ toast: () => {} })

export function useToast() { return useContext(ToastCtx) }

const TOAST_MS = { success: 4000, info: 4000, error: 7000 }

function ToastItem({ t, onDismiss }: { t: ToastMsg; onDismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    // An error can carry a job id or a recovery step: it stays until dismissed.
    // Success and info messages are acknowledgements and may leave on their own.
    if (paused || t.tone === 'error') return
    const id = setTimeout(() => onDismiss(t.id), TOAST_MS[t.tone])
    return () => clearTimeout(id)
  }, [paused, t.id, t.tone, onDismiss])
  return (
    <div role={t.tone === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)} onBlur={() => setPaused(false)}
      className={cn('pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-xl border bg-s2 px-3 py-2.5 shadow-e2 animate-[rise_0.22s_ease-out]',
        t.tone === 'success' ? 'border-pass/30' : t.tone === 'error' ? 'border-crit/30' : 'border-line')}>
      <span className={cn('mt-0.5', t.tone === 'success' ? 'text-pass' : t.tone === 'error' ? 'text-crit' : 'text-info')}>
        <Icon name={t.tone === 'success' ? 'check' : t.tone === 'error' ? 'alert' : 'info'} size={15} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-fine font-semibold text-t1">{t.title}</p>
        {t.detail ? <p className="mt-0.5 break-words text-micro text-t3">{t.detail}</p> : null}
      </div>
      <button type="button" onClick={() => onDismiss(t.id)} className="hit hit-area text-t3 hover:text-t1" aria-label={`Dismiss: ${t.title}`}><Icon name="x" size={13} /></button>
    </div>
  )
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastMsg[]>([])
  const id = useRef(0)
  const last = useRef<{ key: string; at: number }>({ key: '', at: 0 })
  const dismiss = useCallback((tid: number) => setItems((xs) => xs.filter((x) => x.id !== tid)), [])
  const toast = useCallback((title: string, tone: ToastMsg['tone'] = 'info', detail?: string) => {
    // The same message twice in a second is one message.
    const key = `${tone}:${title}:${detail ?? ''}`
    const now = Date.now()
    if (last.current.key === key && now - last.current.at < 1500) return
    last.current = { key, at: now }
    const t = { id: ++id.current, tone, title, detail }
    setItems((xs) => [...xs.slice(-3), t])
  }, [])
  const value = useMemo(() => ({ toast }), [toast])
  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div role="region" aria-label="Notifications" aria-live="polite"
        className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4 sm:items-end sm:pr-4">
        {items.map((t) => <ToastItem key={t.id} t={t} onDismiss={dismiss} />)}
      </div>
    </ToastCtx.Provider>
  )
}

/* ───────────────────────── Copy ───────────────────────── */

/** Copy to the clipboard with a visible confirmation (icon-only by default). */
export function CopyButton({ text, label = 'Copy', iconOnly = true, className, size = 'sm' }: {
  text: string
  /** Accessible name; also used in the toast ("<label> — copied"). */
  label?: string
  iconOnly?: boolean
  className?: string
  size?: ButtonSize
}) {
  const { toast } = useToast()
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard is unavailable in this context')
      await navigator.clipboard.writeText(text)
      setCopied(true)
      toast(`${label} — copied`, 'success', text.length > 120 ? `${text.slice(0, 120)}…` : text)
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 1600)
    } catch (e) {
      toast('Copy failed', 'error', (e as Error).message)
    }
  }
  const icon = copied ? 'check' : 'copy'
  if (iconOnly) return <IconButton icon={icon} label={copied ? `${label} — copied` : label} onClick={copy} className={cn(copied && 'text-pass', className)} />
  return (
    <Button size={size} variant="ghost" onClick={copy} className={className}>
      <Icon name={icon} size={13} /> {copied ? 'Copied' : label}
    </Button>
  )
}
