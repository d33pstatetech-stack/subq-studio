import type { QueueItem } from '../lib/types'
import { queue, queueCost, queueCounts, useQueue } from '../lib/queue'
import { storageFileUrl } from '../lib/api'
import { Badge, Button, CopyButton, EmptyState, IconButton, Modal, Progress, ProviderBadge, Spinner } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { fmtMoney, fmtRelative, mediaKind } from '../lib/format'

const STATUS: Record<QueueItem['status'], { label: string; tone: string }> = {
  pending: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'info' },
  done: { label: 'Done', tone: 'pass' },
  error: { label: 'Failed', tone: 'crit' },
  canceled: { label: 'Canceled', tone: 'warn' },
}

export function QueueButton({ onClick }: { onClick: () => void }) {
  const items = useQueue()
  const counts = queueCounts(items)
  const active = counts.pending + counts.running
  return (
    <button type="button" onClick={onClick} aria-label={`Open the pipeline queue (${active} active)`}
      className="relative inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-s2 px-2.5 text-micro font-semibold text-t2 hover:border-line2 hover:text-t1">
      {counts.running ? <Spinner size={12} className="text-info" /> : <Icon name="bolt" size={13} />}
      Queue
      {active ? <span className="grid min-w-4.5 place-items-center rounded-full bg-accent-fill px-1 text-[10px] text-white">{active}</span> : null}
    </button>
  )
}

export default function QueueDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const items = useQueue()
  const counts = queueCounts(items)
  return (
    <Modal open={open} onClose={onClose} title="Pipeline queue" sheet
      footer={<>
        <span className="mr-auto text-micro text-t3">
          {counts.running} running · {counts.pending} queued · {counts.done} done
          {counts.error ? ` · ${counts.error} failed` : ''}{counts.canceled ? ` · ${counts.canceled} canceled` : ''}
        </span>
        <Button size="sm" variant="ghost" onClick={() => queue.clearFinished()}
          disabled={!counts.done && !counts.error && !counts.canceled}>Clear finished</Button>
      </>}>
      {items.length === 0 ? (
        <EmptyState icon="bolt" title="The queue is empty">
          Generate an image, then use <b>Upscale</b> on a result to chain it through an upscaler or enhancer.
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((it) => {
            // `remote` is a job this tab loaded from storage and another tab is
            // still driving: it is running, wherever it is being run from.
            const status = it.remote && it.status === 'pending' ? 'running' : it.status
            const st = STATUS[status]
            const active = status === 'running' || status === 'pending'
            const done = Math.min(it.completedStages ?? 0, it.stages.length)
            const cost = queueCost(it)
            // The archived copy is durable; the provider URL expires.
            const display = it.r2Keys[0] ? storageFileUrl(it.r2Keys[0]) : it.finalUrl
            return (
              <li key={it.id} className="rounded-xl border border-line bg-s2 p-2.5">
                <div className="flex items-start gap-2">
                  {mediaKind(it.sourceUrl) === 'image'
                    ? <img src={it.sourceUrl} alt="" className="size-10 shrink-0 rounded-lg border border-line object-cover" />
                    : <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-line bg-s3 text-t3"><Icon name="file" size={14} /></span>}
                  <div className="min-w-0 flex-1">
                    {/* Model names wrap in full: a truncated stage name is not a label a person can act on. */}
                    <ul className="flex flex-col gap-1 text-fine text-t1">
                      {it.stages.map((s, i) => (
                        <li key={i} className={cn('flex flex-wrap items-center gap-1.5', status === 'running' && i === done ? 'text-accent-soft' : i < done || status === 'done' ? 'text-t2' : 'text-t3')}>
                          <span className="text-micro text-t3 tabular-nums">{i + 1}</span>
                          <ProviderBadge provider={s.provider} className="!py-0" />
                          <span className="min-w-0 flex-1 wrap-anywhere font-semibold">{s.modelName}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-1 wrap-anywhere text-micro text-t3">
                      {status === 'running'
                        ? `stage ${Math.min(done + 1, it.stages.length)}/${it.stages.length} · ${it.stageStatus || 'working'}${it.requestId ? ` · ${it.requestId.slice(0, 14)}` : ''}`
                        : it.error || (status === 'done'
                          ? `finished ${fmtRelative(new Date(it.createdAt).toISOString())}${cost ? ` · ${fmtMoney(cost.cost, cost.currency)}` : ''}`
                          : fmtRelative(new Date(it.createdAt).toISOString()))}
                    </p>
                  </div>
                  <Badge tone={st.tone} className="shrink-0">{st.label}</Badge>
                  {active ? <IconButton icon="stop" label={`Cancel ${it.stages[0]?.modelName || 'pipeline'}`} onClick={() => queue.cancel(it.id)} />
                    : status === 'error' || status === 'canceled' ? <IconButton icon="refresh" label="Retry from the failed stage" onClick={() => queue.retry(it.id)} />
                    : <IconButton icon="x" label="Remove from queue" onClick={() => queue.remove(it.id)} />}
                </div>
                {status === 'running' ? (
                  <Progress className="mt-2" label="Stage progress"
                    value={((done + (it.stageStatus === 'polling' ? 0.5 : 0.1)) / it.stages.length) * 100} />
                ) : null}
                {status === 'done' && display ? (
                  <div className="mt-2 flex items-center gap-2">
                    {mediaKind(display) === 'image'
                      ? <img src={display} alt="" className="h-16 rounded-lg border border-line object-cover" />
                      : <span className="grid h-16 w-16 place-items-center rounded-lg border border-line bg-s0 text-t3"><Icon name={mediaKind(display) === 'video' ? 'video' : mediaKind(display) === 'audio' ? 'audio' : 'file'} size={16} /></span>}
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      {it.r2Keys.length
                        ? <Badge tone="pass" icon="cloud">archived · {it.r2Keys.length}</Badge>
                        : <Badge tone="warn" icon="alert">not archived — URL expires</Badge>}
                      <div className="flex gap-1">
                        <IconButton icon="external" label="Open output" onClick={() => window.open(display, '_blank', 'noopener')} />
                        <CopyButton text={display} label="Copy output URL" />
                      </div>
                    </div>
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </Modal>
  )
}
