import { useCallback, useEffect, useState } from 'react'
import { fetchHealth, fetchLlmConfig, saveLlmConfig } from '../lib/api'
import type { LlmConfig, LlmProvider } from '../lib/types'
import { Badge, Button, Field, Input, Select, Spinner, useToast } from '../ui/primitives'
import Icon from '../ui/Icon'

const KNOWN = [
  { provider: 'explabs', apiKeyEnv: 'EXPLABS_API_KEY', baseUrl: 'https://api.experientiallabs.ai/v1' },
  { provider: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1' },
  { provider: 'venice', apiKeyEnv: 'VENICE_API_KEY', baseUrl: 'https://api.venice.ai/api/v1' },
]

export default function SettingsPage() {
  const { toast } = useToast()
  const [config, setConfig] = useState<LlmConfig | null>(null)
  const [health, setHealth] = useState<any>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(() => {
    fetchLlmConfig().then((r) => setConfig(r.config)).catch((e) => toast('Could not load LLM config', 'error', e.message))
    fetchHealth().then(setHealth).catch(() => {})
  }, [toast])
  useEffect(load, [load])

  function update(i: number, patch: Partial<LlmProvider>) {
    setConfig((c) => c && { ...c, providers: c.providers.map((p, j) => (j === i ? { ...p, ...patch } : p)) })
  }
  function move(i: number, dir: -1 | 1) {
    setConfig((c) => {
      if (!c) return c
      const j = i + dir
      if (j < 0 || j >= c.providers.length) return c
      const providers = [...c.providers]
      ;[providers[i], providers[j]] = [providers[j], providers[i]]
      return { ...c, providers }
    })
  }
  function add() {
    setConfig((c) => c && { ...c, providers: [...c.providers, { provider: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', model: '', apiKey: '' }] })
  }
  function remove(i: number) {
    setConfig((c) => c && c.providers.length > 1 ? { ...c, providers: c.providers.filter((_, j) => j !== i) } : c)
  }
  async function save() {
    if (!config) return
    setSaving(true)
    try {
      const r = await saveLlmConfig(config)
      setConfig(r.config)
      toast('Enhancer chain saved', 'success', `${r.config.providers.length} provider${r.config.providers.length > 1 ? 's' : ''}`)
    } catch (e) {
      toast('Save failed', 'error', (e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <section className="panel flex flex-col gap-3 p-4">
        <header className="flex items-center gap-2">
          <span className="grid size-8 place-items-center rounded-lg bg-accent/15 text-accent-soft"><Icon name="sparkles" size={16} /></span>
          <div>
            <h2 className="text-h3 font-bold text-t1">Prompt enhancer chain</h2>
            <p className="text-micro text-t3">Tried top to bottom; the first provider that answers wins.</p>
          </div>
          <Button size="sm" variant="primary" className="ml-auto" onClick={save} loading={saving} disabled={!config}>Save</Button>
        </header>

        {!config ? <div className="grid place-items-center py-10"><Spinner /></div> : (
          <div className="flex flex-col gap-2.5">
            {config.providers.map((p, i) => (
              <div key={i} className="rounded-xl border border-line bg-s2 p-3">
                <div className="mb-2 flex items-center gap-1.5">
                  <Badge tone="accent">#{i + 1}</Badge>
                  <Badge tone="neutral">{p.provider || 'custom'}</Badge>
                  {p.apiKeyEnv ? <Badge tone="info" icon="key">{p.apiKeyEnv}</Badge> : null}
                  <span className="ml-auto flex items-center gap-0.5">
                    <button onClick={() => move(i, -1)} disabled={i === 0} className="rounded p-1 text-t3 hover:bg-s3 hover:text-t1 disabled:opacity-30" aria-label="Move up"><Icon name="chevronDown" size={13} className="rotate-180" /></button>
                    <button onClick={() => move(i, 1)} disabled={i === config.providers.length - 1} className="rounded p-1 text-t3 hover:bg-s3 hover:text-t1 disabled:opacity-30" aria-label="Move down"><Icon name="chevronDown" size={13} /></button>
                    <button onClick={() => remove(i)} disabled={config.providers.length === 1} className="rounded p-1 text-t3 hover:bg-s3 hover:text-crit disabled:opacity-30" aria-label="Remove"><Icon name="trash" size={13} /></button>
                  </span>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Field label="Base URL" className="sm:col-span-2">
                    <Input value={p.baseUrl} onChange={(e) => update(i, { baseUrl: e.target.value })} className="font-mono text-micro" />
                  </Field>
                  <Field label="Model">
                    <Input value={p.model} onChange={(e) => update(i, { model: e.target.value })} className="font-mono text-micro" placeholder="vendor/model" />
                  </Field>
                  <Field label="API key" hint={p.apiKey === '***' ? 'stored' : 'optional override'}>
                    <Input type="password" value={p.apiKey === '***' ? '' : p.apiKey} onChange={(e) => update(i, { apiKey: e.target.value })} placeholder={p.apiKey === '***' ? '•••••• (unchanged)' : 'paste a key'} className="font-mono text-micro" />
                  </Field>
                </div>
              </div>
            ))}
            <Button size="sm" variant="secondary" onClick={add}><Icon name="plus" size={13} /> Add provider</Button>
          </div>
        )}
      </section>

      <section className="panel flex flex-col gap-2 p-4">
        <h2 className="flex items-center gap-2 text-h3 font-bold text-t1"><Icon name="key" size={16} /> Configuration status</h2>
        <p className="text-micro text-t3">Secrets are set with <code className="font-mono">wrangler secret put NAME</code> (or <code className="font-mono">.dev.vars</code> locally). The app never displays their values.</p>
        <ul className="grid gap-1.5 sm:grid-cols-2">
          {health ? [
            ['MuAPI key', health.providers?.muapi], ['Replicate token', health.providers?.replicate],
            ['WaveSpeed key', health.providers?.wavespeed], ['R2 bucket', health.has_r2],
          ].map(([k, ok]) => (
            <li key={String(k)} className="flex items-center gap-2 rounded-lg border border-line bg-s2 px-3 py-2 text-fine">
              <span className={ok ? 'text-pass' : 'text-crit'}><Icon name={ok ? 'check' : 'x'} size={14} /></span>
              {k}
              <Badge tone={ok ? 'pass' : 'crit'} className="ml-auto">{ok ? 'configured' : 'missing'}</Badge>
            </li>
          )) : <li className="text-micro text-t3">Loading…</li>}
        </ul>
        <p className="text-micro text-t3">Last catalog sync: {health?.synced_at || 'never'} · {health?.models ?? 0} models</p>
      </section>

      <section className="panel flex flex-col gap-2 p-4">
        <h2 className="flex items-center gap-2 text-h3 font-bold text-t1"><Icon name="info" size={16} /> About</h2>
        <p className="text-micro text-t3">
          subq studio consolidates the four previous apps into one Worker and one SPA: a single D1 database for
          catalog, history, LoRA library and enhancer state, and a single R2 bucket for every generated asset.
          Providers are adapters behind one generation contract.
        </p>
      </section>
    </div>
  )
}
