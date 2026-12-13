import type { QueueItem } from '../lib/types'
import { queue, queueCounts, useQueue } from '../lib/queue'
import { Badge, Button, EmptyState, IconButton, Modal, Progress, ProviderBadge, Spinner } from '../ui/primitives'
import Icon from '../ui/Icon'
import { cn } from '../ui/primitives'
import { fmtRelative, mediaKind } from '../lib/format'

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
    <button onClick={onClick} aria-label="Open the pipeline queue"
      className="relative inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-s2 px-2.5 text-micro font-semibold text-t2 hover:border-line2 hover:text-t1">
      {counts.running ? <Spinner size={12} className="text-info" /> : <Icon name="bolt" size={13} />}
      Queue
      {active ? <span className="grid min-w-4.5 place-items-center rounded-full bg-accent px-1 text-[10px] text-white">{active}</span> : null}
    </button>
  )
}

export default function QueueDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const items = useQueue()
  const counts = queueCounts(items)
  return (
    <Modal open={open} onClose={onClose} title="Pipeline queue" wide
      footer={<>
        <span className="mr-auto text-micro text-t3">{counts.running} running · {counts.pending} queued · {counts.done} done{counts.error ? ` · ${counts.error} failed` : ''}</span>
        <Button size="sm" variant="ghost" onClick={() => queue.clearFinished()} disabled={!counts.done && !counts.error && !items.some((i) => i.status === 'canceled')}>Clear finished</Button>
      </>}>
      {items.length === 0 ? (
        <EmptyState icon="bolt" title="The queue is empty">
          Generate an image, then use <b>Upscale</b> on a result to chain it through an upscaler or enhancer.
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((it) => {
            const st = STATUS[it.status]
            const active = it.status === 'running' || it.status === 'pending'
            return (
              <li key={it.id} className="rounded-xl border border-line bg-s2 p-2.5">
                <div className="flex items-center gap-2">
                  {mediaKind(it.sourceUrl) === 'image'
                    ? <img src={it.sourceUrl} alt="" className="size-10 shrink-0 rounded-lg border border-line object-cover" />
                    : <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-line bg-s3 text-t3"><Icon name="file" size={14} /></span>}
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 truncate text-fine font-semibold text-t1">
                      {it.stages.map((s, i) => (
                        <span key={i} className={cn('inline-flex items-center gap-1', it.status === 'running' && i === it.stageIndex ? 'text-accent-soft' : i < it.stageIndex || it.status === 'done' ? 'text-t2' : 'text-t3')}>
                          {i > 0 ? <Icon name="chevronRight" size={11} className="text-t3" /> : null}
                          <ProviderBadge provider={s.provider} className="!py-0" />
                          <span className="max-w-28 truncate">{s.modelName}</span>
                        </span>
                      ))}
                    </p>
                    <p className="mt-0.5 truncate text-micro text-t3">
                      {it.status === 'running'
                        ? `stage ${it.stageIndex + 1}/${it.stages.length} · ${it.stageStatus || 'working'}${it.requestId ? ` · ${it.requestId.slice(0, 14)}` : ''}`
                        : it.error || (it.status === 'done' ? `finished ${fmtRelative(new Date(it.createdAt).toISOString())}` : fmtRelative(new Date(it.createdAt).toISOString()))}
                    </p>
                  </div>
                  <Badge tone={st.tone}>{st.label}</Badge>
                  {active ? <IconButton icon="stop" label="Cancel" onClick={() => queue.cancel(it.id)} />
                    : it.status === 'error' || it.status === 'canceled' ? <IconButton icon="refresh" label="Retry" onClick={() => queue.retry(it.id)} />
                    : <IconButton icon="x" label="Remove" onClick={() => queue.remove(it.id)} />}
                </div>
                {it.status === 'running' ? <Progress className="mt-2" value={((it.stageIndex + (it.stageStatus === 'polling' ? 0.5 : 0.1)) / it.stages.length) * 100} /> : null}
                {it.status === 'done' && it.finalUrl ? (
                  <div className="mt-2 flex items-center gap-2">
                    {mediaKind(it.finalUrl) === 'image'
                      ? <img src={it.finalUrl} alt="" className="h-16 rounded-lg border border-line object-cover" />
                      : <span className="grid h-16 w-16 place-items-center rounded-lg border border-line bg-s0 text-t3"><Icon name="video" size={16} /></span>}
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      {it.r2Keys.length ? <Badge tone="pass" icon="cloud">archived · {it.r2Keys.length}</Badge> : <Badge tone="warn">not archived</Badge>}
                      <div className="flex gap-1">
                        <IconButton icon="external" label="Open output" onClick={() => window.open(it.finalUrl!, '_blank', 'noopener')} />
                        <IconButton icon="copy" label="Copy URL" onClick={() => { navigator.clipboard?.writeText(it.finalUrl!); }} />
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
