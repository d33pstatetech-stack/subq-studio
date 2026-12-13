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

export function fmtMoney(n: number | null | undefined, currency = 'USD'): string {
  if (n == null || !Number.isFinite(Number(n))) return '—'
  const v = Number(n)
  return (currency === 'USD' ? '$' : '') + v.toLocaleString(undefined, { maximumFractionDigits: v < 1 ? 4 : 2 })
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

/** Media kind from a URL/key, for choosing <img> vs <video> vs <audio>. */
export function mediaKind(url: string): 'image' | 'video' | 'audio' | 'file' {
  const u = String(url || '').split('?')[0].toLowerCase()
  if (/\.(mp4|webm|mov|m4v)$/.test(u) || u.includes('video')) return 'video'
  if (/\.(mp3|wav|ogg|m4a|flac)$/.test(u) || u.includes('audio')) return 'audio'
  if (/\.(png|jpe?g|webp|gif|avif|svg|bmp)$/.test(u) || u.startsWith('data:image')) return 'image'
  return 'file'
}
