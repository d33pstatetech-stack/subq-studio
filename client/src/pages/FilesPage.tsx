import { useCallback, useEffect, useRef, useState } from 'react'
import { storageDelete, storageFileUrl, storageList, storageUpload, storageUsage } from '../lib/api'
import type { StorageListing } from '../lib/types'
import { Badge, Button, EmptyState, IconButton, Input, Progress, Skeleton, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'
import { fmtBytes, fmtRelative, mediaKind } from '../lib/format'
import { outputMedia } from '../components/ResultsPane'
import { cn } from '../ui/primitives'

export default function FilesPage() {
  const { toast } = useToast()
  const [prefix, setPrefix] = useState('')
  const [listing, setListing] = useState<StorageListing | null>(null)
  const [loading, setLoading] = useState(true)
  const [usage, setUsage] = useState<{ bytes: number; objects: number; freeTierBytes: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = useCallback(() => {
    setLoading(true); setError(null)
    storageList({ prefix })
      .then(setListing)
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false))
    storageUsage().then(setUsage).catch(() => setUsage(null))
  }, [prefix])
  useEffect(load, [load])

  async function upload(files: FileList | null) {
    const f = files?.[0]
    if (!f) return
    setUploading(true)
    try {
      const key = `${prefix}${prefix && !prefix.endsWith('/') ? '/' : ''}${new Date().toISOString().slice(0, 10)}/${Date.now()}-${f.name.replace(/[^a-z0-9._-]+/gi, '-').slice(0, 80)}`
      await storageUpload(key, f)
      toast('Uploaded', 'success', key)
      load()
    } catch (e) {
      toast('Upload failed', 'error', (e as Error).message)
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const crumbs = prefix.split('/').filter(Boolean)

  return (
    <div className="flex min-h-0 flex-col gap-3">
      {usage ? (
        <div className="panel flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5">
          <div className="min-w-40 flex-1">
            <div className="mb-1 flex items-baseline justify-between text-micro">
              <span className="font-semibold text-t2">{fmtBytes(usage.bytes)} used</span>
              <span className="text-t3">of {fmtBytes(usage.freeTierBytes)} free tier</span>
            </div>
            <Progress value={(usage.bytes / usage.freeTierBytes) * 100} />
          </div>
          <Badge tone="neutral">{usage.objects.toLocaleString()} objects</Badge>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <nav className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-fine" aria-label="Folders">
          <button className="shrink-0 rounded px-1.5 py-1 font-semibold text-t2 hover:bg-s2 hover:text-t1" onClick={() => setPrefix('')}>root</button>
          {crumbs.map((c, i) => (
            <span key={i} className="flex items-center gap-1">
              <Icon name="chevronRight" size={12} className="text-t3" />
              <button className="max-w-40 truncate rounded px-1.5 py-1 text-t2 hover:bg-s2 hover:text-t1" onClick={() => setPrefix(crumbs.slice(0, i + 1).join('/') + '/')}>{c}</button>
            </span>
          ))}
        </nav>
        <input ref={fileRef} type="file" className="hidden" onChange={(e) => upload(e.target.files)} />
        <Button size="sm" variant="primary" loading={uploading} onClick={() => fileRef.current?.click()}><Icon name="upload" size={13} /> Upload here</Button>
        <IconButton icon="refresh" label="Refresh" onClick={load} />
      </div>

      {error ? <div className="rounded-xl border border-crit/30 bg-crit/10 px-3 py-2 text-micro text-crit">{error}</div> : null}

      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(280px,420px)]">
        <div className="panel flex min-h-0 flex-col overflow-hidden">
          <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-micro font-bold tracking-wider text-t3 uppercase">
            <Icon name="folder" size={13} /> {prefix || 'root'}
            <span className="ml-auto font-normal normal-case">{listing ? `${listing.folders.length} folders · ${listing.objects.length} files` : ''}</span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {loading ? <div className="flex flex-col gap-1.5 p-1">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-11" />)}</div>
              : !listing || (!listing.folders.length && !listing.objects.length) ? <EmptyState icon="folder" title="Empty folder">Upload a file or generate media to fill it.</EmptyState>
              : (
                <ul className="flex flex-col">
                  {listing.folders.map((f) => (
                    <li key={f}>
                      <button onClick={() => setPrefix(f)} className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-s2">
                        <Icon name="folder" size={15} className="text-warn" />
                        <span className="truncate text-fine text-t2">{f.slice(prefix.length)}</span>
                      </button>
                    </li>
                  ))}
                  {listing.objects.map((o) => (
                    <li key={o.key} className={cn('group flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 hover:bg-s2', preview === o.key && 'bg-s2')}>
                      <button onClick={() => setPreview(o.key)} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                        {mediaKind(o.key) === 'image'
                          ? <img src={storageFileUrl(o.key)} alt="" loading="lazy" className="size-9 shrink-0 rounded border border-line object-cover" />
                          : <span className="grid size-9 shrink-0 place-items-center rounded border border-line bg-s2 text-t3"><Icon name={mediaKind(o.key) === 'video' ? 'video' : mediaKind(o.key) === 'audio' ? 'audio' : 'file'} size={14} /></span>}
                        <span className="min-w-0">
                          <span className="block truncate font-mono text-micro text-t2">{o.key.slice(prefix.length)}</span>
                          <span className="text-micro text-t3">{fmtBytes(o.size)} · {fmtRelative(o.uploaded)}</span>
                        </span>
                      </button>
                      <IconButton icon="download" label="Download" onClick={() => window.open(storageFileUrl(o.key), '_blank', 'noopener')} />
                      <IconButton icon="trash" label="Delete" className="hover:text-crit" onClick={async () => {
                        if (!window.confirm(`Delete ${o.key}?`)) return
                        try { await storageDelete(o.key); toast('Deleted', 'success', o.key); if (preview === o.key) setPreview(null); load() }
                        catch (e) { toast('Delete failed', 'error', (e as Error).message) }
                      }} />
                    </li>
                  ))}
                </ul>
              )}
            {listing?.truncated ? <p className="p-2 text-center text-micro text-t3">More objects exist; narrow the folder.</p> : null}
          </div>
        </div>

        <div className="panel hidden min-h-0 flex-col overflow-hidden lg:flex">
          <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-micro font-bold tracking-wider text-t3 uppercase">
            <Icon name="eye" size={13} /> Preview
          </div>
          <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-3">
            {preview ? (
              <div className="flex w-full flex-col gap-2">
                {outputMedia(storageFileUrl(preview), 'max-h-[60dvh]')}
                <p className="font-mono text-micro break-all text-t3">{preview}</p>
              </div>
            ) : <p className="text-micro text-t3">Select a file to preview it.</p>}
          </div>
        </div>
      </div>
    </div>
  )
}
