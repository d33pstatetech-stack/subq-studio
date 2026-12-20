/** One icon component, a small hand-picked stroke set (24×24 viewBox). */
const PATHS: Record<string, string> = {
  image: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 16l5-5 4 4 3-3 6 6M9 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z',
  video: 'M3 6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM17 9l4-2v10l-4-2',
  audio: 'M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  cube: 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10',
  text: 'M4 6h16M4 12h16M4 18h10',
  sparkles: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM5 17l.9 2.1L8 20l-2.1.9L5 23l-.9-2.1L2 20l2.1-.9zM19 3l.7 1.8L21.5 5.5l-1.8.7L19 8l-.7-1.8L16.5 5.5l1.8-.7z',
  star: 'M12 3l2.9 5.9 6.4.9-4.6 4.5 1.1 6.4L12 17.7l-5.8 3 1.1-6.4L2.7 9.8l6.4-.9z',
  trash: 'M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6',
  copy: 'M8 8h13v13H8zM16 8V3H3v13h5',
  check: 'M4 12.5l5 5L20 6.5',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  x: 'M5 5l14 14M19 5L5 19',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  file: 'M6 2h8l6 6v14H6zM14 2v6h6',
  upload: 'M12 16V4M6 10l6-6 6 6M4 20h16',
  download: 'M12 4v12M6 10l6 6 6-6M4 20h16',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  palette: 'M12 21a9 9 0 1 1 0-18c5 0 9 3.6 9 8 0 2.8-2.2 5-5 5h-2a2 2 0 0 0-1.5 3.3A2 2 0 0 1 12 21zM7.5 11a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM10.5 7.5a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM15 7.5a1 1 0 1 0 0-2 1 1 0 0 0 0 2z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  play: 'M7 4l13 8-13 8z',
  stop: 'M6 6h12v12H6z',
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  external: 'M14 4h6v6M20 4l-9 9M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5',
  refresh: 'M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7',
  filter: 'M3 5h18l-7 8v6l-4 2v-8z',
  key: 'M15 7a4 4 0 1 1-3.6 5.7L4 20H2v-3l2-2 2 2 2-2-2-2 3.4-3.4A4 4 0 0 1 15 7z',
  cloud: 'M6 19a4 4 0 0 1-.6-8A6 6 0 0 1 17 9.5 4.5 4.5 0 0 1 18 19z',
  alert: 'M12 3l10 18H2zM12 10v5M12 18.5v.5',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v6M12 7.5v.5',
  wand: 'M4 20L16 8M14 4l1 3 3 1-3 1-1 3-1-3-3-1 3-1zM20 12l.6 1.8 1.9.7-1.9.7L20 17l-.6-1.8-1.9-.7 1.9-.7z',
  rocket: 'M5 15c-1.5 1.5-2 6-2 6s4.5-.5 6-2M9 15l-3-3c1.5-4.5 5-8 12-8 0 7-3.5 10.5-8 12zM14 7.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z',
  menu: 'M4 7h16M4 12h16M4 17h16',
  eye: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  link: 'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2',
  bolt: 'M13 2L4 14h7l-1 8 9-12h-7z',
  terminal: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM7 9l3 3-3 3M12 15h5',
  dot: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z',
}

const FILLED = new Set(['star', 'play', 'stop', 'dot'])
const warned = new Set<string>()

export function hasIcon(name: string): boolean {
  return name in PATHS
}

export default function Icon({ name, size = 16, className = '', filled }: { name: keyof typeof PATHS | string; size?: number; className?: string; filled?: boolean }) {
  const d = PATHS[name]
  // An unknown name silently renders the info glyph, which hides typos until
  // someone notices the wrong icon in production.
  if (!d && import.meta.env?.DEV && !warned.has(name)) {
    warned.add(name)
    console.warn(`[icon] unknown icon name "${name}"`)
  }
  const isFill = filled ?? FILLED.has(name)
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className}
      fill={isFill ? 'currentColor' : 'none'} stroke={isFill ? 'none' : 'currentColor'}
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d={d || PATHS.info} />
    </svg>
  )
}
