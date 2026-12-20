import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import ModelBrowser from '../components/ModelBrowser'
import ParamForm from '../components/ParamForm'
import { parameterErrors, sliderBounds, submissionParams } from '../lib/params'
import type { Model, ParamSchema } from '../lib/types'

const FLUX: ParamSchema = {
  params: {
    model: { title: 'Variant', type: 'string', default: 'dev', options: ['dev', 'schnell'] },
    outputs: { title: 'Outputs', type: 'integer', min: 1, max: 4, options: [1, 2, 4], required: true },
    seed: { title: 'Seed', type: 'integer', min: 0 },
    prompt: { type: 'string', required: true, minLength: 3 },
    image_urls: { type: 'array', items: { type: 'string', format: 'uri' }, maxItems: 2 },
  },
  defaults: { model: 'dev', outputs: 1 },
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('model controls', () => {
  it('renders the full model name and metadata as wrapping text', () => {
    const name = 'owner/a-model-with-a-long-unbroken-name-that-fills-the-model-browser-on-desktop-and-mobile'
    const family = 'A descriptive family with many words and a long suffix'
    const onSelect = vi.fn()
    const model: Model = { provider: 'replicate', id: name, name, family, category: 'image', group_of: 'image', cost: 0.02, cost_currency: 'USD', run_count: 2, dynamic_pricing: 0, is_official: 1, endpoint: '' }
    act(() => root.render(<ModelBrowser models={[model]} total={1} providers={[]} loading={false}
      selectedKey={`replicate:${name}`} onSelect={onSelect} onSync={vi.fn()} syncing={false} query="" setQuery={vi.fn()}
      filters={{ provider: 'all', group: 'all', category: 'all' }} setFilters={vi.fn()} categories={[]}
      hasMore={false} onLoadMore={vi.fn()} compact />))

    const row = container.querySelector<HTMLButtonElement>('[aria-label="Models"] button[aria-pressed]')!
    expect(row.getAttribute('aria-pressed')).toBe('true')
    expect([...row.querySelectorAll('.wrap-anywhere')].map((el) => el.textContent)).toEqual([name, family])
    expect(row.querySelector('.truncate')).toBeNull()
    row.click()
    expect(onSelect).toHaveBeenCalledWith(model)
  })

  it('shows the default variant and submits only listed, typed choices', () => {
    const onChange = vi.fn()
    act(() => root.render(<ParamForm schema={FLUX} params={FLUX.defaults} onChange={onChange} provider="replicate" />))
    const [variant, count] = container.querySelectorAll('select')
    expect(variant.value).toBe('dev')
    expect([...variant.options].map((o) => o.value)).toEqual(['', 'dev', 'schnell'])
    act(() => {
      variant.value = 'schnell'
      variant.dispatchEvent(new Event('change', { bubbles: true }))
      count.value = '4'
      count.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(onChange.mock.calls).toEqual([['model', 'schnell'], ['outputs', 4]])
  })

  it('uses sliders only for small ranges with legal discrete stops', () => {
    expect(sliderBounds({ type: 'integer', min: 1, max: 4 })).toEqual({ min: 1, max: 4, step: 1 })
    expect(sliderBounds({ type: 'integer', min: 0, max: 4_294_967_295 })).toBeNull()
    expect(sliderBounds({ type: 'number', min: 0, max: 1 })).toBeNull()
    expect(sliderBounds({ type: 'number', min: 0.3, max: 0.9, multipleOf: 0.1 })).toEqual({ min: 0.3, max: 0.9, step: 0.1 })
    expect(sliderBounds({ type: 'number', min: 0, max: 1, step: 0.1, exclusiveMinimum: true })).toBeNull()
  })

  it('nudges decimal fields without rounding submissions or changing integer controls', () => {
    const schema: ParamSchema = { params: {
      guidance: { type: 'number', min: 0, max: 20 },
      frames: { type: 'integer', min: 1 },
      speed: { type: 'number', min: 0, multipleOf: 0.25 },
    }, defaults: {} }
    act(() => root.render(<ParamForm schema={schema} params={{ guidance: 3.25, frames: 8, speed: 1 }} onChange={vi.fn()} provider="replicate" />))
    act(() => container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click())
    const [guidance, frames, speed] = container.querySelectorAll<HTMLInputElement>('input[type="number"]')
    guidance.stepUp()
    frames.stepUp()
    speed.stepUp()
    expect([guidance.valueAsNumber, frames.valueAsNumber, speed.valueAsNumber]).toEqual([3.26, 9, 1.25])
    expect(parameterErrors(schema, { guidance: '3.12345', frames: '9', speed: '1.25' })).toEqual({})
    expect(submissionParams(schema, { guidance: '3.12345' })).toEqual({ guidance: 3.12345 })
  })

  it('coerces typed choices inside a list and rejects unsupported values', () => {
    const schema: ParamSchema = { params: { sizes: { type: 'array', items: { type: 'integer', options: [512, 1024] } } }, defaults: {} }
    expect(parameterErrors(schema, { sizes: '[512,768]' })).toEqual({ sizes: 'Entry 2: Choose one of the available options.' })
    expect(parameterErrors(schema, { sizes: '[512,"1024"]' })).toEqual({})
    expect(submissionParams(schema, { sizes: '[512,"1024"]' })).toEqual({ sizes: [512, 1024] })
  })

  it('blocks non-choices, fractional integers, bad media, and short prompts', () => {
    const errors = parameterErrors(FLUX, { model: 'pro', outputs: 3, seed: '0.5', prompt: 'x', image_urls: ['not a URL'] })
    expect(errors).toEqual({
      model: 'Choose one of the available options.', outputs: 'Choose one of the available options.',
      seed: 'Enter a whole number.', prompt: 'Enter at least 3 characters.', image_urls: 'Entry 1: Use an HTTP(S) URL, upload a file, or pick one from storage.',
    })
    const valid = { model: 'schnell', outputs: 4, seed: '0', prompt: 'test', image_urls: ['r2://uploads/test.png'] }
    expect(parameterErrors(FLUX, valid)).toEqual({})
    expect(submissionParams(FLUX, { ...valid, model: undefined })).toEqual({ outputs: 4, seed: 0, prompt: 'test', image_urls: valid.image_urls })
  })
})
