import { useEffect, useState } from 'react'
import type { ProviderInfo } from './lib/types'
import { fetchProviders } from './lib/api'
import { ToastProvider, useToast } from './ui/primitives'
import Icon from './ui/Icon'
import { usePersistentState, useMediaQuery } from './lib/hooks'
import { cn } from './ui/primitives'
import { queue } from './lib/queue'
import QueueDrawer, { QueueButton } from './components/QueueDrawer'
import GeneratePage from './pages/GeneratePage'
import HistoryPage from './pages/HistoryPage'
import LorasPage from './pages/LorasPage'
import FilesPage from './pages/FilesPage'
import OverviewPage from './pages/OverviewPage'
import SettingsPage from './pages/SettingsPage'

const NAV = [
  { id: 'generate', label: 'Generate', icon: 'play' },
  { id: 'history', label: 'History', icon: 'clock' },
  { id: 'loras', label: 'LoRAs', icon: 'palette' },
  { id: 'files', label: 'Files', icon: 'folder' },
  { id: 'overview', label: 'Overview', icon: 'grid' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
] as const
type PageId = typeof NAV[number]['id']

function Shell() {
  const { toast } = useToast()
  const [page, setPage] = usePersistentState<PageId>('studio.page', 'generate')
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const [queueOpen, setQueueOpen] = useState(false)
  const wide = useMediaQuery('(min-width: 1024px)')

  useEffect(() => {
    fetchProviders().then((r) => setProviders(r.providers)).catch(() => {})
  }, [])

  // Resume persisted queue items and surface their outcomes as toasts.
  useEffect(() => {
    queue.resume()
    return queue.onEvent((e) => {
      if (e.type === 'done') toast('Pipeline finished', 'success', e.item.stages.map((s) => s.modelName).join(' → '))
      else if (e.type === 'error') toast('Pipeline failed', 'error', e.error)
    })
  }, [toast])

  const content = {
    generate: <GeneratePage />,
    history: <HistoryPage />,
    loras: <LorasPage />,
    files: <FilesPage />,
    overview: <OverviewPage onNavigate={(p) => setPage(p as PageId)} />,
    settings: <SettingsPage />,
  }[page]

  return (
    <div className="flex h-dvh flex-col bg-s0">
      {/* top bar */}
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line bg-s1/80 px-3 backdrop-blur sm:px-4">
        <button onClick={() => setPage('overview')} className="flex items-center gap-2" aria-label="subq studio home">
          <span className="grid size-8 place-items-center rounded-lg bg-accent text-white shadow-e1">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M6 17c1.5 1.2 3.4 2 5.8 2 3.6 0 6.2-2 6.2-5 0-2.7-1.9-4.2-5.4-5.1C9.9 8.2 9 7.7 9 6.8c0-1 .9-1.6 2.4-1.6 1.8 0 3.4.6 4.7 1.7M6 7.5C7.6 6.6 9.4 6 11.5 6c3 0 5.4 1.3 6.2 3.4" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
            </svg>
          </span>
          <span className="hidden flex-col leading-none sm:flex">
            <span className="text-fine font-extrabold tracking-tight text-t1">subq studio</span>
            <span className="mt-0.5 text-[10px] text-t3">one console · three providers</span>
          </span>
        </button>

        <div className="ml-auto flex items-center gap-1.5">
          <QueueButton onClick={() => setQueueOpen(true)} />
          {providers.map((p) => (
            <span key={p.id} title={`${p.label}: ${p.configured ? 'key configured' : p.secretName + ' missing'}`}
              className={cn('hidden items-center gap-1.5 rounded-full border px-2 py-1 text-[11px] font-semibold sm:inline-flex',
                p.configured ? 'border-line bg-s2 text-t2' : 'border-warn/30 bg-warn/10 text-warn')}>
              <span className={cn('size-1.5 rounded-full', p.configured ? 'bg-pass' : 'bg-warn')} />
              {p.label}
            </span>
          ))}
          <kbd className="hidden rounded border border-line bg-s2 px-1.5 py-0.5 font-mono text-[11px] text-t3 md:inline">⌘K</kbd>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* sidebar */}
        {wide ? (
          <nav className="flex w-52 shrink-0 flex-col gap-0.5 border-r border-line bg-s1/50 p-2" aria-label="Primary">
            {NAV.map((n) => (
              <button key={n.id} onClick={() => setPage(n.id)} aria-current={page === n.id ? 'page' : undefined}
                className={cn('flex h-10 items-center gap-2.5 rounded-xl px-3 text-fine font-semibold transition-colors',
                  page === n.id ? 'bg-accent/15 text-accent-soft' : 'text-t2 hover:bg-s2 hover:text-t1')}>
                <Icon name={n.icon} size={16} />
                {n.label}
              </button>
            ))}
            <div className="mt-auto px-2 pb-1 text-[11px] leading-relaxed text-t3">
              LAN-only by default.<br />Put Cloudflare Access in front of it.
            </div>
          </nav>
        ) : null}

        {/* main */}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col p-3 pb-20 sm:p-4 lg:pb-4">
          {content}
        </main>
      </div>

      {/* bottom nav (mobile) */}
      {!wide ? (
        <nav className="fixed inset-x-0 bottom-0 z-40 flex border-t border-line bg-s1/95 backdrop-blur" aria-label="Primary">
          {NAV.map((n) => (
            <button key={n.id} onClick={() => setPage(n.id)} aria-current={page === n.id ? 'page' : undefined}
              className={cn('flex flex-1 flex-col items-center gap-0.5 py-2 text-[10px] font-semibold',
                page === n.id ? 'text-accent-soft' : 'text-t3')}>
              <Icon name={n.icon} size={18} />
              {n.label}
            </button>
          ))}
        </nav>
      ) : null}

      <QueueDrawer open={queueOpen} onClose={() => setQueueOpen(false)} />
    </div>
  )
}

export default function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  )
}
