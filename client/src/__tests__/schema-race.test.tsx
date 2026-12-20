import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import GeneratePage from '../pages/GeneratePage'
import type { Model, ModelDetail } from '../lib/types'

const older: Model = {
  provider: 'muapi', id: 'image-model', name: 'Image Model', category: 'Text to Image', group_of: 'image',
  cost: 0, cost_currency: 'USD', dynamic_pricing: 0, endpoint: '/api/v1/image-model', run_count: 0, is_official: 1,
}
const newer: Model = {
  ...older, id: 'video-model', name: 'Video Model', category: 'Text to Video', group_of: 'video', endpoint: '/api/v1/video-model',
}
const olderDetail: ModelDetail = {
  model: older,
  paramSchema: { params: { steps: { type: 'number', title: 'Sampling steps', required: true } }, defaults: { steps: 24 } },
}
const newerDetail: ModelDetail = {
  model: newer,
  paramSchema: { params: { duration: { type: 'number', title: 'Clip duration', required: true } }, defaults: { duration: 6 } },
}

const json = (body: unknown, status = 200) => Response.json(body, { status })
const detailPath = (model: Model) => `/api/models/${model.provider}/${model.id}`

function deferResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((done) => { resolve = done })
  return { promise, resolve }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

async function pickModel(model: Model) {
  const options = container.querySelectorAll<HTMLButtonElement>('[aria-label="Models"][role="group"] button[aria-pressed]')
  const option = [...options].find((button) => button.textContent?.includes(model.name))
  expect(option, `catalog option for ${model.name}`).toBeDefined()
  await act(async () => { option!.click() })
}

function field(composer: HTMLElement, name: string) {
  return [...composer.querySelectorAll('label')].find((label) => label.textContent?.startsWith(name))?.control as HTMLInputElement | undefined
}

describe('GeneratePage schema race', () => {
  it.each([
    { firstRequest: 'an earlier picker selection', restore: false },
    { firstRequest: 'a saved model outside the first catalog page', restore: true },
  ])('keeps the picked model’s schema and defaults when $firstRequest resolves last', async ({ restore }) => {
    if (restore) localStorage.setItem('studio.lastModel', JSON.stringify(`${older.provider}:${older.id}`))
    const olderResponse = deferResponse()
    const newerResponse = deferResponse()
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      switch (String(input).split('?')[0]) {
        case '/api/providers': return json({ providers: [] })
        case '/api/categories': return json({ categories: [] })
        case '/api/models': return json({ models: restore ? [newer] : [older, newer], total: 2 })
        case detailPath(older): return olderResponse.promise
        case detailPath(newer): return newerResponse.promise
        default: return json({ error: 'mock: not found' }, 404)
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    await act(async () => { root.render(<GeneratePage />) })
    if (!restore) await pickModel(older)
    expect(fetchMock).toHaveBeenCalledWith(detailPath(older), expect.anything())
    await pickModel(newer)
    expect(fetchMock).toHaveBeenCalledWith(detailPath(newer), expect.anything())

    const composer = container.querySelector<HTMLElement>('[aria-label="Composer"]')!
    const parameters = [...composer.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Parameters')
    expect(parameters).toBeDefined()
    await act(async () => { parameters!.click() })

    await act(async () => { newerResponse.resolve(json(newerDetail)) })
    expect(field(composer, 'Clip duration')?.value).toBe('6')

    await act(async () => { olderResponse.resolve(json(olderDetail)) })
    expect(composer.textContent).toContain('Video Model')
    expect(field(composer, 'Clip duration')?.value).toBe('6')
    expect(field(composer, 'Sampling steps')).toBeUndefined()
  })
})
