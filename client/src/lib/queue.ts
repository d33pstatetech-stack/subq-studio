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
 *
 * Why a cross-tab lock: the queue lives in localStorage, so every open tab
 * sees the same pending items. Without a lock each tab would submit the same
 * stage and pay for it twice. A Web Lock makes exactly one tab the runner;
 * the others wait for it and take over (polling the persisted job id, never
 * re-submitting) if the runner's tab is closed.
 */
import { useSyncExternalStore } from 'react'
import { cancelPrediction, generate, pollPrediction, saveOutputs } from './api'
import { isAbortError, pollUntil } from './hooks'
import type { Prediction, ProviderId, QueueItem, QueueStage, QueueStatus } from './types'

const STORAGE_KEY = 'studio.queue.v1'
const LOCK_NAME = 'studio.queue.pump'
/** One live store per page: a hot reload or a re-imported module must not stack listeners. */
const ACTIVE_KEY = Symbol.for('studio.queue.active')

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
    // Filled in by load() for an item another tab is running.
    remote: false,
  }
}

/** The persisted queue, or null when storage cannot be read (private mode, a quota error). */
function readStored(): QueueItem[] | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(normalize)
      .filter((i): i is QueueItem => !!i)
      // A reload cannot resume a poll loop that no longer exists, but the work
      // already done must not be paid for twice: the stage pointer, the
      // per-stage outputs and the in-flight job id all survive. `remote`
      // marks a job another tab (or a closed tab) is still running.
      .map((i) => (i.status === 'running' ? { ...i, status: 'pending' as const, remote: true } : i))
  } catch { return null }
}

function load(): QueueItem[] {
  return readStored() ?? []
}

export class QueueStore {
  private items: QueueItem[] = load()
  private listeners = new Set<Listener>()
  private events = new Set<(e: QueueEvent) => void>()
  private running = false
  private current: { itemId: string; provider: ProviderId; requestId: string } | null = null
  private canceled = new Set<string>()
  private controllers = new Map<string, AbortController>()

  /**
   * @param isolated  a second store in the same page (a test simulating a
   *                  second tab): leave any existing store's listeners alone.
   */
  constructor({ isolated = false }: { isolated?: boolean } = {}) {
    const holder = globalThis as unknown as Record<symbol, { dispose?: () => void } | undefined>
    if (!isolated) {
      holder[ACTIVE_KEY]?.dispose?.()
      holder[ACTIVE_KEY] = this
    }
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onStorage)
  }

  /** Drop the cross-tab listener (a newer store instance replaces this one). */
  dispose() {
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onStorage)
  }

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

  /** `persist: false` is for state adopted from another tab: writing it back would echo forever. */
  private notify(persist = true) {
    if (persist) this.persist()
    for (const fn of this.listeners) { try { fn() } catch { /* ignore */ } }
  }

  private update(id: string, patch: Partial<QueueItem>) {
    this.items = this.items.map((i) => (i.id === id ? { ...i, ...patch } : i))
    this.notify()
  }

  private live(id: string): QueueItem | undefined {
    return this.items.find((i) => i.id === id)
  }

  /**
   * Adopt another tab's persisted state.
   * The item this tab is running keeps its local copy unless the other tab
   * cancelled or removed it, in which case the run is aborted and its
   * provider job cancelled.
   */
  private onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== STORAGE_KEY) return
    const stored = readStored()
    if (!stored) return // storage went away: keep what this tab is doing
    const ownId = this.current?.itemId ?? null
    if (!ownId) {
      this.adopt(stored)
    } else {
      const theirs = stored.find((i) => i.id === ownId)
      const mine = this.items.find((i) => i.id === ownId)
      if (!theirs || theirs.status === 'canceled') {
        this.adopt(stored)
        this.controllers.get(ownId)?.abort()
      } else {
        this.adopt(mine ? stored.map((i) => (i.id === ownId ? mine : i)) : stored)
      }
    }
    void this.pump()
  }

  /** Take state that came from storage without writing it back. */
  private adopt(stored: QueueItem[]) {
    this.items = stored
    this.notify(false)
  }

  enqueue(sourceUrl: string, stages: QueueStage[]): QueueItem {
    const item: QueueItem = {
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      sourceUrl, stages: stages.map((s) => ({ ...s, params: { ...s.params } })),
      status: 'pending', stageIndex: 0, completedStages: 0, stageOutputs: [],
      stageStatus: null, requestId: null,
      outputs: [], r2Keys: [], finalUrl: null, error: null, createdAt: Date.now(), remote: false,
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
    if (controller) { controller.abort(); return }
    // Not running here: either queued, or running in another tab, which sees
    // the persisted cancellation and aborts (and cancels the provider job).
    this.update(id, { status: 'canceled', stageStatus: null, requestId: null, remote: false })
  }

  /** Resume at the first incomplete stage — never re-submit a stage that succeeded. */
  retry(id: string) {
    const item = this.live(id)
    if (!item || item.status === 'pending' || item.status === 'running' || this.controllers.has(id)) return
    this.canceled.delete(id)
    this.update(id, { status: 'pending', error: null, stageStatus: null, remote: false })
    void this.pump()
  }

  remove(id: string) {
    const item = this.live(id)
    if (this.controllers.has(id) || item?.status === 'running' || item?.remote) return
    this.items = this.items.filter((i) => i.id !== id)
    this.notify()
  }

  clearFinished() {
    this.items = this.items.filter((i) => i.status === 'pending' || i.status === 'running')
    this.notify()
  }

  /** Hold the cross-tab lock for the whole pump; wait for it instead of racing. */
  private async withLock<T>(work: () => Promise<T>): Promise<T | undefined> {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
    if (!locks || typeof locks.request !== 'function') return work()
    try {
      return await locks.request(LOCK_NAME, work)
    } catch (error) {
      // A lock manager that refuses the request (restricted context) must not
      // stop the queue: fall back to running this tab's work unlocked.
      const name = (error as { name?: string } | null)?.name
      if (name === 'SecurityError' || name === 'NotSupportedError') return work()
      throw error
    }
  }

  /** Everything pending, oldest first, while this tab holds the lock. */
  private async drain() {
    // Other tabs may have finished, cancelled or queued work while this one
    // waited: decide from the persisted state, now that nobody else can be
    // writing it.
    const stored = readStored()
    if (stored) this.adopt(stored)
    for (;;) {
      // Every pending item is fair game for the lock holder, including one
      // loaded as `remote`: the lock is what decides who runs it.
      const item = this.items.find((i) => i.status === 'pending')
      if (!item) break
      await this.runItem(item)
    }
  }

  private async pump() {
    if (this.running) return
    this.running = true
    try {
      await this.withLock(() => this.drain())
    } finally {
      this.running = false
    }
  }

  /** True when this run was cancelled here or withdrawn by another tab. */
  private withdrawn(id: string): boolean {
    const item = this.live(id)
    return this.canceled.has(id) || !item || item.status === 'canceled'
  }

  private async cancelUpstream(id: string) {
    const cur = this.current
    if (!cur || cur.itemId !== id || !cur.requestId) return
    try { await cancelPrediction(cur.provider, cur.requestId) } catch { /* the job may already be gone */ }
  }

  private async runItem(snapshot: QueueItem) {
    const id = snapshot.id
    this.update(id, { status: 'running', error: null, remote: false })
    const controller = new AbortController()
    this.controllers.set(id, controller)
    try {
      for (;;) {
        const item = this.live(id)
        if (!item) return
        if (item.completedStages >= item.stages.length) break
        const s = item.completedStages
        const stage = item.stages[s]
        if (this.withdrawn(id)) throw new Canceled()

        const inputUrl = s === 0 ? item.sourceUrl : (item.stageOutputs[s - 1]?.[0] || '')
        if (!inputUrl) throw new Error(`Stage ${s + 1} has no input asset to work on`)

        // A stage that was already submitted (a reload, a resumed item, or a
        // hand-over from another tab) is polled, not re-submitted.
        let requestId = item.requestId && item.stageIndex === s ? item.requestId : null
        if (requestId) {
          this.update(id, { stageIndex: s, stageStatus: 'polling' })
        } else {
          this.update(id, { stageIndex: s, stageStatus: 'submitting', requestId: null })
          // The previous stage's job is finished: it must not be the one a
          // cancellation reaches for while this stage is still being submitted.
          this.current = null
          const submitted = await generate({
            provider: stage.provider, modelId: stage.modelId,
            params: { ...stage.params, [stage.inputParam]: inputUrl },
            prompt: stage.prompt,
          })
          if (this.withdrawn(id)) {
            if (submitted.requestId) await cancelPrediction(stage.provider, submitted.requestId).catch(() => {})
            throw new Canceled()
          }
          if (!submitted.requestId) throw new Error('Provider returned no job id')
          requestId = submitted.requestId
          this.update(id, { stageStatus: 'polling', requestId })
        }
        this.current = { itemId: id, provider: stage.provider, requestId }

        if (this.withdrawn(id)) throw new Canceled()

        const outputs = await this.pollStage(stage, requestId, controller.signal, s)
        if (!outputs.length) throw new Error(`Stage ${s + 1} returned no output`)
        if (this.withdrawn(id)) throw new Canceled()

        const live = this.live(id) || item
        const stageOutputs = [...live.stageOutputs]
        stageOutputs[s] = outputs
        this.update(id, {
          completedStages: s + 1,
          stageIndex: Math.min(s + 1, live.stages.length - 1),
          stageOutputs,
          outputs: stageOutputs.flat(),
          requestId: s + 1 === live.stages.length ? requestId : null,
          stageStatus: null,
        })
        const after = this.live(id)
        if (after) this.emitEvent({ type: 'stage-done', item: after, stage: s })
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
      if (this.withdrawn(id)) throw new Canceled()
      this.update(id, {
        status: 'done', outputs: finished.stageOutputs.flat(), r2Keys, finalUrl,
        stageStatus: null, requestId: null, error: null, remote: false,
      })
      const done = this.live(id)
      if (done) this.emitEvent({ type: 'done', item: done })
    } catch (e) {
      if (e instanceof Canceled || isAbortError(e)) {
        await this.cancelUpstream(id)
        this.update(id, { status: 'canceled', stageStatus: null, requestId: null, remote: false })
      } else {
        const error = (e as Error).message || 'Pipeline failed'
        this.update(id, { status: 'error', stageStatus: null, error, remote: false,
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
    running: items.filter((i) => i.status === 'running' || i.remote).length,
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
