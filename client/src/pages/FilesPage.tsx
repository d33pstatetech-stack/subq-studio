import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MAX_UPLOAD_BYTES, UPLOAD_LIMIT_MESSAGE, storageDelete, storageFileUrl, storageList, storageUpload, storageUsage } from '../lib/api'
import type { StorageListing } from '../lib/types'
import {
  Badge, Banner, Button, Checkbox, CopyButton, EmptyState, IconButton, Input, Modal, PageHeader, Progress, Skeleton,
  cn, useConfirm, useToast,
} from '../ui/primitives'
import Icon from '../ui/Icon'
import { fmtBytes, fmtRelative, mediaKind } from '../lib/format'
import { outputMedia } from '../components/ResultsPane'
import { useMediaQuery } from '../lib/hooks'

const absoluteUrl = (key: string) =>
  typeof window === 'undefined' ? storageFileUrl(key) : new URL(storageFileUrl(key), window.location.origin).toString()

function merge(prev: StorageListing | null, next: StorageListing) {
  if (!prev || !next.configured) return next
  const seen = new Set(prev.objects.map((o) => o.key))
  return { ...next, folders: [...new Set([...prev.folders, ...next.folders])], objects: [...prev.objects, ...next.objects.filter((o) => !seen.has(o.key))] }
}

export default function FilesPage() {
  const { toast } = useToast()
  const confirm = useConfirm()
  const wide = useMediaQuery('(min-width: 1024px)')
  const [prefix, setPrefix] = useState('')
  const [flatten, setFlatten] = useState(false)
  const view = useMemo(() => ({ prefix, flatten }), [prefix, flatten])
  const activeView = useRef<typeof view | null>(null)
  const listRequest = useRef<AbortController | null>(null)
  const [listing, setListing] = useState<StorageListing | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [usage, setUsage] = useState<{ bytes: number; objects: number; freeTierBytes: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const [uploading, setUploading] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkProgress, setBulkProgress] = useState('')
  const [focusNext, setFocusNext] = useState<string | null | undefined>(undefined)
  const fileRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  const loadedPages = useRef(0)

  /** Append one cursor page, or refresh the pages already loaded in this view. */
  const load = useCallback(async (nextCursor?: string) => {
    if (activeView.current !== view) return
    listRequest.current?.abort()
    const request = new AbortController()
    listRequest.current = request
    setLoading(!nextCursor); setLoadingMore(!!nextCursor); setError(null)
    try {
      const want = nextCursor ? 1 : Math.max(loadedPages.current, 1)
      let acc: StorageListing | null = null
      let cur = nextCursor ?? null
      let pages = 0
      do {
        const r = await storageList({
          prefix: view.prefix,
          ...(view.flatten ? { recursive: '1' } : {}),
          ...(cur ? { cursor: cur } : {}),
        }, request.signal)
        if (request.signal.aborted) return
        acc = merge(acc, r)
        cur = r.truncated ? r.cursor : null
        pages++
      } while (cur && pages < want)
      const result = acc
      setListing((prev) => nextCursor ? merge(prev, result) : result)
      setCursor(cur)
      loadedPages.current = nextCursor ? loadedPages.current + pages : pages
    } catch (e) {
      if (request.signal.aborted) return
      if (nextCursor) toast('Could not load more files', 'error', (e as Error).message)
      else setError((e as Error).message)
    } finally {
      if (!request.signal.aborted) { setLoading(false); setLoadingMore(false) }
    }
  }, [view, toast])

  useEffect(() => {
    activeView.current = view
    loadedPages.current = 0
    setListing(null); setCursor(null)
    setSelected([]); setPreview(null); setSheetOpen(false); setFocusNext(undefined)
    load()
    return () => {
      activeView.current = null
      listRequest.current?.abort()
    }
  }, [view, load])
  useEffect(() => { setFilter('') }, [prefix])
  useEffect(() => { storageUsage().then(setUsage).catch(() => setUsage(null)) }, [])

  // After a delete the row is gone: keep focus in the list instead of on <body>.
  useEffect(() => {
    if (focusNext === undefined) return
    const el = focusNext ? rowRefs.current.get(focusNext) : null
    ;(el ?? listRef.current)?.focus()
    setFocusNext(undefined)
  }, [focusNext, listing])

  async function upload(files: FileList | null) {
    const f = files?.[0]
    if (!f) return
    if (f.size > MAX_UPLOAD_BYTES) { toast('File too large', 'error', UPLOAD_LIMIT_MESSAGE); if (fileRef.current) fileRef.current.value = ''; return }
    setUploading(true)
    try {
      const wanted = `${prefix}${prefix && !prefix.endsWith('/') ? '/' : ''}${new Date().toISOString().slice(0, 10)}/${Date.now()}-${f.name.replace(/[^a-z0-9._-]+/gi, '-').slice(0, 80)}`
      const saved = await storageUpload(wanted, f)
      // The server namespaces every upload under uploads/: report (and show)
      // the key it actually stored, not the one that was asked for.
      toast('Uploaded', 'success', saved.key)
      const folder = saved.key.slice(0, saved.key.lastIndexOf('/') + 1)
      if (folder !== prefix) { setFlatten(false); setPrefix(folder); return } // changing the view reloads it
      load()
    } catch (e) {
      toast('Upload failed', 'error', (e as Error).message)
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const crumbs = prefix.split('/').filter(Boolean)
  const objects = useMemo(() => {
    const files = listing?.objects ?? []
    return flatten ? files.filter((o) => mediaKind(storageFileUrl(o.key)) === 'image') : files
  }, [listing, flatten])
  const folders = flatten ? [] : listing?.folders ?? []
  const query = filter.trim().toLowerCase()
  const visibleObjects = useMemo(
    () => (query ? objects.filter((o) => o.key.toLowerCase().includes(query)) : objects),
    [objects, query],
  )
  const visibleFolders = useMemo(
    () => (query ? folders.filter((f) => f.toLowerCase().includes(query)) : folders),
    [folders, query],
  )
  const allSelected = visibleObjects.length > 0 && visibleObjects.every((o) => selected.includes(o.key))
  const someSelected = selected.length > 0

  function openPreview(key: string) {
    setPreview(key)
    if (!wide) setSheetOpen(true)
  }

  function toggle(key: string, on: boolean) {
    setSelected((prev) => (on ? [...new Set([...prev, key])] : prev.filter((k) => k !== key)))
  }

  async function removeOne(key: string) {
    const ok = await confirm({
      title: 'Delete this file?',
      description: `${key} is removed from storage permanently. This cannot be undone.`,
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!ok) return
    const i = objects.findIndex((o) => o.key === key)
    const next = objects[i + 1] ?? objects[i - 1]
    try {
      await storageDelete(key)
      toast('Deleted', 'success', key)
      if (activeView.current !== view) return
      setSelected((prev) => prev.filter((k) => k !== key))
      if (preview === key) { setPreview(null); setSheetOpen(false) }
      setFocusNext(next?.key ?? null)
      load()
    } catch (e) {
      toast('Delete failed', 'error', (e as Error).message)
    }
  }

  async function removeSelected() {
    const keys = [...selected]
    if (!keys.length) return
    const ok = await confirm({
      title: `Delete ${keys.length} file${keys.length > 1 ? 's' : ''}?`,
      description: 'The selected files are removed from storage permanently. This cannot be undone.',
      confirmLabel: `Delete ${keys.length}`,
      destructive: true,
    })
    if (!ok) return
    setBulkBusy(true)
    const failed: string[] = []
    for (let i = 0; i < keys.length; i++) {
      setBulkProgress(`Deleting ${i + 1} of ${keys.length}…`)
      try { await storageDelete(keys[i]) } catch { failed.push(keys[i]) }
    }
    setBulkBusy(false); setBulkProgress('')
    if (failed.length) toast(`Deleted ${keys.length - failed.length} of ${keys.length}`, 'error', failed.join(', ').slice(0, 200))
    else toast(`Deleted ${keys.length} file${keys.length > 1 ? 's' : ''}`, 'success')
    if (activeView.current !== view) return
    setSelected(failed)
    if (preview && keys.includes(preview) && !failed.includes(preview)) { setPreview(null); setSheetOpen(false) }
    setFocusNext(null)
    load()
  }

  const previewBody = (
    <div className="flex w-full flex-col gap-2">
      {preview ? (
        <>
          {outputMedia(storageFileUrl(preview), 'max-h-[60dvh]')}
          <p className="font-mono text-micro break-all text-t3">{preview}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <a href={storageFileUrl(preview)} download={preview.split('/').pop()} target="_blank" rel="noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-s2 px-2.5 text-micro font-semibold text-t1 hover:bg-s3">
              <Icon name="download" size={13} /> Download
            </a>
            <CopyButton text={absoluteUrl(preview)} label="Copy file URL" />
          </div>
        </>
      ) : <p className="text-micro text-t3">Select a file to preview it.</p>}
    </div>
  )

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <PageHeader icon="folder" title="Files" description="Everything archived to the studio's R2 bucket."
        actions={
          <>
            <input ref={fileRef} type="file" className="hidden" onChange={(e) => upload(e.target.files)} aria-label="Upload a file" />
            <Button size="sm" variant="primary" loading={uploading} onClick={() => fileRef.current?.click()}><Icon name="upload" size={13} /> Upload here</Button>
            <IconButton icon="refresh" label="Refresh files" onClick={() => load()} />
          </>
        } />

      {usage ? (
        <div className="panel flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5">
          <div className="min-w-40 flex-1">
            <div className="mb-1 flex items-baseline justify-between text-micro">
              <span className="font-semibold text-t2">{fmtBytes(usage.bytes)} used</span>
              <span className="text-t3">of {fmtBytes(usage.freeTierBytes)} free tier</span>
            </div>
            <Progress value={(usage.bytes / usage.freeTierBytes) * 100} label="Storage used" />
          </div>
          <Badge tone="neutral">{usage.objects.toLocaleString()} objects</Badge>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <nav className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-fine" aria-label="Folder path">
          <button type="button" className="shrink-0 rounded px-1.5 py-1 font-semibold text-t2 hover:bg-s2 hover:text-t1"
            aria-current={crumbs.length ? undefined : 'location'} onClick={() => setPrefix('')}>root</button>
          {crumbs.map((c, i) => (
            <span key={i} className="flex items-center gap-1">
              <Icon name="chevronRight" size={12} className="text-t3" aria-hidden="true" />
              <button type="button" aria-current={i === crumbs.length - 1 ? 'location' : undefined} title={c}
                className="max-w-40 truncate rounded px-1.5 py-1 text-t2 hover:bg-s2 hover:text-t1"
                onClick={() => setPrefix(crumbs.slice(0, i + 1).join('/') + '/')}>{c}</button>
            </span>
          ))}
        </nav>
        <Button size="sm" variant={flatten ? 'primary' : 'secondary'} aria-pressed={flatten}
          title="Show images from this folder and its subfolders" onClick={() => setFlatten((on) => !on)}>
          <Icon name="grid" size={14} /> Flatten
        </Button>
        <div className="relative w-full min-w-40 sm:w-64">
          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-t3"><Icon name="search" size={14} /></span>
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={flatten ? 'Filter loaded images…' : 'Filter loaded files…'}
            aria-label={flatten ? 'Filter images in this folder and subfolders' : 'Filter files in this folder'} className="h-9 pl-8 text-micro" />
        </div>
      </div>

      {error ? <Banner tone="crit" title="Could not list this folder" action={<Button size="sm" variant="ghost" onClick={() => load()}>Retry</Button>}>{error}</Banner> : null}

      {someSelected ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-accent/30 bg-accent/10 px-3 py-2" role="group" aria-label="Bulk actions">
          <span className="text-fine font-semibold text-t1">{selected.length} selected</span>
          <Button size="sm" variant="danger" onClick={removeSelected} loading={bulkBusy}><Icon name="trash" size={13} /> Delete selected</Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected([])} disabled={bulkBusy}>Clear selection</Button>
          {bulkProgress ? <span className="text-micro text-t3" aria-live="polite">{bulkProgress}</span> : null}
        </div>
      ) : null}

      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(280px,420px)]">
        <div className="panel flex min-h-0 flex-col overflow-hidden" aria-busy={loading || loadingMore}>
          <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-micro font-bold tracking-wider text-t3 uppercase">
            <Icon name="folder" size={13} /> {prefix || 'root'}
            <span className="ml-auto flex items-center gap-2 font-normal normal-case">
              {objects.length ? (
                <Checkbox checked={allSelected} indeterminate={!allSelected && visibleObjects.some((o) => selected.includes(o.key))}
                  onChange={(on) => setSelected(on ? visibleObjects.map((o) => o.key) : [])} label="Select all" />
              ) : null}
              {listing?.configured ? (flatten ? `${objects.length} images` : `${folders.length} folders · ${objects.length} files`) : ''}
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {loading && !listing ? (
              <div className="flex flex-col gap-1.5 p-1">
                <span className="sr-only">Loading files…</span>
                {Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-11" />)}
              </div>
            ) : listing && !listing.configured ? (
              <EmptyState icon="cloud" title="Storage is not configured">Bind an R2 bucket as MEDIA to browse and upload files.</EmptyState>
            ) : !listing && error ? null : !folders.length && !objects.length ? (
              flatten ? <EmptyState icon="image" title={cursor ? 'No images loaded yet' : 'No images'}>
                {cursor ? 'Load more to continue browsing this folder and its subfolders.' : 'This folder and its subfolders don’t contain any images.'}
              </EmptyState> : <EmptyState icon="folder" title="Empty folder" action={
                <Button size="sm" variant="secondary" onClick={() => fileRef.current?.click()}><Icon name="upload" size={13} /> Upload a file</Button>
              }>Upload a file or generate media to fill it.</EmptyState>
            ) : !visibleFolders.length && !visibleObjects.length ? (
              <EmptyState icon="search" title={flatten ? 'No images match the filter' : 'No files match the filter'} action={
                <Button size="sm" variant="secondary" onClick={() => setFilter('')}>Clear filter</Button>
              }>The filter only searches {flatten ? 'images already loaded' : 'files already loaded in this folder'}.</EmptyState>
            ) : (
              <ul ref={listRef} tabIndex={-1} className={cn('outline-none', flatten
                ? 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-2'
                : 'flex flex-col')}>
                {visibleFolders.map((f) => (
                  <li key={f}>
                    <button type="button" onClick={() => setPrefix(f)} title={f} className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-s2">
                      <Icon name="folder" size={15} className="text-warn" />
                      <span className="truncate text-fine text-t2">{f.slice(prefix.length)}</span>
                    </button>
                  </li>
                ))}
                {visibleObjects.map((o) => {
                  const name = o.key.slice(prefix.length)
                  const isPreview = preview === o.key
                  return (
                    <li key={o.key} className={cn('min-w-0 rounded-lg hover:bg-s2', flatten
                      ? 'grid grid-cols-[auto_1fr] items-center gap-x-2 border border-line p-2'
                      : 'flex items-center gap-2 px-2.5 py-1.5', isPreview && 'bg-s2', flatten && isPreview && 'border-accent')}>
                      {!flatten && <Checkbox checked={selected.includes(o.key)} onChange={(on) => toggle(o.key, on)} label={`Select ${name}`} hideLabel />}
                      <button type="button" ref={(el) => { if (el) rowRefs.current.set(o.key, el); else rowRefs.current.delete(o.key) }}
                        onClick={() => openPreview(o.key)} aria-pressed={isPreview} title={name}
                        className={cn('min-w-0 rounded text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent', flatten
                          ? 'col-span-2 mb-1 flex flex-col gap-1.5' : 'flex flex-1 items-center gap-2.5')}>
                        {flatten || mediaKind(o.key) === 'image'
                          ? <img src={storageFileUrl(o.key)} alt="" loading="lazy" decoding="async" className={cn('rounded border border-line', flatten
                            ? 'aspect-square w-full bg-s2 object-contain' : 'size-9 shrink-0 object-cover')} />
                          : <span className="grid size-9 shrink-0 place-items-center rounded border border-line bg-s2 text-t3"><Icon name={mediaKind(o.key) === 'video' ? 'video' : mediaKind(o.key) === 'audio' ? 'audio' : 'file'} size={14} /></span>}
                        <span className={flatten ? 'w-full min-w-0' : 'min-w-0'}>
                          <span className="block truncate font-mono text-micro text-t2">{name}</span>
                          <span className="text-micro text-t3">{fmtBytes(o.size)} · {fmtRelative(o.uploaded)}</span>
                        </span>
                      </button>
                      {flatten && <Checkbox checked={selected.includes(o.key)} onChange={(on) => toggle(o.key, on)} label={`Select ${name}`} hideLabel />}
                      <div className={cn('flex items-center', flatten ? 'flex-wrap justify-end' : 'gap-2')}>
                        <CopyButton text={absoluteUrl(o.key)} label={`Copy URL for ${name}`} />
                        <IconButton icon="download" label={`Download ${name}`} onClick={() => window.open(storageFileUrl(o.key), '_blank', 'noopener')} />
                        <IconButton icon="trash" label={`Delete ${name}`} className="hover:text-crit" onClick={() => removeOne(o.key)} />
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
            {cursor ? (
              <div className="flex flex-col items-center gap-1 p-2">
                <Button size="sm" variant="secondary" onClick={() => load(cursor)} loading={loadingMore} disabled={loading}>Load more {flatten ? 'images' : 'files'}</Button>
                <p className="text-center text-micro text-t3">{objects.length} {flatten ? 'images ' : ''}loaded so far.</p>
              </div>
            ) : null}
          </div>
        </div>

        <div className="panel hidden min-h-0 flex-col overflow-hidden lg:flex">
          <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-micro font-bold tracking-wider text-t3 uppercase">
            <Icon name="eye" size={13} /> Preview
          </div>
          <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-3">{previewBody}</div>
        </div>
      </div>

      {/* Below lg the side panel is not rendered at all, so the preview gets a sheet. */}
      <Modal open={sheetOpen && !wide} onClose={() => setSheetOpen(false)} title="Preview" sheet>
        {previewBody}
      </Modal>
    </div>
  )
}
