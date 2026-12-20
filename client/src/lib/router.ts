/**
 * History-API routing.
 *
 * The Worker serves index.html for any unmatched navigation path, so every
 * page has a real URL: deep links, back/forward and refresh all work.
 */
import { useCallback, useEffect, useState } from 'react'

export const ROUTES = {
  generate: '/',
  history: '/history',
  loras: '/loras',
  files: '/files',
  overview: '/overview',
  settings: '/settings',
} as const

export type PageId = keyof typeof ROUTES
export const PAGE_IDS = Object.keys(ROUTES) as PageId[]

export function pageFromPath(pathname: string): PageId | null {
  const p = (pathname || '/').replace(/\/+$/, '') || '/'
  for (const id of PAGE_IDS) if (ROUTES[id] === p) return id
  return null
}

export function useRoute() {
  const [path, setPath] = useState(() => (typeof window === 'undefined' ? '/' : window.location.pathname))

  useEffect(() => {
    const onPop = () => setPath(window.location.pathname)
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const navigate = useCallback((page: PageId, opts?: { replace?: boolean }) => {
    const target = ROUTES[page]
    if (typeof window !== 'undefined' && window.location.pathname !== target) {
      if (opts?.replace) window.history.replaceState({}, '', target)
      else window.history.pushState({}, '', target)
      window.dispatchEvent(new PopStateEvent('popstate'))
    }
    setPath(target)
  }, [])

  return { page: pageFromPath(path), navigate }
}

/** Keep the document title in sync with the current view. */
export function useDocumentTitle(title: string) {
  useEffect(() => {
    if (typeof document !== 'undefined') document.title = title
  }, [title])
}
