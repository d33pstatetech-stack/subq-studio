import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mediaKind, fmtMoney, shortAssetName } from '../lib/format'
import {
  findInputParam, loraParamOf, normalizeLoraEntries, pickInputParam, withLoraEntry, withoutLoraEntry,
} from '../lib/params'
import type { ParamSchema } from '../lib/types'
import { insertFormat } from '../lib/lora'
import { resolveMediaParams } from '../lib/api'

const schema = (params: ParamSchema['params']): ParamSchema => ({ params, defaults: {} })

describe('mediaKind (one classifier)', () => {
  it('lets the extension decide even when the path contains a keyword', () => {
    // reproduced bug: a PNG under /video-upscaler/ used to render as a <video>
    expect(mediaKind('https://cdn.muapi.ai/api/v1/video-upscaler/out.png')).toBe('image')
    expect(mediaKind('https://cdn.example/audio-preview/clip.mp4')).toBe('video')
  })
  it('reads the media type of a data URI', () => {
    expect(mediaKind('data:image/png;base64,AAA')).toBe('image')
    expect(mediaKind('data:audio/mpeg;base64,AAA')).toBe('audio')
  })
  it('falls back to path words only when there is no extension', () => {
    expect(mediaKind('https://cdn.example/video/1234')).toBe('video')
    expect(mediaKind('https://cdn.example/audio/42')).toBe('audio')
    expect(mediaKind('https://cdn.example/unknown')).toBe('file')
  })
  it('classifies R2 previews by their decoded object key', () => {
    expect(mediaKind('/api/storage/file?key=muapi%2Fjobs%2Fabc%2Fa.png')).toBe('image')
    expect(mediaKind('/api/storage/file?key=wavespeed%2Fjobs%2Fabc%2Fa.mp4')).toBe('video')
  })
  it('honours an explicit content-type hint over everything', () => {
    expect(mediaKind('https://cdn.example/file.bin', 'video/mp4')).toBe('video')
    expect(mediaKind('https://cdn.example/out.png', 'image/webp')).toBe('image')
  })
})

describe('pickInputParam / findInputParam', () => {
  it('never selects a non-media parameter like image_size or image_strength', () => {
    const s = schema({
      prompt: { type: 'string' },
      image_size: { type: 'string' },
      image_strength: { type: 'number' },
      image_url: { type: 'string', format: 'uri' },
    })
    expect(pickInputParam(s, 'https://cdn/x.png')).toBe('image_url')
    expect(findInputParam(s, 'https://cdn/x.png')?.required).toBe(false)
  })
  it('prefers a matching media kind and reports array inputs as multiple', () => {
    const s = schema({
      image_url: { type: 'string', format: 'uri' },
      video_url: { type: 'string', format: 'uri' },
      images_list: { type: 'array' },
    })
    expect(pickInputParam(s, 'https://cdn/x.mp4')).toBe('video_url')
    const img = findInputParam(s, 'https://cdn/x.png')
    expect(img?.name).toBe('image_url')
    expect(findInputParam(schema({ images_list: { type: 'array' } }), 'https://cdn/x.png')?.multiple).toBe(true)
  })
  it('returns null when the schema has no media input', () => {
    expect(pickInputParam(schema({ prompt: { type: 'string' }, steps: { type: 'number' } }), 'https://cdn/x.png')).toBeNull()
  })
})

describe('LoRA parameter binding', () => {
  const s = schema({
    prompt: { type: 'string' },
    lora_list: { type: 'array' },
    lora_scale: { type: 'number' },
  })
  it('finds the adapter input parameter, not its scale', () => {
    const target = loraParamOf(s)
    expect(target?.name).toBe('lora_list')
    expect(target?.multiple).toBe(true)
    expect(loraParamOf(schema({ prompt: { type: 'string' }, lora_scale: { type: 'number' } }))).toBeNull()
  })
  it('appends normalised entries and removes them cleanly', () => {
    let v = withLoraEntry(undefined, 'owner/repo', 0.8, true)
    expect(v).toEqual([{ path: 'owner/repo', scale: 0.8 }])
    v = withLoraEntry(v, 'https://huggingface.co/a/b/resolve/main/x.safetensors', 1, true)
    expect(normalizeLoraEntries(v)).toHaveLength(2)
    // adding the same path twice is a no-op
    expect(withLoraEntry(v, 'owner/repo', 1, true)).toHaveLength(2)
    const one = withoutLoraEntry(v, 'owner/repo', true)
    expect(normalizeLoraEntries(one).map((e) => e.path)).toEqual(['https://huggingface.co/a/b/resolve/main/x.safetensors'])
    expect(withoutLoraEntry(one, 'https://huggingface.co/a/b/resolve/main/x.safetensors', true)).toBe('')
  })
  it('replaces the value for a single-value LoRA parameter', () => {
    const single = schema({ extra_lora: { type: 'string' } })
    expect(loraParamOf(single)?.multiple).toBe(false)
    expect(withLoraEntry('', 'owner/repo', 1, false)).toBe('owner/repo')
    expect(withoutLoraEntry('owner/repo', 'owner/repo', false)).toBe('')
  })
})

describe('reusing archived media and LoRAs', () => {
  it('resolves previews and nested adapter references before submit', async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { key, provider } = JSON.parse(String(init?.body))
      expect(provider).toBe('wavespeed')
      return Response.json({ url: `https://r2.example/${key}` })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      expect(await resolveMediaParams({ image: '/api/storage/file?key=jobs%2Fsample.png', loras: [{ path: 'r2://uploads/test.safetensors', scale: 0.5 }] }, 'wavespeed')).toEqual({
        image: 'https://r2.example/jobs/sample.png', loras: [{ path: 'https://r2.example/uploads/test.safetensors', scale: 0.5 }],
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllGlobals() }
  })
  it('prefers provider-specific LoRA references and never invents a filename', () => {
    const lora = { file_url: 'https://example.com/weights.safetensors', formats: { muapi: 'civitai:123@456' } }
    expect(insertFormat('muapi', lora)?.value).toBe('civitai:123@456')
    expect(insertFormat('replicate', lora)?.value).toBe(lora.file_url)
    expect(insertFormat('replicate', { repo_url: 'https://huggingface.co/owner/repo' })).toBeNull()
  })
})

describe('money and asset labels', () => {
  it('keeps the currency for non-USD amounts', () => {
    const out = fmtMoney(12.5, 'EUR')
    expect(out).toMatch(/12[.,]50/)
    expect(out).toMatch(/€|EUR/)
    expect(fmtMoney(0.03, 'USD')).toMatch(/\$0[.,]030?0?/)
  })
  it('never shows a full URL or a data URI as a label', () => {
    expect(shortAssetName('https://cdn.example/a/b/c/very-long-file-name-that-goes-on-and-on-forever-and-ever.png'))
      .toMatch(/^very-long-file.*…$/)
    expect(shortAssetName('data:image/png;base64,' + 'A'.repeat(1000))).toBe('inline data URI')
  })
})

/* ── streamEnhance: a refusal must never be returned as the enhanced prompt ── */

function sseResponse(events: string[]) {
  const enc = new TextEncoder()
  const body = new ReadableStream({
    start(c) {
      for (const e of events) c.enqueue(enc.encode(e))
      c.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

describe('streamEnhance', () => {
  beforeEach(() => { vi.resetModules() })

  it('rejects a streamed refusal and clears the streamed text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"I am sorry, I cannot do that."}}]}\n\n',
      'data: {"history_id":null,"refinement_rejected":"refusal"}\n\n',
      'data: [DONE]\n\n',
    ])))
    const { streamEnhance, EnhanceRejectedError } = await import('../lib/api')
    const tokens: string[] = []
    await expect(streamEnhance({ rawPrompt: 'a cat', modelId: 'm', provider: 'muapi' }, (t) => tokens.push(t)))
      .rejects.toBeInstanceOf(EnhanceRejectedError)
    // the last thing painted is empty, never the refusal text
    expect(tokens[tokens.length - 1]).toBe('')
    vi.unstubAllGlobals()
  })

  it('suppresses a refusal even when the server sends no rejection event', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"I\'m sorry, but I can\'t help with that."}}]}\n\n',
      'data: [DONE]\n\n',
    ])))
    const { streamEnhance, EnhanceRejectedError } = await import('../lib/api')
    await expect(streamEnhance({ rawPrompt: 'a cat', modelId: 'm', provider: 'muapi' }, () => {}))
      .rejects.toBeInstanceOf(EnhanceRejectedError)
    vi.unstubAllGlobals()
  })

  it('accumulates content deltas and returns provenance on success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
      'data: {"model":"vendor/m","choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"A cinematic cat, 85mm, soft key light, shallow depth of field."}}]}\n\n',
      'data: {"history_id":42}\n\n',
      'data: [DONE]\n\n',
    ])))
    const { streamEnhance } = await import('../lib/api')
    let last = ''
    const out = await streamEnhance({ rawPrompt: 'a cat', modelId: 'm', provider: 'muapi' }, (t) => { last = t })
    expect(out.text).toBe('A cinematic cat, 85mm, soft key light, shallow depth of field.')
    expect(out.historyId).toBe(42)
    expect(out.text).not.toContain('thinking')
    expect(last).toBe(out.text)
    vi.unstubAllGlobals()
  })
})

/* ── polling policy ── */

describe('polling policy', () => {
  beforeEach(() => { vi.resetModules() })

  it('backs off exponentially up to the cap', async () => {
    const { pollBackoffMs, POLL_POLICY } = await import('../lib/hooks')
    expect(pollBackoffMs(0)).toBe(POLL_POLICY.baseMs)
    expect(pollBackoffMs(1)).toBeGreaterThan(pollBackoffMs(0))
    expect(pollBackoffMs(50)).toBe(POLL_POLICY.maxMs)
  })

  it('gives up after the consecutive failure cap', async () => {
    const { pollUntil } = await import('../lib/hooks')
    let calls = 0
    let error = ''
    await pollUntil({
      poll: async () => { calls += 1; throw new Error('network down') },
      isDone: () => true,
      onDone: () => {},
      onError: (m) => { error = m },
      policy: { baseMs: 1, maxMs: 1, factor: 1, maxElapsedMs: 60_000, maxFailures: 3 },
      sleep: async () => {},
      isHidden: () => false,
    })
    expect(calls).toBe(3)
    expect(error).toMatch(/3 consecutive errors/)
  })

  it('gives up after the elapsed-time ceiling while the job stays processing', async () => {
    const { pollUntil } = await import('../lib/hooks')
    let now = 0
    let error = ''
    await pollUntil({
      poll: async () => ({ status: 'processing' }),
      isDone: () => false,
      onDone: () => {},
      onError: (m) => { error = m },
      policy: { baseMs: 1, maxMs: 1, factor: 1, maxElapsedMs: 100, maxFailures: 5 },
      now: () => now,
      sleep: async () => { now += 60 },
      isHidden: () => false,
    })
    expect(error).toMatch(/Timed out/)
  })
})

/* ── queue: resumes at the first incomplete stage ── */

describe('queue resume', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
    vi.unstubAllGlobals()
  })

  it('polls the already-submitted stage instead of re-submitting earlier stages', async () => {
    const stored = [{
      id: 'q_resume', sourceUrl: 'https://cdn/src.png',
      stages: [
        { provider: 'muapi', modelId: 'up-a', modelName: 'Up A', inputParam: 'image_url', params: {} },
        { provider: 'replicate', modelId: 'up-b', modelName: 'Up B', inputParam: 'image', params: {} },
      ],
      status: 'running', stageIndex: 1, completedStages: 1, stageOutputs: [['https://cdn/one.png']],
      stageStatus: 'polling', requestId: 'job2', outputs: ['https://cdn/one.png'], r2Keys: [],
      finalUrl: null, error: null, createdAt: Date.now(),
    }]
    localStorage.setItem('studio.queue.v1', JSON.stringify(stored))

    const calls: { url: string; body?: any }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, body })
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url === '/api/predictions/replicate/job2') return json({ status: 'completed', outputs: ['https://cdn/two.png'] })
      if (url === '/api/outputs/save') return json({ saved: [{ key: 'replicate/two.png', size: 1, contentType: 'image/png' }], errors: [] })
      return json({ error: 'unexpected ' + url })
    }))

    const { queue } = await import('../lib/queue')
    queue.resume()
    await vi.waitFor(() => { expect(queue.getSnapshot()[0]?.status).toBe('done') }, { timeout: 5000 })

    expect(calls.some((c) => c.url === '/api/generate')).toBe(false)
    expect(calls[0].url).toBe('/api/predictions/replicate/job2')
    const item = queue.getSnapshot()[0]
    expect(item.finalUrl).toBe('https://cdn/two.png')
    expect(item.outputs).toEqual(['https://cdn/one.png', 'https://cdn/two.png'])
    expect(item.r2Keys).toEqual(['replicate/two.png'])
  })
})
