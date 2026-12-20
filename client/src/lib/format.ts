/** Small formatting helpers shared by every page. */

export function fmtBytes(n: number | null | undefined): string {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let x = v / 1024
  let i = 0
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++ }
  return `${x.toFixed(x >= 100 ? 0 : x >= 10 ? 1 : 2)} ${units[i]}`
}

const moneyFormatters = new Map<string, Intl.NumberFormat>()

/**
 * Money, always with its currency: `$0.03`, `€1.50`, `12.00 credits` when the
 * provider reports a unit that is not an ISO currency code.
 */
export function fmtMoney(n: number | null | undefined, currency = 'USD'): string {
  if (n == null || !Number.isFinite(Number(n))) return '—'
  const v = Number(n)
  const code = String(currency || 'USD').trim().toUpperCase() || 'USD'
  const digits = v !== 0 && Math.abs(v) < 1 ? 4 : 2
  try {
    const key = `${code}:${digits}`
    let fmt = moneyFormatters.get(key)
    if (!fmt) {
      fmt = new Intl.NumberFormat(undefined, { style: 'currency', currency: code, minimumFractionDigits: digits, maximumFractionDigits: digits })
      moneyFormatters.set(key, fmt)
    }
    return fmt.format(v)
  } catch {
    // Not an ISO 4217 code (provider credits, an empty string, …): keep the unit visible.
    return `${v.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: digits })} ${code}`
  }
}

export function fmtRelative(iso: string | null | undefined): string {
  if (!iso) return '—'
  // D1 stores 'YYYY-MM-DD HH:MM:SS' in UTC.
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso.replace(' ', 'T') + 'Z')
  if (!Number.isFinite(t)) return iso
  const diff = (Date.now() - t) / 1000
  if (diff < 45) return 'just now'
  if (diff < 3600) return `${Math.round(diff / 60)}m ago`
  if (diff < 86400) return `${Math.round(diff / 3600)}h ago`
  if (diff < 86400 * 30) return `${Math.round(diff / 86400)}d ago`
  return new Date(t).toLocaleDateString()
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}m ${s % 60}s`
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  try {
    const v = JSON.parse(s || '')
    return (v ?? fallback) as T
  } catch { return fallback }
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), hi)
}

export function titleCase(s: string): string {
  return String(s || '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

/** JSON with a stable key order, so two equal objects hash to one string. */
export function stableStringify(value: unknown): string {
  const seen = new WeakSet<object>()
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      if (seen.has(v as object)) return null
      seen.add(v as object)
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = walk((v as Record<string, unknown>)[k])
      return out
    }
    return v
  }
  try { return JSON.stringify(walk(value)) ?? 'null' } catch { return 'null' }
}

export type MediaKind = 'image' | 'video' | 'audio' | 'file'

const EXT_KIND: Record<string, MediaKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', avif: 'image',
  svg: 'image', bmp: 'image', tif: 'image', tiff: 'image', heic: 'image', heif: 'image', ico: 'image',
  mp4: 'video', webm: 'video', mov: 'video', m4v: 'video', mkv: 'video', avi: 'video', ogv: 'video',
  mp3: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', m4a: 'audio', flac: 'audio', aac: 'audio', opus: 'audio',
}

/**
 * The one media classifier for the whole client: the extension decides, and
 * the path's own words are only consulted when there is no extension at all
 * (`…/video-upscaler/out.png` is an image, `…/video-upscaler/out` is a guess).
 * An explicit content-type `hint` (a provider's `contentType`, a data URI's
 * media type) always wins.
 */
/** The app's authenticated preview URL carries its filename in the object key. */
export function storageKeyFromUrl(url: string): string | null {
  const prefix = '/api/storage/file?';
  return url.startsWith(prefix) ? new URLSearchParams(url.slice(prefix.length)).get('key') : null;
}

export function mediaKind(url: string, hint?: string | null): MediaKind {
  const raw = String(url ?? '').trim()
  if (!raw) return 'file'
  const h = String(hint ?? '').trim().toLowerCase()
  if (h.startsWith('image/')) return 'image'
  if (h.startsWith('video/')) return 'video'
  if (h.startsWith('audio/')) return 'audio'

  const path = (storageKeyFromUrl(raw) ?? raw.split('#')[0].split('?')[0]).toLowerCase()
  if (path.startsWith('data:')) {
    const ct = path.slice(5).split(/[;,]/)[0]
    if (ct.startsWith('image/')) return 'image'
    if (ct.startsWith('video/')) return 'video'
    if (ct.startsWith('audio/')) return 'audio'
    return 'file'
  }

  const ext = /\.([a-z0-9]{1,8})$/.exec(path)?.[1] ?? ''
  if (ext) return EXT_KIND[ext] ?? 'file'

  // No extension at all: fall back to the words in the path.
  if (path.includes('video')) return 'video'
  if (path.includes('audio')) return 'audio'
  if (path.includes('image')) return 'image'
  return 'file'
}

/** True for a `data:` URI — never something to paste into a text input. */
export function isDataUri(v: unknown): boolean {
  return typeof v === 'string' && /^data:/i.test(v.trim())
}



/** A short, human label for a URL or storage key (never the whole string). */
export function shortAssetName(v: string): string {
  const raw = String(v || '').trim()
  if (!raw) return ''
  if (isDataUri(raw)) return 'inline data URI'
  const path = raw.split('#')[0].split('?')[0]
  const last = path.split('/').filter(Boolean).pop() || path
  return last.length > 48 ? `${last.slice(0, 45)}…` : last
}
