import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useGeneration } from '../hooks/useGeneration'
import { applyLoraValue, loraParamOf } from '../lib/params'
import type { ParamSchema } from '../lib/types'

/**
 * useGeneration: the poll loop must live outside setState updaters and must
 * surface provider failures (including failed statuses returned as HTTP 200
 * from the poll route) as readable errors, surviving transient poll errors.
 */

let root: Root | null = null
let container: HTMLDivElement
let hook: ReturnType<typeof useGeneration> | null = null

function Harness() {
  hook = useGeneration()
  return <div data-phase={hook.state.phase}>{hook.state.error || ''}</div>
}

beforeEach(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  hook = null
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function mount() {
  await act(async () => {
    root = createRoot(container)
    root.render(<Harness />)
    await new Promise((r) => setTimeout(r, 10))
  })
}

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } })

describe('useGeneration', () => {
  it('submits, polls until completed, and exposes the outputs', async () => {
    let polls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/generate') return json({ requestId: 'job1', provider: 'muapi', status: 'submitted' })
      if (url === '/api/predictions/muapi/job1') {
        polls += 1
        return polls === 1
          ? json({ status: 'processing', outputs: [], error: '' })
          : json({ status: 'completed', outputs: ['https://cdn/out.png'], error: '' })
      }
      return json({})
    }))
    await mount()
    await act(async () => { await hook!.submit({ provider: 'muapi', modelId: 'm', params: {}, prompt: 'x' }) })
    // first poll fires immediately after submit
    await vi.waitFor(() => expect(hook!.state.prediction?.status).toBe('processing'), { timeout: 2000 })
    await vi.waitFor(() => expect(hook!.state.phase).toBe('done'), { timeout: 5000 })
    expect(hook!.state.prediction?.outputs).toEqual(['https://cdn/out.png'])
    expect(hook!.state.submitted?.requestId).toBe('job1')
    expect(polls).toBeGreaterThanOrEqual(2)
  })

  it('surfaces a provider failure returned as a normal poll response', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/generate') return json({ requestId: 'job2', provider: 'muapi', status: 'submitted' })
      if (url === '/api/predictions/muapi/job2') return json({ status: 'failed', outputs: [], error: 'prompt rejected by content policy' })
      return json({})
    }))
    await mount()
    await act(async () => { await hook!.submit({ provider: 'muapi', modelId: 'm', params: {}, prompt: 'x' }) })
    await vi.waitFor(() => expect(hook!.state.phase).toBe('error'), { timeout: 3000 })
    expect(hook!.state.error).toContain('prompt rejected by content policy')
  })

  it('keeps polling through transient errors and reports submit failures', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/generate') return json({ requestId: 'job3', provider: 'wavespeed' })
      if (url === '/api/predictions/wavespeed/job3') {
        calls += 1
        if (calls === 1) return json({ error: 'blip' }, 500)
        return json({ status: 'completed', outputs: ['https://cdn/ok.png'], error: '' })
      }
      return json({})
    }))
    await mount()
    await act(async () => { await hook!.submit({ provider: 'wavespeed', modelId: 'm', params: {}, prompt: 'x' }) })
    await vi.waitFor(() => expect(hook!.state.phase).toBe('done'), { timeout: 6000 })
    expect(hook!.state.error).toBeNull()

    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'MUAPI_API_KEY not configured' }, 500)))
    await act(async () => { await hook!.submit({ provider: 'muapi', modelId: 'm', params: {}, prompt: 'x' }) })
    expect(hook!.state.phase).toBe('error')
    expect(hook!.state.error).toContain('MUAPI_API_KEY not configured')
  })
})

describe('LoRA attachment helpers', () => {
  const schema = (params: ParamSchema['params']): ParamSchema => ({ params, defaults: {} })

  it('loraParamOf finds the adapter parameter and ignores strengths', () => {
    expect(loraParamOf(schema({ prompt: { type: 'string' }, lora_list: { type: 'array', items: { $ref: '#/components/schemas/LoraItem' } }, lora_scale: { type: 'number' } }))).toBe('lora_list')
    expect(loraParamOf(schema({ prompt: { type: 'string' }, extra_lora: { type: 'string' } }))).toBe('extra_lora')
    expect(loraParamOf(schema({ prompt: { type: 'string' }, lora_scale: { type: 'number' } }))).toBeNull()
  })

  it('applyLoraValue appends to arrays and newline-joins strings, replaces empties', () => {
    const arr = applyLoraValue({ lora_list: ['a'] }, 'lora_list', 'b')
    expect(arr.lora_list).toEqual(['a', 'b'])
    expect(applyLoraValue({ lora_list: [] }, 'lora_list', 'b').lora_list).toEqual(['b'])
    const str = applyLoraValue({ extra_lora: 'first' }, 'extra_lora', 'second')
    expect(str.extra_lora).toBe('first\nsecond')
    expect(applyLoraValue({ extra_lora: '' }, 'extra_lora', 'x').extra_lora).toBe('x')
    // does not mutate the input
    const orig = { extra_lora: 'a' }
    applyLoraValue(orig, 'extra_lora', 'b')
    expect(orig.extra_lora).toBe('a')
  })
})
