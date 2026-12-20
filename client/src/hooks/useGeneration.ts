/**
 * Generation lifecycle for a single run: submit → poll → terminal.
 *
 * The poll loop closes over the submitted job via a ref and never touches
 * React state from inside a setState updater — an earlier inline version did
 * exactly that, which double-polled under StrictMode (updaters must be pure).
 *
 * Polling survives transient errors: the provider is asked again until the
 * job is terminal, 10 consecutive polls fail, or 15 minutes elapse
 * (whichever comes first) — matching the resilience of the original apps
 * without their silent 15-minute dead loop on a dead upstream.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { cancelPrediction, generate, pollPrediction } from '../lib/api'
import type { ProviderId, SubmitResult } from '../lib/types'

export interface RunState {
  phase: 'idle' | 'submitting' | 'polling' | 'done' | 'error'
  submitted: SubmitResult | null
  prediction: { status: string; outputs: string[]; error: string } | null
  startedAt: number | null
  error: string | null
  elapsedMs: number | null
}

const IDLE: RunState = { phase: 'idle', submitted: null, prediction: null, startedAt: null, error: null, elapsedMs: null }

const POLL_MS = 2500
const MAX_POLL_MS = 15 * 60 * 1000
const MAX_CONSECUTIVE_ERRORS = 10

export function useGeneration({ onError }: { onError?: (message: string) => void } = {}) {
  const [state, setState] = useState<RunState>(IDLE)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const job = useRef<{ provider: ProviderId; requestId: string } | null>(null)
  const startedAt = useRef<number | null>(null)
  const errorStreak = useRef(0)

  const stop = useCallback(() => {
    if (timer.current) { clearInterval(timer.current); timer.current = null }
  }, [])
  useEffect(() => stop, [stop])

  const tick = useCallback(async () => {
    const j = job.current
    if (!j) return
    try {
      const pred = await pollPrediction(j.provider, j.requestId)
      errorStreak.current = 0
      if (pred.status === 'completed' || pred.status === 'failed' || pred.status === 'canceled') {
        stop()
        // Functional update: keeps `submitted` from the latest state; the
        // closure copy may predate the submit that started this loop.
        setState((s) => ({
          ...s,
          phase: pred.status === 'completed' ? 'done' : 'error',
          prediction: pred,
          elapsedMs: startedAt.current ? Date.now() - startedAt.current : null,
          error: pred.status === 'failed' ? pred.error || 'Generation failed' : pred.status === 'canceled' ? 'Canceled' : null,
        }))
        if (pred.status !== 'completed') onError?.(pred.error || `Generation ${pred.status}`)
      } else {
        setState((s) => ({ ...s, prediction: pred }))
      }
    } catch {
      // Transient: keep polling unless it keeps failing or the budget is gone.
      errorStreak.current += 1
      const elapsed = startedAt.current ? Date.now() - startedAt.current : 0
      if (errorStreak.current >= MAX_CONSECUTIVE_ERRORS || elapsed > MAX_POLL_MS) {
        stop()
        const message = `No answer from the provider after ${errorStreak.current} tries (${Math.round(elapsed / 1000)}s). The job may still be running server-side. ID: ${j.requestId}`
        setState((s) => ({ ...s, phase: 'error', error: message, elapsedMs: elapsed }))
        onError?.(message)
      }
    }
  }, [onError, stop])

  useEffect(() => {
    if (state.phase !== 'polling') return
    stop()
    timer.current = setInterval(() => { void tick() }, POLL_MS)
    return stop
  }, [state.phase, tick, stop])

  const submit = useCallback(async (args: {
    provider: ProviderId
    modelId: string
    params: Record<string, unknown>
    prompt?: string
    enhancementId?: number | null
  }) => {
    stop()
    errorStreak.current = 0
    setState({ ...IDLE, phase: 'submitting', startedAt: Date.now() })
    try {
      const res = await generate(args)
      job.current = { provider: res.provider, requestId: res.requestId }
      startedAt.current = Date.now()
      setState({ phase: 'polling', submitted: res, prediction: null, startedAt: startedAt.current, error: null, elapsedMs: null })
      void tick() // first poll immediately, not after POLL_MS
      return res
    } catch (e) {
      const message = (e as Error).message
      setState({ ...IDLE, phase: 'error', error: message, startedAt: Date.now() })
      onError?.(message)
      return null
    }
  }, [onError, stop, tick])

  const cancel = useCallback(async () => {
    const j = job.current
    stop()
    if (!j) return
    try {
      await cancelPrediction(j.provider, j.requestId)
      setState((s) => ({ ...s, phase: 'error', error: 'Canceled by you' }))
    } catch (e) {
      onError?.((e as Error).message)
    }
  }, [onError, stop])

  const reset = useCallback(() => {
    stop()
    job.current = null
    setState(IDLE)
  }, [stop])

  return { state, submit, cancel, reset, busy: state.phase === 'submitting' || state.phase === 'polling' }
}
