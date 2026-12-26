import { useCallback, useEffect, useRef, useState } from 'react'

/* ───────────────────────── state ───────────────────────── */

function read<T>(key: string, initial: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw != null ? (JSON.parse(raw) as T) : initial
  } catch { return initial }
}

/**
 * localStorage-backed state that survives reloads.
 * The write happens outside the state updater on purpose: an updater may run
 * twice (StrictMode) and must stay free of side effects.
 */
export function usePersistentState<T>(key: string, initial: T): [T, (v: T | ((p: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => read(key, initial))
  const ref = useRef(value)
  ref.current = value
  const set = useCallback((v: T | ((p: T) => T)) => {
    const next = typeof v === 'function' ? (v as (p: T) => T)(ref.current) : v
    ref.current = next
    setValue(next)
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* quota */ }
  }, [key])
  return [value, set]
}

/** Value that only updates after `ms` of quiet. */
export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

/** Media query as state. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const onChange = () => setMatches(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [query])
  return matches
}

/** Ctrl/Cmd+<key> shortcut. */
export function useHotkey(combo: { key: string; meta?: boolean }, fn: () => void) {
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const metaOk = combo.meta ? (e.metaKey || e.ctrlKey) : !e.metaKey && !e.ctrlKey
      if (metaOk && !e.altKey && String(e.key || '').toLowerCase() === combo.key.toLowerCase()) {
        e.preventDefault()
        ref.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [combo.key, combo.meta])
}

/* ───────────────────────── polling ───────────────────────── */

/**
 * One polling policy for the composer and the pipeline queue: exponential
 * backoff, a hard ceiling on elapsed time, a cap on consecutive transport
 * errors and a pause while the tab is hidden.
 */
export interface PollPolicy {
  /** Delay after the first poll. */
  baseMs: number
  /** Upper bound for the backoff. */
  maxMs: number
  /** Growth per poll. */
  factor: number
  /** Give up after this much wall-clock time. */
  maxElapsedMs: number
  /** Give up after this many consecutive failed requests. */
  maxFailures: number
}

export const POLL_POLICY: PollPolicy = {
  baseMs: 2500,
  maxMs: 15000,
  factor: 1.6,
  maxElapsedMs: 30 * 60_000,
  maxFailures: 5,
}

/** Delay before poll number `attempt` (0-based), capped at `policy.maxMs`. */
export function pollBackoffMs(attempt: number, policy: PollPolicy = POLL_POLICY): number {
  const n = Math.max(0, Math.floor(attempt))
  return Math.min(policy.maxMs, Math.round(policy.baseMs * policy.factor ** n))
}

export type PollVerdict = { ok: true } | { ok: false; error: string }

/** May polling continue? */
export function pollVerdict(
  clock: { startedAt: number; failures: number },
  now: number,
  policy: PollPolicy = POLL_POLICY,
): PollVerdict {
  const elapsed = now - clock.startedAt
  if (elapsed > policy.maxElapsedMs) {
    return { ok: false, error: `Timed out after ${Math.round(policy.maxElapsedMs / 60_000)} minutes without a result` }
  }
  if (clock.failures >= policy.maxFailures) {
    return { ok: false, error: `Stopped after ${policy.maxFailures} consecutive errors while polling the provider` }
  }
  return { ok: true }
}

export function abortError(): Error {
  const e = new Error('Aborted')
  e.name = 'AbortError'
  return e
}

export function isAbortError(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { name?: string }).name === 'AbortError'
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return }
    const onAbort = () => { clearTimeout(t); reject(abortError()) }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function defaultWaitVisible(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined' || !document.hidden) { resolve(); return }
    if (signal?.aborted) { reject(abortError()); return }
    const done = () => { document.removeEventListener('visibilitychange', onChange); signal?.removeEventListener('abort', onAbort); resolve() }
    const onChange = () => { if (!document.hidden) done() }
    const onAbort = () => { document.removeEventListener('visibilitychange', onChange); reject(abortError()) }
    document.addEventListener('visibilitychange', onChange)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface PollLoopOptions<T> {
  /** One request. Rejecting counts as a transport failure, not as a result. */
  poll: () => Promise<T>
  /** Terminal success. */
  isDone: (value: T) => boolean
  /** Terminal failure: return a readable message, or null to keep polling. */
  failure?: (value: T) => string | null
  onUpdate?: (value: T) => void
  onDone: (value: T) => void
  onError: (message: string) => void
  signal?: AbortSignal
  policy?: PollPolicy
  startedAt?: number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  isHidden?: () => boolean
  waitVisible?: (signal?: AbortSignal) => Promise<void>
}

/**
 * Poll until the provider answers, the policy gives up, or the signal aborts.
 * Aborting rejects with an AbortError; every other ending calls `onDone` or
 * `onError` and resolves.
 */
export async function pollUntil<T>(o: PollLoopOptions<T>): Promise<void> {
  const policy = o.policy ?? POLL_POLICY
  const now = o.now ?? (() => Date.now())
  const sleep = o.sleep ?? defaultSleep
  const isHidden = o.isHidden ?? (() => typeof document !== 'undefined' && document.hidden)
  const waitVisible = o.waitVisible ?? defaultWaitVisible
  const startedAt = o.startedAt ?? now()
  let attempt = 0
  let failures = 0

  for (;;) {
    if (o.signal?.aborted) throw abortError()

    let value: T
    try {
      value = await o.poll()
      if (o.signal?.aborted) throw abortError()
      failures = 0
    } catch (e) {
      if (isAbortError(e)) throw e
      failures += 1
      const verdict = pollVerdict({ startedAt, failures }, now(), policy)
      if (!verdict.ok) { o.onError(verdict.error); return }
      await sleep(pollBackoffMs(attempt, policy), o.signal)
      attempt += 1
      continue
    }

    const failed = o.failure?.(value)
    if (failed) { o.onError(failed); return }
    if (o.isDone(value)) { o.onDone(value); return }
    o.onUpdate?.(value)

    const verdict = pollVerdict({ startedAt, failures: 0 }, now(), policy)
    if (!verdict.ok) { o.onError(verdict.error); return }

    // A hidden tab must not keep hammering the provider.
    if (isHidden()) await waitVisible(o.signal)
    await sleep(pollBackoffMs(attempt, policy), o.signal)
    attempt += 1
  }
}
