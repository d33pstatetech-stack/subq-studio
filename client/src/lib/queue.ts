/**
 * The upscale/enhance pipeline queue.
 *
 * A client-side, persisted, strictly sequential queue. Each item is a chain of
 * stages: the first stage receives the source asset URL, every later stage
 * receives the previous stage's first output. The queue reuses the ordinary
 * generation endpoints, so every stage lands in History like any other run.
 *
 * Why client-side: the Worker is request-driven and the existing poll loop is
 * already client-driven. A server queue would need a Durable Object or a cron
 * trigger and would not survive a provider outage any better. If the tab
 * closes mid-item the item resumes on the next load — at the first stage that
 * has not produced an output yet, polling the job that was already submitted
 * rather than paying for it twice.
 */
import { useSyncExternalStore } from 'react'
import { cancelPrediction, generate, pollPrediction, saveOutputs } from './api'
import { isAbortError, pollUntil } from './hooks'
import type { Prediction, ProviderId, QueueItem, QueueStage, QueueStatus } from './types'

const STORAGE_KEY = 'studio.queue.v1'

export type QueueEvent =
  | { type: 'stage-done'; item: QueueItem; stage: number }
  | { type: 'done'; item: QueueItem }
  | { type: 'error'; item: QueueItem; error: string }

type Listener = () => void

class Canceled extends Error {}
class TerminalStageError extends Error {}

const STATUSES: QueueStatus[] = ['pending', 'running', 'done', 'error', 'canceled']

function clampStage(n: unknown, len: number): number {
  const v = Math.floor(Number(n) || 0)
  return Math.max(0, Math.min(len, v))
}

/** Defensive reader for whatever an older build persisted. */
function normalize(raw: Partial<QueueItem> | null | undefined): QueueItem | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.stages) || !raw.stages.length) return null
  const stages: QueueStage[] = raw.stages.map((s) => ({ ...s, params: { ...(s?.params || {}) } }))
  const stageOutputs = Array.isArray(raw.stageOutputs)
    ? raw.stageOutputs.map((a) => (Array.isArray(a) ? a.map(String) : []))
    : []
  const completedStages = clampStage(raw.completedStages, stages.length)
  const status = STATUSES.includes(raw.status as QueueStatus) ? (raw.status as QueueStatus) : 'pending'
  return {
    id: String(raw.id || `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`),
    sourceUrl: String(raw.sourceUrl || ''),
    stages,
    status,
    stageIndex: clampStage(raw.stageIndex ?? completedStages, stages.length),
    completedStages,
    stageOutputs,
    stageStatus: null,
    requestId: typeof raw.requestId === 'string' && raw.requestId ? raw.requestId : null,
    outputs: Array.isArray(raw.outputs) ? raw.outputs.map(String) : stageOutputs.flat(),
    r2Keys: Array.isArray(raw.r2Keys) ? raw.r2Keys.map(String) : [],
    finalUrl: typeof raw.finalUrl === 'string' && raw.finalUrl ? raw.finalUrl : null,
    error: typeof raw.error === 'string' && raw.error ? raw.error : null,
    createdAt: Number(raw.createdAt) || Date.now(),
  }
}

function load(): QueueItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(normalize)
      .filter((i): i is QueueItem => !!i)
      // A reload cannot resume a poll loop that no longer exists, but the work
      // already done must not be paid for twice: the stage pointer, the
      // per-stage outputs and the in-flight job id all survive.
      .map((i) => (i.status === 'running' ? { ...i, status: 'pending' as const } : i))
  } catch { return [] }
}

class QueueStore {
  private items: QueueItem[] = load()
  private listeners = new Set<Listener>()
  private events = new Set<(e: QueueEvent) => void>()
  private running = false
  private current: { itemId: string; provider: ProviderId; requestId: string } | null = null
  private canceled = new Set<string>()
  private controllers = new Map<string, AbortController>()

  subscribe = (fn: Listener) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  getSnapshot = (): QueueItem[] => this.items

  onEvent(fn: (e: QueueEvent) => void) {
    this.events.add(fn)
    return () => { this.events.delete(fn) }
  }

  private emitEvent(e: QueueEvent) {
    for (const fn of this.events) { try { fn(e) } catch { /* listener bugs must not stop the queue */ } }
  }

  private persist() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.items)) } catch { /* quota */ }
  }

  private notify() {
    this.persist()
    for (const fn of this.listeners) { try { fn() } catch { /* ignore */ } }
  }

  private update(id: string, patch: Partial<QueueItem>) {
    this.items = this.items.map((i) => (i.id === id ? { ...i, ...patch } : i))
    this.notify()
  }

  private live(id: string): QueueItem | undefined {
    return this.items.find((i) => i.id === id)
  }

  enqueue(sourceUrl: string, stages: QueueStage[]): QueueItem {
    const item: QueueItem = {
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      sourceUrl, stages: stages.map((s) => ({ ...s, params: { ...s.params } })),
      status: 'pending', stageIndex: 0, completedStages: 0, stageOutputs: [],
      stageStatus: null, requestId: null,
      outputs: [], r2Keys: [], finalUrl: null, error: null, createdAt: Date.now(),
    }
    this.items = [item, ...this.items]
    this.notify()
    void this.pump()
    return item
  }

  /** Resume pending work after a reload. */
  resume() {
    void this.pump()
  }

  cancel(id: string) {
    const item = this.live(id)
    if (!item) return
    this.canceled.add(id)
    const controller = this.controllers.get(id)
    if (!controller) {
      this.update(id, { status: 'canceled', stageStatus: null, requestId: null })
      return
    }
    if (this.current?.itemId === id) {
      void cancelPrediction(this.current.provider, this.current.requestId).catch(() => {})
    }
    controller.abort()
  }

  /** Resume at the first incomplete stage — never re-submit a stage that succeeded. */
  retry(id: string) {
    const item = this.live(id)
    if (!item || item.status === 'pending' || item.status === 'running' || this.controllers.has(id)) return
    this.canceled.delete(id)
    this.update(id, { status: 'pending', error: null, stageStatus: null })
    void this.pump()
  }

  remove(id: string) {
    if (this.controllers.has(id) || this.live(id)?.status === 'running') return
    this.items = this.items.filter((i) => i.id !== id)
    this.notify()
  }

  clearFinished() {
    this.items = this.items.filter((i) => i.status === 'pending' || i.status === 'running')
    this.notify()
  }

  private async pump() {
    if (this.running) return
    this.running = true
    try {
      for (;;) {
        const item = this.items.find((i) => i.status === 'pending')
        if (!item) break
        await this.runItem(item)
      }
    } finally {
      this.running = false
    }
  }

  private async runItem(snapshot: QueueItem) {
    const id = snapshot.id
    this.update(id, { status: 'running', error: null })
    const controller = new AbortController()
    this.controllers.set(id, controller)
    try {
      for (;;) {
        const item = this.live(id)
        if (!item) return
        if (item.completedStages >= item.stages.length) break
        const s = item.completedStages
        const stage = item.stages[s]
        if (this.canceled.has(id)) throw new Canceled()

        const inputUrl = s === 0 ? item.sourceUrl : (item.stageOutputs[s - 1]?.[0] || '')
        if (!inputUrl) throw new Error(`Stage ${s + 1} has no input asset to work on`)

        // A stage that was already submitted (a reload, or a resumed item) is
        // polled, not re-submitted.
        let requestId = item.requestId && item.stageIndex === s ? item.requestId : null
        if (requestId) {
          this.update(id, { stageIndex: s, stageStatus: 'polling' })
        } else {
          this.update(id, { stageIndex: s, stageStatus: 'submitting', requestId: null })
          const submitted = await generate({
            provider: stage.provider, modelId: stage.modelId,
            params: { ...stage.params, [stage.inputParam]: inputUrl },
            prompt: stage.prompt,
          })
          if (!submitted.requestId) throw new Error('Provider returned no job id')
          requestId = submitted.requestId
          this.update(id, { stageStatus: 'polling', requestId })
        }
        this.current = { itemId: id, provider: stage.provider, requestId }

        if (this.canceled.has(id)) {
          await cancelPrediction(stage.provider, requestId).catch(() => {})
          throw new Canceled()
        }

        const outputs = await this.pollStage(stage, requestId, controller.signal, s)
        if (!outputs.length) throw new Error(`Stage ${s + 1} returned no output`)

        const stageOutputs = [...item.stageOutputs]
        stageOutputs[s] = outputs
        this.update(id, {
          completedStages: s + 1,
          stageIndex: Math.min(s + 1, item.stages.length - 1),
          stageOutputs,
          outputs: stageOutputs.flat(),
          requestId: s + 1 === item.stages.length ? requestId : null,
          stageStatus: null,
        })
        const live = this.live(id)
        if (live) this.emitEvent({ type: 'stage-done', item: live, stage: s })
      }

      // Archive the final output; best-effort, the URL is kept either way.
      const finished = this.live(id)
      if (!finished) return
      const lastStage = finished.stages[finished.stages.length - 1]
      const finalUrl = finished.stageOutputs[finished.stages.length - 1]?.[0] || finished.finalUrl || ''
      let r2Keys: string[] = []
      if (finalUrl && finished.requestId) {
        try {
          const saved = await saveOutputs(lastStage.provider, [finalUrl], lastStage.modelId, finished.requestId)
          r2Keys = saved.saved.map((x) => x.key)
        } catch { /* keep the URL */ }
      }
      this.update(id, {
        status: 'done', outputs: finished.stageOutputs.flat(), r2Keys, finalUrl,
        stageStatus: null, requestId: null, error: null,
      })
      const done = this.live(id)
      if (done) this.emitEvent({ type: 'done', item: done })
    } catch (e) {
      if (e instanceof Canceled || isAbortError(e)) {
        this.update(id, { status: 'canceled', stageStatus: null, requestId: null })
      } else {
        const error = (e as Error).message || 'Pipeline failed'
        this.update(id, { status: 'error', stageStatus: null, error,
          ...(e instanceof TerminalStageError ? { requestId: null } : {}),
        })
        const live = this.live(id)
        if (live) this.emitEvent({ type: 'error', item: live, error })
      }
    } finally {
      this.controllers.delete(id)
      this.current = null
      this.canceled.delete(id)
    }
  }

  /** One stage's poll loop: backoff, timeout, failure cap, pause while hidden. */
  private async pollStage(stage: QueueStage, requestId: string, signal: AbortSignal, index: number): Promise<string[]> {
    let outputs: string[] | null = null
    let failure: string | null = null
    let terminalFailure = false
    await pollUntil<Prediction>({
      poll: () => pollPrediction(stage.provider, requestId),
      isDone: (p) => p.status === 'completed',
      failure: (p) => {
        terminalFailure = p.status === 'failed' || p.status === 'canceled'
        return terminalFailure ? (p.error || `Stage ${index + 1} (${stage.modelName}) ${p.status}`) : null
      },
      onDone: (p) => { outputs = p.outputs || [] },
      onError: (message) => { failure = message },
      signal,
    })
    if (failure) throw terminalFailure ? new TerminalStageError(failure) : new Error(failure)
    return outputs || []
  }
}

export const queue = new QueueStore()

/** Re-renders when the queue changes. */
export function useQueue(): QueueItem[] {
  return useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot)
}

export function queueCounts(items: QueueItem[]) {
  return {
    pending: items.filter((i) => i.status === 'pending').length,
    running: items.filter((i) => i.status === 'running').length,
    done: items.filter((i) => i.status === 'done').length,
    error: items.filter((i) => i.status === 'error').length,
    canceled: items.filter((i) => i.status === 'canceled').length,
  }
}

/** Estimated cost of an item: the sum of the per-stage catalog prices. */
export function queueCost(item: QueueItem): { cost: number; currency: string } | null {
  const stages = item.stages.filter((s) => typeof s.cost === 'number' && s.cost > 0)
  if (!stages.length) return null
  return { cost: stages.reduce((n, s) => n + (s.cost || 0), 0), currency: stages[0].costCurrency || 'USD' }
}
