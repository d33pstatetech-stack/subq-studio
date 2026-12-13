import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Icon from './Icon'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/* ───────────────────────── Button ───────────────────────── */
type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'subtle'
type ButtonSize = 'sm' | 'md' | 'lg'

const BTN_VARIANT: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-white hover:bg-accent-deep border border-transparent shadow-e1',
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

export function Button({ variant = 'secondary', size = 'md', className, loading, children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize; loading?: boolean }) {
  return (
    <button
      className={cn('inline-flex items-center justify-center font-semibold transition-colors disabled:opacity-45 disabled:pointer-events-none select-none', BTN_VARIANT[variant], BTN_SIZE[size], className)}
      {...props}
    >
      {loading ? <Spinner size={14} /> : null}
      {children}
    </button>
  )
}

export function IconButton({ icon, label, className, active, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; label: string; active?: boolean }) {
  return (
    <button
      aria-label={label}
      title={label}
      className={cn('grid size-9 shrink-0 place-items-center rounded-lg border border-transparent text-t2 transition-colors hover:bg-s2 hover:text-t1 disabled:opacity-40', active && 'bg-s2 text-t1 border-line', className)}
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
export function Field({ label, hint, children, required, className }: { label: string; hint?: ReactNode; children: ReactNode; required?: boolean; className?: string }) {
  return (
    <label className={cn('flex flex-col gap-1.5', className)}>
      <span className="flex items-baseline gap-1.5 text-micro font-semibold text-t2">
        {label}
        {required ? <span className="text-crit">*</span> : null}
        {hint ? <span className="ml-auto font-normal text-t3">{hint}</span> : null}
      </span>
      {children}
    </label>
  )
}

const CONTROL = 'well w-full px-3 py-2 text-fine text-t1 placeholder:text-t3 focus-visible:outline-2 focus-visible:outline-accent'

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(CONTROL, 'h-10', className)} {...props} />
}

export function Textarea({ className, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(CONTROL, 'resize-y leading-relaxed', className)} {...props} />
}

export function Select({ className, children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cn(CONTROL, 'h-10 appearance-none pr-8', className)} {...props}>{children}</select>
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn('relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border transition-colors', checked ? 'bg-accent border-accent' : 'bg-s3 border-line', disabled && 'opacity-40')}>
      <span className={cn('absolute top-0.5 size-4.5 rounded-full bg-white shadow-e1 transition-transform', checked ? 'translate-x-4.5' : 'translate-x-0.5')} />
    </button>
  )
}

export function Checkbox({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="checkbox" aria-checked={checked} onClick={() => onChange(!checked)}
      className="flex items-center gap-2 text-fine text-t2 hover:text-t1">
      <span className={cn('grid size-4.5 place-items-center rounded border', checked ? 'bg-accent border-accent text-white' : 'border-line2 bg-s3')}>
        {checked ? <Icon name="check" size={12} /> : null}
      </span>
      {label}
    </button>
  )
}

export function Segmented<T extends string>({ value, onChange, options, size = 'md', className }: { value: T; onChange: (v: T) => void; options: { value: T; label: string; icon?: string }[]; size?: 'sm' | 'md'; className?: string }) {
  return (
    <div className={cn('inline-flex items-center gap-0.5 rounded-xl border border-line bg-s1 p-0.5', className)} role="tablist">
      {options.map((o) => (
        <button key={o.value} role="tab" aria-selected={value === o.value} onClick={() => onChange(o.value)}
          className={cn('inline-flex items-center gap-1.5 rounded-[10px] font-semibold transition-colors',
            size === 'sm' ? 'h-7 px-2 text-micro' : 'h-8.5 px-3 text-fine',
            value === o.value ? 'bg-s3 text-t1 shadow-e1' : 'text-t3 hover:text-t2')}>
          {o.icon ? <Icon name={o.icon} size={13} /> : null}
          {o.label}
        </button>
      ))}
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

export function Progress({ value, className }: { value: number; className?: string }) {
  const pct = Math.max(0, Math.min(100, value))
  return (
    <div className={cn('h-1.5 w-full overflow-hidden rounded-full bg-s3', className)} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${pct}%` }} />
    </div>
  )
}

export function Stars({ value, onChange, size = 15, readOnly }: { value: number | null; onChange?: (v: number | null) => void; size?: number; readOnly?: boolean }) {
  const [hover, setHover] = useState<number | null>(null)
  const shown = hover ?? value ?? 0
  return (
    <div className="inline-flex items-center gap-0.5" onMouseLeave={() => setHover(null)}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button key={n} type="button" disabled={readOnly}
          aria-label={`${n} star${n > 1 ? 's' : ''}`}
          onMouseEnter={() => !readOnly && setHover(n)}
          onClick={(e) => { e.stopPropagation(); if (!readOnly) onChange?.(value === n ? null : n) }}
          className={cn('transition-colors', readOnly ? 'cursor-default' : 'cursor-pointer', n <= shown ? 'text-warn' : 'text-line2 hover:text-warn/60')}>
          <Icon name="star" size={size} />
        </button>
      ))}
    </div>
  )
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-line bg-s2 px-1.5 py-0.5 font-mono text-[11px] text-t3">{children}</kbd>
}

export function Tip({ text, children }: { text: string; children: ReactNode }) {
  return (
    <span className="group/tip relative inline-flex">
      {children}
      <span role="tooltip" className="pointer-events-none absolute bottom-full left-1/2 z-40 mb-1.5 -translate-x-1/2 rounded-md border border-line bg-s2 px-2 py-1 text-micro whitespace-nowrap text-t2 opacity-0 shadow-e2 transition-opacity group-hover/tip:opacity-100 group-focus-within/tip:opacity-100">
        {text}
      </span>
    </span>
  )
}

/* ───────────────────────── Modal ───────────────────────── */
export function Modal({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    ref.current?.focus()
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <div className="absolute inset-0 bg-black/65 backdrop-blur-[2px] animate-[fade_0.18s_ease-out]" onClick={onClose} aria-hidden="true" />
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true"
        className={cn('relative flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl border border-line bg-s1 shadow-e3 outline-none animate-[rise_0.22s_cubic-bezier(0.2,0.9,0.3,1)] sm:rounded-2xl', wide ? 'sm:max-w-3xl' : 'sm:max-w-lg')}>
        <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
          <h2 className="text-h3 font-bold text-t1">{title}</h2>
          <IconButton icon="x" label="Close" onClick={onClose} />
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
        {footer ? <footer className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">{footer}</footer> : null}
      </div>
    </div>
  )
}

/* ───────────────────────── Toasts ───────────────────────── */
interface ToastMsg { id: number; tone: 'success' | 'error' | 'info'; title: string; detail?: string }
const ToastCtx = createContext<{ toast: (title: string, tone?: ToastMsg['tone'], detail?: string) => void }>({ toast: () => {} })

export function useToast() { return useContext(ToastCtx) }

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastMsg[]>([])
  const id = useRef(0)
  const toast = useCallback((title: string, tone: ToastMsg['tone'] = 'info', detail?: string) => {
    const t = { id: ++id.current, tone, title, detail }
    setItems((xs) => [...xs.slice(-3), t])
    setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== t.id)), tone === 'error' ? 7000 : 4000)
  }, [])
  const value = useMemo(() => ({ toast }), [toast])
  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4 sm:items-end sm:pr-4" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={cn('pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-xl border bg-s2 px-3 py-2.5 shadow-e2 animate-[rise_0.22s_ease-out]',
            t.tone === 'success' ? 'border-pass/30' : t.tone === 'error' ? 'border-crit/30' : 'border-line')}>
            <span className={cn('mt-0.5', t.tone === 'success' ? 'text-pass' : t.tone === 'error' ? 'text-crit' : 'text-info')}>
              <Icon name={t.tone === 'success' ? 'check' : t.tone === 'error' ? 'alert' : 'info'} size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-fine font-semibold text-t1">{t.title}</p>
              {t.detail ? <p className="mt-0.5 break-words text-micro text-t3">{t.detail}</p> : null}
            </div>
            <button onClick={() => setItems((xs) => xs.filter((x) => x.id !== t.id))} className="text-t3 hover:text-t1" aria-label="Dismiss"><Icon name="x" size={13} /></button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  )
}
