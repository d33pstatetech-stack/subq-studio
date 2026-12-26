import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import App from '../App'

/**
 * Runtime smoke render: every page must mount against a mocked backend
 * without throwing. This catches hook-order and undefined-at-render bugs
 * that a typecheck cannot.
 */

const FIXTURES: Record<string, unknown> = {
  '/api/providers': { providers: [
    { id: 'muapi', label: 'MuAPI', secretName: 'MUAPI_API_KEY', configured: true, balance: false },
    { id: 'replicate', label: 'Replicate', secretName: 'REPLICATE_API_TOKEN', configured: false, balance: false },
    { id: 'wavespeed', label: 'WaveSpeed', secretName: 'WAVESPEED_API_KEY', configured: false, balance: true },
  ] },
  '/api/models': { models: [
    { provider: 'muapi', id: 'flux-1-dev', name: 'FLUX 1 Dev', category: 'Text to Image', family: 'flux', group_of: 'image', cost: 0.03, cost_currency: 'USD', dynamic_pricing: 1, endpoint: '/api/v1/flux-1-dev', run_count: 12, is_official: 1 },
    { provider: 'wavespeed', id: 'wavespeed-ai/wan-2.2/t2v', name: 'Wan 2.2 T2V', category: 'Text to Video', family: 'wan-2.2', group_of: 'video', cost: 0.1, cost_currency: 'USD', dynamic_pricing: 1, endpoint: '/api/v3/wavespeed-ai/wan-2.2/t2v', run_count: 3, is_official: 0 },
  ], total: 2 },
  '/api/models/muapi/flux-1-dev': {
    model: { provider: 'muapi', id: 'flux-1-dev', name: 'FLUX 1 Dev', category: 'Text to Image', group_of: 'image', cost: 0.03, cost_currency: 'USD', dynamic_pricing: 0, endpoint: '/api/v1/flux-1-dev', run_count: 0, is_official: 1 },
    paramSchema: { params: { prompt: { type: 'string', required: true }, steps: { type: 'number', min: 1, max: 50, default: 20 } }, defaults: { steps: 20 } },
  },
  '/api/history/runs': { runs: [], total: 0 },
  '/api/history/enhancements': { enhancements: [], total: 0 },
  '/api/history/stats': { runs: 0, with_r2: 0, rated: 0, avg_rating: null, enhancements: 0, by_provider: [], by_model: [], top_rated_models: [] },
  '/api/history/model-stats': [],
  '/api/loras/library': { loras: [] },
  '/api/loras/custom': { loras: [] },
  '/api/loras/verifications': { verifications: [] },
  '/api/loras/evidence': { min_runs: 2, min_solo: 1, pairs: [], norm: [], scanned: {} },
  '/api/storage/list': { configured: true, prefix: '', recursive: false, folders: [], objects: [], truncated: false, cursor: null },
  '/api/storage/usage': { objects: 0, bytes: 0, freeTierBytes: 10737418240, updatedAt: new Date().toISOString() },
  '/api/balance': { balances: {
    muapi: { provider: 'muapi', source: 'live', balance: 12.5 },
    replicate: { provider: 'replicate', source: 'manual', manual: { value: 40, note: '', updated_at: '' } },
    wavespeed: { provider: 'wavespeed', source: 'unconfigured', balance: null, hint: 'Set WAVESPEED_API_KEY' },
  } },
  '/api/overview': { providers: [{ id: 'muapi', label: 'MuAPI', configured: true }], storage: { r2: true }, stats: {}, links: [] },
  '/api/health': { status: 'ok', providers: { muapi: true, replicate: false, wavespeed: false }, has_r2: true, models: 2 },
  '/api/llm-config': { config: { providers: [{ provider: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', model: 'free', apiKey: '***' }] } },
  '/api/predictions/muapi/x': { status: 'processing', outputs: [], error: '', provider: 'muapi', requestId: 'x' },
}

let root: Root | null = null
let container: HTMLDivElement

beforeEach(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  window.history.replaceState(null, '', '/')
  window.scrollTo = () => {} // jsdom has no viewport to scroll
  container = document.createElement('div')
  document.body.appendChild(container)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    const path = url.split('?')[0]
    const body = FIXTURES[path] ?? (path.startsWith('/api/') ? { error: 'mock: not found' } : {})
    return new Response(JSON.stringify(body), { status: FIXTURES[path] ? 200 : 404, headers: { 'Content-Type': 'application/json' } })
  }))
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('min-width: 1024px'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null,
  }))
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

async function render() {
  await act(async () => {
    root = createRoot(container)
    root.render(<App />)
    await new Promise((r) => setTimeout(r, 20))
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
}

describe('subq studio SPA', () => {
  it('mounts the generate page with the app shell and the model browser', async () => {
    await render()
    const text = container.textContent || ''
    expect(text).toContain('subq studio')
    expect(text).toContain('Generate')
    expect(text).toContain('FLUX 1 Dev')
    expect(text).toContain('Wan 2.2 T2V')
    expect(container.querySelector('header')).toBeTruthy()
    expect(container.querySelector('nav')).toBeTruthy()
  })

  it('navigates to every page without crashing', async () => {
    await render()
    const pages = ['History', 'LoRAs', 'Files', 'Overview', 'Settings', 'Generate']
    for (const p of pages) {
      const buttons = [...container.querySelectorAll('button')]
      const btn = buttons.find((b) => b.textContent?.trim() === p || b.textContent?.trim().startsWith(p))
      expect(btn, `nav button ${p}`).toBeTruthy()
      await act(async () => { (btn as HTMLButtonElement).click(); await new Promise((r) => setTimeout(r, 20)) })
      expect(container.textContent?.length).toBeGreaterThan(20)
    }
  })

  it('flattens the current folder into a paginated image gallery and restores the folder view', async () => {
    const fetch = vi.mocked(globalThis.fetch)
    const fallback = fetch.getMockImplementation()!
    const requests: string[] = []
    const object = (key: string) => ({ key, uploaded: '2026-12-20T00:00:00Z', size: 100 })
    fetch.mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'https://studio.test')
      if (url.pathname !== '/api/storage/list') return fallback(input, init)
      requests.push(url.search)
      const prefix = url.searchParams.get('prefix') ?? ''
      const recursive = url.searchParams.get('recursive') === '1'
      const next = url.searchParams.has('cursor')
      const folders = !prefix ? ['runs/'] : recursive ? [] : ['runs/2026/']
      const objects = prefix ? recursive
        ? next ? [object('runs/2026/12/later.webp')] : [object('runs/cover.png'), object('runs/2026/cover.png'), object('runs/2026/clip.mp4')]
        : [object('runs/cover.png')] : []
      const truncated = recursive && !next
      return Response.json({ configured: true, prefix, recursive, folders, objects, truncated, cursor: truncated ? 'page-two' : null })
    })

    const click = async (label: string) => {
      const button = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
      expect(button, label).toBeTruthy()
      await act(async () => button!.click())
    }
    const thumbnails = () => [...container.querySelectorAll<HTMLImageElement>('ul img')]
      .map((img) => new URLSearchParams(img.getAttribute('src')!.split('?')[1]).get('key'))

    await render()
    await click('Files')
    await click('runs/')
    expect(thumbnails()).toEqual(['runs/cover.png'])
    expect(container.textContent).toContain('2026/')
    await click('Flatten')
    expect(container.querySelector('button[aria-pressed="true"]')?.textContent).toContain('Flatten')
    expect(thumbnails()).toEqual(['runs/cover.png', 'runs/2026/cover.png'])
    expect(container.textContent).not.toContain('clip.mp4')
    await click('Load more images')
    expect(thumbnails()).toEqual(['runs/cover.png', 'runs/2026/cover.png', 'runs/2026/12/later.webp'])
    expect(requests.at(-1)).toBe('?prefix=runs%2F&recursive=1&cursor=page-two')
    await click('Flatten')
    expect(thumbnails()).toEqual(['runs/cover.png'])
    expect(container.textContent).toContain('2026/')
    expect(requests.at(-1)).toBe('?prefix=runs%2F')
  })

  it('selects a model and renders its parameters', async () => {
    await render()
    const modelBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('FLUX 1 Dev'))
    expect(modelBtn).toBeTruthy()
    await act(async () => { (modelBtn as HTMLButtonElement).click(); await new Promise((r) => setTimeout(r, 30)) })
    const paramsTab = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Parameters')
    expect(paramsTab).toBeTruthy()
    await act(async () => { (paramsTab as HTMLButtonElement).click(); await new Promise((r) => setTimeout(r, 20)) })
    // non-required params fold under Advanced by design; open it to assert the field
    const advanced = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Advanced'))
    expect(advanced).toBeTruthy()
    await act(async () => { (advanced as HTMLButtonElement).click(); await new Promise((r) => setTimeout(r, 20)) })
    expect(container.textContent).toContain('steps')
  })
})
