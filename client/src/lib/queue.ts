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
 * closes mid-item the item resumes on the next load (its status is persisted
 * as 'running' and is reset to 'pending' at startup); the provider-side job is
 * still visible in History because the submit already logged it.
 */
import { useSyncExternalStore } from 'react'
import { cancelPrediction, generate, pollPrediction, saveOutputs } from './api'
import type { QueueItem, QueueStage } from './types'

const STORAGE_KEY = 'studio.queue.v1'
const POLL_MS = 2500
// A stage that never reaches a terminal state must not poll forever: the
// single-run path gives up at 15 minutes, so a chained stage gets the same
// budget plus headroom for archive time.
const STAGE_TIMEOUT_MS = 16 * 60 * 1000

export type QueueEvent =
  | { type: 'stage-done'; item: QueueItem; stage: number }
  | { type: 'done'; item: QueueItem }
  | { type: 'error'; item: QueueItem; error: string }

type Listener = () => void

class Canceled extends Error {}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

function load(): QueueItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const items = raw ? (JSON.parse(raw) as QueueItem[]) : []
    // A reload cannot resume a poll loop that no longer exists: anything that
    // was mid-flight goes back to pending.
    return items.map((i) => (i.status === 'running' ? { ...i, status: 'pending', stageStatus: null, stageIndex: 0, requestId: null } : i))
  } catch { return [] }
}

class QueueStore {
  private items: QueueItem[] = load()
  private listeners = new Set<Listener>()
  private events = new Set<(e: QueueEvent) => void>()
  private running = false
  private current: { itemId: string; provider: QueueItem['stages'][number]['provider']; requestId: string } | null = null
  private canceled = new Set<string>()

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

  enqueue(sourceUrl: string, stages: QueueStage[]): QueueItem {
    const item: QueueItem = {
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      sourceUrl, stages: stages.map((s) => ({ ...s })),
      status: 'pending', stageIndex: 0, stageStatus: null, requestId: null,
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
    this.canceled.add(id)
    if (this.current?.itemId === id) {
      void cancelPrediction(this.current.provider, this.current.requestId).catch(() => {})
    } else {
      this.update(id, { status: 'canceled', stageStatus: null })
    }
  }

  retry(id: string) {
    // Retrying a live item would double-run it; only finished states restart.
    const item = this.items.find((i) => i.id === id)
    if (!item || item.status === 'pending' || item.status === 'running') return
    this.canceled.delete(id)
    this.update(id, { status: 'pending', stageIndex: 0, stageStatus: null, requestId: null, error: null, outputs: [], r2Keys: [], finalUrl: null })
    void this.pump()
  }

  remove(id: string) {
    if (this.current?.itemId === id || this.items.find((i) => i.id === id)?.status === 'running') return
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

  private async runItem(item: QueueItem) {
    this.update(item.id, { status: 'running', error: null })
    let currentUrl = item.sourceUrl
    const outputs: string[] = []
    try {
      for (let s = 0; s < item.stages.length; s++) {
        if (this.canceled.has(item.id)) throw new Canceled()
        const stage = item.stages[s]
        this.update(item.id, { stageIndex: s, stageStatus: 'submitting', requestId: null })
        const submitted = await generate({
          provider: stage.provider, modelId: stage.modelId,
          params: { ...stage.params, [stage.inputParam]: currentUrl },
        })
        if (!submitted.requestId) throw new Error('Provider returned no job id')
        this.current = { itemId: item.id, provider: stage.provider, requestId: submitted.requestId }
        this.update(item.id, { stageStatus: 'polling', requestId: submitted.requestId })
        const stageStarted = Date.now()
        for (;;) {
          if (this.canceled.has(item.id)) {
            await cancelPrediction(stage.provider, submitted.requestId).catch(() => {})
            throw new Canceled()
          }
          if (Date.now() - stageStarted > STAGE_TIMEOUT_MS) {
            await cancelPrediction(stage.provider, submitted.requestId).catch(() => {})
            throw new Error(`Stage ${s + 1} timed out after ${Math.round(STAGE_TIMEOUT_MS / 60000)} minutes (job ${submitted.requestId} may still be running server-side)`)
          }
          const pred = await pollPrediction(stage.provider, submitted.requestId)
          if (pred.status === 'completed') {
            outputs.push(...(pred.outputs || []))
            currentUrl = pred.outputs?.[0] || ''
            break
          }
          if (pred.status === 'failed' || pred.status === 'canceled') {
            throw new Error(pred.error || `Stage ${s + 1} ${pred.status}`)
          }
          await sleep(POLL_MS)
        }
        if (!currentUrl) throw new Error(`Stage ${s + 1} returned no output`)
        this.emitEvent({ type: 'stage-done', item: { ...item, stageIndex: s }, stage: s })
      }
      // Archive the final output; best-effort, the URL is kept either way.
      let r2Keys: string[] = []
      if (this.current) {
        const stage = item.stages[item.stages.length - 1]
        try {
          const saved = await saveOutputs(stage.provider, [currentUrl], stage.modelId, this.current.requestId)
          r2Keys = saved.saved.map((x) => x.key)
        } catch { /* keep the URL */ }
      }
      const latest = this.items.find((i) => i.id === item.id)
      if (!latest) return // removed while archiving
      const finalItem: QueueItem = { ...latest, status: 'done', outputs, r2Keys, finalUrl: currentUrl, stageStatus: null, error: null }
      this.update(item.id, finalItem)
      this.emitEvent({ type: 'done', item: finalItem })
    } catch (e) {
      if (e instanceof Canceled) {
        this.update(item.id, { status: 'canceled', stageStatus: null })
      } else {
        const error = (e as Error).message || 'Pipeline failed'
        this.update(item.id, { status: 'error', stageStatus: null, error })
        this.emitEvent({ type: 'error', item: { ...item, error }, error })
      }
    } finally {
      this.current = null
      this.canceled.delete(item.id)
    }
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
  }
}
