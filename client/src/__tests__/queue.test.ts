import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pickInputParam } from '../lib/params'
import type { ParamSchema } from '../lib/types'

/**
 * The pipeline queue is exercised end to end against a mocked backend:
 * submit -> poll -> next stage -> archive. The queue module is a singleton,
 * so each test re-imports a fresh copy with resetModules.
 */

const schema = (params: ParamSchema['params']): ParamSchema => ({ params, defaults: {} })

describe('pickInputParam', () => {
  it('chooses the image input for an image source', () => {
    const s = schema({ prompt: { type: 'string' }, image_url: { type: 'string', format: 'uri' }, video_url: { type: 'string', format: 'uri' } })
    expect(pickInputParam(s, 'https://cdn/x.png')).toBe('image_url')
  })
  it('chooses the video input for a video source', () => {
    const s = schema({ prompt: { type: 'string' }, image_url: { type: 'string', format: 'uri' }, video_url: { type: 'string', format: 'uri' } })
    expect(pickInputParam(s, 'https://cdn/x.mp4')).toBe('video_url')
  })
  it('returns null when the model accepts no media', () => {
    expect(pickInputParam(schema({ prompt: { type: 'string' }, steps: { type: 'number' } }), 'https://cdn/x.png')).toBeNull()
  })
})

describe('pipeline queue', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
    delete (navigator as unknown as Record<string, unknown>).locks
  })

  it('runs stages in order, feeding each output into the next stage, and archives the result', async () => {
    const calls: { url: string; body?: any }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, body })
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url === '/api/generate') return json({ requestId: body.modelId === 'up-a' ? 'job1' : 'job2', provider: body.provider })
      if (url === '/api/predictions/muapi/job1') return json({ status: 'completed', outputs: ['https://cdn/one.png'] })
      if (url === '/api/predictions/replicate/job2') return json({ status: 'completed', outputs: ['https://cdn/two.png'] })
      if (url === '/api/outputs/save') return json({ saved: [{ key: 'replicate/2026/two.png', size: 10, contentType: 'image/png' }], errors: [] })
      return json({ error: 'unexpected ' + url })
    }))

    const { queue } = await import('../lib/queue')
    queue.enqueue('https://cdn/src.png', [
      { provider: 'muapi', modelId: 'up-a', modelName: 'Up A', inputParam: 'image_url', params: { steps: 4 } },
      { provider: 'replicate', modelId: 'up-b', modelName: 'Up B', inputParam: 'image', params: {} },
    ])

    await vi.waitFor(() => { expect(queue.getSnapshot()[0]?.status).toBe('done') }, { timeout: 5000 })

    const item = queue.getSnapshot()[0]
    expect(item.finalUrl).toBe('https://cdn/two.png')
    expect(item.outputs).toEqual(['https://cdn/one.png', 'https://cdn/two.png'])
    expect(item.r2Keys).toEqual(['replicate/2026/two.png'])

    const submits = calls.filter((c) => c.url === '/api/generate').map((c) => c.body)
    expect(submits).toHaveLength(2)
    // stage 1 gets the source asset; stage 2 gets stage 1's output
    expect(submits[0].params.image_url).toBe('https://cdn/src.png')
    expect(submits[0].params.steps).toBe(4)
    expect(submits[1].params.image).toBe('https://cdn/one.png')
    // the archive call belongs to the final stage's provider and job
    const save = calls.find((c) => c.url === '/api/outputs/save')
    expect(save?.body.provider).toBe('replicate')
    expect(save?.body.jobId).toBe('job2')
  })

  it('marks a stage failure as an item error and can retry', async () => {
    let fail = true
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url === '/api/generate') return json({ requestId: 'job1' })
      if (url === '/api/predictions/muapi/job1') return json(fail ? { status: 'failed', error: 'provider exploded', outputs: [] } : { status: 'completed', outputs: ['https://cdn/ok.png'] })
      if (url === '/api/outputs/save') return json({ saved: [], errors: [] })
      return json({})
    }))
    const { queue } = await import('../lib/queue')
    queue.enqueue('https://cdn/src.png', [{ provider: 'muapi', modelId: 'up-a', modelName: 'Up A', inputParam: 'image_url', params: {} }])
    await vi.waitFor(() => { expect(queue.getSnapshot()[0]?.status).toBe('error') }, { timeout: 5000 })
    expect(queue.getSnapshot()[0].error).toContain('provider exploded')
    fail = false
    queue.retry(queue.getSnapshot()[0].id)
    await vi.waitFor(() => { expect(queue.getSnapshot()[0]?.status).toBe('done') }, { timeout: 5000 })
    expect(queue.getSnapshot()[0].finalUrl).toBe('https://cdn/ok.png')
  })

  it('retry is ignored while an item is still running', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url === '/api/generate') return json({ requestId: 'job-live' })
      if (url === '/api/predictions/muapi/job-live') return json({ status: 'processing', outputs: [] })
      return json({})
    }))
    const { queue } = await import('../lib/queue')
    const item = queue.enqueue('https://cdn/src.png', [{ provider: 'muapi', modelId: 'up-a', modelName: 'Up A', inputParam: 'image_url', params: {} }])
    await vi.waitFor(() => { expect(queue.getSnapshot()[0]?.stageStatus).toBe('polling') }, { timeout: 5000 })
    queue.retry(item.id) // must not reset a live item
    expect(queue.getSnapshot()[0].status).toBe('running')
    expect(queue.getSnapshot()[0].stageIndex).toBe(0)
    queue.cancel(item.id)
    await vi.waitFor(() => { expect(queue.getSnapshot()[0]?.status).toBe('canceled') }, { timeout: 5000 })
  })

  it('cancels a running item', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url === '/api/generate') return json({ requestId: 'job-slow' })
      if (url === '/api/predictions/muapi/job-slow') return json({ status: 'processing', outputs: [] })
      if (url.includes('/cancel')) return json({ ok: true, status: 'canceled' })
      return json({})
    }))
    const { queue } = await import('../lib/queue')
    const item = queue.enqueue('https://cdn/src.png', [{ provider: 'muapi', modelId: 'up-a', modelName: 'Up A', inputParam: 'image_url', params: {} }])
    await vi.waitFor(() => { expect(queue.getSnapshot()[0]?.stageStatus).toBe('polling') }, { timeout: 5000 })
    queue.cancel(item.id)
    await vi.waitFor(() => { expect(queue.getSnapshot()[0]?.status).toBe('canceled') }, { timeout: 5000 })
  })

  it('lets only one tab submit a pending stage while it holds the cross-tab lock', async () => {
    // A minimal Web Locks stand-in: one holder at a time, the rest queue.
    const held = new Set<string>()
    const waiters: (() => void)[] = []
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        async request(name: string, callback: (lock: { name: string }) => Promise<unknown>) {
          while (held.has(name)) await new Promise<void>((resolve) => { waiters.push(resolve) })
          held.add(name)
          try { return await callback({ name }) } finally { held.delete(name); waiters.shift()?.() }
        },
      },
    })
    const submits: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url === '/api/generate') { submits.push(url); return json({ requestId: 'job-x' }) }
      if (url === '/api/predictions/muapi/job-x') return json({ status: 'processing', outputs: [] })
      if (url.includes('/cancel')) return json({ ok: true, status: 'canceled' })
      return json({})
    }))

    const { QueueStore } = await import('../lib/queue')
    const tabA = new QueueStore({ isolated: true })
    tabA.enqueue('https://cdn/src.png', [{ provider: 'muapi', modelId: 'up-a', modelName: 'Up A', inputParam: 'image_url', params: {} }])
    await vi.waitFor(() => { expect(tabA.getSnapshot()[0]?.stageStatus).toBe('polling') }, { timeout: 5000 })

    // A second tab opens on the same persisted queue and resumes.
    const tabB = new QueueStore({ isolated: true })
    expect(tabB.getSnapshot()[0]).toMatchObject({ status: 'pending', remote: true, requestId: 'job-x' })
    tabB.resume()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(submits).toHaveLength(1)

    // The runner cancels; the waiting tab takes the lock, reads the persisted
    // cancellation and never submits the stage a second time.
    tabA.cancel(tabA.getSnapshot()[0].id)
    await vi.waitFor(() => { expect(tabA.getSnapshot()[0]?.status).toBe('canceled') }, { timeout: 5000 })
    await vi.waitFor(() => { expect(tabB.getSnapshot()[0]?.status).toBe('canceled') }, { timeout: 5000 })
    expect(submits).toHaveLength(1)
    tabA.dispose()
    tabB.dispose()
  })

  it('hands a running job to another tab instead of submitting it again', async () => {
    const held = new Set<string>()
    const waiters: (() => void)[] = []
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        async request(name: string, callback: (lock: { name: string }) => Promise<unknown>) {
          while (held.has(name)) await new Promise<void>((resolve) => { waiters.push(resolve) })
          held.add(name)
          try { return await callback({ name }) } finally { held.delete(name); waiters.shift()?.() }
        },
      },
    })
    const submits: string[] = []
    const polls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url === '/api/generate') { submits.push(url); return json({ requestId: 'job-handover' }) }
      if (url === '/api/predictions/muapi/job-handover') {
        polls.push(url)
        return json(polls.length > 1 ? { status: 'completed', outputs: ['https://cdn/out.png'] } : { status: 'processing', outputs: [] })
      }
      if (url === '/api/outputs/save') return json({ saved: [{ key: 'muapi/2026/out.png', size: 1, contentType: 'image/png' }], errors: [] })
      return json({})
    }))

    const { QueueStore } = await import('../lib/queue')
    // Storage says a job is already submitted and still running (the tab that
    // submitted it was closed).
    localStorage.setItem('studio.queue.v1', JSON.stringify([{
      id: 'q_handover', sourceUrl: 'https://cdn/src.png', status: 'running', stageIndex: 0, completedStages: 0,
      stageOutputs: [], requestId: 'job-handover',
      stages: [{ provider: 'muapi', modelId: 'up-a', modelName: 'Up A', inputParam: 'image_url', params: {} }],
    }]))
    const tab = new QueueStore({ isolated: true })
    tab.resume()
    await vi.waitFor(() => { expect(tab.getSnapshot()[0]?.status).toBe('done') }, { timeout: 5000 })
    expect(submits).toHaveLength(0)
    expect(polls.length).toBeGreaterThan(0)
    expect(tab.getSnapshot()[0].finalUrl).toBe('https://cdn/out.png')
    tab.dispose()
  })
})
