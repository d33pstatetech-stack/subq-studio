import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import UpscaleDialog from '../components/UpscaleDialog'
import { queue } from '../lib/queue'
import type { ModelDetail, QueueItem, QueueStage, UpscalerModel } from '../lib/types'

const SOURCE_URL = 'https://cdn.example.com/outputs/portrait.png'
const LONG_NAME = 'owner/ultra-sharp-upscaler-with-an-unbroken-identifier-that-must-wrap-cleanly-across-narrow-and-wide-dialogs'
const LONG_FAMILY = 'Photorealistic Restoration & Super-Resolution Pipeline Family'
const LONG_INPUT = 'source_high_resolution_reference_image_url'

const UPSCALER_A: UpscalerModel = {
  provider: 'replicate',
  id: 'owner/ultra-upscaler',
  name: LONG_NAME,
  category: 'Image Upscaler',
  family: LONG_FAMILY,
  cost: 0.04,
  cost_currency: 'USD',
  run_count: 12,
  inputParams: [{ name: LONG_INPUT, kind: 'image' }],
}

const UPSCALER_B: UpscalerModel = {
  provider: 'wavespeed',
  id: 'clarity-enhancer',
  name: 'Clarity Prompt Enhancer',
  category: 'Enhancer',
  family: 'Clarity',
  cost: 0.02,
  cost_currency: 'USD',
  run_count: 5,
  inputParams: [{ name: 'image_url', kind: 'image' }],
}

const DETAIL_A: ModelDetail = {
  model: {
    provider: 'replicate',
    id: UPSCALER_A.id,
    name: UPSCALER_A.name,
    category: UPSCALER_A.category,
    family: UPSCALER_A.family,
    cost: UPSCALER_A.cost,
    cost_currency: UPSCALER_A.cost_currency,
    dynamic_pricing: 0,
    endpoint: '',
    run_count: UPSCALER_A.run_count,
    is_official: 1,
  },
  paramSchema: {
    params: {
      [LONG_INPUT]: { type: 'string', format: 'uri', required: true, title: 'Source Image' },
      scale: { type: 'integer', title: 'Scale', min: 1, max: 4, required: true, default: 2 },
      seed: { type: 'integer', title: 'Seed', min: 0 },
      tags: { type: 'array', title: 'Tags', items: { type: 'string' }, required: true },
      mode: { type: 'string', title: 'Mode', options: ['photo', 'anime'], default: 'photo' },
    },
    defaults: {
      [LONG_INPUT]: 'https://stale.example.com/default.png',
      scale: 2,
      mode: 'photo',
      tags: ['sharp'],
    },
  },
}

const DETAIL_B: ModelDetail = {
  model: {
    provider: 'wavespeed',
    id: UPSCALER_B.id,
    name: UPSCALER_B.name,
    category: UPSCALER_B.category,
    family: UPSCALER_B.family,
    cost: UPSCALER_B.cost,
    cost_currency: UPSCALER_B.cost_currency,
    dynamic_pricing: 0,
    endpoint: '',
    run_count: UPSCALER_B.run_count,
    is_official: 1,
  },
  paramSchema: {
    params: {
      image_url: { type: 'string', format: 'uri', required: true },
      prompt: { type: 'string', title: 'Prompt', required: true, minLength: 5 },
      creativity: { type: 'number', title: 'Creativity', min: 0, max: 1, required: true },
    },
    defaults: {
      prompt: 'ignored default prompt',
      creativity: 0.35,
    },
  },
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

function dialog(): HTMLElement {
  const el = document.body.querySelector<HTMLElement>('[role="dialog"]')
  expect(el, 'open UpscaleDialog').not.toBeNull()
  return el!
}

function fieldControl<T extends HTMLElement = HTMLInputElement>(rootEl: ParentNode, labelPrefix: string): T {
  const label = [...rootEl.querySelectorAll('label')].find((l) => l.textContent?.trim().startsWith(labelPrefix))
  expect(label, `label starting with "${labelPrefix}"`).toBeDefined()
  expect(label!.control, `control for "${labelPrefix}"`).not.toBeNull()
  return label!.control as unknown as T
}

function buttonByText(rootEl: ParentNode, text: string): HTMLButtonElement {
  const btn = [...rootEl.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(text))
  expect(btn, `button containing "${text}"`).toBeDefined()
  return btn!
}

let container: HTMLDivElement
let root: Root
let fetchMock: ReturnType<typeof vi.fn>
let enqueueSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)

  fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input).split('?')[0]
    if (url === '/api/upscalers') return Promise.resolve(json({ upscalers: [UPSCALER_A, UPSCALER_B] }))
    if (url === `/api/models/replicate/${encodeURIComponent(UPSCALER_A.id)}`) return Promise.resolve(json(DETAIL_A))
    if (url === `/api/models/wavespeed/${encodeURIComponent(UPSCALER_B.id)}`) return Promise.resolve(json(DETAIL_B))
    return Promise.resolve(json({ error: `unexpected fetch: ${url}` }, 404))
  })
  vi.stubGlobal('fetch', fetchMock)

  enqueueSpy = vi.spyOn(queue, 'enqueue').mockImplementation((sourceUrl: string, stages: QueueStage[]): QueueItem => ({
    id: 'q_test',
    sourceUrl,
    stages,
    status: 'pending',
    stageIndex: 0,
    completedStages: 0,
    stageOutputs: [],
    stageStatus: null,
    requestId: null,
    outputs: [],
    r2Keys: [],
    finalUrl: null,
    error: null,
    createdAt: Date.now(),
  }))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  enqueueSpy.mockRestore()
  vi.unstubAllGlobals()
})

describe('UpscaleDialog', () => {
  it('wraps full long model and stage names and metadata without truncation, and fetches schema only once per stage', async () => {
    const onClose = vi.fn()
    await act(async () => {
      root.render(<UpscaleDialog open onClose={onClose} sourceUrl={SOURCE_URL} />)
    })

    const modal = dialog()
    const pickerRows = [...modal.querySelectorAll<HTMLButtonElement>('[data-upscaler-option]')]
    expect(pickerRows).toHaveLength(2)

    const longRow = pickerRows[0]
    expect(longRow.type).toBe('button')
    expect(longRow.querySelector('.truncate')).toBeNull()
    expect([...longRow.querySelectorAll('.wrap-anywhere')].map((el) => el.textContent)).toEqual([
      LONG_NAME,
      LONG_FAMILY,
      LONG_INPUT,
    ])

    // Add stage and verify fetchModel is called exactly once (StageParams does not refetch).
    await act(async () => { longRow.click() })
    const modelFetches = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/models/replicate/'))
    expect(modelFetches).toHaveLength(1)

    const stageCard = modal.querySelector<HTMLElement>('[data-stage-card]')!
    expect(stageCard).not.toBeNull()
    expect(stageCard.querySelector('.truncate')).toBeNull()
    expect([...stageCard.querySelectorAll('.wrap-anywhere')].map((el) => el.textContent)).toEqual([
      LONG_NAME,
      `→ ${LONG_INPUT}`,
    ])

    // The auto-filled inputParam is omitted from the editable form and produces no missing-required error.
    expect([...stageCard.querySelectorAll('label')].find((l) => l.textContent?.includes('Source Image'))).toBeUndefined()
    expect(stageCard.textContent).not.toContain('to fix')
  })

  it('validates stage params inline and before enqueue, strips draft schema, and normalizes params with submissionParams', async () => {
    const onClose = vi.fn()
    await act(async () => {
      root.render(<UpscaleDialog open onClose={onClose} sourceUrl={SOURCE_URL} />)
    })

    const modal = dialog()
    const pickerRow = modal.querySelectorAll<HTMLButtonElement>('[data-upscaler-option]')[0]
    await act(async () => { pickerRow.click() })

    const stageCard = modal.querySelector<HTMLElement>('[data-stage-card]')!
    const details = stageCard.querySelector<HTMLDetailsElement>('details')!
    const summary = stageCard.querySelector<HTMLElement>('summary')!

    // Open stage params and expand Advanced so Seed is visible too.
    await act(async () => { summary.click() })
    expect(details.open).toBe(true)

    // Make Tags invalid JSON list -> inline error appears.
    const tagsInput = fieldControl<HTMLTextAreaElement>(stageCard, 'Tags')
    await act(async () => { setControlValue(tagsInput, 'not json') })
    expect(tagsInput.getAttribute('aria-invalid')).toBe('true')
    expect(stageCard.textContent).toContain('Enter a JSON list')
    expect(summary.textContent).toContain('1 to fix')

    // Collapse the stage and click Queue run -> blocked, alert shown, failing stage auto-opens.
    await act(async () => { summary.click() })
    expect(details.open).toBe(false)

    await act(async () => { buttonByText(modal, 'Queue run').click() })
    expect(enqueueSpy).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(details.open).toBe(true)
    const alert = [...modal.querySelectorAll('[role="alert"]')].find((el) => el.textContent?.includes('Stage 1'))
    expect(alert?.textContent).toContain('Tags')

    // Fix Tags with a valid JSON list, leave Seed empty after typing an invalid draft, and set optional Prompt.
    await act(async () => { setControlValue(tagsInput, '["crisp", "4k"]') })
    expect(tagsInput.getAttribute('aria-invalid')).toBeNull()

    const promptInput = fieldControl<HTMLTextAreaElement>(stageCard, 'Prompt')
    await act(async () => { setControlValue(promptInput, '  keep fine grain  ') })

    // Scale starts as a range input (slider for integer 1..4 with numeric value 2); expand Advanced to test Seed integer validation.
    await act(async () => { buttonByText(stageCard, 'Advanced').click() })
    const seedInput = fieldControl<HTMLInputElement>(stageCard, 'Seed')
    await act(async () => { setControlValue(seedInput, '1.5') })
    expect(seedInput.getAttribute('aria-invalid')).toBe('true')
    expect(stageCard.textContent).toContain('Enter a whole number.')

    await act(async () => { buttonByText(modal, 'Queue run').click() })
    expect(enqueueSpy).not.toHaveBeenCalled()

    // Clearing optional Seed drops it from normalized params; changing Scale coerces cleanly.
    await act(async () => { setControlValue(seedInput, '') })
    expect(seedInput.getAttribute('aria-invalid')).toBeNull()
    const scaleInput = fieldControl<HTMLInputElement>(stageCard, 'Scale')
    await act(async () => { setControlValue(scaleInput, '4') })

    await act(async () => { buttonByText(modal, 'Queue run').click() })
    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)

    const [enqueuedUrl, enqueuedStages] = enqueueSpy.mock.calls[0] as [string, QueueStage[]]
    expect(enqueuedUrl).toBe(SOURCE_URL)
    expect(enqueuedStages).toHaveLength(1)

    const stage = enqueuedStages[0]
    expect('schema' in stage).toBe(false)
    expect('open' in stage).toBe(false)
    expect('id' in stage).toBe(false)
    expect(stage.inputParam).toBe(LONG_INPUT)
    expect(stage.prompt).toBe('keep fine grain')
    // Auto-filled inputParam default is omitted, empty optional Seed is omitted, numeric/JSON drafts are coerced to wire types, prompt is not in params.
    expect(stage.params).toEqual({
      scale: 4,
      mode: 'photo',
      tags: ['crisp', '4k'],
    })
    expect('seed' in stage.params).toBe(false)
    expect('prompt' in stage.params).toBe(false)
    expect(LONG_INPUT in stage.params).toBe(false)
  })

  it('preserves default required prompt behavior, edits, and required/minLength validation', async () => {
    const onClose = vi.fn()
    await act(async () => {
      root.render(<UpscaleDialog open onClose={onClose} sourceUrl={SOURCE_URL} />)
    })

    const modal = dialog()
    const pickerRow = modal.querySelectorAll<HTMLButtonElement>('[data-upscaler-option]')[1]
    await act(async () => { pickerRow.click() })

    // Only one model detail fetch for stage B.
    const modelFetches = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/models/wavespeed/'))
    expect(modelFetches).toHaveLength(1)

    const stageCard = modal.querySelector<HTMLElement>('[data-stage-card]')!
    const details = stageCard.querySelector<HTMLDetailsElement>('details')!
    expect(details.open).toBe(true)

    const promptBox = fieldControl<HTMLTextAreaElement>(stageCard, 'Prompt')
    expect(promptBox.value).toBe('enhance details, sharp focus, high quality')
    expect(promptBox.getAttribute('aria-invalid')).toBeNull()

    // Clearing prompt to whitespace triggers inline required error and blocks enqueue.
    await act(async () => { setControlValue(promptBox, '   ') })
    expect(promptBox.getAttribute('aria-invalid')).toBe('true')
    expect(stageCard.textContent).toContain('This parameter is required.')

    await act(async () => { buttonByText(modal, 'Queue run').click() })
    expect(enqueueSpy).not.toHaveBeenCalled()

    // Too-short prompt triggers minLength validation and blocks enqueue.
    await act(async () => { setControlValue(promptBox, 'hi') })
    expect(promptBox.getAttribute('aria-invalid')).toBe('true')
    expect(stageCard.textContent).toContain('Enter at least 5 characters.')

    await act(async () => { buttonByText(modal, 'Queue run').click() })
    expect(enqueueSpy).not.toHaveBeenCalled()

    // Valid custom prompt + numeric string creativity normalizes cleanly on enqueue.
    await act(async () => { setControlValue(promptBox, 'restore fine skin texture') })
    const creativityInput = fieldControl<HTMLInputElement>(stageCard, 'Creativity')
    await act(async () => { setControlValue(creativityInput, '0.6') })

    await act(async () => { buttonByText(modal, 'Queue run').click() })
    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)

    const [, [stage]] = enqueueSpy.mock.calls[0] as [string, QueueStage[]]
    expect('schema' in stage).toBe(false)
    expect(stage.prompt).toBe('restore fine skin texture')
    expect(stage.promptRequired).toBe(true)
    expect(stage.params).toEqual({ creativity: 0.6 })
  })

  it('auto-opens a stage with another required media param and validates it while omitting the auto-filled inputParam', async () => {
    const maskModel: UpscalerModel = {
      provider: 'muapi',
      id: 'inpaint-upscaler',
      name: 'Inpaint Upscaler',
      category: 'Upscaler',
      family: 'Restore',
      cost: 0.03,
      cost_currency: 'USD',
      run_count: 1,
      inputParams: [{ name: 'image_url', kind: 'image' }, { name: 'mask_url', kind: 'image' }],
    }
    const maskDetail: ModelDetail = {
      model: {
        provider: 'muapi',
        id: maskModel.id,
        name: maskModel.name,
        category: maskModel.category,
        family: maskModel.family,
        cost: maskModel.cost,
        cost_currency: maskModel.cost_currency,
        dynamic_pricing: 0,
        endpoint: '',
        run_count: maskModel.run_count,
        is_official: 1,
      },
      paramSchema: {
        params: {
          image_url: { type: 'string', format: 'uri', required: true, title: 'Primary Image' },
          mask_url: { type: 'string', format: 'uri', required: true, title: 'Mask Image' },
        },
        defaults: {},
      },
    }
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input).split('?')[0]
      if (url === '/api/upscalers') return Promise.resolve(json({ upscalers: [maskModel] }))
      if (url === `/api/models/muapi/${encodeURIComponent(maskModel.id)}`) return Promise.resolve(json(maskDetail))
      return Promise.resolve(json({ error: `unexpected fetch: ${url}` }, 404))
    })

    const onClose = vi.fn()
    await act(async () => {
      root.render(<UpscaleDialog open onClose={onClose} sourceUrl={SOURCE_URL} />)
    })

    const modal = dialog()
    await act(async () => { modal.querySelector<HTMLButtonElement>('[data-upscaler-option]')!.click() })

    const stageCard = modal.querySelector<HTMLElement>('[data-stage-card]')!
    const details = stageCard.querySelector<HTMLDetailsElement>('details')!
    // Auto-opened because mask_url is required and missing; image_url is omitted as the auto-filled inputParam.
    expect(details.open).toBe(true)
    expect(stageCard.textContent).not.toContain('Primary Image')
    expect(stageCard.textContent).toContain('Mask Image')
    expect(stageCard.textContent).toContain('This parameter is required.')

    await act(async () => { buttonByText(modal, 'Queue run').click() })
    expect(enqueueSpy).not.toHaveBeenCalled()

    // Invalid URL pasted into MediaInput triggers media URI validation.
    const pasteInput = stageCard.querySelector<HTMLInputElement>('input[aria-label="Paste a Mask Image URL"]')!
    await act(async () => { setControlValue(pasteInput, 'not a valid url') })
    await act(async () => { stageCard.querySelector<HTMLButtonElement>('button[aria-label="Add this URL"]')!.click() })
    expect(stageCard.textContent).toContain('Use an HTTP(S) URL, upload a file, or pick one from storage.')

    await act(async () => { buttonByText(modal, 'Queue run').click() })
    expect(enqueueSpy).not.toHaveBeenCalled()

    // Valid URL clears the error and enqueues cleanly.
    const urlInput = stageCard.querySelector<HTMLInputElement>('input[aria-label="Mask Image URL 1"]')!
    await act(async () => { setControlValue(urlInput, 'https://cdn.example.com/mask.png') })
    await act(async () => { buttonByText(modal, 'Queue run').click() })
    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    const [, [stage]] = enqueueSpy.mock.calls[0] as [string, QueueStage[]]
    expect(stage.inputParam).toBe('image_url')
    expect(stage.params).toEqual({ mask_url: 'https://cdn.example.com/mask.png' })
  })
})
